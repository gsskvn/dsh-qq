/**
 * Inbound message batcher:
 * - Waits `windowMs` of quiet time before flushing (capped by `maxWaitMs`).
 * - Immediately flushes when `groupKey` (speaker) changes so two people's lines never fuse.
 * - Retries once after a short delay on transient flush errors.
 */

export const BATCH_SEPARATOR = '\n—— 紧接着又发了一条 ——\n'

function defaultTimer() {
  return {
    timeout(fn, ms) {
      const h = setTimeout(fn, ms)
      if (typeof h.unref === 'function') h.unref()
      return () => clearTimeout(h)
    },
  }
}

export function joinBatchedTexts(items) {
  return items
    .map((item) => String(item?.text || '').trim())
    .filter(Boolean)
    .join(BATCH_SEPARATOR)
}

export class MessageBatcher {
  constructor({
    windowMs = 1200,
    maxWaitMs = 6000,
    maxItems = 6,
    retryDelayMs = 500,
    timer = null,
    logger = null,
    onFlush,
  }) {
    this.windowMs = Math.max(0, Number(windowMs) || 0)
    this.maxWaitMs = Math.max(0, Number(maxWaitMs) || 0)
    this.maxItems = Math.max(1, Number(maxItems) || 6)
    this.retryDelayMs = Math.max(0, Number(retryDelayMs) || 0)
    this.timer = timer ?? defaultTimer()
    this.log = logger ?? { warn: () => {}, error: () => {} }
    this.onFlush = onFlush
    this.buckets = new Map() // chatKey -> { items, groupKey, windowTimer, maxTimer }
  }

  enqueue(chatKey, item, groupKey = '') {
    if (this.windowMs <= 0) {
      return this._deliverWithRetry(chatKey, [item])
    }
    const existing = this.buckets.get(chatKey)
    if (existing && existing.groupKey !== groupKey) {
      void this.flush(chatKey)
    }

    let bucket = this.buckets.get(chatKey)
    if (!bucket) {
      bucket = { items: [], groupKey, windowTimer: null, maxTimer: null }
      this.buckets.set(chatKey, bucket)
      if (this.maxWaitMs > 0) {
        bucket.maxTimer = this.timer.timeout(() => {
          void this.flush(chatKey)
        }, this.maxWaitMs)
      }
    }

    bucket.items.push(item)
    bucket.windowTimer?.()
    if (bucket.items.length >= this.maxItems) {
      return this.flush(chatKey)
    }

    bucket.windowTimer = this.timer.timeout(() => {
      void this.flush(chatKey)
    }, this.windowMs)
    return undefined
  }

  async flush(chatKey) {
    const bucket = this.buckets.get(chatKey)
    if (!bucket) return
    this.buckets.delete(chatKey)
    bucket.windowTimer?.()
    bucket.maxTimer?.()
    if (!bucket.items.length) return
    await this._deliverWithRetry(chatKey, bucket.items)
  }

  async flushAll() {
    const keys = [...this.buckets.keys()]
    for (const key of keys) {
      await this.flush(key)
    }
  }

  async _deliverWithRetry(chatKey, items) {
    try {
      await this.onFlush(chatKey, items)
    } catch (err) {
      this.log.warn(`batch flush failed for ${chatKey}, retrying in ${this.retryDelayMs}ms:`, err?.message)
      if (this.retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs))
      }
      try {
        await this.onFlush(chatKey, items)
      } catch (err2) {
        this.log.error(`batch flush failed twice for ${chatKey}:`, err2?.message)
      }
    }
  }
}
