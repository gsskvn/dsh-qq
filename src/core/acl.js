/**
 * Fail-closed Access Control List (ACL) + per-chat sliding-window rate limiter.
 */

export class Acl {
  /**
   * @param {object} opts
   * @param {string[]} [opts.allowFrom]       Private C2C allowlist (empty = deny all)
   * @param {string[]} [opts.groupAllowFrom]  Group/channel allowlist (empty = deny all)
   * @param {string[]} [opts.ownerOpenids]    Per-bot owner openids
   * @param {number}   [opts.maxPerMin]       Max accepted messages per chatKey per 60s
   * @param {Function} [opts.onDeny]          Audit callback ({ chat, authorOpenid, reason })
   * @param {Function} [opts.nowFn]           Clock injection for tests
   */
  constructor({ allowFrom = [], groupAllowFrom = [], ownerOpenids = [], maxPerMin = 30, onDeny = null, nowFn = Date.now } = {}) {
    this.allowFrom = new Set(allowFrom.filter(Boolean))
    this.groupAllowFrom = new Set(groupAllowFrom.filter(Boolean))
    this.ownerOpenids = new Set(ownerOpenids.filter(Boolean))
    this.maxPerMin = Math.max(1, Number(maxPerMin) || 30)
    this.onDeny = typeof onDeny === 'function' ? onDeny : null
    this.nowFn = nowFn
    this.windows = new Map() // chatKey -> number[]
  }

  isOwner(openid) {
    const id = String(openid || '').trim()
    return Boolean(id) && this.ownerOpenids.has(id)
  }

  ownerList() {
    return [...this.ownerOpenids]
  }

  _deny(chat, authorOpenid, reason) {
    try {
      this.onDeny?.({ chat, authorOpenid, reason })
    } catch {
      /* audit failure must never break ACL check */
    }
    return { allowed: false, reason }
  }

  check(chat, authorOpenid, chatKey = '') {
    const kind = chat?.kind
    const isGroupLike = kind === 'group' || kind === 'channel'
    const list = isGroupLike ? this.groupAllowFrom : this.allowFrom
    const targetId = isGroupLike ? String(chat?.id || '') : String(authorOpenid || chat?.id || '')

    if (list.size === 0) {
      return this._deny(chat, authorOpenid, isGroupLike ? 'groupAllowFrom-empty' : 'allowFrom-empty')
    }
    if (!list.has('*') && !list.has(targetId) && !(isGroupLike && chat?.guildId && list.has(chat.guildId))) {
      return this._deny(chat, authorOpenid, 'not-in-allowlist')
    }

    const key = chatKey || `${kind}:${targetId}`
    const now = this.nowFn()
    const cutoff = now - 60_000
    const bucket = (this.windows.get(key) || []).filter((ts) => ts > cutoff)
    if (bucket.length >= this.maxPerMin) {
      this.windows.set(key, bucket)
      return this._deny(chat, authorOpenid, 'rate-limited')
    }
    bucket.push(now)
    this.windows.set(key, bucket)
    return { allowed: true }
  }
}
