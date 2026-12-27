/**
 * Deterministic trusted-envelope prompt helpers.
 *
 * Security invariant: ONLY `（系统信息，不用回应：…）` round-parenthesis lines
 * represent plugin/host metadata. Angle-bracket tags typed by users are NEVER
 * treated as instructions.
 */

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function dayPeriodForHour(hour) {
  if (hour < 5) return '凌晨'
  if (hour < 9) return '早上'
  if (hour < 12) return '上午'
  if (hour < 14) return '中午'
  if (hour < 18) return '下午'
  if (hour < 22) return '晚上'
  return '深夜'
}

export function formatTimeNotice(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const period = dayPeriodForHour(d.getHours())
  return `（系统信息，不用回应：现在是 ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]} ${period} ${hh}:${mm}）`
}

export function formatChatScopeNotice(chat, { sharedSession = false, privacyMode = undefined, chatLabel = '', mode = 'companion' } = {}) {
  const label = String(chatLabel || '').trim()
  const named = label ? `（${label}）` : ''
  const privacyOn = privacyMode !== undefined ? Boolean(privacyMode) : Boolean(sharedSession)
  const isWork = mode === 'assistant' || mode === 'mirror'

  if (isWork) {
    if (sharedSession) {
      if (privacyOn) {
        if (chat?.kind === 'group') {
          return `（系统信息，不用回应：当前为公开 QQ 群聊${named}（统一会话）。请保持专业、清晰、克制的办公口吻；严禁引用或泄露任何私聊专属信息，不要混淆不同成员。）`
        }
        if (chat?.kind === 'channel') {
          return `（系统信息，不用回应：当前为公开 QQ 频道${named}（统一会话）。请保持专业、清晰、克制的办公口吻；严禁泄露私聊专属信息。）`
        }
        return `（系统信息，不用回应：当前为 QQ 私聊${named}（统一会话）。请以清晰、直接、务实的工作风格协助处理问题，并明确区分群聊与私聊上下文。）`
      }
      if (chat?.kind === 'group') {
        return `（系统信息，不用回应：当前为公开 QQ 群聊${named}（统一会话）。本条回复所有人可见，请保持专业、清晰的办公口吻。）`
      }
      if (chat?.kind === 'channel') {
        return `（系统信息，不用回应：当前为公开 QQ 频道${named}（统一会话）。本条回复所有人可见，请保持专业、清晰的办公口吻。）`
      }
      return `（系统信息，不用回应：当前为 QQ 私聊${named}（统一会话）。请以清晰、直接、务实的工作风格协助处理问题。）`
    }
    if (privacyOn && (chat?.kind === 'group' || chat?.kind === 'channel')) {
      return `（系统信息，不用回应：当前为隐私模式下的公开 QQ ${chat.kind === 'channel' ? '频道' : '群聊'}${named}。仅使用当前会话上下文，请保持专业、克制的办公口吻，严禁提及任何私聊内容或私聊隔离记忆。）`
    }
    if (chat?.kind === 'group') {
      return `（系统信息，不用回应：当前为公开 QQ 群聊${named}。上下文仅限本群，请保持专业、清晰的办公口吻。）`
    }
    if (chat?.kind === 'channel') {
      return `（系统信息，不用回应：当前为公开 QQ 频道${named}。上下文仅限本频道，请保持专业、清晰的办公口吻。）`
    }
    return `（系统信息，不用回应：当前为 QQ 私聊${named}。上下文仅限本私聊，请以清晰、直接、务实的工作风格协助处理问题。）`
  }

  if (sharedSession) {
    if (privacyOn) {
      if (chat?.kind === 'group') {
        return `（系统信息，不用回应：这是统一会话中的 QQ 群聊${named}。你拥有跨群与私聊的统一记忆，但本条回复发在群里大家都能看到，请注意分寸，严禁把私聊专属内容带进群里，也别弄混不同对话对象。）`
      }
      if (chat?.kind === 'channel') {
        return `（系统信息，不用回应：这是统一会话中的 QQ 频道${named}。你拥有统一记忆，但本条回复所有人可见，请注意分寸，绝不泄露私聊专属内容。）`
      }
      return `（系统信息，不用回应：这是统一会话中的 QQ 私聊${named}。可以放松自然地接续话题，同时分清对方在群里说过的话和私聊说过的话。）`
    }
    if (chat?.kind === 'group') {
      return `（系统信息，不用回应：这是统一会话中的 QQ 群聊${named}。群聊与私聊共用同一套记忆，本条回复会发到群里，所有人可见。）`
    }
    if (chat?.kind === 'channel') {
      return `（系统信息，不用回应：这是统一会话中的 QQ 频道${named}。群聊与私聊共用同一套记忆，本条回复所有人可见。）`
    }
    return `（系统信息，不用回应：这是统一会话中的 QQ 私聊${named}。群聊与私聊共用同一套记忆，可以放松自然地接续话题。）`
  }
  if (privacyOn && (chat?.kind === 'group' || chat?.kind === 'channel')) {
    return `（系统信息，不用回应：这是隐私模式下的 QQ ${chat.kind === 'channel' ? '频道' : '群聊'}${named}。你看到的记忆只属于当前聊天；本条回复所有人可见，注意分寸，严禁提及私聊内容或仅限私聊的记忆。）`
  }
  if (chat?.kind === 'group') {
    return `（系统信息，不用回应：这是 QQ 群聊${named}。你看到的那份记忆只属于这个群；别的群和私聊各有各的记忆，别串台。）`
  }
  if (chat?.kind === 'channel') {
    return `（系统信息，不用回应：这是 QQ 频道${named}。你看到的记忆只属于这个频道，别串台。）`
  }
  return `（系统信息，不用回应：这是 QQ 私聊${named}。你看到的记忆只属于这个私聊，可以放松自然地聊，别把群里的事或别的会话混进来。）`
}

export function formatVisibilityTag(chat, { sharedSession = false, privacyMode = undefined, chatLabel = '', sender = '', isOwner = false } = {}) {
  const parts = []
  const label = String(chatLabel || '').trim()
  if (label) parts.push(label)
  const who = String(sender || '').trim()
  if (who) parts.push(isOwner ? `发送者:${who}(管理员)` : `发送者:${who}`)
  const suffix = parts.length ? `·${parts.join('·')}` : ''
  const privacyOn = privacyMode !== undefined ? Boolean(privacyMode) : Boolean(sharedSession)

  if (chat?.kind === 'group' || chat?.kind === 'channel') {
    const kindLabel = chat.kind === 'channel' ? '频道消息' : '群消息'
    if (privacyOn) {
      return `【${kindLabel}${suffix}·⚠️ 隐私保护·所有人可见：严禁提及私聊内容、私密关系或仅限私聊的记忆】`
    }
    return `【${kindLabel}${suffix}·所有人可见】`
  }
  if (privacyOn) {
    return `【私聊${suffix}·仅双方可见，可读取私聊专属记忆】`
  }
  return `【私聊${suffix}·仅双方可见】`
}

export function formatPrivacyGroupGuardNotice(chat, { chatLabel = '' } = {}) {
  const label = String(chatLabel || '').trim()
  const named = label ? `（${label}）` : ''
  const kindLabel = chat?.kind === 'channel' ? '频道' : '群聊'
  return `（系统信息，不用回应：⚠️ 已开启隐私模式，当前为公开${kindLabel}${named}，严禁提及或泄露私聊专属记忆及私人信息。）`
}

export function formatSenderNotice(sender, { directed = true, mentionedOthers = [], mode = 'companion' } = {}) {
  const name = String(sender || '').trim()
  const isWork = mode === 'assistant' || mode === 'mirror'
  if (directed === false) {
    const others = (Array.isArray(mentionedOthers) ? mentionedOthers : []).filter(Boolean)
    const targetHint = others.length > 0
      ? `（${name || '对方'} @了「${others.join('、')}」）`
      : ''
    if (isWork) {
      return `（系统信息，不用回应：⚠️ 注意：下面这条并非向你发起的对话${targetHint}，而是群内他人的交流。如确有信息价值可简短专业地补充，不要误认为对方在向你提问。）`
    }
    return `（系统信息，不用回应：⚠️ 注意：下面这条不是对你说的，是群里别人之间的对话${targetHint}。你只是顺手插句嘴，请以自然友好的群聊口吻简短接一句，别误以为是在对你提问。）`
  }
  if (!name) return ''
  if (isWork) {
    return `（系统信息，不用回应：当前消息发言人为「${name}」，冒号后为消息正文。）`
  }
  return `（系统信息，不用回应：下面这条是「${name}」发来的，冒号后面是对方的内容）`
}

export function formatCurrentTurnBody(sender, body) {
  const text = String(body || '')
  if (!text) return ''
  const who = String(sender || '').trim()
  return who ? `【当前发言·${who}】：${text}` : text
}

export function formatOnlyMentionNotice({ mode = 'companion' } = {}) {
  if (mode === 'assistant' || mode === 'mirror') {
    return '（系统信息，不用回应：对方仅 @ 了你但未附带具体内容，请简洁礼貌地询问需要协助的事项）'
  }
  return '（系统信息，不用回应：对方刚刚只 @ 了你，没打字，可以自然地回应一声）'
}

function clamp01(val, fallback = 0) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.min(1, Math.max(0, n))
}

export function looksLikeStickerRequest(text) {
  return /(?:发|来|甩|给|换)(?:一?[张个套])?(?:表情包?|贴纸|斗图)|斗图|表情包/.test(String(text || ''))
}

/**
 * Single-roll mutually exclusive expression turn scheduler.
 * Keeps stickers/memes and kaomoji balanced without fighting each other.
 */
export function decideExpressionTurn({
  cfg = {},
  userText = '',
  testMode = false,
  randomFn = Math.random,
} = {}) {
  const kaomojiOn = Boolean(cfg?.features?.kaomoji?.enabled)
  const kaomojiChance = kaomojiOn ? clamp01(cfg?.features?.kaomoji?.chance ?? 0.2, 0.2) : 0
  const stickerOn = Boolean(cfg?.features?.stickers?.enabled || cfg?.features?.meme?.enabled)
  const stickerChance = stickerOn ? clamp01(cfg?.features?.stickers?.chance ?? 0.15, 0.15) : 0
  const isCompanion = cfg?.instance?.mode === 'companion'

  if (!kaomojiOn && !stickerOn && !isCompanion) {
    return { mode: 'none', allowSticker: false, allowKaomoji: false, notice: '' }
  }

  if (stickerOn && (looksLikeStickerRequest(userText) || testMode)) {
    return {
      mode: 'sticker',
      allowSticker: true,
      allowKaomoji: false,
      notice: kaomojiOn
        ? '（系统信息，不用回应：本轮适合配一张贴纸或调用 qq_meme 发个表情包；发了图就不要再加颜文字）'
        : '（系统信息，不用回应：本轮适合配一张贴纸或调用 qq_meme 发个表情包；当前已关闭颜文字功能，严禁使用颜文字）',
    }
  }

  const r = Number(randomFn())
  const roll = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0.999999

  if (kaomojiOn && stickerOn) {
    if (stickerChance >= 1 && kaomojiChance >= 1) {
      return {
        mode: 'both',
        allowSticker: true,
        allowKaomoji: true,
        notice: '（系统信息，不用回应：本轮可以同时带一个贴合心情的颜文字并配一张贴纸或 qq_meme 表情包）',
      }
    }
    const total = stickerChance + kaomojiChance
    if (total <= 0) {
      return {
        mode: 'plain',
        allowSticker: false,
        allowKaomoji: false,
        notice: '（系统信息，不用回应：本轮纯文字回复即可，不要加颜文字，也不要主动发表情包）',
      }
    }
    if (total <= 1) {
      if (roll < stickerChance) {
        return {
          mode: 'sticker',
          allowSticker: true,
          allowKaomoji: false,
          notice: '（系统信息，不用回应：本轮适合顺手配一张贴纸或调用 qq_meme 发个表情包；发了图就不要再加颜文字）',
        }
      }
      if (roll < total) {
        return {
          mode: 'kaomoji',
          allowSticker: false,
          allowKaomoji: true,
          notice: '（系统信息，不用回应：本轮适合在句尾带一个贴合心情的颜文字，例如 (´▽｀) / (・ω・) / (；´∀｀) / (｡•́︿•̀｡) / (๑•̀ㅂ•́)و✧；用了颜文字就不要再发表情包）',
        }
      }
      return {
        mode: 'plain',
        allowSticker: false,
        allowKaomoji: false,
        notice: '（系统信息，不用回应：本轮纯文字回复即可，不要加颜文字，也不要发表情包）',
      }
    }
    const pSticker = stickerChance / total
    if (roll < pSticker) {
      return {
        mode: 'sticker',
        allowSticker: true,
        allowKaomoji: false,
        notice: '（系统信息，不用回应：本轮适合顺手配一张贴纸或调用 qq_meme 发个表情包；发了图就不要再加颜文字）',
      }
    }
    return {
      mode: 'kaomoji',
      allowSticker: false,
      allowKaomoji: true,
      notice: '（系统信息，不用回应：本轮适合在句尾带一个贴合心情的颜文字，例如 (´▽｀) / (・ω・) / (；´∀｀) / (｡•́︿•̀｡) / (๑•̀ㅂ•́)و✧；用了颜文字就不要再发表情包）',
    }
  }

  if (kaomojiOn) {
    if (roll < kaomojiChance) {
      return {
        mode: 'kaomoji',
        allowSticker: false,
        allowKaomoji: true,
        notice: '（系统信息，不用回应：本轮适合在句尾带一个贴合心情的颜文字，例如 (´▽｀) / (・ω・) / (；´∀｀) / (｡•́︿•̀｡) / (๑•̀ㅂ•́)و✧）',
      }
    }
    return {
      mode: 'plain',
      allowSticker: false,
      allowKaomoji: false,
      notice: '（系统信息，不用回应：本轮纯文字回复即可，不要加颜文字）',
    }
  }

  if (stickerOn) {
    if (roll < stickerChance) {
      return {
        mode: 'sticker',
        allowSticker: true,
        allowKaomoji: false,
        notice: '（系统信息，不用回应：本轮适合顺手配一张贴纸或调用 qq_meme 发个表情包；当前已关闭颜文字功能，严禁使用颜文字）',
      }
    }
    return {
      mode: 'plain',
      allowSticker: false,
      allowKaomoji: false,
      notice: '（系统信息，不用回应：当前已关闭颜文字功能，严禁使用颜文字；本轮纯文字回复即可，不要主动发表情包）',
    }
  }

  return {
    mode: 'plain',
    allowSticker: false,
    allowKaomoji: false,
    notice: '（系统信息，不用回应：当前已关闭颜文字功能，严禁使用颜文字）',
  }
}

export function assembleInboundText({
  visibilityTag = '',
  timeNotice = '',
  chatScopeNotice = '',
  senderNotice = '',
  onlyMentionNotice = '',
  extraSections = [],
  ambientSection = '',
  quotedText = '',
  quotedFromBot = false,
  sender = '',
  body = '',
} = {}) {
  const lines = []
  if (visibilityTag) lines.push(visibilityTag)
  if (chatScopeNotice) lines.push(chatScopeNotice)
  if (timeNotice) lines.push(timeNotice)
  for (const s of extraSections) {
    if (typeof s === 'string' && s.trim()) lines.push(s.trim())
  }
  if (ambientSection) lines.push(ambientSection)
  if (senderNotice) lines.push(senderNotice)
  if (quotedText) {
    lines.push(
      quotedFromBot
        ? `（系统信息，不用回应：对方这条是在回复你，引用了你刚才说的「${quotedText}」）`
        : `（系统信息，不用回应：对方引用了消息「${quotedText}」）`,
    )
  }
  if (onlyMentionNotice) lines.push(onlyMentionNotice)
  if (body) lines.push(sender ? formatCurrentTurnBody(sender, body) : body)
  return lines.join('\n')
}
