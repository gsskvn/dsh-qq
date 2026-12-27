/**
 * Runtime feature toggle store and definitions for `@gsskvn/dsh-qq`.
 *
 * Persists user overrides in `<dataCwd>/_功能开关.json` without modifying
 * `cordis.patch.yml` or requiring a DSH restart. Only keys that differ from
 * `baseCfg` are persisted so defaults stay clean and easy to inspect.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const TOGGLES_FILE = '_功能开关.json'

function clampRatio(val, fallback = 0) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  const clamped = Math.min(1, Math.max(0, n))
  return Math.round(clamped * 100) / 100
}

export const SWITCH_GROUPS = [
  { id: 'privacy', title: '隐私与记忆' },
  { id: 'interaction', title: '互动与表达' },
  { id: 'ops', title: '媒体与运维' },
]

export const SWITCH_DEFS = [
  {
    key: 'privacyMode',
    group: 'privacy',
    title: '隐私模式（区分私聊与群聊记忆）',
    descOn: '启用按用户隔离的私聊专属记忆（_私聊记忆.md），群聊物理不加载不写入，并在群聊强制附加严禁泄露私聊内容的提醒。',
    descOff: '群聊与私聊共用同一套记忆与身份，不加载私聊专属记忆（原有文件保留不删）。',
    get: (cfg) => Boolean(cfg?.privacy?.enabled),
    set: (cfg, val) => {
      cfg.privacy.enabled = Boolean(val)
    },
    note: (inst) => inst?.cfg?.session?.adoptLiveSession
      ? '借用网页活会话时，开启隐私模式不会修改工作区 AGENTS.md。'
      : '',
  },
  {
    key: 'isolateSharedInGroup',
    group: 'privacy',
    title: '群聊隐藏管理员共享档案',
    descOn: '隐私模式下，_共享记忆.md 仅在私聊注入，群聊完全不加载且不允许写入。',
    descOff: '管理员在群里发言时仍可注入 _共享记忆.md。',
    get: (cfg) => Boolean(cfg?.privacy?.isolateSharedInGroup),
    set: (cfg, val) => {
      cfg.privacy.isolateSharedInGroup = Boolean(val)
    },
    locked: (inst) => !inst?.baseCfg?.memory?.shared?.enabled
      ? '当前实例未启用管理员共享档案（_共享记忆.md）。'
      : '',
  },
  {
    key: 'memoryEnabled',
    group: 'privacy',
    title: '长期记忆读写 (AGENTS.md)',
    descOn: '允许通过 <qq-memory> 标签读写主记忆文件 AGENTS.md。',
    descOff: '不读写 AGENTS.md（代码工作区机器人建议关闭）。',
    get: (cfg) => Boolean(cfg?.memory?.enabled),
    set: (cfg, val) => {
      cfg.memory.enabled = Boolean(val)
    },
    locked: (inst) => inst?.cfg?.session?.adoptLiveSession
      ? '借用活会话由各自网页会话独立管理前置记忆，不托管 AGENTS.md，也不做记忆/会话轮换。'
      : '',
  },
  {
    key: 'memoryArchiveEnabled',
    group: 'privacy',
    title: '记忆自动留底归档',
    descOn: '记忆更新时按间隔自动追加快照到 _记忆归档/（只追加不覆盖原文件）。',
    descOff: '停用自动留底快照（仍可在「记忆浏览」手动点击立即留底）。',
    get: (cfg) => Boolean(cfg?.memory?.archive?.enabled),
    set: (cfg, val) => {
      cfg.memory.archive.enabled = Boolean(val)
    },
    locked: (inst) => (!inst?.cfg?.memory?.enabled && !inst?.cfg?.privacy?.enabled)
      ? '当前实例未启用 QQ 记忆托管与隐私记忆，无需自动留底。'
      : '',
  },
  {
    key: 'voiceEnabled',
    group: 'interaction',
    title: '语音回复（TTS 语音链）',
    descOn: '允许模型在合适时机通过 <qq-voice> 发送合成语音。',
    descOff: '仅发送文字消息，不调用语音合成链。',
    get: (cfg) => Boolean(cfg?.voice?.enabled),
    set: (cfg, val) => {
      cfg.voice.enabled = Boolean(val)
    },
  },
  {
    key: 'voiceAllowInGroup',
    group: 'interaction',
    title: '允许群聊发语音',
    descOn: '在群聊中按权限规则允许发出语音消息。',
    descOff: '仅限私聊发语音，群聊不发语音。',
    get: (cfg) => Boolean(cfg?.voice?.allowInGroup),
    set: (cfg, val) => {
      cfg.voice.allowInGroup = Boolean(val)
    },
  },
  {
    key: 'stickersEnabled',
    group: 'interaction',
    title: '收藏图库（收图 / 删图 / 发图）',
    descOn: '启用 <qq-sticker> / <qq-keep> / <qq-forget> 本地收藏图库能力。',
    descOff: '关闭收藏图库读取、保存与发送。',
    get: (cfg) => Boolean(cfg?.features?.stickers?.enabled),
    set: (cfg, val) => {
      cfg.features.stickers.enabled = Boolean(val)
    },
  },
  {
    key: 'memeEnabled',
    group: 'interaction',
    title: '大表情包图库 (qq_meme)',
    descOn: '允许从外部表情包库随机选取并发送表情包。',
    descOff: '停用外部表情包库提示与标签发送。',
    get: (cfg) => Boolean(cfg?.features?.meme?.enabled),
    set: (cfg, val) => {
      cfg.features.meme.enabled = Boolean(val)
    },
  },
  {
    key: 'kaomojiEnabled',
    group: 'interaction',
    title: '颜文字表达',
    descOn: '按设定概率在句尾自然加入颜文字表达情绪，并与同轮表情包自动互斥不打架。',
    descOff: '关闭颜文字功能（系统提示禁止使用颜文字，并在出站时自动过滤常见颜文字）。',
    get: (cfg) => Boolean(cfg?.features?.kaomoji?.enabled),
    set: (cfg, val) => {
      cfg.features.kaomoji.enabled = Boolean(val)
    },
  },
  {
    key: 'kaomojiChance',
    type: 'number',
    min: 0,
    max: 1,
    step: 0.05,
    unit: '%',
    group: 'interaction',
    title: '颜文字发送概率',
    desc: '开启颜文字时，每轮按该概率提示模型自然加颜文字（0% = 不主动加，100% = 几乎每轮都带）。',
    get: (cfg) => Number(cfg?.features?.kaomoji?.chance ?? 0.2),
    set: (cfg, val) => {
      cfg.features.kaomoji.chance = clampRatio(val, 0.2)
    },
    locked: (inst) => !inst?.cfg?.features?.kaomoji?.enabled
      ? '请先开启「颜文字表达」开关后再调节概率。'
      : '',
  },
  {
    key: 'stickerChance',
    type: 'number',
    min: 0,
    max: 1,
    step: 0.05,
    unit: '%',
    group: 'interaction',
    title: '表情包发送概率',
    desc: '控制收藏贴纸与大表情包（qq_meme）每轮主动发图的概率（0% = 仅对方明确要图时才发，100% = 每轮鼓励发图）。',
    get: (cfg) => Number(cfg?.features?.stickers?.chance ?? 0.15),
    set: (cfg, val) => {
      cfg.features.stickers.chance = clampRatio(val, 0.15)
    },
    locked: (inst) => (!inst?.cfg?.features?.stickers?.enabled && !inst?.cfg?.features?.meme?.enabled)
      ? '请先开启「收藏图库」或「大表情包图库」开关后再调节概率。'
      : '',
  },
  {
    key: 'musicEnabled',
    group: 'interaction',
    title: '网易云听歌解析',
    descOn: '收到网易云音乐链接时自动解析歌名、歌词与热评供对话引用。',
    descOff: '跳过网易云音乐链接解析。',
    get: (cfg) => Boolean(cfg?.features?.music?.enabled),
    set: (cfg, val) => {
      cfg.features.music.enabled = Boolean(val)
    },
  },
  {
    key: 'groupRandomReply',
    group: 'interaction',
    title: '群聊随机插嘴',
    descOn: '未被 @ 时也按概率随口接茬群里消息。',
    descOff: '仅在被 @、命中关键词或引用机器人时回复。',
    get: (cfg) => Number(cfg?.group?.noMentionChance) > 0,
    set: (cfg, val, baseCfg) => {
      if (val) {
        const baseChance = Number(baseCfg?.group?.noMentionChance)
        cfg.group.noMentionChance = baseChance > 0 ? baseChance : 0.1
      } else {
        cfg.group.noMentionChance = 0
      }
    },
  },
  {
    key: 'filesEnabled',
    group: 'ops',
    title: '自动接收 QQ 文件',
    descOn: '自动将收到的 QQ 文件安全下载至本地收件箱目录并告知模型路径。',
    descOff: '跳过入站非图片/非语音文件自动下载。',
    get: (cfg) => Boolean(cfg?.media?.filesEnabled),
    set: (cfg, val) => {
      cfg.media.filesEnabled = Boolean(val)
    },
  },
  {
    key: 'gifFrames',
    group: 'ops',
    title: '动图 GIF 自动拆帧看图',
    descOn: '将入站 GIF 动图抽取关键帧拼成动作序列图供多模态理解。',
    descOff: '直接按原图传入，不做多帧拼接。',
    get: (cfg) => Boolean(cfg?.media?.gifFrames),
    set: (cfg, val) => {
      cfg.media.gifFrames = Boolean(val)
    },
  },
  {
    key: 'testModeEnabled',
    group: 'ops',
    title: '管理员系统测试模式',
    descOn: '允许管理员使用配置好的触发词进入测试模式。',
    descOff: '停用测试模式触发词拦截。',
    get: (cfg) => Boolean(cfg?.features?.testMode?.enabled),
    set: (cfg, val) => {
      cfg.features.testMode.enabled = Boolean(val)
    },
  },
  {
    key: 'approvalEnabled',
    group: 'ops',
    title: '高危工具 QQ 审批按钮',
    descOn: '将本实例触发的 DSH 工具审批请求转发到 QQ 内联按钮。',
    descOff: '不拦截审批请求，交回 DSH 桌面端处理。',
    get: (cfg) => Boolean(cfg?.ops?.approval?.enabled),
    set: (cfg, val) => {
      cfg.ops.approval.enabled = Boolean(val)
    },
  },
  {
    key: 'restartEnabled',
    group: 'ops',
    title: '允许 /重启 远程重启 DSH',
    descOn: '允许管理员发送 /重启 远程重启 DSH（需配合重启提供方）。',
    descOff: '禁用 /重启 命令。',
    get: (cfg) => Boolean(cfg?.ops?.restart?.enabled),
    set: (cfg, val) => {
      cfg.ops.restart.enabled = Boolean(val)
    },
  },
]

const DEF_BY_KEY = new Map(SWITCH_DEFS.map((d) => [d.key, d]))

export function getSwitchDef(key) {
  return DEF_BY_KEY.get(key) || null
}

export function normalizeToggleValue(def, val) {
  if (!def) return undefined
  if (def.type === 'number') {
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined
    const min = def.min ?? 0
    const max = def.max ?? 1
    const clamped = Math.min(max, Math.max(min, val))
    return Math.round(clamped * 100) / 100
  }
  return typeof val === 'boolean' ? val : undefined
}

export function loadToggleOverrides(dataCwd) {
  if (!dataCwd) return {}
  const file = join(dataCwd, TOGGLES_FILE)
  if (!existsSync(file)) return {}
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out = {}
    for (const [k, v] of Object.entries(raw)) {
      const def = DEF_BY_KEY.get(k)
      const norm = normalizeToggleValue(def, v)
      if (norm !== undefined) out[k] = norm
    }
    return out
  } catch {
    return {}
  }
}

export function saveToggleOverrides(dataCwd, overrides = {}) {
  if (!dataCwd) return false
  const clean = {}
  for (const [k, v] of Object.entries(overrides || {})) {
    const def = DEF_BY_KEY.get(k)
    const norm = normalizeToggleValue(def, v)
    if (norm !== undefined) clean[k] = norm
  }
  mkdirSync(dataCwd, { recursive: true })
  const file = join(dataCwd, TOGGLES_FILE)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return true
}

export function applyToggleOverrides(cfg, baseCfg, overrides = {}) {
  if (!cfg || !baseCfg) return []
  const applied = []
  for (const def of SWITCH_DEFS) {
    const defaultVal = def.get(baseCfg)
    def.set(cfg, defaultVal, baseCfg)
  }
  // Apply boolean toggles first, then numeric sliders so dependencies stay consistent.
  const entries = Object.entries(overrides || {})
  for (const pass of ['boolean', 'number']) {
    for (const [k, v] of entries) {
      const def = DEF_BY_KEY.get(k)
      if (!def) continue
      const defType = def.type || 'boolean'
      if (defType !== pass) continue
      const norm = normalizeToggleValue(def, v)
      if (norm === undefined) continue
      def.set(cfg, norm, baseCfg)
      applied.push(k)
    }
  }
  return applied
}

export function isKnownSwitchKey(key) {
  return DEF_BY_KEY.has(key)
}

export function getSwitchDefault(baseCfg, key) {
  const def = DEF_BY_KEY.get(key)
  return def ? def.get(baseCfg) : undefined
}

export function getSwitchLockReason(inst, key) {
  const def = DEF_BY_KEY.get(key)
  if (!def || typeof def.locked !== 'function') return ''
  return String(def.locked(inst) || '')
}

export function buildSwitchesSnapshot(inst) {
  const cfg = inst?.cfg || {}
  const baseCfg = inst?.baseCfg || cfg
  const overrides = inst?._toggleOverrides || {}
  const status = typeof inst?.getStatus === 'function' ? inst.getStatus() : {}
  return {
    instanceId: inst?.id || 'unknown',
    title: cfg?.instance?.title || inst?.id || 'unknown',
    mode: inst?.mode || cfg?.instance?.mode || 'assistant',
    scope: cfg?.session?.scope || 'per-chat',
    adoptLiveSession: Boolean(cfg?.session?.adoptLiveSession),
    state: status?.state || 'unknown',
    groups: SWITCH_GROUPS,
    switches: SWITCH_DEFS.map((def) => {
      const type = def.type || 'boolean'
      const value = def.get(cfg)
      const defaultValue = def.get(baseCfg)
      const lockedReason = typeof def.locked === 'function' ? String(def.locked(inst) || '') : ''
      const item = {
        key: def.key,
        type,
        group: def.group,
        title: def.title,
        descOn: def.descOn || def.desc || '',
        descOff: def.descOff || def.desc || '',
        desc: def.desc || '',
        value,
        defaultValue,
        overridden: Object.prototype.hasOwnProperty.call(overrides, def.key),
        locked: Boolean(lockedReason),
        lockedReason,
        note: typeof def.note === 'function' ? def.note(inst) : '',
      }
      if (type === 'number') {
        item.min = def.min ?? 0
        item.max = def.max ?? 1
        item.step = def.step ?? 0.05
        item.unit = def.unit || ''
      }
      return item
    }),
  }
}
