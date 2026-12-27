/**
 * QQ OpenAPI v2 client: OAuth token refresh, gateway discovery, text/media/file
 * sending, 1-based multipart upload (sliced sequentially!), msg_seq anti-replay,
 * rate-limit backoff (50015014), permanent error stop (11255), and interaction ack.
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'

export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
export const SANDBOX_ENDPOINT = 'https://sandbox.api.sgroup.qq.com'
export const PROD_ENDPOINT = 'https://api.sgroup.qq.com'
export const MD5_10M_BYTES = 10_002_432
export const RATE_LIMIT_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000, 60_000]
const TOKEN_TTL_MARGIN_MS = 60_000
const REFRESH_CHECK_MS = 30_000
const FILE_INFO_TTL_MS = 12 * 60 * 60 * 1000
const HTTP_TIMEOUT_MS = 10_000

const RATE_LIMIT_CODES = new Set([50015014])
const PERMANENT_ERROR_CODES = new Set([11255])

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function defaultTimer() {
  return {
    interval(fn, ms) {
      const h = setInterval(fn, ms)
      if (typeof h.unref === 'function') h.unref()
      return () => clearInterval(h)
    },
    timeout(fn, ms) {
      const h = setTimeout(fn, ms)
      if (typeof h.unref === 'function') h.unref()
      return () => clearTimeout(h)
    },
  }
}

export class QQApi {
  constructor({
    id,
    secret,
    sandbox = true,
    logger = null,
    timer = null,
    fetchImpl = null,
    sleepImpl = null,
    onTraceSend = null,
    httpTimeoutMs = HTTP_TIMEOUT_MS,
  }) {
    this.appId = String(id || '')
    this.secret = String(secret || '')
    this.sandbox = Boolean(sandbox)
    this.log = logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    this.timer = timer ?? defaultTimer()
    this.fetchImpl = fetchImpl ?? globalThis.fetch
    this.sleepImpl = sleepImpl ?? defaultSleep
    this.onTraceSend = typeof onTraceSend === 'function' ? onTraceSend : null
    this.httpTimeoutMs = httpTimeoutMs

    this.endpoint = this.sandbox ? SANDBOX_ENDPOINT : PROD_ENDPOINT
    this.token = null
    this.tokenExpiresAt = 0
    this.gatewayUrl = null
    this.seqCounter = 0
    this.fileInfoCache = new Map()
    this._refreshDisposer = null
    this._stopped = false
  }

  nextSeq() {
    this.seqCounter = (this.seqCounter + 1) % 2 ** 31
    return this.seqCounter
  }

  _trace(note) {
    try {
      this.onTraceSend?.(note)
    } catch {
      /* trace must never disrupt sending */
    }
  }

  async _fetchWithTimeout(url, init = {}, timeoutMs = this.httpTimeoutMs) {
    const controller = new AbortController()
    const h = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof h.unref === 'function') h.unref()
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal })
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`QQ API timeout (${timeoutMs}ms): ${url}`)
      }
      throw err
    } finally {
      clearTimeout(h)
    }
  }

  startTokenRefresh() {
    if (this._refreshDisposer) return
    this._stopped = false
    this._refreshDisposer = this.timer.interval(() => {
      if (this._stopped) return
      if (Date.now() + TOKEN_TTL_MARGIN_MS >= this.tokenExpiresAt) {
        this.refreshToken().catch((err) => this.log.error('token refresh failed:', err?.message))
      }
    }, REFRESH_CHECK_MS)
  }

  stop() {
    this._stopped = true
    this._refreshDisposer?.()
    this._refreshDisposer = null
  }

  async getAccessToken(force = false) {
    if (!force && this.token && Date.now() + TOKEN_TTL_MARGIN_MS < this.tokenExpiresAt) {
      return this.token
    }
    return this.refreshToken()
  }

  async refreshToken() {
    const res = await this._fetchWithTimeout(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.secret }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`getAppAccessToken HTTP ${res.status}: ${body.slice(0, 200)}`)
    }
    const data = await res.json()
    if (!data?.access_token) {
      throw new Error(`getAppAccessToken missing access_token: ${JSON.stringify(data).slice(0, 200)}`)
    }
    this.token = data.access_token
    this.log.addSecret?.(this.token)
    this.tokenExpiresAt = Date.now() + (Number(data.expires_in) || 7200) * 1000
    this.log.debug('token refreshed')
    return this.token
  }

  async getGateway() {
    if (this.gatewayUrl) return this.gatewayUrl
    const token = await this.getAccessToken()
    const res = await this._fetchWithTimeout(`${this.endpoint}/gateway`, {
      headers: { Authorization: `QQBot ${token}` },
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`gateway HTTP ${res.status}: ${body.slice(0, 200)}`)
    }
    const data = await res.json()
    if (!data?.url) throw new Error('gateway response missing url')
    this.gatewayUrl = data.url
    return this.gatewayUrl
  }

  messageUrl(chat) {
    if (chat?.kind === 'group') return `${this.endpoint}/v2/groups/${chat.id}/messages`
    if (chat?.kind === 'channel') return `${this.endpoint}/channels/${chat.id}/messages`
    return `${this.endpoint}/v2/users/${chat.id}/messages`
  }

  async postWithRetry(url, token, body) {
    let curToken = token
    let authRetried = false
    for (let attempt = 0; attempt <= RATE_LIMIT_BACKOFF_MS.length; attempt += 1) {
      let res
      try {
        res = await this._fetchWithTimeout(url, {
          method: 'POST',
          headers: {
            Authorization: `QQBot ${curToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        })
      } catch (err) {
        this.log.error('QQ POST network error:', err?.message)
        return { __fail: true, kind: 'network', status: 0, code: 0, message: err?.message || String(err) }
      }

      if (res.ok) {
        return res.json().catch(() => ({}))
      }

      if ((res.status === 401 || res.status === 403) && !authRetried) {
        authRetried = true
        this.log.warn(`QQ POST HTTP ${res.status}, forcing token refresh and retrying once`)
        try {
          curToken = await this.getAccessToken(true)
          continue
        } catch (err) {
          this.log.error('token refresh after 401/403 failed:', err?.message)
        }
      }

      const rawText = await res.text().catch(() => '')
      let parsed = null
      try {
        parsed = JSON.parse(rawText)
      } catch {
        parsed = null
      }
      const code = Number(parsed?.err_code ?? parsed?.code ?? 0)
      const message = String(parsed?.message || rawText).slice(0, 240)

      if (PERMANENT_ERROR_CODES.has(code)) {
        this.log.error(`QQ permanent error code=${code} status=${res.status}: ${message}`)
        return { __fail: true, kind: 'perm', status: res.status, code, message }
      }

      if (RATE_LIMIT_CODES.has(code) || res.status === 429) {
        if (attempt < RATE_LIMIT_BACKOFF_MS.length) {
          const waitMs = RATE_LIMIT_BACKOFF_MS[attempt]
          this.log.warn(`QQ rate limit code=${code} status=${res.status}, retry in ${waitMs}ms`)
          await this.sleepImpl(waitMs)
          try {
            curToken = await this.getAccessToken()
          } catch {
            /* keep curToken */
          }
          // Fresh seq on retry only for message endpoints that carry msg_seq.
          if ('msg_seq' in body) body.msg_seq = this.nextSeq()
          continue
        }
        this.log.error(`QQ rate limit exhausted code=${code} status=${res.status}: ${message}`)
        return { __fail: true, kind: 'rate', status: res.status, code, message }
      }

      this.log.error(`QQ POST failed status=${res.status} code=${code}: ${message}`)
      return { __fail: true, kind: 'http', status: res.status, code, message }
    }
    return { __fail: true, kind: 'rate', status: 429, code: 50015014, message: 'rate limit exhausted' }
  }

  /**
   * Send a text/markdown/keyboard message.
   * Always returns null on failure (never leaks internal `__fail` sentinel).
   */
  async sendMessage(chat, { blocks = [], passive = false, msgId, quoteId, keyboard, markdown } = {}) {
    const text = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim()
    if (!text) return null

    const body = {
      content: text,
      msg_type: chat?.kind === 'channel' ? 1 : (markdown ? 2 : 0),
      msg_seq: this.nextSeq(),
    }
    if (markdown && chat?.kind !== 'channel') body.markdown = { content: markdown }
    if (passive && msgId) body.msg_id = msgId
    if (keyboard) body.keyboard = keyboard
    if (quoteId) {
      body.message_reference = {
        message_id: quoteId,
        ignore_get_message_error: true,
      }
    }

    const url = this.messageUrl(chat)
    const token = await this.getAccessToken()
    const who = `${chat?.kind || '?'}:${chat?.id || '?'}`
    const preview = text.replace(/\s+/g, ' ').slice(0, 60)
    this._trace(`SEND intent ${who} len=${text.length}${passive ? ' passive' : ''}${quoteId ? ' quote' : ''}${keyboard ? ' kb' : ''} seq=${body.msg_seq} | ${preview}`)

    let res = await this.postWithRetry(url, token, body)

    // Quote fallback: strip message_reference and retry ONCE with a NEW msg_seq.
    // Never retry permanent (11255), rate-limit-exhausted (50015014), or network timeouts (avoid duplicates).
    if (quoteId && res?.__fail && res.kind !== 'rate' && res.kind !== 'perm' && res.kind !== 'network') {
      this.log.warn(`send with quote failed (kind=${res.kind}), retrying once without quote`)
      this._trace(`SEND quote-fallback ${who} prev_seq=${body.msg_seq}`)
      delete body.message_reference
      body.msg_seq = this.nextSeq()
      res = await this.postWithRetry(url, token, body)
    }

    if (res?.__fail) {
      this._trace(`SEND fail ${who} len=${text.length} kind=${res.kind} status=${res.status} code=${res.code}`)
      return null
    }
    this._trace(`SEND ok ${who} len=${text.length} msg_id=${res?.id || '?'}`)
    return res
  }

  /**
   * 5-step QQ multipart media upload (`fileType`: 1=image, 2=video, 3=audio, 4=file).
   * CRITICAL: `parts[].index` is 1-based on QQ API; we ALWAYS slice sequentially
   * by sorted part order and pass `p.index` verbatim to `upload_part_finish`.
   */
  async uploadMedia(chat, filePath, { fileType = 1, fileName } = {}) {
    const id = chat?.id
    if (!id) throw new Error('uploadMedia: missing chat.id')
    const scope = chat.kind === 'group' ? `groups/${id}` : `users/${id}`

    const fname = fileName || basename(filePath)
    const st = statSync(filePath)
    const cacheKey = `${scope}:${fileType}:${filePath}:${fname}:${st.size}:${st.mtimeMs}`
    const hit = this.fileInfoCache.get(cacheKey)
    if (hit && Date.now() - hit.at < FILE_INFO_TTL_MS) return hit.fileInfo

    const data = readFileSync(filePath)
    const md5 = createHash('md5').update(data).digest('hex')
    const sha1 = createHash('sha1').update(data).digest('hex')
    const md5_10m = createHash('md5').update(data.subarray(0, MD5_10M_BYTES)).digest('hex')

    const token = await this.getAccessToken()
    const base = `${this.endpoint}/v2/${scope}`

    const prep = await this.postWithRetry(`${base}/upload_prepare`, token, {
      file_type: fileType,
      file_size: String(data.length),
      file_name: fname,
      md5,
      sha1,
      md5_10m,
    })
    if (prep?.__fail || !prep?.upload_id || !Array.isArray(prep?.parts) || prep.parts.length === 0) {
      throw new Error(`upload_prepare failed: ${JSON.stringify(prep).slice(0, 200)}`)
    }

    const ordered = [...prep.parts].sort((a, b) => Number(a.index) - Number(b.index))
    let offset = 0
    for (const part of ordered) {
      const partSize = Number(part.block_size) || Number(prep.block_size) || data.length
      const chunk = data.subarray(offset, offset + partSize)
      if (chunk.length === 0) {
        throw new Error(`upload part ${part.index} sliced empty at offset ${offset}/${data.length}`)
      }
      offset += chunk.length

      // Signed URL PUT carries auth in query string; do NOT attach QQBot Authorization header.
      const putRes = await this._fetchWithTimeout(
        part.presigned_url,
        {
          method: 'PUT',
          body: chunk,
        },
        Math.max(this.httpTimeoutMs, 60_000),
      )
      if (!putRes.ok) {
        throw new Error(`upload part ${part.index} PUT HTTP ${putRes.status}`)
      }

      const partMd5 = createHash('md5').update(chunk).digest('hex')
      const fin = await this.postWithRetry(`${base}/upload_part_finish`, token, {
        upload_id: prep.upload_id,
        part_index: part.index,
        block_size: String(chunk.length),
        md5: partMd5,
      })
      if (fin?.__fail) {
        throw new Error(`upload_part_finish ${part.index} failed: ${fin.message || fin.code}`)
      }
    }

    const merged = await this.postWithRetry(`${base}/files`, token, {
      file_type: fileType,
      srv_send_msg: false,
      file_name: fname,
      upload_id: prep.upload_id,
    })
    if (merged?.__fail || !merged?.file_info) {
      throw new Error(`files merge failed: ${JSON.stringify(merged).slice(0, 200)}`)
    }

    this.fileInfoCache.set(cacheKey, { fileInfo: merged.file_info, at: Date.now() })
    return merged.file_info
  }

  async sendMediaMessage(chat, fileInfo, { passive = false, msgId, kind = 'media' } = {}) {
    if (!fileInfo) return null
    const who = `${chat?.kind || '?'}:${chat?.id || '?'}`
    const body = {
      msg_type: 7,
      media: { file_info: fileInfo },
      msg_seq: this.nextSeq(),
    }
    if (passive && msgId) body.msg_id = msgId
    const token = await this.getAccessToken()
    this._trace(`SEND ${kind} intent ${who} seq=${body.msg_seq}`)
    const res = await this.postWithRetry(this.messageUrl(chat), token, body)
    if (res?.__fail) {
      this._trace(`SEND ${kind} fail ${who} kind=${res.kind} status=${res.status} code=${res.code}`)
      return null
    }
    this._trace(`SEND ${kind} ok ${who} msg_id=${res?.id || '?'}`)
    return res
  }

  async ackInteraction(interactionId, code = 0) {
    if (!interactionId) return false
    const token = await this.getAccessToken()
    try {
      const res = await this._fetchWithTimeout(`${this.endpoint}/interactions/${interactionId}`, {
        method: 'PUT',
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code }),
      })
      return res.ok
    } catch (err) {
      this.log.warn('ackInteraction failed:', err?.message)
      return false
    }
  }
}
