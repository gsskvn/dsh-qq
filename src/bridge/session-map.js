/**
 * Session lifecycle, chatKey ↔ safe sessionId decoupling, adoptLiveSession
 * guardrails, dual-layer toolAllow restriction, per-chat serial queue with
 * maxQueue & processingTimeoutMs, and idle eviction for non-borrowed agents.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getService } from '../core/ctx.js'
import { cleanOldSessions } from './session-cleanup.js'

export const SESSIONS_FILE = '.qq-sessions.json'
export const SHARED_SESSION_KEY = '__shared__'
export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]+$/
export const TOOL_FILTER_MARKER = 'dsh_qq_tool_filter'

export function roundStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return ` · ${mm}-${dd} ${hh}:${mi}`
}

export function formatReadableTitle({
  instanceTitle = '',
  chatLabel = '',
  chatKey = '',
  shared = false,
  titleSuffix = '',
} = {}) {
  let label = String(chatLabel || '').trim()
  if (!label) {
    const parsed = parseChatKey(chatKey)
    if (parsed) {
      const prefix = parsed.kind === 'group' ? '群' : parsed.kind === 'channel' ? '频道' : '私聊'
      label = `${prefix} ${String(parsed.id || '').slice(0, 6)}`
    } else {
      label = 'QQ会话'
    }
  }
  const rawSuffix = String(titleSuffix || '').trim()
  const stampMatch = /^·?\s*(\d{2}-\d{2}\s+\d{2}:\d{2})$/.exec(rawSuffix)
  const stampPart = stampMatch ? `（${stampMatch[1]}）` : (rawSuffix ? `（${rawSuffix.replace(/^·\s*/, '')}）` : '')
  if (shared) {
    const tag = String(instanceTitle || '').trim() || 'QQ统一'
    return `[${tag}] ${label}${stampPart}`
  }
  return `${label}${stampPart}`
}

/**
 * Injective workspace directory encoding that stays byte-identical to legacy
 * `qq~user~<OPENID>` / `qq~group~<GID>` paths while preventing collisions.
 */
export function safeWorkspaceSegment(chatKey) {
  return String(chatKey)
    .replace(/:/g, '~')
    .replace(/[^a-zA-Z0-9.~-]/g, (ch) =>
      `%${ch.codePointAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    )
}

/**
 * Safe DSH sessionId guaranteed to match `[A-Za-z0-9_-]+` and scoped per instance.
 */
export function makeSafeSessionId(instanceId, chatKey, generation = 0) {
  const inst = String(instanceId || 'default').toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const gen = Math.max(0, Math.floor(Number(generation) || 0))
  if (chatKey === SHARED_SESSION_KEY) {
    return `qq-${inst}-shared-g${gen}`
  }
  const hash12 = createHash('sha256')
    .update(`${inst}\0${chatKey}`)
    .digest('hex')
    .slice(0, 12)
  return `qq-${inst}-${hash12}-g${gen}`
}

function normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/**
 * Must check BOTH `workspaceIsolation === true` AND `wsPath !== cwd` so shared
 * workspaces (like mirror/assistant instances) are never renamed as a chat.
 */
export function isPerChatWorkspace(cfg, wsPath) {
  const cwd = cfg?.session?.cwd
  if (!cwd || !wsPath) return false
  if (cfg?.session?.workspaceIsolation !== true) return false
  return normPath(wsPath) !== normPath(cwd)
}

export function isQqOwnedSessionId(id) {
  return typeof id === 'string' && (id.startsWith('qq:') || id.startsWith('qq-'))
}

export function parseChatKey(chatKey) {
  const m = /^qq:(user|group|channel):(.+)$/.exec(String(chatKey || ''))
  if (!m) return null
  const kind = m[1]
  if (kind === 'channel') {
    const idx = m[2].indexOf(':')
    if (idx <= 0) return null
    return { kind, guildId: m[2].slice(0, idx), id: m[2].slice(idx + 1) }
  }
  return { kind, id: m[2] }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const k of Object.keys(value)) deepFreeze(value[k])
  return value
}

let cachedDshLlm = undefined
let cachedDshSession = undefined

async function getCreateUserMessage() {
  if (cachedDshLlm === undefined) {
    try {
      cachedDshLlm = await import('@deepseek-ai/dsh-llm')
    } catch {
      cachedDshLlm = null
    }
  }
  if (typeof cachedDshLlm?.createUserMessage === 'function') {
    return cachedDshLlm.createUserMessage
  }
  return ({ content, source }) =>
    deepFreeze(structuredClone({ role: 'user', id: randomUUID(), content, source }))
}

async function wrapSessionId(rawId) {
  if (cachedDshSession === undefined) {
    try {
      cachedDshSession = await import('@deepseek-ai/dsh-session')
    } catch {
      cachedDshSession = null
    }
  }
  return typeof cachedDshSession?.SessionId === 'function'
    ? cachedDshSession.SessionId(rawId)
    : rawId
}

export function filterToolsByAllow(tools, allow) {
  const arr = Array.isArray(tools) ? tools : []
  const names = (Array.isArray(allow) ? allow : []).filter((n) => typeof n === 'string' && n.trim())
  if (!names.length) return arr
  const keep = new Set(names)
  return arr.filter((t) => t && typeof t.name === 'string' && keep.has(t.name))
}

/**
 * Dual-layer toolAllow:
 *  Layer 1: `tools.restrict({ allow })` hides global tools.
 *  Layer 2: `system-prompt/assemble` waterfall filters scoped registrations (e.g. Agent Teams).
 */
export function applyToolAllow(agentCtx, allow, log) {
  const names = (Array.isArray(allow) ? allow : []).filter((n) => typeof n === 'string' && n.trim())
  if (!names.length) {
    log?.debug?.('toolAllow empty — no tool restriction applied')
    return false
  }
  try {
    const toolsSvc = getService(agentCtx, 'tools')
    if (!toolsSvc || typeof toolsSvc.restrict !== 'function') {
      log?.warn?.('tools.restrict unavailable on agentCtx — skipping Layer 1 restriction')
      return false
    }
    toolsSvc.restrict({ allow: names })
    log?.info?.(`toolAllow Layer 1 active (${names.length}: ${names.join(' ')})`)

    const sp = getService(agentCtx, 'systemPrompt')
    if (sp && typeof sp.variable === 'function' && typeof agentCtx?.on === 'function') {
      sp.variable(TOOL_FILTER_MARKER, () => '1')
      agentCtx.on('system-prompt/assemble', async (assembly, context, next) => {
        const out = await next()
        if (!out || !Array.isArray(out.tools)) return out
        const marked = out.variables?.[TOOL_FILTER_MARKER] === '1'
        const scoped = isQqOwnedSessionId(String(context?.scope?.id || ''))
        if (!marked && !scoped) return out
        const kept = filterToolsByAllow(out.tools, names)
        return kept.length === out.tools.length ? out : { ...out, tools: kept }
      })
      log?.info?.('toolAllow Layer 2 (system-prompt/assemble) active')
    }
    return true
  } catch (err) {
    log?.warn?.(`toolAllow failed (non-fatal): ${err?.message || err}`)
    return false
  }
}

export class SessionMap {
  constructor({
    ctx,
    config,
    logger,
    storageProvider = null,
    getStorageProvider = null,
    onBeforeDeliver = null,
    onDeliverRollback = null,
    onSessionReset = null,
    hasOpenTurns = null,
    getOpenTurnCount = null,
  }) {
    this.ctx = ctx
    this.cfg = config
    this.log = logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    this._staticStorageProvider = storageProvider
    this._getStorageProvider = typeof getStorageProvider === 'function' ? getStorageProvider : null
    this.onBeforeDeliver = typeof onBeforeDeliver === 'function' ? onBeforeDeliver : null
    this.onDeliverRollback = typeof onDeliverRollback === 'function' ? onDeliverRollback : null
    this.onSessionReset = typeof onSessionReset === 'function' ? onSessionReset : null
    this.hasOpenTurns = typeof hasOpenTurns === 'function' ? hasOpenTurns : null
    this.getOpenTurnCount = typeof getOpenTurnCount === 'function' ? getOpenTurnCount : null

    this.adoptLive = Boolean(config?.session?.adoptLiveSession)
    this.isShared = config?.session?.scope === 'shared'
    this.instanceId = config?.instance?.id || 'default'

    this.entries = new Map() // entryKey -> { sessionId, generation, chat, handle, createdAt, titleSuffix, extra }
    this.sessionToChatKey = new Map() // sessionId -> Set<chatKey|entryKey>
    this.chatByKey = new Map() // real chatKey -> chat object (for shared-session reverse lookup)
    this.setupDone = new Set() // sessionIds initialized by this process
    this._archivedIds = new Set() // sessionIds archived by this process
    this.lastChatKey = null
    this.mapFile = null

    this.inflight = new Map() // chatKey -> Promise
    this.queueDepth = new Map() // chatKey -> number
    this.activeTurns = new Map() // chatKey -> number
    this.lastActivity = new Map() // chatKey -> epoch ms
    this.lastUserText = new Map() // chatKey -> raw user text (owner-protected in groups)
    this._idleTimer = null
  }

  init(dataCwd) {
    this.mapFile = join(dataCwd, SESSIONS_FILE)
    this.restore()
    this._cleanupDiskSessions()
    this.startIdleEvictor()
  }

  _cleanupDiskSessions() {
    if (this.adoptLive) return
    const keep = Number(this.cfg?.session?.sessionKeep)
    if (!Number.isFinite(keep) || keep <= 0) return
    try {
      const activeIds = new Set([...this.entries.values()].map((e) => e.sessionId).filter(Boolean))
      const res = cleanOldSessions({
        instanceId: this.instanceId,
        keep,
        activeSessionIds: activeIds,
      })
      if (res.deleted > 0) {
        this.log.info(`cleaned ${res.deleted} old QQ session file(s) (kept=${res.kept}, freed=${res.bytes}B)`)
      }
    } catch (err) {
      this.log.warn(`old session cleanup failed (non-fatal): ${err?.message || err}`)
    }
  }

  stop() {
    this._idleTimer?.()
    this._idleTimer = null
  }

  _indexSession(chatKey, sessionId) {
    if (!sessionId) return
    const set = this.sessionToChatKey.get(sessionId) || new Set()
    set.add(chatKey)
    this.sessionToChatKey.set(sessionId, set)
  }

  _unindexSession(chatKey, sessionId) {
    if (!sessionId) return
    const set = this.sessionToChatKey.get(sessionId)
    if (!set) return
    set.delete(chatKey)
    if (set.size === 0) this.sessionToChatKey.delete(sessionId)
  }

  get storageProvider() {
    return this._getStorageProvider?.() || this._staticStorageProvider || null
  }

  entryKeyFor(chatKey) {
    return this.isShared ? SHARED_SESSION_KEY : chatKey
  }

  _getEntry(chatKey) {
    if (this.isShared) {
      return this.entries.get(SHARED_SESSION_KEY) ?? this.entries.get(chatKey) ?? null
    }
    return this.entries.get(chatKey) ?? null
  }

  workspacePath(chatKey) {
    const custom = this.storageProvider?.resolveWorkspace?.(chatKey, this.cfg)
    if (typeof custom === 'string' && custom.trim()) return custom
    if (this.isShared || !this.cfg.session.workspaceIsolation) return this.cfg.session.cwd
    return join(this.cfg.session.cwd, safeWorkspaceSegment(chatKey))
  }

  restore() {
    let rawData = null
    if (typeof this.storageProvider?.loadSessions === 'function') {
      try {
        const provided = this.storageProvider.loadSessions(this.mapFile, this.cfg)
        if (provided && typeof provided === 'object') rawData = provided
      } catch (err) {
        this.log.warn(`storageProvider.loadSessions failed, falling back to default: ${err?.message || err}`)
      }
    }

    if (rawData === null) {
      if (!this.mapFile || !existsSync(this.mapFile)) return
      try {
        rawData = JSON.parse(readFileSync(this.mapFile, 'utf8'))
      } catch (err) {
        // NEVER silently clear a corrupted mapping file — preserve it for forensic recovery.
        const bad = `${this.mapFile}.bad-${Date.now()}`
        try {
          renameSync(this.mapFile, bad)
          this.log.error(`corrupted session map moved to ${bad}:`, err?.message)
        } catch (err2) {
          this.log.error(`corrupted session map (backup failed):`, err?.message, err2?.message)
        }
        this.entries.clear()
        this.sessionToChatKey.clear()
        return
      }
    }

    this.entries.clear()
    this.sessionToChatKey.clear()
    for (const [chatKey, rec] of Object.entries(rawData || {})) {
      const isSharedKey = chatKey === SHARED_SESSION_KEY
      const chat = isSharedKey ? { kind: 'shared', id: 'shared' } : parseChatKey(chatKey)
      if (!chat || !rec || typeof rec !== 'object') continue
      const { sessionId, generation, createdAt, titleSuffix, ...extra } = rec
      const entry = {
        sessionId: sessionId ?? null,
        generation: Number.isFinite(Number(generation)) ? Number(generation) : 0,
        chat,
        handle: null,
        createdAt: Number.isFinite(Number(createdAt)) ? Number(createdAt) : Date.now(),
        titleSuffix: typeof titleSuffix === 'string' ? titleSuffix : '',
        extra,
      }
      this.entries.set(chatKey, entry)
      if (!isSharedKey) this.chatByKey.set(chatKey, chat)
      if (entry.sessionId) this._indexSession(chatKey, entry.sessionId)
    }
    this.log.info(`restored ${this.entries.size} session mapping(s)`)
  }

  /**
   * Single-point atomic write (`tmp + rename`). Extension providers may only
   * decorate serialized records; they never write concurrently to the file.
   */
  save() {
    if (!this.mapFile) return false
    try {
      mkdirSync(join(this.mapFile, '..'), { recursive: true })
      const out = {}
      for (const [chatKey, e] of this.entries) {
        let rec = {
          ...(e.extra || {}),
          sessionId: e.sessionId,
          generation: e.generation,
          createdAt: e.createdAt,
          titleSuffix: e.titleSuffix || '',
        }
        if (typeof this.storageProvider?.serializeSessionRecord === 'function') {
          try {
            const decorated = this.storageProvider.serializeSessionRecord(chatKey, rec, this.cfg)
            if (decorated && typeof decorated === 'object') rec = decorated
          } catch (err) {
            this.log.warn(`serializeSessionRecord failed (using default): ${err?.message || err}`)
          }
        }
        out[chatKey] = rec
      }
      const tmp = `${this.mapFile}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
      renameSync(tmp, this.mapFile)
      return true
    } catch (err) {
      this.log.error('failed to save session map:', err?.message)
      return false
    }
  }

  chatForSession(sessionId) {
    if (!sessionId) return null
    if (this.lastChatKey) {
      const lastEntry = this._getEntry(this.lastChatKey)
      if (lastEntry && lastEntry.sessionId === sessionId) {
        const c = this.chatByKey.get(this.lastChatKey) || (lastEntry.chat?.kind !== 'shared' ? lastEntry.chat : null)
        if (c) return { ...c, chatKey: this.lastChatKey }
      }
    }
    const keys = this.sessionToChatKey.get(sessionId)
    if (!keys || keys.size === 0) return null
    for (const k of keys) {
      if (k !== SHARED_SESSION_KEY) {
        const e = this.entries.get(k)
        if (e) return { ...e.chat, chatKey: k }
      }
    }
    if (this.lastChatKey) {
      const c = this.chatByKey.get(this.lastChatKey)
      if (c) return { ...c, chatKey: this.lastChatKey }
    }
    const firstKey = keys.values().next().value
    const e = this.entries.get(firstKey)
    return e ? { ...e.chat, chatKey: firstKey } : null
  }

  chatForChatKey(chatKey) {
    const known = this.chatByKey.get(chatKey)
    if (known) return { ...known, chatKey }
    const e = this.entries.get(chatKey)
    if (e && e.chat?.kind !== 'shared') return { ...e.chat, chatKey }
    return null
  }

  agentForChat(chat) {
    const e = chat?.chatKey ? this._getEntry(chat.chatKey) : null
    if (!e?.sessionId) return null
    return e.handle?.agent ?? getService(this.ctx, 'agents')?.get?.(e.sessionId) ?? null
  }

  info(chatKey) {
    const e = this._getEntry(chatKey)
    if (!e) {
      return {
        sessionId: '(none)',
        generation: 0,
        createdAt: null,
        live: false,
        adoptLive: this.adoptLive,
        shared: this.isShared,
      }
    }
    const live = Boolean(e.handle?.agent || (e.sessionId && getService(this.ctx, 'agents')?.get?.(e.sessionId)))
    return {
      sessionId: e.sessionId,
      generation: e.generation ?? 0,
      createdAt: e.createdAt,
      live,
      adoptLive: this.adoptLive,
      shared: this.isShared,
    }
  }

  totalQueueDepth() {
    let total = 0
    for (const n of this.queueDepth.values()) total += n
    return total
  }

  lastUserTextFor(chatKey) {
    return this.lastUserText.get(chatKey) || ''
  }

  rememberUserText(chat, openid, chatKey, text) {
    if (!text) return
    const isGroupLike = chat?.kind === 'group' || chat?.kind === 'channel'
    if (isGroupLike) {
      const owners = this.cfg?.access?.ownerOpenids || []
      if (!openid || !owners.includes(openid)) return
    }
    this.lastUserText.set(chatKey, String(text).slice(0, 2000))
  }

  /**
   * Serialized per-chat delivery with `maxQueue` cap and `processingTimeoutMs` watchdog.
   */
  async deliver(message, turnCtx = null) {
    const chatKey = message.chatKey
    const entryKey = this.entryKeyFor(chatKey)
    const maxQueue = this.cfg?.session?.maxQueue ?? 8
    const existingSid = this._getEntry(chatKey)?.sessionId
    const openCount = existingSid && this.getOpenTurnCount ? this.getOpenTurnCount(existingSid) : 0
    const currentDepth = (this.queueDepth.get(entryKey) || 0) + openCount
    if (currentDepth >= maxQueue) {
      throw new Error(`QUEUE_FULL: chat ${chatKey} reached maxQueue=${maxQueue}`)
    }

    const deliveryToken = { aborted: false }
    this.queueDepth.set(entryKey, (this.queueDepth.get(entryKey) || 0) + 1)
    const prev = this.inflight.get(entryKey) || Promise.resolve()
    const run = async () => {
      this.activeTurns.set(entryKey, (this.activeTurns.get(entryKey) || 0) + 1)
      this.lastActivity.set(entryKey, Date.now())
      try {
        return await this._withTimeout(
          () => this._deliverCore(message, turnCtx, deliveryToken),
          this.cfg?.session?.processingTimeoutMs ?? 120_000,
          turnCtx,
          deliveryToken,
        )
      } finally {
        const left = (this.activeTurns.get(entryKey) || 1) - 1
        if (left <= 0) this.activeTurns.delete(entryKey)
        else this.activeTurns.set(entryKey, left)
        this.lastActivity.set(entryKey, Date.now())
      }
    }

    const cur = prev.then(run, run)
    this.inflight.set(entryKey, cur)
    try {
      return await cur
    } finally {
      const d = (this.queueDepth.get(entryKey) || 1) - 1
      if (d <= 0) this.queueDepth.delete(entryKey)
      else this.queueDepth.set(entryKey, d)
      if (this.inflight.get(entryKey) === cur) this.inflight.delete(entryKey)
    }
  }

  async _withTimeout(fn, timeoutMs, turnCtx, deliveryToken) {
    if (!timeoutMs || timeoutMs <= 0) return fn()
    let timerHandle
    const timeoutPromise = new Promise((_resolve, reject) => {
      timerHandle = setTimeout(() => {
        if (deliveryToken) deliveryToken.aborted = true
        try {
          turnCtx?.abortController?.abort?.(new Error('PROCESSING_TIMEOUT'))
        } catch {
          /* ignore */
        }
        reject(new Error(`PROCESSING_TIMEOUT: exceeded ${timeoutMs}ms`))
      }, timeoutMs)
      if (typeof timerHandle.unref === 'function') timerHandle.unref()
    })
    try {
      return await Promise.race([fn(), timeoutPromise])
    } finally {
      clearTimeout(timerHandle)
    }
  }

  async _deliverCore(message, turnCtx, deliveryToken = null) {
    const { chatKey, chat } = message
    const entryKey = this.entryKeyFor(chatKey)
    const rawUserText = message.userText || message.text || ''
    this.rememberUserText(chat, message.authorOpenid, chatKey, rawUserText)
    this.lastChatKey = chatKey
    if (chat) this.chatByKey.set(chatKey, chat)

    let entry = this._getEntry(chatKey)
    let agent = null

    if (this.adoptLive) {
      // STRICT BORROW GUARDRAIL (covers all borrowed live web sessions):
      // Reuse active live session directly with zero mutation.
      // If dormant on disk after a DSH restart, safely wake it via agents.resume()
      // mounting ONLY the preset (NEVER applyToolAllow, create, dispose, rotate, or reset).
      const boundId = entry?.sessionId
      if (!boundId) {
        throw new Error(
          `ADOPT_MISSING_BINDING: instance "${this.instanceId}" is adoptLiveSession=true but "${chatKey}" has no bound sessionId`,
        )
      }
      const agentsSvc = getService(this.ctx, 'agents')
      agent = agentsSvc?.get?.(boundId) ?? null
      if (!agent) {
        try {
          const handle = await this._resumeAdopted(boundId)
          agent = handle?.agent ?? agentsSvc?.get?.(boundId) ?? null
        } catch (err) {
          // Handle race if GUI opened the session simultaneously.
          agent = agentsSvc?.get?.(boundId) ?? null
          if (!agent) {
            throw new Error(
              `ADOPT_SESSION_OFFLINE: bound live session "${boundId}" could not be resumed (${err?.message || err})`,
            )
          }
        }
        if (!agent) {
          throw new Error(
            `ADOPT_SESSION_OFFLINE: bound live session "${boundId}" is not currently active in DSH`,
          )
        }
      }
    } else {
      const agentsSvc = getService(this.ctx, 'agents')
      agent = entry?.sessionId ? (agentsSvc?.get?.(entry.sessionId) ?? null) : null

      // Engine-restored agent did not run our setup() (missing preset / toolAllow).
      if (agent && entry?.sessionId && !this.setupDone.has(entry.sessionId)) {
        this.log.warn(`session ${entry.sessionId} lacks local setup(), disposing before resume`)
        try {
          await agent.dispose?.()
        } catch (err) {
          this.log.warn('dispose before resume failed:', err?.message)
        }
        // Verify it actually left the registry to prevent dispose->resume loops.
        const stillAlive = agentsSvc?.get?.(entry.sessionId) ?? null
        if (stillAlive) {
          this.log.warn(`session ${entry.sessionId} still live after dispose — reusing to preserve context`)
          agent = stillAlive
          entry = { ...entry, handle: { agent: stillAlive } }
          this.entries.set(entryKey, entry)
          // Best-effort attach preset/toolAllow onto reused agent scope and mark setupDone to stop repeat dispose loops.
          const actx = stillAlive.ctx ?? stillAlive.fiber?.ctx ?? null
          if (actx) {
            try {
              await getService(this.ctx, 'agentPresets')?.mount?.(actx, this.cfg.session.agentPreset)
              applyToolAllow(actx, this.cfg.session.toolAllow, this.log)
              this.log.info(`re-mounted preset/toolAllow on reused session ${entry.sessionId}`)
            } catch (err2) {
              this.log.warn(`re-mount on reused session failed: ${err2?.message || err2}`)
            }
          }
          this.setupDone.add(entry.sessionId)
        } else {
          agent = null
        }
      }

      if (!agent && entry?.sessionId) {
        let recovered = false
        const backoffs = [0, 200, 500, 1000]
        for (let i = 0; i < backoffs.length && !recovered; i += 1) {
          if (backoffs[i] > 0) await new Promise((r) => setTimeout(r, backoffs[i]))
          try {
            const handle = await this._resume(entry.sessionId)
            agent = handle.agent
            entry = { ...entry, handle }
            this.entries.set(entryKey, entry)
            this.save()
            recovered = true
          } catch (err) {
            if (i === backoffs.length - 1) {
              this.log.error(`resume ${entry.sessionId} failed after retries, creating fresh:`, err?.message)
            }
          }
        }
        if (!recovered) {
          await this._archiveSessionSafe(entry.sessionId)
          this._unindexSession(entryKey, entry.sessionId)
          entry = { ...entry, sessionId: null, generation: (entry.generation ?? 0) + 1, handle: null }
        }
      }

      let createdFresh = false
      if (!agent) {
        const gen = entry?.generation ?? 0
        const newId = makeSafeSessionId(this.instanceId, entryKey, gen)
        const handle = await this._create(newId, chatKey)
        agent = handle.agent
        createdFresh = true
        if (entry?.sessionId) {
          await this._archiveSessionSafe(entry.sessionId)
          this._unindexSession(entryKey, entry.sessionId)
        }
        entry = {
          sessionId: newId,
          generation: gen,
          chat: this.isShared ? { kind: 'shared', id: 'shared' } : chat,
          handle,
          createdAt: Date.now(),
          titleSuffix: entry?.titleSuffix || '',
          extra: entry?.extra || {},
        }
        this.entries.set(entryKey, entry)
        this._indexSession(entryKey, newId)
        this.save()
      }

      // Attach AFTER create/resume completes (attaching earlier throws holds no such session).
      // In shared mode, attach directly to `wsPath` (without renaming the workspace itself).
      const wsPath = this.workspacePath(chatKey)
      if (this.isShared || isPerChatWorkspace(this.cfg, wsPath)) {
        await this._attachWorkspace(wsPath, entry.sessionId)
        if (createdFresh) {
          await this._archiveStaleWorkspaceSessions(wsPath, entry.sessionId)
        }
      }

      const desiredTitle = formatReadableTitle({
        instanceTitle: this.cfg?.instance?.title || this.instanceId,
        chatLabel: message.chatLabel || '',
        chatKey,
        shared: this.isShared,
        titleSuffix: entry?.titleSuffix || '',
      })
      await this._maybeAutoTitle(agent?.session, desiredTitle)
    }

    if (deliveryToken?.aborted) {
      throw new Error('PROCESSING_TIMEOUT: delivery aborted before followup')
    }

    const sessionId = entry?.sessionId || agent?.session?.id
    let registeredRef = null
    if (this.onBeforeDeliver) {
      registeredRef = this.onBeforeDeliver(sessionId, message, turnCtx)
    }

    const createUserMessage = await getCreateUserMessage()
    const blocks = [{ type: 'text', text: message.text || '' }]
    if (Array.isArray(message.extraBlocks) && message.extraBlocks.length > 0) {
      blocks.push(...message.extraBlocks)
    }
    const userMsg = createUserMessage({
      content: blocks,
      source: { kind: `plugin:@gsskvn/dsh-qq:${this.instanceId}` },
    })
    try {
      await agent.followup(userMsg)
    } catch (err) {
      // Roll back registered pending turn descriptor so web turns are NEVER hijacked.
      this.onDeliverRollback?.(sessionId, registeredRef ?? turnCtx)
      throw err
    }
    return { agent, sessionId }
  }

  async _create(sessionId, chatKey) {
    const wsPath = this.workspacePath(chatKey)
    mkdirSync(wsPath, { recursive: true })
    if (this.isShared || isPerChatWorkspace(this.cfg, wsPath)) {
      try {
        await getService(this.ctx, 'workspaceRegistry')?.create?.(wsPath)
      } catch (err) {
        this.log.debug(`workspaceRegistry.create skipped: ${err?.message || err}`)
      }
    }
    const sid = await wrapSessionId(sessionId)
    const agentsSvc = getService(this.ctx, 'agents')
    if (!agentsSvc?.create) throw new Error('agents service unavailable')
    try {
      return await agentsSvc.create({
        sessionId: sid,
        meta: { cwd: wsPath, agentPreset: this.cfg.session.agentPreset },
        agentOptions: {
          provider: this.cfg.session.provider,
          model: this.cfg.session.model,
          reasoningEffort: this.cfg.session.reasoningEffort || 'low',
        },
        setup: async (agentCtx) => {
          await getService(this.ctx, 'agentPresets')?.mount?.(agentCtx, this.cfg.session.agentPreset)
          applyToolAllow(agentCtx, this.cfg.session.toolAllow, this.log)
          this.setupDone.add(sessionId)
        },
      })
    } catch (err) {
      if (/already exists/i.test(String(err?.message || err))) {
        this.log.warn(`create ${sessionId} hit already-exists, falling back to resume`)
        return this._resume(sessionId)
      }
      throw err
    }
  }

  async _resumeAdopted(sessionId) {
    const sid = await wrapSessionId(sessionId)
    const agentsSvc = getService(this.ctx, 'agents')
    if (!agentsSvc?.resume) {
      throw new Error('agents.resume unavailable')
    }
    this.log.info(`waking dormant borrowed live session: ${sessionId}`)
    return agentsSvc.resume({
      resumeSessionId: sid,
      agentOptions: {
        provider: this.cfg.session.provider,
        model: this.cfg.session.model,
        reasoningEffort: this.cfg.session.reasoningEffort || 'max',
      },
      setup: async (agentCtx) => {
        // Strictly mount ONLY preset (`ptc`) — NEVER call applyToolAllow() on a borrowed web session!
        await getService(this.ctx, 'agentPresets')?.mount?.(agentCtx, this.cfg.session.agentPreset)
      },
    })
  }

  async _resume(sessionId) {
    const sid = await wrapSessionId(sessionId)
    const agentsSvc = getService(this.ctx, 'agents')
    if (!agentsSvc?.resume) throw new Error('agents service unavailable')
    return agentsSvc.resume({
      resumeSessionId: sid,
      agentOptions: {
        provider: this.cfg.session.provider,
        model: this.cfg.session.model,
        reasoningEffort: this.cfg.session.reasoningEffort || 'low',
      },
      setup: async (agentCtx) => {
        await getService(this.ctx, 'agentPresets')?.mount?.(agentCtx, this.cfg.session.agentPreset)
        applyToolAllow(agentCtx, this.cfg.session.toolAllow, this.log)
        this.setupDone.add(sessionId)
      },
    })
  }

  async _attachWorkspace(wsPath, sessionId) {
    try {
      const reg = getService(this.ctx, 'workspaceRegistry')
      if (!reg) return false
      let ws = typeof reg.resolveByPath === 'function' ? await reg.resolveByPath(wsPath) : null
      if (!ws && typeof reg.list === 'function') {
        ws = (reg.list() || []).find((w) => normPath(w.path) === normPath(wsPath)) || null
      }
      if (!ws || typeof ws.attachSession !== 'function') return false
      if ((ws.sessionIds || []).includes(sessionId)) return true
      await ws.attachSession(sessionId)
      return true
    } catch (err) {
      this.log.warn(`attachSession failed (non-fatal): ${err?.message || err}`)
      return false
    }
  }

  async _maybeAutoTitle(sessionObj, nextTitle = '') {
    if (!sessionObj || !nextTitle) return false
    try {
      const titleSvc = getService(this.ctx, 'sessionTitle')
      if (!titleSvc || typeof titleSvc.rename !== 'function') return false
      const cur = typeof titleSvc.get === 'function' ? await titleSvc.get(sessionObj) : undefined
      const curTitle = typeof cur === 'string' ? cur : String(cur?.title || '')
      const curKind = typeof cur === 'object' && cur !== null ? cur?.source?.kind : undefined
      // Respect user-set custom titles (only replace empty or plugin-generated titles).
      const isPluginTitle =
        !curTitle
        || /^qq-/.test(curTitle)
        || /^\[[^\]]+\]\s/.test(curTitle)
        || /^(?:群|私聊|频道)[\s：:·]/.test(curTitle)
        || curTitle.startsWith(`@${this.instanceId}`)
      if (curKind === 'user' && !isPluginTitle) return false
      if (!curKind && curTitle && !isPluginTitle) return false
      if (curTitle === nextTitle) return false
      await titleSvc.rename(sessionObj, nextTitle)
      return true
    } catch (err) {
      this.log.debug(`sessionTitle.rename skipped: ${err?.message || err}`)
      return false
    }
  }

  async _archiveSessionSafe(sessionId) {
    if (!sessionId) return false
    const reg = getService(this.ctx, 'workspaceRegistry')
    if (!reg || typeof reg.archiveSession !== 'function') return false
    const sid = await wrapSessionId(sessionId)
    try {
      await reg.archiveSession(sid, { stopActivity: true })
      this._archivedIds.add(sessionId)
      this.log.info(`archived old session: ${sessionId}`)
      return true
    } catch (err) {
      try {
        await reg.archiveSession(sessionId)
        this._archivedIds.add(sessionId)
        this.log.info(`archived old session (fallback): ${sessionId}`)
        return true
      } catch (err2) {
        this.log.warn(`archiveSession failed (${sessionId}): ${err?.message || err} / ${err2?.message || err2}`)
        return false
      }
    }
  }

  async _archiveStaleWorkspaceSessions(wsPath, keepSessionId) {
    const instPrefix = `qq-${String(this.instanceId || 'default').toLowerCase().replace(/[^a-z0-9-]/g, '-')}-`
    const candidates = new Set()
    try {
      const reg = getService(this.ctx, 'workspaceRegistry')
      if (reg) {
        let ws = typeof reg.resolveByPath === 'function' ? await reg.resolveByPath(wsPath) : null
        if (!ws && typeof reg.list === 'function') {
          ws = (reg.list() || []).find((w) => normPath(w.path) === normPath(wsPath)) || null
        }
        for (const id of ws?.sessionIds || []) {
          if (typeof id !== 'string' || !id || id === keepSessionId) continue
          if (id.startsWith(instPrefix) && !this._archivedIds.has(id)) {
            candidates.add(id)
          }
        }
      }
    } catch (err) {
      this.log.warn(`archive stale scan failed: ${err?.message || err}`)
    }
    if (this.isShared) {
      for (const e of this.entries.values()) {
        const sid = e?.sessionId
        if (typeof sid === 'string' && sid.startsWith('qq:') && sid !== keepSessionId && !this._archivedIds.has(sid)) {
          candidates.add(sid)
        }
      }
    }
    let count = 0
    for (const id of candidates) {
      if (await this._archiveSessionSafe(id)) count += 1
    }
    return count
  }

  async reset(chatKey, { titleSuffix = '', stamp = true } = {}) {
    if (!chatKey) throw new Error('reset requires chatKey')
    if (this.adoptLive) {
      throw new Error('ADOPT_RESET_FORBIDDEN: cannot /new reset a borrowed live web session')
    }
    const entryKey = this.entryKeyFor(chatKey)
    const prev = this.entries.get(entryKey)
    const oldSessionId = prev?.sessionId || null
    const oldAgent = prev?.handle?.agent ?? (oldSessionId ? getService(this.ctx, 'agents')?.get?.(oldSessionId) : null)
    if (oldAgent) {
      try {
        await oldAgent.dispose?.()
      } catch (err) {
        this.log.warn(`dispose during reset failed: ${err?.message || err}`)
      }
    }
    if (oldSessionId) {
      await this._archiveSessionSafe(oldSessionId)
      this.onSessionReset?.(oldSessionId, chatKey)
      this._unindexSession(entryKey, oldSessionId)
      this.setupDone.delete(oldSessionId)
    }
    if (this.isShared) {
      await this._archiveStaleWorkspaceSessions(this.workspacePath(chatKey), null)
    }
    const nextGen = (prev?.generation ?? 0) + 1
    const suffix = titleSuffix || (stamp ? roundStamp() : '')
    const nextEntry = {
      sessionId: null,
      generation: nextGen,
      chat: this.isShared ? { kind: 'shared', id: 'shared' } : (prev?.chat || parseChatKey(chatKey)),
      handle: null,
      createdAt: Date.now(),
      titleSuffix: suffix,
      extra: prev?.extra || {},
    }
    this.entries.set(entryKey, nextEntry)
    this.save()
    this._cleanupDiskSessions()
    return { generation: nextGen, archivedSessionId: oldSessionId, titleSuffix: suffix }
  }

  startIdleEvictor() {
    const idleMs = this.cfg?.session?.sessionIdleTimeoutMs ?? 0
    if (this.adoptLive || idleMs <= 0) return
    const checkMs = Math.min(60_000, Math.max(5_000, Math.floor(idleMs / 4)))
    const h = setInterval(() => {
      void this.evictIdle(Date.now())
    }, checkMs)
    if (typeof h.unref === 'function') h.unref()
    this._idleTimer = () => clearInterval(h)
  }

  async evictIdle(now = Date.now()) {
    const idleMs = this.cfg?.session?.sessionIdleTimeoutMs ?? 0
    if (this.adoptLive || idleMs <= 0) return 0
    let evicted = 0
    for (const [chatKey, entry] of this.entries) {
      if (!entry.handle?.agent) continue
      if ((this.activeTurns.get(chatKey) || 0) > 0) continue
      if ((this.queueDepth.get(chatKey) || 0) > 0) continue
      if (entry.sessionId && this.hasOpenTurns?.(entry.sessionId)) continue
      const last = this.lastActivity.get(chatKey) ?? entry.createdAt ?? 0
      if (now - last < idleMs) continue
      try {
        await entry.handle.agent.dispose?.()
        entry.handle = null
        if (entry.sessionId) this.setupDone.delete(entry.sessionId)
        evicted += 1
        this.log.info(`evicted idle agent for ${chatKey}`)
      } catch (err) {
        this.log.warn(`idle eviction failed for ${chatKey}:`, err?.message)
      }
    }
    return evicted
  }
}
