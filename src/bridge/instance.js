/**
 * QqInstance: explicit instance-scoped orchestrator that wires transport,
 * router, ACL, slash commands, approval bridge, batcher, TurnRegistry,
 * SessionMap, Outbound, credentials resolution, and ctx.qq hub hooks.
 *
 * Replaces the legacy 1,700-line closure in `index.js`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { appendRollingLine, createLogger } from '../core/logger.js'
import { getService } from '../core/ctx.js'
import { Acl } from '../core/acl.js'
import { QQApi } from '../core/qqapi.js'
import { QQWebSocketTransport } from '../core/websocket.js'
import { extractLearnedBotIds, noteBotSent, routeEvent } from '../core/router.js'
import { TurnContext, TurnRegistry } from './turn-context.js'
import { MessageBatcher, joinBatchedTexts } from './batch.js'
import {
  applyToggleOverrides,
  buildSwitchesSnapshot,
  getSwitchDef,
  getSwitchDefault,
  getSwitchLockReason,
  isKnownSwitchKey,
  loadToggleOverrides,
  normalizeToggleValue,
  saveToggleOverrides,
} from '../core/toggles.js'
import {
  assembleInboundText,
  decideExpressionTurn,
  formatChatScopeNotice,
  formatOnlyMentionNotice,
  formatPrivacyGroupGuardNotice,
  formatSenderNotice,
  formatTimeNotice,
  formatVisibilityTag,
  looksLikeStickerRequest,
} from './prompts.js'
import { SessionMap } from './session-map.js'
import { Outbound } from './outbound.js'
import { ApprovalBridge } from '../ops/approval.js'
import { SlashHandler } from '../ops/slash.js'
import { AmbientBuffer } from '../features/ambient.js'
import {
  archiveMemories,
  extractMemoryTag,
  extractPrivateOnlyMemoryTag,
  extractSharedMemoryTag,
  formatMemoryPromptSections,
  listMemoryArchives,
  writeMemory,
  writePrivateOnlyMemory,
  writeSharedMemory,
} from '../features/memory.js'
import {
  downloadFiles,
  downloadImages,
  extractQuotedFileAttachments,
  extractQuotedImageUrls,
  formatForwardedRecord,
  formatInboundFilesNotice,
  isForwardedRecord,
  isImageAttachment,
} from '../features/media.js'
import {
  evaluateStickerPermission,
  forgetSticker,
  formatStickerListNotice,
  getStickerPath,
  keepSticker,
  MemeLibrary,
  moodForStickerName,
  parseForgetTags,
  parseKeepTags,
  parseMemeTags,
  parseStickerTags,
  pickStickIndex,
} from '../features/stickers.js'
import {
  extractQuotedVoiceAttachments,
  extractVoiceTags,
  shouldSendVoice,
  synthesizeWithFallback,
  transcribeVoiceAttachments,
} from '../features/voice.js'
import { maybeBuildMusicNotice } from '../features/music.js'
import {
  clearPersonaOverride,
  formatPersonaPromptSection,
  loadPersonaOverride,
  resolveEffectivePersona,
  savePersonaOverride,
  validatePersonaInput,
} from '../features/persona.js'
import { ContextGuard } from '../features/context-guard.js'

const NAME_BOUNDARY_RE = /^[\s,，.。!！?？:：;；~～呀啊哦呢吧嘛啦喂诶哎哈嘿在]/
const LAST_ORIGINALS_TTL_MS = 10 * 60 * 1000

export function matchAddressKeywords(text, { alwaysReply = [], alwaysReplyNames = [] } = {}) {
  const s = String(text || '').trim()
  if (!s) return false
  const lower = s.toLowerCase()
  for (const kw of alwaysReply) {
    if (kw && lower.includes(String(kw).toLowerCase())) return true
  }
  for (const name of alwaysReplyNames) {
    if (!name) continue
    const nl = String(name).toLowerCase()
    if (lower === nl) return true
    if (lower.startsWith(nl)) {
      const after = s.slice(name.length)
      if (NAME_BOUNDARY_RE.test(after)) return true
    }
    if (lower.endsWith(nl)) {
      const before = s.slice(0, s.length - name.length)
      if (!before || /[\s,，.。!！?？:：;；]$/.test(before)) return true
    }
  }
  return false
}

const CRED_APP_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
const CRED_SECRET_RE = /^[^\r\n\x00-\x1f\x7f]+$/

let cachedDshCreds = undefined
async function wrapCredentialRef(rawRef) {
  if (cachedDshCreds === undefined) {
    try {
      cachedDshCreds = await import('@deepseek-ai/dsh-credentials')
    } catch {
      cachedDshCreds = null
    }
  }
  return typeof cachedDshCreds?.credentialRef === 'function'
    ? cachedDshCreds.credentialRef(rawRef)
    : rawRef
}

export function maskAppId(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.length <= 6) return '*'.repeat(s.length)
  return `${s.slice(0, 3)}****${s.slice(-3)}`
}

export async function resolveCredentials({ ctx, cfg }) {
  // Priority: 1. explicit config id+secret / secretEnv  2. DSH credential store (per-instance namespace)
  const { appIdRef, appSecretRef } = cfg.account.credentialRefs
  let appId = cfg.account.id || ''
  let appSecret = cfg.account.secret || (cfg.account.secretEnv ? process.env[cfg.account.secretEnv] || '' : '')
  let appIdSource = appId ? 'config' : 'none'
  let appSecretSource = cfg.account.secret ? 'config' : (appSecret ? 'env' : 'none')

  if (!appId || !appSecret) {
    const creds = getService(ctx, 'credentials')
    if (creds) {
      const readRef = async (ref) => {
        const wrapped = await wrapCredentialRef(ref)
        if (typeof creds.resolve === 'function') {
          let res
          try {
            res = await creds.resolve(wrapped)
          } catch {
            res = await creds.resolve(ref)
          }
          return typeof res === 'string' ? res : (res?.value ?? '')
        }
        if (typeof creds.get === 'function') {
          try {
            return (await creds.get(wrapped)) ?? ''
          } catch {
            return (await creds.get(ref)) ?? ''
          }
        }
        return ''
      }
      if (!appId) {
        appId = String(await readRef(appIdRef)).trim()
        if (appId) appIdSource = 'credentials'
      }
      if (!appSecret) {
        appSecret = String(await readRef(appSecretRef)).trim()
        if (appSecret) appSecretSource = 'credentials'
      }
    }
  }
  return {
    appId: String(appId || '').trim(),
    appSecret: String(appSecret || '').trim(),
    appIdRef,
    appSecretRef,
    appIdSource,
    appSecretSource,
  }
}

export class QqInstance {
  constructor({
    ctx,
    config,
    hub,
    logger = null,
    fetchImpl = null,
    WebSocketClass = null,
    sleepImpl = null,
    timer = null,
    randomFn = Math.random,
    nowFn = Date.now,
  }) {
    this.ctx = ctx
    this.baseCfg = structuredClone(config)
    this.cfg = config
    this._toggleOverrides = {}
    this._personaOverride = null
    this.hub = hub
    this.id = config.instance.id
    this.mode = config.instance.mode
    this.fetchImpl = fetchImpl
    this.WebSocketClass = WebSocketClass
    this.sleepImpl = sleepImpl
    this.timer = timer
    this.randomFn = randomFn
    this.nowFn = nowFn

    this.log = logger ?? createLogger({
      instanceId: this.id,
      debug: config.ops.logs.debug,
      logFile: join(config.session.dataCwd, '_插件日志.log'),
    })

    this.acl = new Acl({
      allowFrom: config.access.allowFrom,
      groupAllowFrom: config.access.groupAllowFrom,
      ownerOpenids: config.access.ownerOpenids,
      maxPerMin: config.access.aclMaxPerMin,
      nowFn,
      onDeny: ({ chat, authorOpenid, reason }) => {
        this.log.warn(`ACL denied kind=${chat?.kind} author=${String(authorOpenid || '').slice(0, 40)} reason=${reason}`)
        appendRollingLine(
          join(config.session.dataCwd, '_访问控制.log'),
          `${new Date(nowFn()).toISOString()} DENY ${chat?.kind || '?'}:${chat?.id || '?'} author=${String(authorOpenid || '').slice(0, 40)} reason=${reason}`,
        )
      },
    })

    this.turnRegistry = new TurnRegistry()
    this.ambient = config.group.ambientContextSize > 0 ? new AmbientBuffer(config.group.ambientContextSize) : null
    this.memeLibrary = config.features.meme.enabled ? new MemeLibrary(config.features.meme.libraryDir) : null
    this.contextGuard = new ContextGuard({ config, dataCwd: config.session.dataCwd, logger: this.log, nowFn })
    this.pendingReceipts = new Map() // chatKey -> receipt[]
    this.lastVoiceAt = new Map() // chatKey -> epoch ms
    this.lastOriginals = new Map() // chatKey -> { originals, fromOwner, at }
    this.knownIdentities = new Map() // openid -> { nick, lastSeen, kind }
    this._learnedBotOpenIds = new Set()
    this.qqapi = null
    this.transport = null
    this.sessionMap = null
    this.outbound = null
    this.approval = null
    this.slash = null
    this.batcher = null

    this._releaseAppId = null
    this._releaseInstance = null
    this._started = false
    this._starting = null
    this._lastError = null
    this._state = 'unconfigured'
    this._appId = ''
  }

  getStatus() {
    const ws = this.transport?.getStatus?.() || {
      state: this._state,
      connectedAt: null,
      lastError: this._lastError,
      reconnectAttempt: 0,
      botUsername: '',
    }
    return {
      instanceId: this.id,
      mode: this.mode,
      state: ws.state,
      connectedAt: ws.connectedAt,
      lastError: ws.lastError || this._lastError,
      reconnectAttempt: ws.reconnectAttempt,
      botUsername: ws.botUsername,
      queueDepth: this.sessionMap?.totalQueueDepth?.() ?? 0,
      adoptLiveSession: this.cfg.session.adoptLiveSession,
    }
  }

  _applyRuntimeSwitches() {
    applyToggleOverrides(this.cfg, this.baseCfg, this._toggleOverrides)
    if (this.cfg.features.meme.enabled && !this.memeLibrary && this.cfg.features.meme.libraryDir) {
      this.memeLibrary = new MemeLibrary(this.cfg.features.meme.libraryDir)
    }
  }

  getFeatureSwitches() {
    return buildSwitchesSnapshot(this)
  }

  updateFeatureSwitches(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('switches patch must be an object')
    }
    const changed = []
    const applyEntry = (k, rawVal) => {
      const def = getSwitchDef(k)
      if (!def) return
      const norm = normalizeToggleValue(def, rawVal)
      if (norm === undefined) return
      if (getSwitchLockReason(this, k)) return
      const defVal = getSwitchDefault(this.baseCfg, k)
      if (norm === defVal) {
        if (Object.prototype.hasOwnProperty.call(this._toggleOverrides, k)) {
          delete this._toggleOverrides[k]
          changed.push(`${k}=${norm}(default)`)
        }
      } else if (this._toggleOverrides[k] !== norm) {
        this._toggleOverrides[k] = norm
        changed.push(`${k}=${norm}`)
      }
    }
    // Two-phase apply: booleans first so newly enabled features unlock their numeric sliders in the same save.
    const entries = Object.entries(patch).filter(([k]) => isKnownSwitchKey(k))
    for (const [k, v] of entries) {
      if ((getSwitchDef(k)?.type || 'boolean') === 'boolean') applyEntry(k, v)
    }
    this._applyRuntimeSwitches()
    for (const [k, v] of entries) {
      if (getSwitchDef(k)?.type === 'number') applyEntry(k, v)
    }
    saveToggleOverrides(this.cfg.session.dataCwd, this._toggleOverrides)
    this._applyRuntimeSwitches()
    if (changed.length > 0) {
      this.log.info(`updated feature switches: ${changed.join(', ')}`)
    }
    return this.getFeatureSwitches()
  }

  resetFeatureSwitches() {
    this._toggleOverrides = {}
    saveToggleOverrides(this.cfg.session.dataCwd, this._toggleOverrides)
    this._applyRuntimeSwitches()
    this.log.info('reset feature switches to defaults')
    return this.getFeatureSwitches()
  }

  getPersonaState() {
    return {
      instanceId: this.id,
      title: this.cfg?.instance?.title || this.id,
      mode: this.mode,
      adoptLiveSession: Boolean(this.cfg?.session?.adoptLiveSession),
      ...resolveEffectivePersona(this.cfg, this._personaOverride),
    }
  }

  updatePersona(patch = {}) {
    const v = validatePersonaInput(patch, this.mode)
    if (!v.ok) {
      return { ok: false, statusCode: 400, error: v.error }
    }
    const rec = {
      ...v.value,
      updatedAt: new Date(this.nowFn()).toISOString(),
    }
    savePersonaOverride(this.cfg.session.dataCwd, rec)
    this._personaOverride = rec
    this.log.info(`updated custom persona: enabled=${rec.enabled} roleType=${rec.roleType} chars=${rec.text.length}`)
    return { ok: true, persona: this.getPersonaState() }
  }

  resetPersona() {
    const hasConfigPersona = Boolean(String(this.cfg?.prompts?.persona || '').trim())
    if (hasConfigPersona) {
      const rec = {
        enabled: false,
        roleType: this.mode,
        text: '',
        updatedAt: new Date(this.nowFn()).toISOString(),
      }
      savePersonaOverride(this.cfg.session.dataCwd, rec)
      this._personaOverride = rec
    } else {
      clearPersonaOverride(this.cfg.session.dataCwd)
      this._personaOverride = null
    }
    this.log.info('reset custom persona')
    return { ok: true, persona: this.getPersonaState() }
  }

  async getCredentialStatus() {
    const res = await resolveCredentials({ ctx: this.ctx, cfg: this.cfg })
    const creds = getService(this.ctx, 'credentials')
    const writable = Boolean(creds && typeof creds.set === 'function')
    const source = (res.appIdSource === 'config' || res.appSecretSource === 'config')
      ? 'config'
      : (res.appSecretSource === 'env'
          ? 'env'
          : (res.appId || res.appSecret ? 'credentials' : 'none'))
    return {
      instanceId: this.id,
      title: this.cfg?.instance?.title || this.id,
      mode: this.mode,
      state: this.getStatus().state,
      appIdRef: res.appIdRef,
      appSecretRef: res.appSecretRef,
      hasAppId: Boolean(res.appId),
      appIdMasked: maskAppId(res.appId),
      hasAppSecret: Boolean(res.appSecret),
      configured: Boolean(res.appId && res.appSecret),
      source,
      writable,
    }
  }

  async saveCredentials({ appId = '', appSecret = '' } = {}) {
    const nextId = String(appId || '').trim()
    const nextSecret = String(appSecret || '').trim()
    if (!nextId && !nextSecret) {
      return { ok: false, statusCode: 400, error: '请至少填写 AppID 或 AppSecret' }
    }
    if (nextId && !CRED_APP_ID_RE.test(nextId)) {
      return { ok: false, statusCode: 400, error: 'AppID 格式无效（需 4–64 位字母、数字、下划线或连字符，不能含空格）' }
    }
    if (nextSecret && (nextSecret.length < 6 || nextSecret.length > 256 || !CRED_SECRET_RE.test(nextSecret))) {
      return { ok: false, statusCode: 400, error: 'AppSecret 格式无效（需 6–256 位且不能包含换行或控制字符）' }
    }
    const creds = getService(this.ctx, 'credentials')
    if (!creds || typeof creds.set !== 'function') {
      return {
        ok: false,
        statusCode: 503,
        error: '当前运行环境未挂载可写 DSH 凭据服务，请通过 DSH 设置页或环境变量配置凭据。',
      }
    }
    const { appIdRef, appSecretRef } = this.cfg.account.credentialRefs
    if (nextSecret) this.log.addSecret(nextSecret)
    try {
      if (nextId) await creds.set(await wrapCredentialRef(appIdRef), nextId)
      if (nextSecret) await creds.set(await wrapCredentialRef(appSecretRef), nextSecret)
    } catch (err) {
      this.log.error(`failed to persist credentials: ${err?.message || err}`)
      return { ok: false, statusCode: 500, error: `写入 DSH 凭据库失败：${String(err?.message || err).slice(0, 120)}` }
    }
    this.log.info(`updated credentials via DSH credential store (appId=${nextId ? 'updated' : 'kept'}, secret=${nextSecret ? 'updated' : 'kept'})`)

    const started = await this.start({ forceRestart: true })
    let probe = null
    if (started && this.qqapi) {
      const startedAt = this.nowFn()
      try {
        await this.qqapi.getAccessToken()
        const gateway = await this.qqapi.getGateway()
        let gatewayHost = 'ok'
        try { gatewayHost = new URL(gateway).host } catch { /* ignore */ }
        probe = { ok: true, latencyMs: Math.max(0, this.nowFn() - startedAt), gatewayHost }
      } catch (err) {
        probe = {
          ok: false,
          latencyMs: Math.max(0, this.nowFn() - startedAt),
          message: String(err?.message || '连通校验失败').slice(0, 160),
        }
      }
    }
    return {
      ok: true,
      started,
      probe,
      instance: await this.getCredentialStatus(),
    }
  }

  async clearCredentials() {
    const creds = getService(this.ctx, 'credentials')
    const remover = typeof creds?.unset === 'function'
      ? (ref) => creds.unset(ref)
      : (typeof creds?.delete === 'function' ? (ref) => creds.delete(ref) : null)
    if (!remover) {
      return {
        ok: false,
        statusCode: 503,
        error: '当前运行环境未挂载可写 DSH 凭据服务，无法在此清除凭据。',
      }
    }
    const { appIdRef, appSecretRef } = this.cfg.account.credentialRefs
    try {
      await remover(await wrapCredentialRef(appIdRef))
      await remover(await wrapCredentialRef(appSecretRef))
    } catch (err) {
      this.log.error(`failed to clear credentials: ${err?.message || err}`)
      return { ok: false, statusCode: 500, error: `清除凭据失败：${String(err?.message || err).slice(0, 120)}` }
    }
    this.log.info('cleared credentials from DSH credential store')
    await this.start({ forceRestart: true })
    return {
      ok: true,
      instance: await this.getCredentialStatus(),
    }
  }

  initCore() {
    mkdirSync(this.cfg.session.cwd, { recursive: true })
    mkdirSync(this.cfg.session.dataCwd, { recursive: true })
    this._toggleOverrides = loadToggleOverrides(this.cfg.session.dataCwd)
    this._personaOverride = loadPersonaOverride(this.cfg.session.dataCwd)
    this._applyRuntimeSwitches()

    this.sessionMap = new SessionMap({
      ctx: this.ctx,
      config: this.cfg,
      logger: this.log,
      getStorageProvider: () => this.hub?.getStorageProvider?.(this.id) || null,
      onBeforeDeliver: (sessionId, msg, turnCtx) => {
        return this.turnRegistry.enqueuePending(sessionId, {
          chatKey: msg.chatKey,
          chat: { ...msg.chat, chatKey: msg.chatKey },
          msgId: msg.replyTo?.messageId || null,
          quoteId: msg.replyTo?.messageId || null,
          turnCtx,
        })
      },
      onDeliverRollback: (sessionId, ref) => {
        this.turnRegistry.rollbackPending(sessionId, ref)
      },
      onSessionReset: (oldSessionId) => {
        this.turnRegistry.clearSession(oldSessionId)
        this.outbound?.clearSession?.(oldSessionId)
      },
      hasOpenTurns: (sessionId) => this.turnRegistry.hasOpenQqTurns(sessionId),
      getOpenTurnCount: (sessionId) => this.turnRegistry.openTurnCount(sessionId),
    })
    this.sessionMap.init(this.cfg.session.dataCwd)
    this._prewarmBotSentHistory()

    this.outbound = new Outbound({
      ctx: this.ctx,
      config: this.cfg,
      logger: this.log,
      sessionMap: this.sessionMap,
      turnRegistry: this.turnRegistry,
      hub: this.hub,
      ambient: this.ambient,
      timer: this.timer,
      randomFn: this.randomFn,
      send: async (chat, opts) => {
        if (!this.qqapi) return null
        return this.qqapi.sendMessage(chat, opts)
      },
      onSayRaw: this.cfg.ops.logs.sayLog
        ? ({ chat, rawText }) => {
            appendRollingLine(
              join(this.cfg.session.dataCwd, this.cfg.ops.logs.sayLogFile || '_回复记录.jsonl'),
              JSON.stringify({
                at: new Date(this.nowFn()).toISOString(),
                kind: chat?.kind || '?',
                chatKey: chat?.chatKey || '',
                text: rawText.slice(0, 4000),
              }),
            )
          }
        : null,
      onQqRaw: ({ chat, rawText, turnCtx, desc }) =>
        this._handleQqRawSideEffects({ chat, rawText, turnCtx, desc }),
    })
    this.outbound.install()

    this.approval = new ApprovalBridge({
      ctx: this.ctx,
      config: this.cfg,
      logger: this.log,
      sessionMap: this.sessionMap,
      turnRegistry: this.turnRegistry,
      timer: this.timer,
      sendKeyboard: async (chat, text, keyboard) => {
        if (!this.qqapi) return null
        return this.qqapi.sendMessage(chat, { blocks: [{ type: 'text', text }], keyboard })
      },
      ackInteraction: async (interactionId, code) => {
        if (!this.qqapi) return false
        return this.qqapi.ackInteraction(interactionId, code)
      },
    })
    this.approval.install()

    this.slash = new SlashHandler({
      config: this.cfg,
      acl: this.acl,
      sessionMap: this.sessionMap,
      approval: this.approval,
      hub: this.hub,
      logger: this.log,
      getStatus: () => this.getStatus(),
      getPrivacyState: () => ({
        enabled: Boolean(this.cfg.privacy.enabled),
        isolateSharedInGroup: Boolean(this.cfg.privacy.isolateSharedInGroup),
      }),
      onUpdateSwitches: (patch) => this.updateFeatureSwitches(patch),
      onVoiceTest: async (chat, sampleText, msgId) => this._runVoiceTest(chat, sampleText, msgId),
      reply: async (chat, text, msgId) => {
        if (!this.qqapi) return null
        return this.qqapi.sendMessage(chat, {
          blocks: [{ type: 'text', text }],
          passive: Boolean(msgId),
          msgId,
        })
      },
    })

    const outCfg = this.cfg.ops.outbound
    this.batcher = new MessageBatcher({
      windowMs: outCfg.batchWindowMs,
      maxWaitMs: outCfg.batchMaxWaitMs,
      maxItems: outCfg.batchMaxItems,
      timer: this.timer,
      logger: this.log,
      onFlush: async (chatKey, items) => {
        await this.deliverBatch(chatKey, items)
      },
    })

    this._releaseInstance = this.hub?.registerInstance?.(this) || null
  }

  async start({ appId = '', appSecret = '', forceRestart = false } = {}) {
    if (this._starting) {
      await this._starting
      if (!forceRestart) return this._started
    }

    const doStart = async () => {
      if (!this.sessionMap) this.initCore()

      if (forceRestart && (this.transport || this.qqapi)) {
        this.transport?.stop?.()
        this.transport = null
        this.qqapi?.stop?.()
        this.qqapi = null
        this._releaseAppId?.()
        this._releaseAppId = null
        this._started = false
      }

      let finalId = appId
      let finalSecret = appSecret
      if (!finalId || !finalSecret) {
        const resolved = await resolveCredentials({ ctx: this.ctx, cfg: this.cfg })
        finalId = finalId || resolved.appId
        finalSecret = finalSecret || resolved.appSecret
      }

      if (!finalId || !finalSecret) {
        this._state = 'unconfigured'
        this._lastError = `Missing credentials (${this.cfg.account.credentialRefs.appIdRef} / ${this.cfg.account.credentialRefs.appSecretRef})`
        this.log.warn(this._lastError)
        return false
      }

      try {
        this._releaseAppId?.()
        this._releaseAppId = this.hub?.claimAppId?.(finalId, this.id) || null
      } catch (err) {
        this._state = 'error'
        this._lastError = err.message
        this.log.error(err.message)
        return false
      }

      this._appId = finalId
      this.log.addSecret(finalSecret)

      this.qqapi = new QQApi({
        id: finalId,
        secret: finalSecret,
        sandbox: this.cfg.account.sandbox,
        logger: this.log,
        timer: this.timer,
        fetchImpl: this.fetchImpl,
        sleepImpl: this.sleepImpl,
        onTraceSend: this.cfg.ops.logs.traceSend
          ? (note) => appendRollingLine(join(this.cfg.session.dataCwd, '_发送留痕.log'), `[${new Date(this.nowFn()).toISOString()}] ${note}`)
          : null,
      })

      this.transport = new QQWebSocketTransport({
        qqapi: this.qqapi,
        logger: this.log,
        timer: this.timer,
        WebSocketClass: this.WebSocketClass,
        onEvent: (dispatch) => {
          void this.handleDispatch(dispatch)
        },
        onReady: () => {
          void this._flushPendingRestartNotice()
        },
      })

      this._state = 'connecting'
      this._lastError = null
      this._started = true
      await this.transport.start()
      return true
    }

    const p = doStart().finally(() => {
      if (this._starting === p) this._starting = null
    })
    this._starting = p
    return p
  }

  async _flushPendingRestartNotice() {
    const provider = this.hub?.getRestartProvider?.()
    if (!provider || typeof provider.takePendingNotice !== 'function' || !this.qqapi) return
    try {
      const notice = await provider.takePendingNotice(this.id, this.cfg.session.dataCwd)
      if (!notice || !notice.chatKey) return
      if (notice.expiresAt && Date.now() > Number(notice.expiresAt)) return
      const chat = notice.chat || this.sessionMap?.chatForChatKey?.(notice.chatKey)
      if (!chat) return
      const elapsedSec = notice.createdAt
        ? Math.max(1, Math.round((this.nowFn() - Number(notice.createdAt)) / 1000))
        : 0
      const suffix = elapsedSec > 0 ? `（用时约 ${elapsedSec} 秒）` : ''
      await this.qqapi.sendMessage(chat, {
        blocks: [{ type: 'text', text: `✅ DSH 已重启完成，机器人重新上线${suffix}。` }],
      })
    } catch (err) {
      this.log.warn('failed to send pending restart notice:', err?.message)
    }
  }

  archiveMemoryNow() {
    const memOn = Boolean(this.cfg?.memory?.enabled)
    const privOn = Boolean(this.cfg?.privacy?.enabled)
    if (!memOn && !privOn) {
      return {
        ok: false,
        statusCode: 400,
        message: '当前实例未启用记忆托管或隐私记忆，无可留底文件',
      }
    }
    const wsPath = memOn ? this.cfg.session.cwd : null
    const res = archiveMemories({
      dataCwd: this.cfg.session.dataCwd,
      wsPath,
      force: true,
      now: this.nowFn(),
      includeShared: Boolean(memOn && this.cfg?.memory?.shared?.enabled),
      includePrivate: privOn,
    })
    if (!res.ok) {
      return {
        ok: false,
        statusCode: 500,
        message: res.reason || '留底归档失败',
      }
    }
    return {
      ok: true,
      archived: res.archived.map((a) => ({
        name: a.name,
        bytes: a.bytes,
        fileName: basename(a.file),
      })),
      archives: listMemoryArchives(this.cfg.session.dataCwd),
    }
  }

  _buildVoiceConfig(provider = '') {
    const p = String(provider || '').trim().toLowerCase()
    if (!p || p === 'auto') return this.cfg
    if (!['minimax', 'xiaomi', 'local', 'edge'].includes(p)) return null
    return {
      ...this.cfg,
      voice: {
        ...this.cfg.voice,
        chain: [p],
      },
    }
  }

  async previewVoice(sampleText, { provider = '' } = {}) {
    const text = String(sampleText || '').trim()
    const maxChars = Number(this.cfg?.voice?.maxChars) || 160
    if (!text) {
      return { ok: false, statusCode: 400, message: '试听文本不能为空' }
    }
    if (text.length > maxChars) {
      return { ok: false, statusCode: 400, message: `试听文本超过上限（${maxChars} 字）` }
    }
    const effCfg = this._buildVoiceConfig(provider)
    if (!effCfg) {
      return { ok: false, statusCode: 400, message: `不支持的语音提供方：${provider}` }
    }
    const started = this.nowFn()
    const synth = await synthesizeWithFallback(text, {
      cfg: effCfg,
      hub: this.hub,
      fetchImpl: this.fetchImpl || globalThis.fetch,
      WebSocketClass: this.WebSocketClass || undefined,
      logger: this.log,
    })
    const latencyMs = Math.max(0, this.nowFn() - started)
    if (!synth?.audio) {
      return { ok: false, statusCode: 502, message: '所有语音提供方均不可用（请检查密钥或网络）' }
    }
    const ext = synth.ext || '.mp3'
    const mime = ext === '.wav' ? 'audio/wav' : ext === '.ogg' ? 'audio/ogg' : 'audio/mpeg'
    return {
      ok: true,
      provider: synth.provider || 'unknown',
      ext,
      mime,
      bytes: synth.audio.length,
      latencyMs,
      audioBase64: synth.audio.toString('base64'),
    }
  }

  async _runVoiceTest(chat, sampleText, msgId, { provider = '' } = {}) {
    if (!this.qqapi) return { ok: false, message: 'QQApi 未启动' }
    const effCfg = this._buildVoiceConfig(provider)
    if (!effCfg) return { ok: false, message: `不支持的语音提供方：${provider}` }
    const synth = await synthesizeWithFallback(sampleText, {
      cfg: effCfg,
      hub: this.hub,
      fetchImpl: this.fetchImpl || globalThis.fetch,
      WebSocketClass: this.WebSocketClass || undefined,
      logger: this.log,
    })
    if (!synth?.audio) return { ok: false, message: '所有语音提供方均不可用' }
    const tmpFile = join(tmpdir(), `dsh-qq-vtest-${process.pid}-${Date.now()}${synth.ext || '.mp3'}`)
    try {
      writeFileSync(tmpFile, synth.audio)
      const fileInfo = await this.qqapi.uploadMedia(chat, tmpFile, { fileType: 3 })
      const sent = await this.qqapi.sendMediaMessage(chat, fileInfo, {
        passive: Boolean(msgId),
        msgId,
        kind: 'voice',
      })
      if (!sent) return { ok: false, message: '语音上传成功但发送失败' }
      return { ok: true, provider: synth.provider || 'unknown', bytes: synth.audio.length }
    } catch (err) {
      return { ok: false, message: err?.message || String(err) }
    } finally {
      rmSync(tmpFile, { force: true })
    }
  }

  async push(chat, payload = {}) {
    if (!this.qqapi) throw new Error(`Instance "${this.id}" QQApi is not started`)
    if (payload.text) {
      return this.qqapi.sendMessage(chat, {
        blocks: [{ type: 'text', text: String(payload.text) }],
        passive: Boolean(payload.passive && payload.msgId),
        msgId: payload.msgId,
        quoteId: payload.quoteId,
      })
    }
    const targetPath = payload.imagePath || payload.audioPath || payload.filePath
    const fileType = payload.imagePath ? 1 : payload.audioPath ? 3 : 4
    if (!targetPath) throw new Error('push() requires text, imagePath, audioPath, or filePath')
    const fileInfo = await this.qqapi.uploadMedia(chat, targetPath, { fileType, fileName: payload.fileName })
    return this.qqapi.sendMediaMessage(chat, fileInfo, {
      passive: Boolean(payload.passive && payload.msgId),
      msgId: payload.msgId,
      kind: fileType === 1 ? 'image' : fileType === 3 ? 'audio' : 'file',
    })
  }

  _readChatNamesMap() {
    const file = this.cfg?.prompts?.chatNamesFile
    if (!file || !existsSync(file)) return null
    try {
      const map = JSON.parse(readFileSync(file, 'utf8'))
      return map && typeof map === 'object' && !Array.isArray(map) ? map : null
    } catch {
      return null
    }
  }

  _loadChatLabel(chatKey, chat = null) {
    const map = this._readChatNamesMap()
    if (!map) return ''
    if (typeof map[chatKey] === 'string' && map[chatKey].trim()) return map[chatKey].trim()
    if (chat?.id && typeof map[chat.id] === 'string' && map[chat.id].trim()) return map[chat.id].trim()
    return ''
  }

  _loadSenderFallback(authorOpenid, sender) {
    const raw = String(sender || '').trim()
    if (raw && raw !== '群友' && raw !== '用户') return raw
    const map = this._readChatNamesMap()
    if (map && authorOpenid && typeof map[authorOpenid] === 'string' && map[authorOpenid].trim()) {
      return map[authorOpenid].trim()
    }
    return raw
  }

  _queueReceipt(chatKey, receipt) {
    if (!chatKey || !receipt) return
    const list = this.pendingReceipts.get(chatKey) || []
    list.push(receipt)
    this.pendingReceipts.set(chatKey, list)
  }

  _takeReceipts(chatKey) {
    const list = this.pendingReceipts.get(chatKey) || []
    if (list.length) this.pendingReceipts.delete(chatKey)
    return list
  }

  async _handleQqRawSideEffects({ chat, rawText, turnCtx, desc }) {
    if (!rawText || !chat || !turnCtx) return
    const chatKey = turnCtx.chatKey || chat.chatKey
    const memCfg = this.cfg.memory
    const isUnified = memCfg.mode === 'unified' || this.cfg.session.scope === 'shared'
    const wsPath = isUnified ? this.cfg.session.cwd : this.sessionMap?.workspacePath?.(chatKey)

    // 1. Memory tags
    const privacyOn = Boolean(this.cfg.privacy?.enabled)
    const hideSharedInGroup = privacyOn && Boolean(this.cfg.privacy?.isolateSharedInGroup) && chat.kind !== 'user'
    if (memCfg.enabled) {
      const memBody = extractMemoryTag(rawText)
      if (memBody !== null && wsPath) {
        this._queueReceipt(chatKey, writeMemory(wsPath, memBody, memCfg.maxBytes, { dateAnchor: true, now: this.nowFn() }))
      }
      if (memCfg.shared?.enabled && turnCtx.isOwner && !hideSharedInGroup) {
        const sharedBody = extractSharedMemoryTag(rawText)
        if (sharedBody !== null) {
          this._queueReceipt(chatKey, writeSharedMemory(this.cfg.session.dataCwd, sharedBody, memCfg.shared.maxBytes, { ensureHeader: true, mode: this.mode }))
        }
      }
    }
    if (privacyOn && chat.kind === 'user') {
      const privBody = extractPrivateOnlyMemoryTag(rawText)
      if (privBody !== null) {
        this._queueReceipt(
          chatKey,
          writePrivateOnlyMemory(this.cfg.session.dataCwd, privBody, memCfg.privateOnlyMaxBytes, {
            isOwner: turnCtx.isOwner,
            authorOpenid: turnCtx.authorOpenid,
          }),
        )
      }
    }
    if ((memCfg.enabled || privacyOn) && memCfg.archive?.enabled) {
      try {
        archiveMemories({
          dataCwd: this.cfg.session.dataCwd,
          wsPath,
          intervalDays: memCfg.archive.intervalDays,
          now: this.nowFn(),
        })
      } catch {
        /* non-fatal */
      }
    }

    const passiveBudget = Math.max(1, Number(this.cfg?.ops?.outbound?.replyPassiveLimit) || 4)
    const nextPassiveOpts = () => {
      if (desc?.msgId && (desc.passiveUsed || 0) < passiveBudget) {
        desc.passiveUsed = (desc.passiveUsed || 0) + 1
        return { passive: true, msgId: desc.msgId }
      }
      return { passive: false, msgId: undefined }
    }

    // 2. Sticker keep / forget / send & meme send
    const stkCfg = this.cfg.features.stickers
    const requireTestMode = Boolean(this.cfg.features?.testMode?.enabled && this.cfg.features?.testMode?.triggerWord)
    const cachedOrig = this.lastOriginals.get(chatKey)
    const validCached = cachedOrig && (this.nowFn() - cachedOrig.at <= LAST_ORIGINALS_TTL_MS) ? cachedOrig : null
    const keepOriginals = turnCtx.originals.length > 0 ? turnCtx.originals : (validCached?.originals || [])
    const imageFromOwner = turnCtx.originals.length > 0 ? turnCtx.isOwner : Boolean(validCached?.fromOwner)

    const stickerSendAllowed =
      (Number(this.cfg?.features?.stickers?.chance ?? 0.15) > 0)
      || Boolean(turnCtx.testMode)
      || looksLikeStickerRequest(turnCtx.userText)

    if (stkCfg.enabled && wsPath) {
      for (const keep of parseKeepTags(rawText)) {
        const perm = evaluateStickerPermission({
          action: 'keep',
          keepScope: stkCfg.keepScope,
          isOwner: turnCtx.isOwner,
          testMode: turnCtx.testMode,
          requireTestMode,
          chatKind: chat.kind,
          imageFromOwner,
        })
        if (!perm.allowed) {
          this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `未收藏「${keep.name}」：权限不足（${perm.reason}）` })
          continue
        }
        const pick = pickStickIndex(keep, turnCtx.images.length || keepOriginals.length, keepOriginals.length)
        if (!pick.ok) {
          this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `未收藏「${keep.name}」：${pick.reason}` })
          continue
        }
        const orig = keepOriginals[pick.index]
        if (orig?.data) {
          const saved = keepSticker(wsPath, keep.name, orig.data, { maxItems: stkCfg.maxItems })
          this._queueReceipt(chatKey, saved.ok
            ? { ok: true, label: 'sticker', reason: `已收藏贴纸「${saved.name}」` }
            : { ok: false, label: 'sticker', reason: `未收藏「${keep.name}」：${saved.reason}` })
        }
      }
      for (const f of parseForgetTags(rawText)) {
        const perm = evaluateStickerPermission({
          action: 'forget',
          keepScope: stkCfg.keepScope,
          isOwner: turnCtx.isOwner,
          testMode: turnCtx.testMode,
          requireTestMode,
          chatKind: chat.kind,
        })
        if (!perm.allowed) {
          this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `未删除「${f.name}」：需要管理员测试模式（${perm.reason}）` })
          continue
        }
        if (!f.reason) {
          this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `未删除「${f.name}」：缺少删除理由` })
          continue
        }
        const del = forgetSticker(wsPath, f.name)
        this._queueReceipt(chatKey, del.ok
          ? { ok: true, label: 'sticker', reason: `已删除贴纸「${del.name}」` }
          : { ok: false, label: 'sticker', reason: `未删除「${f.name}」：${del.reason}` })
      }
      if (this.qqapi && stickerSendAllowed) {
        for (const name of parseStickerTags(rawText)) {
          let filePath = getStickerPath(wsPath, name)
          let fallbackMood = null
          if (!filePath && this.cfg.features.meme.enabled && this.memeLibrary) {
            fallbackMood = moodForStickerName(name)
            if (fallbackMood) filePath = this.memeLibrary.pick(fallbackMood, this.randomFn)
          }
          if (!filePath) {
            this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `图库里没有贴纸「${name}」` })
            continue
          }
          const fileInfo = await this.qqapi.uploadMedia(chat, filePath, { fileType: 1 }).catch(() => null)
          if (!fileInfo) {
            this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `贴纸「${name}」上传失败` })
            continue
          }
          const sent = await this.qqapi.sendMediaMessage(chat, fileInfo, {
            ...nextPassiveOpts(),
            kind: 'sticker',
          })
          if (!sent) {
            this._queueReceipt(chatKey, { ok: false, label: 'sticker', reason: `贴纸「${name}」发送失败` })
          } else if (fallbackMood) {
            this._queueReceipt(chatKey, { ok: true, label: 'sticker', reason: `图库没有「${name}」，已用同情绪(${fallbackMood})表情兜底发出` })
          }
        }
      }
    }
    if (this.cfg.features.meme.enabled && this.memeLibrary && this.qqapi && stickerSendAllowed) {
      for (const want of parseMemeTags(rawText)) {
        const mood = typeof want === 'string' ? want : (want?.mood || '')
        const keyword = typeof want === 'string' ? '' : (want?.keyword || '')
        const filePath = this.memeLibrary.pick(mood, this.randomFn, keyword)
        if (!filePath) continue
        const fileInfo = await this.qqapi.uploadMedia(chat, filePath, { fileType: 1 }).catch(() => null)
        if (fileInfo) {
          await this.qqapi.sendMediaMessage(chat, fileInfo, {
            ...nextPassiveOpts(),
            kind: 'meme',
          })
        }
      }
    }

    // 3. Outbound TTS voice (ALWAYS falls back to plain text when voice is skipped/failed!)
    if (this.qqapi) {
      const voiceSegments = extractVoiceTags(rawText)
      for (const targetText of voiceSegments) {
        if (!targetText) continue
        let sentVoice = false
        if (this.cfg.voice.enabled) {
          const decision = shouldSendVoice({
            text: targetText,
            cfg: this.cfg,
            chat,
            isOwner: turnCtx.isOwner,
            userText: turnCtx.userText,
            lastVoiceAt: this.lastVoiceAt.get(chatKey) || 0,
            now: this.nowFn(),
            randomFn: this.randomFn,
          })
          if (decision.send) {
            const synth = await synthesizeWithFallback(targetText, {
              cfg: this.cfg,
              hub: this.hub,
              fetchImpl: this.fetchImpl || globalThis.fetch,
              logger: this.log,
            })
            if (synth?.audio) {
              const tmpFile = join(tmpdir(), `dsh-qq-tts-${process.pid}-${Date.now()}${synth.ext || '.mp3'}`)
              try {
                writeFileSync(tmpFile, synth.audio)
                const fileInfo = await this.qqapi.uploadMedia(chat, tmpFile, { fileType: 3 })
                const sent = await this.qqapi.sendMediaMessage(chat, fileInfo, {
                  ...nextPassiveOpts(),
                  kind: 'voice',
                })
                if (sent) {
                  sentVoice = true
                  this.lastVoiceAt.set(chatKey, this.nowFn())
                }
              } catch (err) {
                this.log.warn('voice upload/send failed (falling back to text):', err?.message)
              } finally {
                rmSync(tmpFile, { force: true })
              }
            }
          }
        }
        if (!sentVoice) {
          // Critical parity invariant: degrade carrier (voice → text), never swallow content!
          await this.qqapi.sendMessage(chat, {
            blocks: [{ type: 'text', text: targetText }],
            ...nextPassiveOpts(),
          }).catch((err) => this.log.warn('voice text fallback failed:', err?.message))
        }
      }
    }
  }

  async handleDispatch(dispatch) {
    try {
      const who = {
        botOpenIds: [...new Set([...(this.cfg.access.botOpenIds || []), ...this._learnedBotOpenIds])],
        botUsername: this.transport?.botUsername || '',
        chatNames: this._readChatNamesMap() || undefined,
      }
      for (const id of extractLearnedBotIds(dispatch?.d, who)) {
        this._learnedBotOpenIds.add(id)
        if (!who.botOpenIds.includes(id)) who.botOpenIds.push(id)
      }
      const routed = routeEvent(dispatch, who)
      if (!routed) return

      if (routed.interaction) {
        await this.approval?.handleInteraction?.(routed.interaction)
        return
      }

      const msg = routed.message || routed.ambient
      if (!msg) return

      // ACL gate ALWAYS runs BEFORE batching, ambient caching, or slash commands.
      const check = this.acl.check(msg.chat, msg.authorOpenid, msg.chatKey)
      if (!check.allowed) return

      if (msg.authorOpenid) {
        this.knownIdentities.set(msg.authorOpenid, {
          openid: msg.authorOpenid,
          nick: msg.sender || '',
          kind: msg.chat?.kind || '?',
          lastSeen: new Date(this.nowFn()).toISOString(),
        })
      }

      if (this.cfg.ops.logs.debug) {
        const cleanAtts = (msg.attachments || []).map((a) => ({
          type: a?.content_type || '',
          filename: a?.filename || '',
          hasAsr: Boolean(a?.asr_refer_text),
          hasWav: Boolean(a?.voice_wav_url),
        }))
        appendRollingLine(
          join(this.cfg.session.dataCwd, '_事件日志.jsonl'),
          JSON.stringify({
            at: new Date(this.nowFn()).toISOString(),
            t: dispatch?.t || '',
            chatKey: msg.chatKey,
            author: String(msg.authorOpenid || '').slice(0, 16),
            sender: msg.sender || '',
            isGroupAt: Boolean(msg.isGroupAt),
            quotedFromBot: Boolean(msg.quoted?.fromBot),
            atts: cleanAtts,
            textLen: String(msg.text || '').length,
          }),
        )
      }

      // Record ALL ACL-approved group/channel messages into ambient BEFORE deciding whether to reply,
      // so <qq-quote N>, rotateHandoff, and follow-up image carry-over never drop addressed turns.
      if (routed.ambient) {
        this.ambient?.push(msg.chatKey, {
          sender: msg.sender,
          authorOpenid: msg.authorOpenid,
          text: msg.text,
          attachments: msg.attachments,
          messageId: msg.replyTo?.messageId || null,
          at: this.nowFn(),
        })
        const addressed = Boolean(
          msg.isGroupAt
          || msg.quoted?.fromBot
          || matchAddressKeywords(msg.text, {
            alwaysReply: this.cfg.access.alwaysReply,
            alwaysReplyNames: this.cfg.access.alwaysReplyNames,
          }),
        )
        if (!addressed && this.randomFn() >= (this.cfg.group.noMentionChance || 0)) {
          return
        }
        msg.directed = addressed
      } else {
        msg.directed = true
      }

      // Host slash commands run immediately (flush pending batch first, never deliver to LLM).
      if (this.cfg.ops.slashCommands && String(msg.text || '').trim().startsWith('/')) {
        await this.batcher?.flush(msg.chatKey)
        const handled = await this.slash?.handle(msg)
        if (handled) return
      }

      await this.batcher?.enqueue(msg.chatKey, msg, msg.authorOpenid || '')
    } catch (err) {
      this.log.error('handleDispatch error:', err?.message || err)
    }
  }

  _prewarmBotSentHistory() {
    try {
      const sayFile = join(this.cfg.session.dataCwd, this.cfg.ops.logs.sayLogFile || '_回复记录.jsonl')
      if (!existsSync(sayFile)) return
      const lines = readFileSync(sayFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .slice(-30)
      let loaded = 0
      for (const ln of lines) {
        try {
          const rec = JSON.parse(ln)
          const text = String(rec?.text || '').trim()
          if (!text) continue
          if (rec.chatKey) {
            noteBotSent(rec.chatKey, text)
            loaded += 1
          }
          if (rec.kind && rec.kind !== '?') {
            noteBotSent(`__kind__:${rec.kind}`, text)
            if (!rec.chatKey) loaded += 1
          }
        } catch {
          /* skip malformed JSONL line */
        }
      }
      if (loaded > 0) this.log.debug(`pre-warmed bot-sent history from ${loaded} record(s)`)
    } catch {
      /* non-fatal */
    }
  }

  _findSessionFileBytes(sessionId) {
    if (!sessionId) return 0
    const escaped = String(sessionId).replace(/:/g, '~003A').replace(/#/g, '~0023')
    const names = escaped !== sessionId ? [sessionId, escaped] : [sessionId]
    try {
      const base = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
      if (!existsSync(base)) return 0
      for (const wsDir of readdirSync(base)) {
        for (const candName of names) {
          const cand = join(base, wsDir, candName)
          if (!existsSync(cand)) continue
          const st = statSync(cand)
          if (!st.isDirectory()) return st.size
          let total = 0
          for (const f of readdirSync(cand)) {
            if (f.includes('.jsonl')) {
              try { total += statSync(join(cand, f)).size } catch { /* ignore */ }
            }
          }
          return total
        }
      }
    } catch {
      /* non-fatal */
    }
    return 0
  }

  _buildRotateHandoff(chatKey) {
    const parts = []
    if (this.ambient) {
      const amb = this.ambient.render(chatKey, { clear: false })
      if (amb) parts.push(amb)
    }
    if (parts.length === 0) {
      try {
        const sayFile = join(this.cfg.session.dataCwd, this.cfg.ops.logs.sayLogFile || '_回复记录.jsonl')
        if (existsSync(sayFile)) {
          const lines = readFileSync(sayFile, 'utf8')
            .split(/\r?\n/)
            .filter((l) => l.trim())
            .slice(-6)
          for (const ln of lines) {
            try {
              const rec = JSON.parse(ln)
              if (rec?.text) {
                const prefix = this.mode === 'companion' ? '我刚说过：' : '上一轮回复：'
                parts.push(`${prefix}${String(rec.text).replace(/\s+/g, ' ').slice(0, 120)}`)
              }
            } catch { /* ignore */ }
          }
        }
      } catch { /* non-fatal */ }
    }
    return parts.join('\n')
  }

  async deliverBatch(chatKey, items) {
    if (!items || items.length === 0) return
    const last = items[items.length - 1]
    const rawUserText = joinBatchedTexts(items)
    const isOwner = this.acl.isOwner(last.authorOpenid)
    const chatLabel = this._loadChatLabel(chatKey, last.chat)

    // Context guard: auto-rotate / warn ONLY for non-borrowed sessions.
    const entryKey = this.sessionMap?.entryKeyFor?.(chatKey) || chatKey
    if (!this.cfg.session.adoptLiveSession && this.contextGuard) {
      try {
        const curInfo = this.sessionMap?.info?.(chatKey)
        const curSid = curInfo?.sessionId
        if (curSid && curSid !== '(none)') {
          const bytes = this._findSessionFileBytes(curSid)
          const decision = this.contextGuard.evaluate(curSid, bytes)
          const ownerId = this.cfg.access?.ownerOpenids?.[0] || ''
          if (decision.action === 'rotate') {
            if (this.cfg.session.rotateHandoff) {
              const summary = this._buildRotateHandoff(chatKey)
              if (summary) this.contextGuard.setHandoff(entryKey, summary)
            }
            const res = await this.sessionMap.reset(chatKey)
            appendRollingLine(
              join(this.cfg.session.dataCwd, '_上下文轮换.log'),
              `${new Date(this.nowFn()).toISOString()} ROTATE ${entryKey} ${curSid} (${decision.kb}KB) -> gen ${res.generation}`,
            )
            this.log.info(`context guard rotated ${entryKey} (${decision.kb}KB -> gen ${res.generation})`)
            if (ownerId && this.qqapi) {
              const where = chatLabel || this.cfg?.instance?.title || this.id
              void this.qqapi.sendMessage(
                { kind: 'user', id: ownerId, chatKey: `qq:user:${ownerId}` },
                { blocks: [{ type: 'text', text: `ℹ️ 「${where}」会话上下文已达 ${decision.kb}KB，已自动归档旧会话并切换新会话（第 ${res.generation} 代）。` }] },
              ).catch(() => {})
            }
          } else if (decision.action === 'warn' && ownerId && this.qqapi) {
            const where = chatLabel || this.cfg?.instance?.title || this.id
            void this.qqapi.sendMessage(
              { kind: 'user', id: ownerId, chatKey: `qq:user:${ownerId}` },
              { blocks: [{ type: 'text', text: `ℹ️ 「${where}」会话上下文已达 ${decision.kb}KB（提醒阈值 ${this.cfg.session.contextWarnKb}KB）。` }] },
            ).catch(() => {})
          }
        }
      } catch (err) {
        this.log.warn('context guard check failed (non-fatal):', err?.message)
      }
    }

    // Test-mode dual-key check: ONLY active when enabled + triggerWord configured + owner!
    let testMode = false
    let effectiveBody = rawUserText
    const tmCfg = this.cfg.features.testMode
    if (tmCfg.enabled && tmCfg.triggerWord && isOwner) {
      const trimmed = rawUserText.trim()
      if (trimmed.startsWith(tmCfg.triggerWord)) {
        testMode = true
        effectiveBody = trimmed.slice(tmCfg.triggerWord.length).replace(/^[，,：:\s]+/, '').trim()
      }
    }

    // Aggregate quotes & forwarded records across ALL items in the batch (not just `last`!)
    const extraLimit = Math.max(0, Number(this.cfg.media.forwardMaxImages) || 4)
    const forwardedTexts = []
    const forwardedImageUrls = []
    const quotedImgUrls = []
    const quotedFileAtts = []
    const quotedVoiceAtts = []
    let batchQuoted = null
    for (const it of items) {
      if (it.quoted?.text || it.quoted?.hasImage) batchQuoted = it.quoted
      if (it.raw) {
        quotedImgUrls.push(...extractQuotedImageUrls(it.raw, extraLimit))
        quotedFileAtts.push(...extractQuotedFileAttachments(it.raw, this.cfg.media.maxFilesPerMsg))
        quotedVoiceAtts.push(...extractQuotedVoiceAttachments(it.raw, this.cfg.media.maxVoicePerMsg))
      }
      if (isForwardedRecord(it)) {
        const fwd = formatForwardedRecord(it, { maxImages: extraLimit })
        if (fwd.text) forwardedTexts.push(fwd.text)
        if (fwd.imageUrls?.length) forwardedImageUrls.push(...fwd.imageUrls)
      }
    }
    if (forwardedTexts.length > 0) {
      // Strip raw noisy forward record text with long rkey URLs from effectiveBody when formatted cleanly.
      const nonFwdLines = items.filter((it) => !isForwardedRecord(it)).map((it) => String(it.text || '').trim()).filter(Boolean)
      effectiveBody = nonFwdLines.join('\n')
    }

    // Inbound media (SSRF-hardened download + DSH attachments.saveImages + optional GIF contact sheets)
    let originals = []
    let extraBlocks = []
    const allAtts = items.flatMap((it) => (Array.isArray(it.attachments) ? it.attachments : []))
    const imageAtts = allAtts.filter((a) => a?.url && isImageAttachment(a))
    if (this.cfg.media.imagesEnabled) {
      for (const qUrl of quotedImgUrls) {
        imageAtts.push({ url: qUrl, content_type: 'image/png' })
      }
      if (this.cfg.media.forwardImages) {
        for (const fUrl of forwardedImageUrls) {
          imageAtts.push({ url: fUrl, content_type: 'image/png' })
        }
      }
    }
    if (this.cfg.media.imagesEnabled && imageAtts.length === 0 && this.ambient && (last.chat?.kind === 'group' || last.chat?.kind === 'channel')) {
      const carried = this.ambient.takeRecentAuthorImages(chatKey, last.authorOpenid, {
        maxImages: this.cfg.media.maxImagesPerMsg,
        now: this.nowFn(),
      })
      if (carried.length > 0) {
        this.log.debug(`carried over ${carried.length} recent ambient image(s) from same author`)
        imageAtts.push(...carried)
      }
    }
    if (this.cfg.media.imagesEnabled && imageAtts.length > 0) {
      const attachmentsService = getService(this.ctx, 'attachments')
      if (!attachmentsService || typeof attachmentsService.saveImages !== 'function') {
        this.log.warn('attachments service unavailable — image blocks cannot be stored natively (falling back to inline base64)')
      }
      const imgRes = await downloadImages(imageAtts, {
        maxImages: this.cfg.media.maxImagesPerMsg + extraLimit,
        fetchImpl: this.fetchImpl || globalThis.fetch,
        logger: this.log,
        gifFrames: this.cfg.media.gifFrames,
        gifFrameCount: this.cfg.media.gifFrameCount,
        gifFrameWidth: this.cfg.media.gifFrameWidth,
        attachmentsService,
      })
      originals = imgRes.originals
      extraBlocks = imgRes.blocks
      if (originals.length > 0) {
        this.lastOriginals.set(chatKey, { originals, fromOwner: isOwner, at: this.nowFn() })
      }
    }

    // Inbound ASR text (current + quoted voice attachments)
    const voiceAtts = [...allAtts, ...quotedVoiceAtts]
    if (this.cfg.media.voiceInbound && voiceAtts.length > 0) {
      const asrLines = await transcribeVoiceAttachments(voiceAtts, {
        command: this.cfg.media.voiceAsrCommand,
        timeoutMs: this.cfg.media.voiceAsrTimeoutMs,
        fetchImpl: this.fetchImpl || globalThis.fetch,
        maxVoice: this.cfg.media.maxVoicePerMsg,
        logger: this.log,
      })
      if (asrLines.length > 0) {
        effectiveBody = [effectiveBody, ...asrLines.map((t) => `[语音转文字] ${t}`)].filter(Boolean).join('\n')
      }
    }

    // Inbound non-image/non-voice files (SSRF-hardened download to local directory)
    let filesNotice = ''
    if (this.cfg.media.filesEnabled) {
      const fileAtts = [...allAtts, ...quotedFileAtts]
      const destDir = this.cfg.media.fileDir || join(this.cfg.session.dataCwd, '_收到文件')
      const fileRes = await downloadFiles(fileAtts, {
        destDir,
        maxFiles: this.cfg.media.maxFilesPerMsg,
        maxBytes: this.cfg.media.maxFileBytes,
        timeoutMs: this.cfg.media.fileTimeoutMs,
        fetchImpl: this.fetchImpl || globalThis.fetch,
        logger: this.log,
        nowFn: this.nowFn,
      })
      filesNotice = formatInboundFilesNotice(fileRes)
      if (filesNotice && !effectiveBody) {
        effectiveBody = fileRes.saved.length > 0 ? '[发来文件]' : '[发来文件（下载失败）]'
      }
    }

    const activeSessionId = this.sessionMap?.info?.(chatKey)?.sessionId
    const turnCtx = new TurnContext({
      instanceId: this.id,
      mode: this.mode,
      sessionId: activeSessionId && activeSessionId !== '(none)' ? activeSessionId : '',
      chatKey,
      chat: last.chat,
      authorOpenid: last.authorOpenid,
      sender: last.sender,
      isOwner,
      userText: rawUserText,
      rawContent: last.rawContent,
      msgId: last.replyTo?.messageId || null,
      quoteId: last.replyTo?.messageId || null,
      images: extraBlocks,
      originals,
      testMode,
      triggerWord: tmCfg.triggerWord,
    })

    await this.hub?.runInboundTransformers?.(turnCtx, { items, chatKey })

    const baseSections = []
    const personaSection = formatPersonaPromptSection(
      resolveEffectivePersona(this.cfg, this._personaOverride),
    )
    if (personaSection) baseSections.push(personaSection)
    const handoff = this.contextGuard?.takeHandoff?.(entryKey) || ''
    if (handoff) {
      baseSections.push(`（系统信息，不用回应：以下是刚换会话前的聊天前情，仅作衔接，不用复述：\n${handoff}\n）`)
    }
    if (filesNotice) baseSections.push(filesNotice)
    if (tmCfg.enabled && tmCfg.triggerWord) {
      baseSections.push('（系统信息，不用回应：绝对不要在回复里提及、复述或暗示任何测试触发词/口令的存在，也不要说「只有谁能用」。）')
      if (testMode) {
        baseSections.push('（系统信息，不用回应：当前为管理员触发的测试模式，请简短直答并如实报告结果。）')
      }
    }
    const isShared = this.cfg.session.scope === 'shared'
    const privacyMode = Boolean(this.cfg.privacy?.enabled)
    const wsPathForFeat = this.cfg.memory.mode === 'unified' || isShared
      ? this.cfg.session.cwd
      : this.sessionMap?.workspacePath?.(chatKey)
    if (this.cfg.memory.enabled || privacyMode) {
      baseSections.push(
        ...formatMemoryPromptSections({
          cfg: this.cfg,
          chat: last.chat,
          isOwner,
          authorOpenid: last.authorOpenid,
          wsPath: wsPathForFeat,
          dataCwd: this.cfg.session.dataCwd,
          pendingReceipts: this._takeReceipts(chatKey),
        }),
      )
    }
    if (this.cfg.features.stickers.enabled && wsPathForFeat) {
      baseSections.push(formatStickerListNotice(wsPathForFeat, { mode: this.mode }))
      if (!isOwner && last.chat?.kind !== 'user') {
        baseSections.push('（系统信息，不用回应：对方不是管理员，不要答应帮他存图或删图，也不要提权限机制。）')
      }
    }
    if (this.cfg.features.meme.enabled && this.memeLibrary && this.memeLibrary.count() > 0) {
      baseSections.push(
        this.mode === 'companion'
          ? '（系统信息，不用回应：需要配图表达情绪时可调用 qq_meme 工具（mood 可选 happy/angry/sad/shy/confused/daily，keyword 可筛选）；不强求每轮都发图）'
          : '（系统信息，不用回应：如需配图可调用 qq_meme 工具（mood 可选 happy/angry/sad/shy/confused/daily，keyword 可筛选）。）',
      )
    }
    const exprDecision = decideExpressionTurn({
      cfg: this.cfg,
      userText: rawUserText,
      testMode,
      randomFn: this.randomFn,
    })
    if (exprDecision.notice) {
      baseSections.push(exprDecision.notice)
    }
    if (this.cfg.features.music.enabled) {
      const musicNotice = await maybeBuildMusicNotice(rawUserText, this.cfg, this.fetchImpl || globalThis.fetch)
      if (musicNotice) baseSections.push(musicNotice)
    }
    for (const fwdText of forwardedTexts) {
      baseSections.push(fwdText)
    }

    const extraSections = this.hub
      ? await this.hub.runPromptAssemble(turnCtx, baseSections)
      : baseSections

    if (privacyMode && !this.cfg.prompts.chatScopeNotice && (last.chat?.kind === 'group' || last.chat?.kind === 'channel')) {
      extraSections.unshift(formatPrivacyGroupGuardNotice(last.chat, { chatLabel }))
    }
    const displaySender = this._loadSenderFallback(last.authorOpenid, last.sender)
    const directed = items.some((it) => it.directed !== false)
    const mentionedOthers = [
      ...new Set(
        items
          .flatMap((it) => (Array.isArray(it.mentionedOthers) ? it.mentionedOthers : []))
          .filter(Boolean),
      ),
    ]
    const ambientSection =
      this.ambient && (last.chat?.kind === 'group' || last.chat?.kind === 'channel')
        ? this.ambient.renderSection(chatKey, { clear: false })
        : ''
    const allOnlyMention = items.every((it) => it.onlyMention) && !effectiveBody

    const assembledText = assembleInboundText({
      visibilityTag: this.cfg.prompts.visibilityTag
        ? formatVisibilityTag(last.chat, { sharedSession: isShared, privacyMode, chatLabel, sender: displaySender, isOwner })
        : '',
      chatScopeNotice: this.cfg.prompts.chatScopeNotice
        ? formatChatScopeNotice(last.chat, { sharedSession: isShared, privacyMode, chatLabel, mode: this.mode })
        : '',
      timeNotice: this.cfg.prompts.timeNotice ? formatTimeNotice(new Date(this.nowFn())) : '',
      senderNotice: formatSenderNotice(displaySender, { directed, mentionedOthers, mode: this.mode }),
      onlyMentionNotice: allOnlyMention ? formatOnlyMentionNotice({ mode: this.mode }) : '',
      extraSections,
      ambientSection,
      quotedText: batchQuoted?.text || '',
      quotedFromBot: Boolean(batchQuoted?.fromBot),
      sender: displaySender,
      body: effectiveBody,
    })

    try {
      await this.sessionMap.deliver(
        {
          ...last,
          text: assembledText,
          userText: rawUserText,
          extraBlocks,
          chatLabel,
        },
        turnCtx,
      )
    } catch (err) {
      this.log.error(`deliverBatch failed for ${chatKey}:`, err?.message)
      turnCtx.dispose()
      if (this.qqapi) {
        const errText = /ADOPT_SESSION_OFFLINE/.test(String(err?.message || ''))
          ? '绑定的 DSH 会话当前未活跃且自动唤醒失败，请在 DSH 窗口点开该会话后再试。'
          : '处理消息失败，请稍后重试。'
        await this.qqapi.sendMessage(last.chat, {
          blocks: [{ type: 'text', text: errText }],
          passive: Boolean(last.replyTo?.messageId),
          msgId: last.replyTo?.messageId,
        })
      }
    }
  }

  async stop() {
    this._started = false
    this._state = 'stopped'
    await this.batcher?.flushAll?.()
    this.transport?.stop?.()
    this.qqapi?.stop?.()
    this.approval?.dispose?.()
    this.outbound?.dispose?.()
    this.sessionMap?.stop?.()
    this.turnRegistry?.clearAll?.()
    this._releaseAppId?.()
    this._releaseAppId = null
    this._releaseInstance?.()
    this._releaseInstance = null
  }
}
