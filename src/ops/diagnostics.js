/**
 * Pure read-only diagnostics engine for `@gsskvn/dsh-qq`.
 *
 * Security invariants:
 * - Zero destructive operations (never deletes files, sessions, or attachments).
 * - Zero active QQ messages sent (probe only validates token + gateway URL).
 * - Zero secrets, tokens, or raw stack traces returned.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  listMemoryArchives,
  MEMORY_FILE,
  PRIVATE_ONLY_MEMORY_FILE,
  readMemory,
  readPrivateOnlyMemory,
  readSharedMemory,
  SHARED_MEMORY_FILE,
} from '../features/memory.js'
import { listStickers } from '../features/stickers.js'
import { SESSIONS_FILE } from '../bridge/session-map.js'

function safeReadText(filePath, maxBytes = 512 * 1024) {
  try {
    if (!existsSync(filePath)) return ''
    const st = statSync(filePath)
    if (st.size > maxBytes) {
      const buf = readFileSync(filePath)
      return buf.subarray(buf.length - maxBytes).toString('utf8')
    }
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

export function summarizeLogsFromDir(dataCwd, now = Date.now(), { sayLogFile = '_回复记录.jsonl' } = {}) {
  const today = new Date(now).toISOString().slice(0, 10)
  let todayReplies = 0
  let lastSpokeAt = null
  const sayText = safeReadText(join(dataCwd, sayLogFile || '_回复记录.jsonl'))
  if (sayText) {
    for (const line of sayText.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        if (obj?.at) {
          lastSpokeAt = obj.at
          if (String(obj.at).startsWith(today)) todayReplies += 1
        }
      } catch {
        /* ignore malformed line */
      }
    }
  }

  let todaySendFails = 0
  const traceText = safeReadText(join(dataCwd, '_发送留痕.log'))
  if (traceText) {
    for (const line of traceText.split(/\r?\n/)) {
      if (line.includes(`[${today}`) && line.includes('SEND fail')) todaySendFails += 1
    }
  }

  let todayAclDenies = 0
  const aclText = safeReadText(join(dataCwd, '_访问控制.log'))
  if (aclText) {
    for (const line of aclText.split(/\r?\n/)) {
      if (line.startsWith(today) && line.includes('DENY')) todayAclDenies += 1
    }
  }

  return { todayReplies, lastSpokeAt, todaySendFails, todayAclDenies }
}

export function collectMemoryReport({
  cwd,
  dataCwd,
  memoryCfg = {},
  sessionScope = 'per-chat',
  privacyEnabled = false,
  adoptLiveSession = false,
}) {
  const isUnified = memoryCfg.mode === 'unified' || sessionScope === 'shared'
  const memoryEnabled = memoryCfg.enabled !== false
  const sharedEnabled = Boolean(memoryCfg.shared?.enabled)
  const items = []

  const addItem = (key, label, filePath, content, maxBytes) => {
    const bytes = Buffer.byteLength(content || '', 'utf8')
    items.push({
      key,
      label,
      fileName: filePath ? filePath.split(/[\\/]/).pop() : '',
      bytes,
      maxBytes: Number(maxBytes) || 0,
      ratio: maxBytes > 0 ? Math.min(1, Number((bytes / maxBytes).toFixed(3))) : 0,
      overBudget: maxBytes > 0 && bytes > maxBytes,
      content: content || '',
    })
  }

  if (memoryEnabled) {
    if (isUnified) {
      addItem('unified', '统一记忆 (AGENTS.md)', join(cwd, MEMORY_FILE), readMemory(cwd), memoryCfg.maxBytes || 8192)
    } else {
      const rootMem = readMemory(cwd)
      if (rootMem) {
        addItem('root', '根目录记忆 (AGENTS.md)', join(cwd, MEMORY_FILE), rootMem, memoryCfg.maxBytes || 3000)
      }
      try {
        if (existsSync(cwd)) {
          for (const name of readdirSync(cwd)) {
            if (!name.startsWith('qq~')) continue
            const full = join(cwd, name)
            if (!statSync(full).isDirectory()) continue
            const body = readMemory(full)
            if (!body) continue
            addItem(name, name, join(full, MEMORY_FILE), body, memoryCfg.maxBytes || 3000)
          }
        }
      } catch {
        /* ignore */
      }
    }

    const sharedBody = readSharedMemory(dataCwd)
    if (sharedEnabled || (memoryCfg.shared === undefined && sharedBody)) {
      addItem(
        'shared',
        '跨会话共享记忆 (_共享记忆.md)',
        join(dataCwd, SHARED_MEMORY_FILE),
        sharedBody,
        memoryCfg.shared?.maxBytes || 2600,
      )
    }
  }

  if (privacyEnabled || (memoryEnabled && isUnified && existsSync(join(dataCwd, PRIVATE_ONLY_MEMORY_FILE)))) {
    addItem(
      'private-only',
      '私聊专属记忆 (_私聊记忆.md)',
      join(dataCwd, PRIVATE_ONLY_MEMORY_FILE),
      readPrivateOnlyMemory(dataCwd),
      memoryCfg.privateOnlyMaxBytes || 2048,
    )
  }

  return {
    mode: !memoryEnabled ? (adoptLiveSession ? 'borrowed-session' : 'disabled') : (isUnified ? 'unified' : 'per-chat'),
    memoryEnabled,
    adoptLiveSession: Boolean(adoptLiveSession),
    privacyEnabled: Boolean(privacyEnabled),
    items,
    archives: memoryEnabled || privacyEnabled ? listMemoryArchives(dataCwd) : [],
  }
}

export function runHealthChecksForDir({
  instanceId = 'offline',
  mode = 'unknown',
  cwd,
  dataCwd,
  status = null,
  cfg = null,
}) {
  const checks = []
  const add = (id, title, level, detail) => checks.push({ id, title, level, detail })

  // 1. Session map JSON integrity
  const mapFile = join(dataCwd, SESSIONS_FILE)
  if (!existsSync(mapFile)) {
    add('sessions-map', '会话映射文件', 'warn', `尚未生成 ${SESSIONS_FILE}`)
  } else {
    try {
      const parsed = JSON.parse(readFileSync(mapFile, 'utf8'))
      const count = parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0
      add('sessions-map', '会话映射文件', 'ok', `正常（${count} 条记录）`)
    } catch (err) {
      add('sessions-map', '会话映射文件', 'error', `JSON 损坏：${err?.message || 'parse error'}`)
    }
  }

  // 2. Live connection status (when running in DSH)
  if (status) {
    if (['online', 'ready', 'connected'].includes(status.state)) {
      add('connection', 'WebSocket 连接', 'ok', `在线（队列 ${status.queueDepth ?? 0}）`)
    } else if (['connecting', 'reconnecting', 'idle'].includes(status.state)) {
      add('connection', 'WebSocket 连接', 'warn', `连接中（${status.state}）`)
    } else if (status.state === 'unconfigured') {
      add('connection', 'WebSocket 连接', 'warn', '未配置凭据（请在凭据页填写）')
    } else {
      add('connection', 'WebSocket 连接', 'error', `状态：${status.state}${status.lastError ? ` · ${status.lastError}` : ''}`)
    }
  }

  // 3. ACL fail-closed verification
  if (cfg?.access) {
    const allow = (cfg.access.allowFrom || []).length
    const groupAllow = (cfg.access.groupAllowFrom || []).length
    const owners = (cfg.access.ownerOpenids || []).length
    if (allow === 0 && groupAllow === 0) {
      add('acl', '访问控制（Fail-Closed）', 'warn', '私聊与群聊白名单均为空，将拒绝所有消息')
    } else {
      add('acl', '访问控制（Fail-Closed）', 'ok', `私聊白名单 ${allow} / 群白名单 ${groupAllow} / 管理员 ${owners}`)
    }
  }

  // 4. Borrowed session protection
  if (cfg?.session?.adoptLiveSession) {
    const rot = Number(cfg.session.contextRotateKb) || 0
    add(
      'adopt-live',
      '借用活会话保护',
      rot === 0 ? 'ok' : 'error',
      rot === 0 ? '已禁用自动轮换与 /new' : `异常：contextRotateKb=${rot}`,
    )
  }

  // 4b. Privacy mode state
  const privacyEnabled = Boolean(cfg?.privacy?.enabled)
  add(
    'privacy-mode',
    '隐私模式',
    'ok',
    privacyEnabled ? '已开启（区分私聊与群聊记忆）' : '已关闭（私聊与群聊共用记忆）',
  )

  // 5. Memory budget check
  const mem = collectMemoryReport({
    cwd,
    dataCwd,
    memoryCfg: cfg?.memory || {},
    sessionScope: cfg?.session?.scope || 'per-chat',
    privacyEnabled,
    adoptLiveSession: Boolean(cfg?.session?.adoptLiveSession),
  })
  if (!mem.memoryEnabled && !privacyEnabled) {
    add(
      'memory-budget',
      '记忆容量',
      'ok',
      mem.adoptLiveSession
        ? '未启用 QQ 记忆托管（借用活会话，无会话/记忆轮换）'
        : '未启用 QQ 记忆托管',
    )
  } else {
    const over = mem.items.filter((x) => x.overBudget)
    if (over.length > 0) {
      add('memory-budget', '记忆容量', 'warn', `超出上限：${over.map((x) => `${x.label} (${x.bytes}/${x.maxBytes}B)`).join('、')}`)
    } else {
      add('memory-budget', '记忆容量', 'ok', `共 ${mem.items.length} 份记忆文件，均在预算内`)
    }
  }

  // 6. Recent logs
  const logs = summarizeLogsFromDir(dataCwd, Date.now(), { sayLogFile: cfg?.ops?.logs?.sayLogFile })
  add(
    'recent-activity',
    '今日运行情况',
    logs.todaySendFails > 0 ? 'warn' : 'ok',
    `回复 ${logs.todayReplies} 条 · 发送失败 ${logs.todaySendFails} 次 · ACL 拦截 ${logs.todayAclDenies} 次`,
  )

  const hasError = checks.some((c) => c.level === 'error')
  const hasWarn = checks.some((c) => c.level === 'warn')
  return {
    instanceId,
    mode,
    overall: hasError ? 'error' : hasWarn ? 'warn' : 'ok',
    checks,
    logs,
  }
}

export function getInstanceDashboardStatus(inst) {
  const base = typeof inst?.getStatus === 'function' ? inst.getStatus() : { instanceId: inst?.id || 'unknown', mode: inst?.mode || 'unknown', state: 'unknown' }
  const dataCwd = inst?.cfg?.session?.dataCwd
  const logs = dataCwd
    ? summarizeLogsFromDir(dataCwd, Date.now(), { sayLogFile: inst?.cfg?.ops?.logs?.sayLogFile })
    : { todayReplies: 0, lastSpokeAt: null, todaySendFails: 0, todayAclDenies: 0 }
  const persona = typeof inst?.getPersonaState === 'function' ? inst.getPersonaState() : null
  return {
    ...base,
    title: inst?.cfg?.instance?.title || inst?.id || 'unknown',
    scope: inst?.cfg?.session?.scope || 'per-chat',
    memoryMode: inst?.cfg?.memory?.mode || 'per-chat',
    privacyMode: Boolean(inst?.cfg?.privacy?.enabled),
    hasCustomPersona: Boolean(persona?.enabled && persona?.text),
    hasOwner: Boolean(inst?.cfg?.access?.ownerOpenids?.length),
    voice: {
      enabled: Boolean(inst?.cfg?.voice?.enabled),
      maxChars: Number(inst?.cfg?.voice?.maxChars) || 160,
      chain: Array.isArray(inst?.cfg?.voice?.chain) && inst.cfg.voice.chain.length
        ? [...inst.cfg.voice.chain]
        : ['minimax', 'xiaomi', 'local', 'edge'],
    },
    allowedSendDirsCount: Array.isArray(inst?.cfg?.session?.allowedSendDirs)
      ? inst.cfg.session.allowedSendDirs.length
      : 0,
    credentialRefs: inst?.cfg?.account?.credentialRefs || null,
    ...logs,
  }
}

export function getInstanceHealth(inst) {
  return {
    title: inst?.cfg?.instance?.title || inst?.id || 'unknown',
    ...runHealthChecksForDir({
      instanceId: inst.id,
      mode: inst.mode,
      cwd: inst.cfg.session.cwd,
      dataCwd: inst.cfg.session.dataCwd,
      status: inst.getStatus?.(),
      cfg: inst.cfg,
    }),
  }
}

export function getInstanceMemories(inst) {
  return {
    instanceId: inst.id,
    title: inst?.cfg?.instance?.title || inst?.id || 'unknown',
    ...collectMemoryReport({
      cwd: inst.cfg.session.cwd,
      dataCwd: inst.cfg.session.dataCwd,
      memoryCfg: inst.cfg.memory,
      sessionScope: inst.cfg.session.scope,
      privacyEnabled: Boolean(inst.cfg?.privacy?.enabled),
      adoptLiveSession: Boolean(inst.cfg?.session?.adoptLiveSession),
    }),
  }
}

export function getInstanceStickers(inst) {
  const cwd = inst.cfg.session.cwd
  const buckets = []
  const tryPush = (label, dir) => {
    const items = listStickers(dir)
    if (items.length > 0) buckets.push({ bucket: label, count: items.length, items })
  }
  tryPush('root', cwd)
  try {
    if (existsSync(cwd)) {
      for (const name of readdirSync(cwd)) {
        if (!name.startsWith('qq~')) continue
        const full = join(cwd, name)
        if (statSync(full).isDirectory()) tryPush(name, full)
      }
    }
  } catch {
    /* ignore */
  }
  return { instanceId: inst.id, title: inst?.cfg?.instance?.title || inst?.id || 'unknown', buckets }
}

export function getInstanceIdentities(inst) {
  const allowFrom = new Set(inst.cfg?.access?.allowFrom || [])
  const groupAllowFrom = new Set(inst.cfg?.access?.groupAllowFrom || [])
  const owners = new Set(inst.cfg?.access?.ownerOpenids || [])
  const seen = inst.knownIdentities instanceof Map ? [...inst.knownIdentities.values()] : []
  const byId = new Map()
  for (const s of seen) byId.set(s.openid, { ...s })
  for (const id of [...allowFrom, ...owners]) {
    if (!byId.has(id)) byId.set(id, { openid: id, nick: '', kind: 'user', lastSeen: null })
  }
  const rows = [...byId.values()].map((r) => ({
    ...r,
    isOwner: owners.has(r.openid),
    inAllowFrom: allowFrom.has(r.openid),
  }))
  return {
    instanceId: inst.id,
    title: inst?.cfg?.instance?.title || inst?.id || 'unknown',
    rows,
    ownerOpenids: [...owners],
    allowFrom: [...allowFrom],
    groupAllowFrom: [...groupAllowFrom],
    chatNames: typeof inst._readChatNamesMap === 'function' ? (inst._readChatNamesMap() || {}) : {},
  }
}

/**
 * Strictly read-only probe: validates token + gateway endpoint without sending any message.
 */
export async function runReadOnlyProbe(inst) {
  if (!inst?.qqapi) {
    return { ok: false, instanceId: inst?.id || 'unknown', message: 'QQApi 未启动（请先配置凭据）' }
  }
  const started = Date.now()
  try {
    await inst.qqapi.getAccessToken()
    const gateway = await inst.qqapi.getGateway()
    return {
      ok: true,
      instanceId: inst.id,
      latencyMs: Date.now() - started,
      gatewayHost: (() => {
        try {
          return new URL(gateway).host
        } catch {
          return 'ok'
        }
      })(),
    }
  } catch (err) {
    return {
      ok: false,
      instanceId: inst.id,
      latencyMs: Date.now() - started,
      message: String(err?.message || 'probe failed').slice(0, 160),
    }
  }
}
