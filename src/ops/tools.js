/**
 * Hub-level singleton DSH tools (`qq_send_file`, `qq_meme`).
 *
 * - Registered via optional `ctx.inject(['tools'], ...)` with ref-counting per hub,
 *   zero `@deepseek-ai/dsh-tools` import (plain tool descriptor object).
 * - Resolves the owning QqInstance dynamically from `hub.listInstances()` using
 *   the executing agent's `sessionId`, so multi-instance hosts never cross-route.
 * - `qq_send_file` enforces strict lexical + realpath + symlink + hardlink + 30MB
 *   guards so files outside the instance workspace can never be exfiltrated.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import { MEME_CATEGORIES } from '../features/stickers.js'
import { getService } from '../core/ctx.js'

export const MAX_FILE_BYTES = 30 * 1024 * 1024

const TOOL_OUTPUT = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  render: (_args, value) => [{ type: 'text', text: String(value?.message || '') }],
}

const toolStateByHub = new WeakMap() // hub -> { refCount, disposers }

function normPathForPrefix(p) {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

function isWithinRoot(candidate, root) {
  const normCandidate = normPathForPrefix(candidate)
  const normRoot = normPathForPrefix(root)
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : normRoot + sep
  return normCandidate === normRoot || normCandidate.startsWith(rootWithSep)
}

export function checkSendable(target, cwdOrRoots) {
  if (!target || typeof target !== 'string' || !target.trim()) {
    return { ok: false, reason: '缺少文件路径' }
  }
  const roots = (Array.isArray(cwdOrRoots) ? cwdOrRoots : [cwdOrRoots])
    .filter((d) => typeof d === 'string' && d.trim())
    .map((d) => resolve(d.trim()))
  if (roots.length === 0) {
    return { ok: false, reason: '无法确定工作区目录' }
  }
  const trimmed = target.trim()
  const full = isAbsolute(trimmed) ? resolve(trimmed) : resolve(roots[0], trimmed)
  if (!isAbsolute(trimmed)) {
    if (!isWithinRoot(full, roots[0])) {
      return { ok: false, reason: '只能发送工作区或允许目录内的文件（路径越界）' }
    }
    return { ok: true, full, matchedRoot: roots[0] }
  }
  for (const root of roots) {
    if (isWithinRoot(full, root)) {
      return { ok: true, full, matchedRoot: root }
    }
  }
  return { ok: false, reason: '只能发送工作区或允许目录内的文件（路径越界）' }
}

export function verifyRealPath(full, cwd, { maxBytes = MAX_FILE_BYTES } = {}) {
  let st
  try {
    st = lstatSync(full)
  } catch {
    return { ok: false, reason: `文件不存在：${full}` }
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: '拒绝发送符号链接/重解析点' }
  }
  if (Number(st.nlink) > 1) {
    return { ok: false, reason: '拒绝发送存在硬链接的文件' }
  }
  if (!st.isFile()) {
    return { ok: false, reason: '目标路径不是普通文件' }
  }
  if (st.size > maxBytes) {
    return { ok: false, reason: `文件超过大小上限（${Math.round(maxBytes / 1024 / 1024)}MB）` }
  }

  let realFull
  let realRoot
  try {
    realFull = realpathSync(full)
    realRoot = realpathSync(cwd)
  } catch {
    return { ok: false, reason: '无法解析真实路径' }
  }
  if (!isWithinRoot(realFull, realRoot)) {
    return { ok: false, reason: '只能发送工作区或允许目录内的文件（真实路径越界）' }
  }
  return { ok: true, real: realFull, size: st.size }
}

function resolveOwnerBySession(hub, execution) {
  const session = execution?.agent?.session
  const sid = String(session?.header?.id ?? session?.id ?? '')
  if (!sid || typeof hub?.listInstances !== 'function') return { owner: null, chat: null, sid }
  for (const inst of hub.listInstances()) {
    try {
      const chat = inst?.sessionMap?.chatForSession?.(sid)
      if (chat) return { owner: inst, chat, sid }
    } catch {
      /* ignore broken instance map */
    }
  }
  return { owner: null, chat: null, sid }
}

export function createSendFileTool(hub) {
  return {
    name: 'qq_send_file',
    output: TOOL_OUTPUT,
    description:
      '把工作区或配置允许目录内的本地文件发送给当前 QQ 聊天（文件卡片，单文件上限 30MB）。' +
      '严禁发送允许目录外文件、符号链接或硬链接。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对路径（基于工作区）或绝对路径（必须位于工作区或允许目录内）' },
        name: { type: 'string', description: '可选：显示给对方的文件名' },
      },
      required: ['path'],
    },
    execute: async (args = {}, execution) => {
      const { owner, chat } = resolveOwnerBySession(hub, execution)
      if (!owner || !chat) return { ok: false, message: '找不到当前会话对应的 QQ 聊天' }
      if (!owner.qqapi) return { ok: false, message: 'QQ 连接尚未就绪' }

      const roots = [
        owner.cfg?.session?.cwd,
        ...(Array.isArray(owner.cfg?.session?.allowedSendDirs) ? owner.cfg.session.allowedSendDirs : []),
      ].filter(Boolean)
      const lex = checkSendable(args.path, roots)
      if (!lex.ok) return { ok: false, message: lex.reason }
      const real = verifyRealPath(lex.full, lex.matchedRoot)
      if (!real.ok) return { ok: false, message: real.reason }

      const fileName = String(args.name || '').trim() || basename(real.real)
      try {
        const fileInfo = await owner.qqapi.uploadMedia(chat, real.real, { fileType: 4, fileName })
        const res = await owner.qqapi.sendMediaMessage(chat, fileInfo, { passive: false, kind: 'file' })
        if (!res) return { ok: false, message: '文件发送失败（平台未返回回执）' }
        return { ok: true, message: `已发送文件：${fileName}` }
      } catch (err) {
        return { ok: false, message: `文件发送失败：${err?.message || err}` }
      }
    },
  }
}

export function createMemeTool(hub) {
  return {
    name: 'qq_meme',
    output: TOOL_OUTPUT,
    description:
      '从表情包库发送一张表情图片到当前 QQ 聊天。mood 可选 happy/angry/sad/shy/confused/daily，' +
      'keyword 可选文件名关键词筛选；都不填则随机挑选。',
    parameters: {
      type: 'object',
      properties: {
        mood: { type: 'string', enum: [...MEME_CATEGORIES], description: '情绪分类（可选）' },
        keyword: { type: 'string', description: '文件名关键词筛选（可选）' },
      },
    },
    execute: async (args = {}, execution) => {
      const { owner, chat } = resolveOwnerBySession(hub, execution)
      if (!owner || !chat) return { ok: false, message: '找不到当前会话对应的 QQ 聊天' }
      if (!owner.qqapi) return { ok: false, message: 'QQ 连接尚未就绪' }
      if (!owner.memeLibrary) return { ok: false, message: '当前实例未启用表情包库' }

      const hit = owner.memeLibrary.pick(args.mood || '', owner.randomFn || Math.random, args.keyword || '')
      if (!hit) return { ok: false, message: '表情包库中没有匹配的图' }

      try {
        const fileInfo = await owner.qqapi.uploadMedia(chat, hit, { fileType: 1 })
        const res = await owner.qqapi.sendMediaMessage(chat, fileInfo, { passive: false, kind: 'meme' })
        if (!res) return { ok: false, message: '表情发送失败（平台未返回回执）' }
        return { ok: true, message: `已发送表情包：${basename(hit)}` }
      } catch (err) {
        return { ok: false, message: `表情发送失败：${err?.message || err}` }
      }
    },
  }
}

export function installHubTools(ctx, hub) {
  if (!ctx || typeof ctx.inject !== 'function' || !hub) return () => {}

  let state = toolStateByHub.get(hub)
  if (!state) {
    state = { refCount: 0, disposers: null }
    toolStateByHub.set(hub, state)
  }
  state.refCount += 1

  if (!state.disposers) {
    const attach = (scopedCtx) => {
      if (state.disposers || state.refCount <= 0) return
      const tools = getService(scopedCtx, 'tools')
      if (!tools || typeof tools.register !== 'function') return
      const disposers = []
      for (const tool of [createSendFileTool(hub), createMemeTool(hub)]) {
        try {
          const d = tools.register(tool)
          if (typeof d === 'function') disposers.push(d)
        } catch (err) {
          const msg = String(err?.message || err)
          if (!/already registered/i.test(msg)) {
            console.warn(`[@gsskvn/dsh-qq] failed to register tool "${tool.name}": ${msg}`)
          }
        }
      }
      state.disposers = disposers
    }
    ctx.inject(['tools'], attach)
  }

  let released = false
  return () => {
    if (released) return
    released = true
    state.refCount = Math.max(0, state.refCount - 1)
    if (state.refCount === 0 && Array.isArray(state.disposers)) {
      for (const d of state.disposers) {
        try { d() } catch { /* ignore */ }
      }
      state.disposers = null
    }
  }
}
