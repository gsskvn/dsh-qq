/**
 * Grouped configuration normalization and validation for `@gsskvn/dsh-qq`.
 *
 * Pure JS (zero external dependency) so it runs identically inside DSH and
 * standalone `node --test`.
 */

import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export const INSTANCE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const CREDENTIAL_PREFIX_RE = /^[A-Z][A-Z0-9_]*$/
export const VALID_MODES = new Set(['companion', 'mirror', 'assistant'])
export const VALID_SCOPES = new Set(['per-chat', 'shared'])
export const VALID_MEMORY_MODES = new Set(['per-chat', 'unified'])
export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'max'])
export const VALID_KEEP_SCOPES = new Set(['owner-only', 'owner-images', 'anyone'])

const MODE_DEFAULTS = {
  companion: {
    adoptLiveSession: false,
    progressMarkers: false,
    contextRotateKb: 350,
    memoryEnabled: true,
    sharedMemoryEnabled: true,
    stickersEnabled: true,
    kaomojiEnabled: true,
    voiceEnabled: false,
    testModeEnabled: false,
  },
  mirror: {
    adoptLiveSession: true,
    progressMarkers: true,
    contextRotateKb: 0,
    memoryEnabled: false,
    sharedMemoryEnabled: false,
    stickersEnabled: false,
    kaomojiEnabled: false,
    voiceEnabled: false,
    testModeEnabled: false,
  },
  assistant: {
    adoptLiveSession: false,
    progressMarkers: false,
    contextRotateKb: 350,
    memoryEnabled: false,
    sharedMemoryEnabled: false,
    stickersEnabled: false,
    kaomojiEnabled: false,
    voiceEnabled: false,
    testModeEnabled: false,
  },
}

function asObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

function asBool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback
}

function asNum(v, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function asStr(v, fallback = '') {
  return typeof v === 'string' ? v : fallback
}

function asStrList(v, fallback = []) {
  if (!Array.isArray(v)) return [...fallback]
  return v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
}

export function expandHome(inputPath) {
  const s = String(inputPath || '').trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
  return s
}

/**
 * Derive credential store refs for an instance.
 * `credentialPrefix` overrides the full prefix (excluding `_APP_ID` / `_APP_SECRET`).
 */
export function resolveCredentialRefs(cfg) {
  const custom = String(cfg?.account?.credentialPrefix || '').trim()
  const prefix = custom
    ? custom.toUpperCase()
    : `DSH_QQ_${String(cfg?.instance?.id || 'default').replace(/-/g, '_').toUpperCase()}`
  if (!CREDENTIAL_PREFIX_RE.test(prefix)) {
    throw new Error(`Invalid credential prefix "${prefix}": must match ${CREDENTIAL_PREFIX_RE}`)
  }
  return {
    prefix,
    appIdRef: `${prefix}_APP_ID`,
    appSecretRef: `${prefix}_APP_SECRET`,
  }
}

export function normalizeConfig(raw = {}) {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('Config must be an object')
  }

  const r = asObj(raw)
  const instIn = asObj(r.instance)
  const accIn = asObj(r.account)
  const sesIn = asObj(r.session)
  const prmIn = asObj(r.prompts)
  const acsIn = asObj(r.access)
  const memIn = asObj(r.memory)
  const memSharedIn = asObj(memIn.shared)
  const memArchIn = asObj(memIn.archive)
  const prvIn = asObj(r.privacy)
  const mediaIn = asObj(r.media)
  const voiceIn = asObj(r.voice)
  const grpIn = asObj(r.group)
  const featIn = asObj(r.features)
  const stkIn = asObj(featIn.stickers)
  const memeIn = asObj(featIn.meme)
  const kaoIn = asObj(featIn.kaomoji)
  const musIn = asObj(featIn.music)
  const tstIn = asObj(featIn.testMode)
  const opsIn = asObj(r.ops)
  const apvIn = asObj(opsIn.approval)
  const rstIn = asObj(opsIn.restart)
  const logIn = asObj(opsIn.logs)
  const outIn = asObj(opsIn.outbound)

  const id = asStr(instIn.id, 'default').trim()
  if (!INSTANCE_ID_RE.test(id)) {
    throw new Error(
      `Invalid instance.id "${instIn.id}": must match ${INSTANCE_ID_RE} (lowercase letters, digits, single hyphens only — underscores are disallowed to prevent credential collisions)`,
    )
  }

  const mode = asStr(instIn.mode, 'assistant').trim()
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid instance.mode "${mode}": expected companion | mirror | assistant`)
  }
  const md = MODE_DEFAULTS[mode]

  // Guard against YAML unquoted numeric AppID (if caller passes account.id directly for tests/debug).
  if (accIn.id !== undefined && typeof accIn.id !== 'string') {
    throw new Error('account.id must be a quoted string (numbers lose precision in YAML)')
  }
  const accountId = asStr(accIn.id, '').trim()
  const accountSecret = asStr(accIn.secret, '')
  const accountSecretEnv = asStr(accIn.secretEnv, '').trim()
  if (accountSecret && accountSecretEnv) {
    throw new Error('account.secret and account.secretEnv are mutually exclusive')
  }

  const credentialPrefix = asStr(accIn.credentialPrefix, '').trim()
  if (credentialPrefix && !CREDENTIAL_PREFIX_RE.test(credentialPrefix.toUpperCase())) {
    throw new Error(`Invalid account.credentialPrefix "${credentialPrefix}"`)
  }

  const reasoningEffort = asStr(sesIn.reasoningEffort, 'low').trim()
  if (!VALID_EFFORTS.has(reasoningEffort)) {
    throw new Error(`Invalid session.reasoningEffort "${reasoningEffort}"`)
  }

  const scope = asStr(sesIn.scope, 'per-chat').trim()
  if (!VALID_SCOPES.has(scope)) {
    throw new Error(`Invalid session.scope "${scope}": expected per-chat | shared`)
  }

  const defaultMemMode = scope === 'shared' ? 'unified' : 'per-chat'
  const memoryMode = asStr(memIn.mode, defaultMemMode).trim()
  if (!VALID_MEMORY_MODES.has(memoryMode)) {
    throw new Error(`Invalid memory.mode "${memoryMode}": expected per-chat | unified`)
  }
  const defaultMemMaxBytes = memoryMode === 'unified' ? 12_288 : 3000

  const adoptLiveSession = asBool(sesIn.adoptLiveSession, md.adoptLiveSession)
  const contextRotateKb = adoptLiveSession
    ? 0 // Borrowed live web sessions MUST NEVER be auto-rotated.
    : asNum(sesIn.contextRotateKb, md.contextRotateKb, { min: 0 })

  const keepScope = asStr(stkIn.keepScope, 'owner-images').trim()
  if (!VALID_KEEP_SCOPES.has(keepScope)) {
    throw new Error(`Invalid features.stickers.keepScope "${keepScope}"`)
  }

  const rawCwd = asStr(sesIn.cwd, '~/dsh-qq-workspace').trim() || '~/dsh-qq-workspace'
  const cwd = resolve(expandHome(rawCwd))
  const dataDir = asStr(sesIn.dataDir, '').trim()
  const dataCwd = dataDir ? join(cwd, dataDir) : cwd

  const cfg = {
    instance: { id, mode, title: asStr(instIn.title, '').trim() },
    account: {
      id: accountId,
      secret: accountSecret,
      secretEnv: accountSecretEnv,
      credentialPrefix,
      sandbox: asBool(accIn.sandbox, true),
      transport: asStr(accIn.transport, 'websocket').trim() || 'websocket',
    },
    session: {
      cwd,
      dataDir,
      dataCwd,
      allowedSendDirs: asStrList(sesIn.allowedSendDirs, []).map((d) => resolve(expandHome(d))),
      scope,
      workspaceIsolation: asBool(sesIn.workspaceIsolation, scope !== 'shared'),
      agentPreset: asStr(sesIn.agentPreset, 'standard').trim() || 'standard',
      provider: asStr(sesIn.provider, 'deepseek-official').trim() || 'deepseek-official',
      model: asStr(sesIn.model, 'deepseek-flash').trim() || 'deepseek-flash',
      reasoningEffort,
      toolAllow: asStrList(sesIn.toolAllow, []),
      adoptLiveSession,
      processingTimeoutMs: asNum(sesIn.processingTimeoutMs, adoptLiveSession ? 0 : 120_000, { min: 0 }),
      maxQueue: Math.floor(asNum(sesIn.maxQueue, 8, { min: 1, max: 100 })),
      sessionIdleTimeoutMs: asNum(sesIn.sessionIdleTimeoutMs, 30 * 60_000, { min: 0 }),
      sessionKeep: Math.floor(asNum(sesIn.sessionKeep, 3)),
      contextWarn: asBool(sesIn.contextWarn, true),
      contextWarnKb: asNum(sesIn.contextWarnKb, 400, { min: 0 }),
      contextWarnCooldownH: asNum(sesIn.contextWarnCooldownH, 6, { min: 0 }),
      contextRotateKb,
      contextRotateCooldownMin: asNum(sesIn.contextRotateCooldownMin, 30, { min: 0 }),
      rotateHandoff: asBool(sesIn.rotateHandoff, true),
      rotateHandoffLines: Math.floor(asNum(sesIn.rotateHandoffLines, 12, { min: 0, max: 50 })),
      mirrorWebToQQ: asBool(sesIn.mirrorWebToQQ, false),
      pushWhenIdleOnly: asBool(sesIn.pushWhenIdleOnly, false),
      webIdleMs: asNum(sesIn.webIdleMs, 600_000, { min: 0 }),
    },
    prompts: {
      timeNotice: asBool(prmIn.timeNotice, mode === 'companion'),
      chatScopeNotice: asBool(prmIn.chatScopeNotice, mode === 'companion'),
      visibilityTag: asBool(prmIn.visibilityTag, true),
      chatNamesFile: asStr(prmIn.chatNamesFile, '').trim(),
      persona: asStr(prmIn.persona, '').trim(),
      personaRole: VALID_MODES.has(asStr(prmIn.personaRole, '').trim())
        ? asStr(prmIn.personaRole, '').trim()
        : mode,
    },
    access: {
      allowFrom: asStrList(acsIn.allowFrom, []),
      groupAllowFrom: asStrList(acsIn.groupAllowFrom, []),
      ownerOpenids: asStrList(acsIn.ownerOpenids, []),
      botOpenIds: asStrList(acsIn.botOpenIds, []),
      aclMaxPerMin: Math.floor(asNum(acsIn.aclMaxPerMin, 30, { min: 1, max: 600 })),
      alwaysReply: asStrList(acsIn.alwaysReply, []),
      alwaysReplyNames: asStrList(acsIn.alwaysReplyNames, []),
    },
    privacy: {
      enabled: asBool(prvIn.enabled, mode === 'companion'),
      isolateSharedInGroup: asBool(prvIn.isolateSharedInGroup, false),
    },
    memory: {
      enabled: asBool(memIn.enabled, md.memoryEnabled),
      mode: memoryMode,
      perChat: asBool(memIn.perChat, memoryMode !== 'unified'),
      injectMainInPrompt: asBool(memIn.injectMainInPrompt, true),
      maxBytes: Math.floor(asNum(memIn.maxBytes, defaultMemMaxBytes, { min: 256, max: 24_576 })),
      privateOnlyMaxBytes: Math.floor(asNum(memIn.privateOnlyMaxBytes, 4096, { min: 256, max: 12_288 })),
      shared: {
        enabled: asBool(memSharedIn.enabled, md.sharedMemoryEnabled),
        maxBytes: Math.floor(asNum(memSharedIn.maxBytes, 2600, { min: 256, max: 24_576 })),
      },
      archive: {
        enabled: asBool(memArchIn.enabled, false),
        intervalDays: Math.floor(asNum(memArchIn.intervalDays, 7, { min: 1 })),
      },
    },
    media: {
      imagesEnabled: asBool(mediaIn.imagesEnabled, true),
      maxImagesPerMsg: Math.floor(asNum(mediaIn.maxImagesPerMsg, 4, { min: 1, max: 16 })),
      forwardImages: asBool(mediaIn.forwardImages, true),
      forwardMaxImages: Math.floor(asNum(mediaIn.forwardMaxImages, 4, { min: 0, max: 16 })),
      gifFrames: asBool(mediaIn.gifFrames, true),
      gifFrameCount: Math.floor(asNum(mediaIn.gifFrameCount, 4, { min: 2, max: 8 })),
      gifFrameWidth: Math.floor(asNum(mediaIn.gifFrameWidth, 320, { min: 64, max: 1024 })),
      voiceInbound: asBool(mediaIn.voiceInbound, true),
      voiceAsrCommand: asStr(mediaIn.voiceAsrCommand, '').trim(),
      voiceAsrTimeoutMs: asNum(mediaIn.voiceAsrTimeoutMs, 60_000, { min: 1_000 }),
      maxVoicePerMsg: Math.floor(asNum(mediaIn.maxVoicePerMsg, 3, { min: 1, max: 10 })),
      filesEnabled: asBool(mediaIn.filesEnabled, mode !== 'companion'),
      fileDir: asStr(mediaIn.fileDir, '').trim()
        ? resolve(expandHome(asStr(mediaIn.fileDir, '').trim()))
        : '',
      maxFilesPerMsg: Math.floor(asNum(mediaIn.maxFilesPerMsg, 3, { min: 1, max: 10 })),
      maxFileBytes: Math.floor(asNum(mediaIn.maxFileBytes, 50 * 1024 * 1024, { min: 1024, max: 200 * 1024 * 1024 })),
      fileTimeoutMs: asNum(mediaIn.fileTimeoutMs, 60_000, { min: 5_000, max: 300_000 }),
    },
    voice: {
      enabled: asBool(voiceIn.enabled, md.voiceEnabled),
      allowInGroup: asBool(voiceIn.allowInGroup, false),
      chancePrivate: asNum(voiceIn.chancePrivate, 0.05, { min: 0, max: 1 }),
      chanceGroup: asNum(voiceIn.chanceGroup, 0, { min: 0, max: 1 }),
      minGapMin: asNum(voiceIn.minGapMin, 3, { min: 0 }),
      maxChars: Math.floor(asNum(voiceIn.maxChars, 160, { min: 10, max: 1000 })),
      chain: asStrList(voiceIn.chain, ['minimax', 'xiaomi', 'local', 'edge']),
      providers: asObj(voiceIn.providers),
    },
    group: {
      ambientContextSize: Math.floor(asNum(grpIn.ambientContextSize, 20, { min: 0, max: 100 })),
      noMentionChance: asNum(grpIn.noMentionChance, 0, { min: 0, max: 1 }),
      mentionAliases: asStrList(grpIn.mentionAliases, []),
    },
    features: {
      stickers: {
        enabled: asBool(stkIn.enabled, md.stickersEnabled),
        keepScope,
        maxItems: Math.floor(asNum(stkIn.maxItems, 60, { min: 1, max: 200 })),
        chance: asNum(stkIn.chance, 0.15, { min: 0, max: 1 }),
      },
      meme: {
        enabled: asBool(memeIn.enabled, false),
        libraryDir: asStr(memeIn.libraryDir, '').trim(),
      },
      kaomoji: {
        enabled: asBool(kaoIn.enabled, md.kaomojiEnabled),
        chance: asNum(kaoIn.chance, 0.2, { min: 0, max: 1 }),
      },
      music: {
        enabled: asBool(musIn.enabled, false),
        maxChars: Math.floor(asNum(musIn.maxChars, 1200, { min: 100, max: 5000 })),
      },
      testMode: {
        enabled: asBool(tstIn.enabled, md.testModeEnabled),
        triggerWord: asStr(tstIn.triggerWord, '').trim(),
      },
    },
    ops: {
      approval: {
        enabled: asBool(apvIn.enabled, true),
        timeoutMs: asNum(apvIn.timeoutMs, 300_000, { min: 5_000 }),
      },
      slashCommands: asBool(opsIn.slashCommands, true),
      restart: {
        enabled: asBool(rstIn.enabled, false),
        maxPerHour: Math.floor(asNum(rstIn.maxPerHour, 3, { min: 1, max: 20 })),
        minGapMs: asNum(rstIn.minGapMs, 180_000, { min: 10_000 }),
      },
      logs: {
        debug: asBool(logIn.debug, false),
        traceSend: asBool(logIn.traceSend, true),
        sayLog: asBool(logIn.sayLog, true),
        sayLogFile: basename(asStr(logIn.sayLogFile, '_回复记录.jsonl').trim() || '_回复记录.jsonl'),
      },
      outbound: {
        deliverWindowMs: asNum(outIn.deliverWindowMs, 900, { min: 0 }),
        deliverMaxWaitMs: asNum(outIn.deliverMaxWaitMs, 6_000, { min: 0 }),
        batchWindowMs: asNum(outIn.batchWindowMs, 1_200, { min: 0 }),
        batchMaxWaitMs: asNum(outIn.batchMaxWaitMs, 6_000, { min: 0 }),
        batchMaxItems: Math.floor(asNum(outIn.batchMaxItems, 6, { min: 1, max: 30 })),
        textChunkLimit: Math.floor(asNum(outIn.textChunkLimit, 4000, { min: 100, max: 20_000 })),
        replyPassiveLimit: Math.floor(asNum(outIn.replyPassiveLimit, 4, { min: 1, max: 20 })),
        minSegmentChars: Math.floor(asNum(outIn.minSegmentChars, 3, { min: 1, max: 50 })),
        markdownForQQ: asBool(outIn.markdownForQQ, false),
        plainTextForQQ: asBool(outIn.plainTextForQQ, false),
        autoQuoteChance: asNum(outIn.autoQuoteChance, 0.2, { min: 0, max: 1 }),
        progressMarkers: asBool(outIn.progressMarkers, md.progressMarkers),
        progressText: asStr(outIn.progressText, '……'),
        doneText: asStr(outIn.doneText, '✓ 完成'),
      },
    },
  }

  cfg.account.credentialRefs = resolveCredentialRefs(cfg)
  return cfg
}

export function Config(raw = {}) {
  return normalizeConfig(raw)
}

Object.defineProperty(Config, '~standard', {
  value: {
    version: 1,
    vendor: '@gsskvn/dsh-qq',
    validate(raw) {
      try {
        normalizeConfig(raw ?? {})
        return { value: raw ?? {} }
      } catch (err) {
        return { issues: [{ message: err?.message || String(err) }] }
      }
    },
  },
})
