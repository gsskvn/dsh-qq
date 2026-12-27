/**
 * QQ dispatch event router:
 *   C2C_MESSAGE_CREATE       -> { message }
 *   GROUP_AT_MESSAGE_CREATE  -> { message } (platform explicitly says @bot)
 *   GROUP_MESSAGE_CREATE     -> { ambient } (full-group mode; caller checks @/alwaysReply/chance)
 *   AT_MESSAGE_CREATE        -> { message } (guild channel @bot)
 *   INTERACTION_CREATE       -> { interaction } (approval button callback)
 */

const MENTION_RE = /<@!?[^>]*>/g
const MENTION_ID_RE = /<@!?([^>\s]+)>/g
const FACE_RE = /<faceType=\d+[^>]*>/g
const MAX_QUOTE_DEPTH = 3
const MAX_QUOTE_CHARS = 500
const BOT_SENT_RING = 30
const MENTION_ID_KEYS = ['member_openid', 'id', 'user_openid', 'union_openid']

const botSentHistory = new Map() // chatKey -> string[] (normalized)

export function normalizeForCompare(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[。，！？、；：""''（）《》【】…—～.,!?;:()\[\]]/g, '')
    .replace(/\.\.\.$/g, '')
    .trim()
}

function pushBotSentItem(key, raw) {
  const norm = normalizeForCompare(raw)
  if (!key || norm.length < 4) return
  const list = botSentHistory.get(key) || []
  const idx = list.indexOf(norm)
  if (idx >= 0) list.splice(idx, 1)
  list.push(norm)
  if (list.length > BOT_SENT_RING) list.splice(0, list.length - BOT_SENT_RING)
  botSentHistory.set(key, list)
}

export function noteBotSent(chatKey, text) {
  const key = String(chatKey || '')
  const body = String(text || '').trim().slice(0, 600)
  if (!key || !body) return
  pushBotSentItem(key, body)
  const parts = body.split(/\n{1,}/).map((p) => p.trim()).filter(Boolean)
  if (parts.length > 1) {
    for (const p of parts) pushBotSentItem(key, p)
  }
}

function matchSentList(list, normQuote) {
  if (!Array.isArray(list) || !list.length) return false
  return list.some((s) => {
    if (!s) return false
    if (s === normQuote) return true
    if (normQuote.length >= 6) {
      return s.startsWith(normQuote) || normQuote.startsWith(s) || s.includes(normQuote)
    }
    return false
  })
}

export function isBotSentText(chatKey, text) {
  const normQuote = normalizeForCompare(text)
  if (normQuote.length < 4) return false
  const key = String(chatKey || '')
  if (key && matchSentList(botSentHistory.get(key), normQuote)) return true
  const m = /^qq:(user|group|channel):/.exec(key)
  if (m) {
    const kindKey = `__kind__:${m[1]}`
    if (matchSentList(botSentHistory.get(kindKey), normQuote)) return true
  }
  return false
}

export function clearBotSentHistory() {
  botSentHistory.clear()
}

function lookupChatName(chatNames, id) {
  if (!chatNames || !id) return ''
  const v = chatNames[id]
  return typeof v === 'string' && v.trim() ? v.trim() : ''
}

export function collectMentionMeta(d, who = {}) {
  const botIds = new Set((who.botOpenIds || []).filter(Boolean))
  const botName = String(who.botUsername || '').trim()
  const chatNames = who.chatNames || null
  const mentions = Array.isArray(d?.mentions) ? d.mentions : []
  const learnedBotIds = new Set()
  const otherLabelById = new Map()
  const mentionedOthers = []
  const seenOthers = new Set()

  for (const m of mentions) {
    if (!m || typeof m !== 'object') continue
    const ids = MENTION_ID_KEYS.map((k) => String(m[k] || '').trim()).filter(Boolean)
    const isSelf =
      m.is_you === true
      || Boolean(botName && m.username === botName && m.bot === true)
      || ids.some((id) => botIds.has(id))
    if (isSelf) {
      for (const id of ids) {
        botIds.add(id)
        learnedBotIds.add(id)
      }
      continue
    }
    let label = String(m.username || m.member_nickname || m.nick || '').trim()
    if (!label) {
      for (const id of ids) {
        const hit = lookupChatName(chatNames, id)
        if (hit) { label = hit; break }
      }
    }
    for (const id of ids) {
      otherLabelById.set(id, label)
    }
    if (label && !seenOthers.has(label)) {
      seenOthers.add(label)
      mentionedOthers.push(label)
    }
  }

  return {
    botIds,
    botName,
    learnedBotIds: [...learnedBotIds],
    otherLabelById,
    mentionedOthers,
    hasMentions: mentions.length > 0,
  }
}

export function extractLearnedBotIds(d, who = {}) {
  if (!d || typeof d !== 'object') return []
  return collectMentionMeta(d, who).learnedBotIds
}

export function cleanContent(raw, d = null, who = {}) {
  const replacedFace = String(raw || '').replace(FACE_RE, '[表情]')
  if (!d || typeof d !== 'object') {
    return replacedFace
      .replace(MENTION_RE, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  }
  const meta = collectMentionMeta(d, who)
  const chatNames = who.chatNames || null
  return replacedFace
    .replace(MENTION_ID_RE, (_match, rawId) => {
      const id = String(rawId || '').trim()
      if (!id) return ''
      if (meta.botIds.has(id)) return ''
      if (meta.otherLabelById.has(id)) {
        const label = meta.otherLabelById.get(id)
        return label ? `@${label}` : '@群友'
      }
      const mapped = lookupChatName(chatNames, id)
      if (mapped) return `@${mapped}`
      return ''
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/**
 * Five-layer @bot detection for full-group mode where fields arrive inconsistently:
 *  1. mentions[].is_you === true
 *  2. mentions[].username === botUsername && bot === true
 *  3. mentions[] id/openid in botOpenIds
 *  4. raw content contains <@id> or <@!id>
 *  5. ONLY when zero bot identity is configured: fallback to any <@...> / mentions.length > 0
 */
export function isMentioningBot(d, who = {}) {
  const raw = typeof d?.content === 'string' ? d.content : ''
  const mentions = Array.isArray(d?.mentions) ? d.mentions : []
  const ids = new Set((who.botOpenIds || []).filter(Boolean))
  const name = String(who.botUsername || '').trim()

  if (mentions.some((m) => m?.is_you === true)) return true
  if (name && mentions.some((m) => m?.username === name && m?.bot === true)) return true

  if (ids.size > 0) {
    for (const m of mentions) {
      if (!m || typeof m !== 'object') continue
      for (const k of ['member_openid', 'id', 'user_openid', 'union_openid']) {
        if (m[k] && ids.has(m[k])) return true
      }
    }
    for (const id of ids) {
      if (raw.includes(`<@${id}>`) || raw.includes(`<@!${id}>`)) return true
    }
  }

  const hasIdentity = Boolean(name) || ids.size > 0
  if (!hasIdentity) {
    return /<@!?[^>]*>/.test(raw) || mentions.length > 0
  }
  return false
}

function hasImageAttachment(d) {
  const list = Array.isArray(d?.attachments) ? d.attachments : []
  return list.some((a) => String(a?.content_type || '').toLowerCase().startsWith('image/'))
}

function hasVoiceAttachment(d) {
  const list = Array.isArray(d?.attachments) ? d.attachments : []
  return list.some((a) => {
    const ct = String(a?.content_type || '').toLowerCase()
    return ct === 'voice' || ct.startsWith('audio/') || Boolean(a?.voice_wav_url) || Boolean(a?.asr_refer_text)
  })
}

function hasOtherAttachment(d) {
  const list = Array.isArray(d?.attachments) ? d.attachments : []
  return list.some((a) => {
    if (!a || typeof a !== 'object') return false
    const ct = String(a.content_type || '').toLowerCase()
    if (ct.startsWith('image/') || ct === 'voice' || ct.startsWith('audio/')) return false
    return Boolean(a.url || a.filename || ct)
  })
}

export function extractQuoted(d, chatKey, depth = 0, who = {}) {
  if (!d || typeof d !== 'object' || depth > MAX_QUOTE_DEPTH) return null
  const elems = Array.isArray(d.msg_elements) ? d.msg_elements : []
  if (!elems.length) return null

  // When message_scene.ext is present, require `ref_msg_idx=` to confirm this is a real quote.
  const sceneExt = Array.isArray(d.message_scene?.ext) ? d.message_scene.ext : null
  const hasSceneRef = sceneExt && sceneExt.length > 0
    ? sceneExt.some((s) => typeof s === 'string' && s.includes('ref_msg_idx='))
    : true

  const meta = collectMentionMeta(d, who)
  const parts = []
  let hasImage = false
  let messageId = null
  let fromBot = false

  const walk = (list, level) => {
    if (!Array.isArray(list) || level > MAX_QUOTE_DEPTH) return
    for (const el of list) {
      if (!el || typeof el !== 'object') continue
      const elAuthorName = String(el.author?.username || el.author?.member_nickname || '').trim()
      if (!fromBot && el.author && typeof el.author === 'object') {
        const elAuthorIds = [el.author.id, el.author.member_openid, el.author.user_openid]
          .map((x) => String(x || '').trim())
          .filter(Boolean)
        if (
          hasSceneRef && (
            elAuthorIds.some((id) => meta.botIds.has(id))
            || (meta.botName && elAuthorName === meta.botName)
          )
        ) {
          fromBot = true
        }
      }
      // Real QQ Bot API puts quoted fields directly on `msg_elements[]` items.
      const rawText = typeof el.content === 'string' ? el.content : (typeof el.text === 'string' ? el.text : '')
      const cleaned = cleanContent(rawText, Array.isArray(el.mentions) ? el : null, who)
      if (cleaned) {
        parts.push(elAuthorName ? `${elAuthorName}：${cleaned}` : cleaned)
        if (!fromBot && hasSceneRef && chatKey && isBotSentText(chatKey, cleaned)) fromBot = true
      }
      if (!messageId && (el.id || el.message_id)) {
        messageId = el.id || el.message_id
      }
      if (Array.isArray(el.attachments) && el.attachments.some((a) => String(a?.content_type || '').toLowerCase().startsWith('image/'))) {
        hasImage = true
      }
      // Also support wrapped reply_msg / ref_msg / message_reference shapes.
      for (const key of ['reply_msg', 'ref_msg', 'message_reference']) {
        const ref = el[key]
        if (!ref || typeof ref !== 'object') continue
        walk([ref], level + 1)
      }
      if (Array.isArray(el.msg_elements) && el.msg_elements.length) {
        walk(el.msg_elements, level + 1)
      }
    }
  }

  walk(elems, depth)
  if (!parts.length && !hasImage) return null
  const text = parts.join('\n').slice(0, MAX_QUOTE_CHARS)
  return {
    text: text || (hasImage ? '[图片]' : ''),
    hasImage,
    messageId,
    fromBot,
  }
}

function hasMeaningfulPayload(d, text, quoted) {
  return Boolean(
    text ||
    hasImageAttachment(d) ||
    hasVoiceAttachment(d) ||
    hasOtherAttachment(d) ||
    quoted,
  )
}

function authorInfo(d) {
  const a = d?.author || {}
  const openid = a.user_openid || a.member_openid || a.id || ''
  const nick = a.username || a.nick || ''
  return { openid: String(openid || ''), nick: String(nick || '') }
}

function routeC2C(d) {
  const { openid, nick } = authorInfo(d)
  if (!openid) return null
  const chatKey = `qq:user:${openid}`
  const text = cleanContent(d.content)
  const quoted = extractQuoted(d, chatKey)
  if (!hasMeaningfulPayload(d, text, quoted)) return null
  return {
    message: {
      chatKey,
      chat: { kind: 'user', id: openid },
      text,
      rawContent: String(d.content || ''),
      authorOpenid: openid,
      sender: nick,
      quoted,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyTo: { chatId: openid, messageId: d.id || null },
      isGroupAt: false,
      raw: d,
    },
  }
}

function routeGroup(d, who = {}, isGroupAt = false) {
  const groupId = d.group_openid || d.group_id || ''
  if (!groupId) return null
  const { openid, nick } = authorInfo(d)
  const chatKey = `qq:group:${groupId}`
  const meta = collectMentionMeta(d, who)
  const text = cleanContent(d.content, d, who)
  const quoted = extractQuoted(d, chatKey, 0, who)
  const mentioned = isGroupAt || isMentioningBot(d, who)
  if (!mentioned && !hasMeaningfulPayload(d, text, quoted)) return null
  return {
    message: {
      chatKey,
      chat: { kind: 'group', id: String(groupId) },
      text,
      rawContent: String(d.content || ''),
      authorOpenid: openid,
      sender: nick,
      quoted,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyTo: { chatId: String(groupId), messageId: d.id || null },
      isGroupAt: mentioned,
      onlyMention: mentioned && !hasMeaningfulPayload(d, text, quoted),
      mentionedOthers: meta.mentionedOthers,
      raw: d,
    },
  }
}

function routeAmbientGroup(d, who = {}) {
  const groupId = d.group_openid || d.group_id || ''
  if (!groupId) return null
  const { openid, nick } = authorInfo(d)
  const chatKey = `qq:group:${groupId}`
  const meta = collectMentionMeta(d, who)
  const text = cleanContent(d.content, d, who)
  const quoted = extractQuoted(d, chatKey, 0, who)
  const mentioned = isMentioningBot(d, who)
  const hasPayload = hasMeaningfulPayload(d, text, quoted)
  if (!mentioned && !hasPayload) return null
  return {
    ambient: {
      chatKey,
      chat: { kind: 'group', id: String(groupId) },
      text,
      rawContent: String(d.content || ''),
      authorOpenid: openid,
      sender: nick,
      quoted,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyTo: { chatId: String(groupId), messageId: d.id || null },
      isGroupAt: mentioned,
      onlyMention: mentioned && !hasPayload,
      mentionedOthers: meta.mentionedOthers,
      raw: d,
    },
  }
}

function routeChannel(d, who = {}) {
  const guildId = d.guild_id || ''
  const channelId = d.channel_id || ''
  if (!guildId || !channelId) return null
  const { openid, nick } = authorInfo(d)
  const chatKey = `qq:channel:${guildId}:${channelId}`
  const meta = collectMentionMeta(d, who)
  const text = cleanContent(d.content, d, who)
  const quoted = extractQuoted(d, chatKey, 0, who)
  if (!hasMeaningfulPayload(d, text, quoted)) return null
  return {
    message: {
      chatKey,
      chat: { kind: 'channel', id: String(channelId), guildId: String(guildId) },
      text,
      rawContent: String(d.content || ''),
      authorOpenid: openid,
      sender: nick,
      quoted,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyTo: { chatId: String(channelId), messageId: d.id || null },
      isGroupAt: true,
      mentionedOthers: meta.mentionedOthers,
      raw: d,
    },
  }
}

function routeInteraction(d) {
  // Exact field priority verified against live QQ INTERACTION_CREATE payloads:
  // `data.resolved.button_id` MUST come first (legacy bug: missing it dropped callbacks).
  const dataId =
    d?.data?.resolved?.button_id ||
    d?.data?.resolved?.button_data ||
    d?.data?.id ||
    d?.data?.button_data?.id ||
    d?.data?.data?.id ||
    ''
  if (!dataId) return null
  const openid =
    d?.user_openid ||
    d?.group_member_openid ||
    d?.data?.resolved?.user_id ||
    d?.user?.id ||
    d?.user?.openid ||
    ''
  return {
    interaction: {
      id: String(d.id || ''),
      dataId: String(dataId),
      userOpenid: String(openid || ''),
      groupOpenid: String(d.group_openid || ''),
      raw: d,
    },
  }
}

export function routeEvent(dispatch, who = {}) {
  const type = dispatch?.t
  const d = dispatch?.d
  if (!d || typeof d !== 'object') return null

  switch (type) {
    case 'C2C_MESSAGE_CREATE':
      return routeC2C(d)
    case 'GROUP_AT_MESSAGE_CREATE':
      return routeGroup(d, who, true)
    case 'GROUP_MESSAGE_CREATE':
      return routeAmbientGroup(d, who)
    case 'AT_MESSAGE_CREATE':
      return routeChannel(d, who)
    case 'INTERACTION_CREATE':
      return routeInteraction(d)
    default:
      return null
  }
}
