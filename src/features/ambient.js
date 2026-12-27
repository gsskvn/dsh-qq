/**
 * Group ambient ring buffer.
 *
 * Keeps the last `size` unaddressed group messages per chatKey and freezes a
 * `lastRender` snapshot so `<qq-quote N>` indexes match the exact lines the
 * model actually saw even if new messages arrive during generation.
 */

export class AmbientBuffer {
  constructor(size = 20) {
    this.size = Math.max(0, Math.floor(Number(size) || 0))
    this.buffers = new Map() // chatKey -> entry[]
    this.lastRender = new Map() // chatKey -> entry[]
  }

  push(chatKey, entry) {
    if (!chatKey || this.size <= 0 || !entry) return
    const imgAtts = (Array.isArray(entry.attachments) ? entry.attachments : [])
      .filter((a) => a?.url && (!a.content_type || String(a.content_type).toLowerCase().startsWith('image/')))
      .map((a) => ({ url: a.url, content_type: a.content_type || 'image/png', filename: a.filename || '' }))
    const rawText = String(entry.text || '').trim()
    if (!rawText && imgAtts.length === 0) return
    const list = this.buffers.get(chatKey) || []
    list.push({
      sender: String(entry.sender || '').trim() || '群友',
      authorOpenid: String(entry.authorOpenid || ''),
      text: (rawText || '[图片]').slice(0, 400),
      messageId: entry.messageId || null,
      attachments: imgAtts,
      imageConsumed: false,
      isMine: Boolean(entry.isMine),
      at: Number(entry.at) || Date.now(),
    })
    if (list.length > this.size) list.splice(0, list.length - this.size)
    this.buffers.set(chatKey, list)
  }

  /**
   * Carry over unconsumed recent image attachments sent by the same author in
   * ambient group traffic (e.g., user sends GIF sticker then follows up with @bot).
   */
  takeRecentAuthorImages(chatKey, authorOpenid, { maxAgeMs = 90_000, maxImages = 2, now = Date.now() } = {}) {
    if (!chatKey || !authorOpenid) return []
    const list = this.buffers.get(chatKey) || []
    const out = []
    for (let i = list.length - 1; i >= 0 && out.length < maxImages; i -= 1) {
      const item = list[i]
      if (!item || item.imageConsumed || !item.attachments?.length) continue
      if (item.authorOpenid !== authorOpenid) continue
      if (now - item.at > maxAgeMs) break
      for (const att of item.attachments) {
        if (out.length >= maxImages) break
        out.push({ ...att })
      }
      item.imageConsumed = true
    }
    return out
  }

  render(chatKey, { clear = false } = {}) {
    const list = this.buffers.get(chatKey) || []
    if (list.length === 0) {
      this.lastRender.set(chatKey, [])
      return ''
    }
    const snapshot = list.map((item) => ({ ...item }))
    this.lastRender.set(chatKey, snapshot)
    if (clear) this.buffers.delete(chatKey)
    const lines = snapshot.map((item, i) => {
      const who = item.isMine ? `${item.sender}（你自己）` : item.sender
      return `[${i + 1}] ${who}：${item.text}`
    })
    return lines.join('\n')
  }

  renderedList(chatKey) {
    return this.lastRender.get(chatKey) || []
  }

  renderSection(chatKey, { clear = false } = {}) {
    const ambientText = this.render(chatKey, { clear })
    if (!ambientText) return ''
    return [
      '（系统信息，不用回应：以下是刚才群里的聊天背景，仅供了解大家在聊什么，不要逐条回应；编号可用于 <qq-quote N> 引用）',
      ambientText,
      '——以上是群聊背景，下面是本轮当前消息——',
    ].join('\n')
  }

  wrapWithAmbient(chatKey, currentBody, { clear = false, directed = true } = {}) {
    const section = this.renderSection(chatKey, { clear })
    if (!section) return currentBody
    const parts = [section]
    if (directed === false) {
      parts.push('（系统信息，不用回应：⚠️ 注意：下面这条不是对你说的，是群里别人之间的对话。你只是碰巧看到随机插嘴，别把它当成冲你来的。）')
    }
    if (currentBody) parts.push(currentBody)
    return parts.join('\n').trim()
  }

  clear(chatKey) {
    if (chatKey) {
      this.buffers.delete(chatKey)
      this.lastRender.delete(chatKey)
    } else {
      this.buffers.clear()
      this.lastRender.clear()
    }
  }
}
