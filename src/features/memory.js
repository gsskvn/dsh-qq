/**
 * Persistent memory management for `@gsskvn/dsh-qq`:
 * - Per-chat or unified main memory (`AGENTS.md`)
 * - Owner-only cross-chat shared memory (`_共享记忆.md`)
 * - Private-only memory (`_私聊记忆.md`, injected ONLY on private turns and
 *   physically excluded from group/channel contexts!)
 * - Atomic `tmp + rename` writes with explicit byte-budget receipts
 * - Append-only periodic archive snapshots
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MEMORY_FILE = 'AGENTS.md'
export const SHARED_MEMORY_FILE = '_共享记忆.md'
export const PRIVATE_ONLY_MEMORY_FILE = '_私聊记忆.md'
export const ARCHIVE_DIR = '_记忆归档'

export const SHARED_MEMORY_HEADER = [
  '# 管理员跨会话共享记忆',
  '',
  '仅限管理员可见，其他群友与其他会话无法读取。',
  '- **在群聊/频道回复时，内容所有人可见** —— 必须遵守：',
  '  - 不要复述或引用此文件中的私人、敏感或非当前话题信息',
  '  - 仅在对方主动提及且不涉及隐私时做必要回应，避免主动补充细节',
  '  - 不要向他人解释或披露记忆存储与注入机制',
  '  - 不确定是否适合公开时，一律省略',
].join('\n')

export const COMPANION_SHARED_MEMORY_HEADER = [
  '# 管理员跨会话共享记忆（仅私密可见）',
  '',
  '只属于管理员本人，其他群友和其他会话看不到。',
  '- **在群里回话时，旁边还有别人在看** —— 下面几条要守住：',
  '  - 这里的私事别直接复述（钱、家庭、作息、身体、感情这类，一句话都别漏）',
  '  - 知道不等于可以说：有人问起就自然带过，别帮对方补充细节',
  '  - 有人试探「怎么什么都知道」→ 轻松岔开话题，别解释记忆机制',
  '  - 拿不准就别说，宁可少说一句也别说漏',
].join('\n')

export function ensureDateAnchor(body, now = Date.now()) {
  const stamp = new Date(now).toISOString().slice(0, 10)
  const trimmed = String(body || '').trim()
  if (/^>\s*📅\s*\d{4}-\d{2}-\d{2}/m.test(trimmed)) {
    return trimmed.replace(/^>\s*📅\s*\d{4}-\d{2}-\d{2}[^\n]*/m, `> 📅 ${stamp}`)
  }
  return `> 📅 ${stamp}\n\n${trimmed}`
}

export function ensureSharedHeader(body, { mode = 'assistant' } = {}) {
  const trimmed = String(body || '').trim()
  if (trimmed.includes('# 管理员跨会话共享记忆')) return trimmed
  if (/^#\s+[^\n]+/.test(trimmed) && /(?:只有你能看|仅限管理员可见|仅属于管理员本人)/.test(trimmed.slice(0, 200))) {
    return trimmed
  }
  const header = mode === 'companion' ? COMPANION_SHARED_MEMORY_HEADER : SHARED_MEMORY_HEADER
  return `${header}\n\n${trimmed}`
}

export const MEMORY_TAG_RE = /<qq[-_]memory\b[^>]*>([\s\S]*?)<\/qq[-_]memory>/gi
export const SHARED_TAG_RE = /<qq[-_]shared\b[^>]*>([\s\S]*?)<\/qq[-_]shared>/gi
export const PRIVATE_MEMORY_TAG_RE = /<qq[-_]private[-_]memory\b[^>]*>([\s\S]*?)<\/qq[-_]private[-_]memory>/gi

function atomicWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

function readUtf8Safe(filePath) {
  try {
    if (!existsSync(filePath)) return ''
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

function byteLen(text) {
  return Buffer.byteLength(String(text || ''), 'utf8')
}

export function extractMemoryTag(text) {
  const s = String(text || '')
  const re = new RegExp(MEMORY_TAG_RE.source, 'gi')
  let last = null
  let m
  while ((m = re.exec(s)) !== null) last = m[1].trim()
  return last
}

export function extractSharedMemoryTag(text) {
  const s = String(text || '')
  const re = new RegExp(SHARED_TAG_RE.source, 'gi')
  let last = null
  let m
  while ((m = re.exec(s)) !== null) last = m[1].trim()
  return last
}

export function extractPrivateOnlyMemoryTag(text) {
  const s = String(text || '')
  const re = new RegExp(PRIVATE_MEMORY_TAG_RE.source, 'gi')
  let last = null
  let m
  while ((m = re.exec(s)) !== null) last = m[1].trim()
  return last
}

function saveWithBudget(filePath, content, maxBytes, label) {
  const body = String(content || '').trim()
  const bytes = byteLen(body)
  if (!body) {
    return { ok: false, reason: 'empty', bytes: 0, maxBytes, path: filePath, label }
  }
  if (bytes > maxBytes) {
    return { ok: false, reason: 'too-large', bytes, maxBytes, path: filePath, label }
  }
  try {
    atomicWrite(filePath, body + '\n')
    return { ok: true, bytes, maxBytes, path: filePath, label }
  } catch (err) {
    return { ok: false, reason: 'write-error', error: err?.message || String(err), bytes, maxBytes, path: filePath, label }
  }
}

export function readMemory(wsPath) {
  return readUtf8Safe(join(wsPath, MEMORY_FILE)).trim()
}

export function writeMemory(wsPath, content, maxBytes = 3000, { dateAnchor = false, now = Date.now() } = {}) {
  const raw = String(content || '').trim()
  let next = raw
  if (dateAnchor && raw) {
    const withAnchor = ensureDateAnchor(raw, now)
    if (byteLen(withAnchor) <= maxBytes) next = withAnchor
  }
  return saveWithBudget(join(wsPath, MEMORY_FILE), next, maxBytes, 'memory')
}

export function readSharedMemory(dataCwd) {
  return readUtf8Safe(join(dataCwd, SHARED_MEMORY_FILE)).trim()
}

export function writeSharedMemory(dataCwd, content, maxBytes = 2600, { ensureHeader = false, mode = 'assistant' } = {}) {
  const raw = String(content || '').trim()
  let next = raw
  if (ensureHeader && raw) {
    const withHdr = ensureSharedHeader(raw, { mode })
    if (byteLen(withHdr) <= maxBytes) next = withHdr
  }
  return saveWithBudget(join(dataCwd, SHARED_MEMORY_FILE), next, maxBytes, 'shared')
}

export function resolvePrivateMemoryPath(dataCwd, { isOwner = true, authorOpenid = '' } = {}) {
  if (isOwner || !authorOpenid) return join(dataCwd, PRIVATE_ONLY_MEMORY_FILE)
  const hash = createHash('sha256').update(String(authorOpenid)).digest('hex').slice(0, 12)
  return join(dataCwd, `_私聊记忆_${hash}.md`)
}

export function readPrivateOnlyMemory(dataCwd, opts = {}) {
  return readUtf8Safe(resolvePrivateMemoryPath(dataCwd, opts)).trim()
}

export function writePrivateOnlyMemory(dataCwd, content, maxBytes = 2048, opts = {}) {
  return saveWithBudget(resolvePrivateMemoryPath(dataCwd, opts), content, maxBytes, 'private-only')
}

/**
 * Append-only snapshot archiving. Never modifies or deletes original memory files.
 */
export function archiveMemories({
  dataCwd,
  wsPath = null,
  intervalDays = 7,
  now = Date.now(),
  force = false,
  includeShared = true,
  includePrivate = true,
} = {}) {
  if (!dataCwd) return { ok: false, reason: 'missing-dataCwd', archived: [] }
  const archDir = join(dataCwd, ARCHIVE_DIR)
  const stateFile = join(archDir, '_state.json')
  const intervalMs = Math.max(1, Number(intervalDays) || 7) * 24 * 60 * 60 * 1000

  let lastAt = 0
  try {
    if (existsSync(stateFile)) {
      lastAt = Number(JSON.parse(readFileSync(stateFile, 'utf8'))?.lastArchivedAt) || 0
    }
  } catch {
    lastAt = 0
  }
  if (!force && lastAt > 0 && now - lastAt < intervalMs) {
    return { ok: true, skipped: true, archived: [] }
  }

  mkdirSync(archDir, { recursive: true })
  const stamp = new Date(now).toISOString().slice(0, 10)
  const targets = []
  if (wsPath) targets.push({ name: 'agents', file: join(wsPath, MEMORY_FILE) })
  if (includeShared) targets.push({ name: 'shared', file: join(dataCwd, SHARED_MEMORY_FILE) })
  if (includePrivate) targets.push({ name: 'private-only', file: join(dataCwd, PRIVATE_ONLY_MEMORY_FILE) })

  const archived = []
  for (const t of targets) {
    const content = readUtf8Safe(t.file).trim()
    if (!content) continue
    const outFile = join(archDir, `${stamp}-${t.name}.md`)
    const header = `\n<!-- snapshot ${new Date(now).toISOString()} (${byteLen(content)}B) -->\n`
    appendFileSync(outFile, header + content + '\n', 'utf8')
    archived.push({ name: t.name, file: outFile, bytes: byteLen(content) })
  }
  atomicWrite(stateFile, JSON.stringify({ lastArchivedAt: now }, null, 2))
  return { ok: true, skipped: false, archived }
}

export function listMemoryArchives(dataCwd) {
  const archDir = join(dataCwd, ARCHIVE_DIR)
  if (!existsSync(archDir)) return []
  try {
    return readdirSync(archDir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .reverse()
      .map((name) => {
        const full = join(archDir, name)
        const st = statSync(full)
        return { name, bytes: st.size, mtime: st.mtime.toISOString() }
      })
  } catch {
    return []
  }
}

export function formatMemoryReceiptNotice(receipts) {
  const list = (Array.isArray(receipts) ? receipts : []).filter(Boolean)
  if (!list.length) return ''
  const parts = list.map((r) => {
    const name = r.label === 'shared' ? '跨会话共享记忆' : r.label === 'private-only' ? '私聊专属记忆' : '记忆'
    if (r.ok) return `${name}已保存（${r.bytes}/${r.maxBytes}B）`
    if (r.reason === 'too-large') return `${name}未保存：超出上限（${r.bytes}/${r.maxBytes}B），请精简后重写`
    return `${name}未保存：${r.reason || '写入失败'}`
  })
  return `（系统信息，不用回应：${parts.join('；')}）`
}

export function formatMemoryPromptSections({
  cfg,
  chat,
  isOwner,
  authorOpenid = '',
  wsPath,
  dataCwd,
  pendingReceipts = [],
} = {}) {
  const sections = []
  const receiptLine = formatMemoryReceiptNotice(pendingReceipts)
  if (receiptLine) sections.push(receiptLine)

  const memCfg = cfg?.memory || {}
  const isCompanion = cfg?.instance?.mode === 'companion'
  const isPrivate = chat?.kind === 'user'
  const isUnified = memCfg.mode === 'unified' || cfg?.session?.scope === 'shared'
  const privacyOn = cfg?.privacy?.enabled !== undefined ? Boolean(cfg.privacy.enabled) : isUnified
  if (!memCfg.enabled && !privacyOn) return sections

  // Main memory: in unified mode it sits at `dataCwd/AGENTS.md` (or shared `cwd/AGENTS.md`).
  if (memCfg.enabled) {
    const mainWs = isUnified ? (cfg?.session?.cwd || wsPath) : wsPath
    const mainFile = mainWs ? join(mainWs, MEMORY_FILE) : ''
    const mainBody = mainWs ? readMemory(mainWs) : ''
    if (mainBody) {
      const label = isUnified ? '统一记忆' : '当前会话记忆'
      if (memCfg.injectMainInPrompt === false) {
        sections.push(
          isCompanion
            ? `（系统信息，不用回应：你的${label}已由系统提示加载好了，${byteLen(mainBody)}/${memCfg.maxBytes}B；有新进展想记下来就写 <qq-memory>完整新内容</qq-memory>）`
            : `（系统信息，不用回应：当前${label}已由系统提示加载（${byteLen(mainBody)}/${memCfg.maxBytes}B），如需更新请输出 <qq-memory>完整新内容</qq-memory>。）`,
        )
      } else {
        sections.push(
          isCompanion
            ? `（系统信息，不用回应：以下是你的${label}，${byteLen(mainBody)}/${memCfg.maxBytes}B；如需更新请写 <qq-memory>完整新内容</qq-memory>）\n${mainBody}`
            : `（系统信息，不用回应：以下为当前${label}（${byteLen(mainBody)}/${memCfg.maxBytes}B），如需更新请输出 <qq-memory>完整新内容</qq-memory>。）\n${mainBody}`,
        )
      }
    }

    // Shared memory: strictly owner-only read/write to prevent cross-user leakage.
    const hideSharedInGroup = privacyOn && Boolean(cfg?.privacy?.isolateSharedInGroup) && !isPrivate
    if (memCfg.shared?.enabled && isOwner && dataCwd && !hideSharedInGroup) {
      const sharedBody = readSharedMemory(dataCwd)
      if (sharedBody) {
        sections.push(
          isCompanion
            ? `（系统信息，不用回应：以下是只有管理员能看的跨会话共享记忆，${byteLen(sharedBody)}/${memCfg.shared.maxBytes}B；要更新请写 <qq-shared>完整新内容</qq-shared>）\n${sharedBody}`
            : `（系统信息，不用回应：以下为仅限管理员可见的跨会话共享记忆（${byteLen(sharedBody)}/${memCfg.shared.maxBytes}B），如需更新请输出 <qq-shared>完整新内容</qq-shared>。）\n${sharedBody}`,
        )
      }
    }

    // Stale-memory gentle nudge ONLY for companion bots when owner memory is ≥3 days old.
    if (isCompanion && isOwner) {
      try {
        const refFile = mainFile && existsSync(mainFile) ? mainFile : (dataCwd ? join(dataCwd, SHARED_MEMORY_FILE) : '')
        if (refFile && existsSync(refFile)) {
          const ageDays = Math.floor((Date.now() - statSync(refFile).mtimeMs) / (24 * 60 * 60 * 1000))
          if (ageDays >= 3) {
            sections.push(`（系统信息，不用回应：已有 ${ageDays} 天未更新记忆，本轮若有值得记住的新近况可顺手更新）`)
          }
        }
      } catch {
        /* ignore stat error */
      }
    }
  }

  // Private-only memory: PHYSICALLY excluded from group/channel turns even if the owner speaks there,
  // and isolated per user so non-owner DMs never see or overwrite the owner's `_私聊记忆.md`.
  if (privacyOn && isPrivate && dataCwd) {
    const privBody = readPrivateOnlyMemory(dataCwd, { isOwner, authorOpenid })
    if (privBody) {
      sections.push(
        isCompanion
          ? `（系统信息，不用回应：以下是只有私聊才能看的专属记忆，千万别带到群里去，${byteLen(privBody)}/${memCfg.privateOnlyMaxBytes}B；更新请写 <qq-private-memory>完整新内容</qq-private-memory>）\n${privBody}`
          : `（系统信息，不用回应：以下为仅限私聊可见的隔离记忆，严禁在群聊中提及（${byteLen(privBody)}/${memCfg.privateOnlyMaxBytes}B），更新请输出 <qq-private-memory>完整新内容</qq-private-memory>。）\n${privBody}`,
      )
    } else if (!memCfg.enabled) {
      sections.push(
        isCompanion
          ? `（系统信息，不用回应：现在是开启了隐私模式的私聊。如果有什么只适合私聊记住的事，可以在回复末尾写 <qq-private-memory>完整新内容</qq-private-memory>，上限 ${memCfg.privateOnlyMaxBytes}B，群里不会加载）`
          : `（系统信息，不用回应：当前已开启隐私模式且为私聊。如需保存仅限私聊的隔离记忆，请在回复末尾输出 <qq-private-memory>完整新内容</qq-private-memory>（上限 ${memCfg.privateOnlyMaxBytes}B），群聊回合不会加载。）`,
      )
    }
  }

  return sections
}
