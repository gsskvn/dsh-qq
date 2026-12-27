/**
 * QQ WebSocket gateway transport with heartbeat timeout detection, op7 RESUME,
 * op9 full IDENTIFY reset, close-4009 normal reconnect, and full cause logging.
 */

export const WS_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE: 3,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
}

// PUBLIC_GUILD_MESSAGES (1<<30) | USER_MESSAGE (1<<25) | INTERACTION_CREATE (1<<26)
export const WS_INTENTS = (1 << 30) | (1 << 25) | (1 << 26)

const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000
const HEARTBEAT_ACK_TIMEOUT_FACTOR = 2

function defaultTimer() {
  return {
    timeout(fn, ms) {
      const h = setTimeout(fn, ms)
      if (typeof h.unref === 'function') h.unref()
      return () => clearTimeout(h)
    },
    interval(fn, ms) {
      const h = setInterval(fn, ms)
      if (typeof h.unref === 'function') h.unref()
      return () => clearInterval(h)
    },
  }
}

export class QQWebSocketTransport {
  constructor({
    qqapi,
    logger = null,
    timer = null,
    onEvent = null,
    onReady = null,
    WebSocketClass = null,
  }) {
    this.qqapi = qqapi
    this.log = logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    this.timer = timer ?? defaultTimer()
    this.onEvent = onEvent
    this.onReady = onReady
    this.WebSocketClass = WebSocketClass ?? globalThis.WebSocket

    this.ws = null
    this.sequence = null
    this.sessionId = null
    this.resumable = false
    this.heartbeatIntervalMs = 0
    this.heartbeatTimer = null
    this.lastAckAt = 0
    this.awaitingAck = false
    this.reconnectAttempt = 0
    this.reconnectTimer = null
    this.stopped = false

    this.state = 'idle'
    this.connectedAt = null
    this.lastError = null
    this.botUsername = ''
  }

  getStatus() {
    return {
      state: this.state,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      reconnectAttempt: this.reconnectAttempt,
      botUsername: this.botUsername,
    }
  }

  async start() {
    if (this.stopped) return
    this.state = 'connecting'
    this.qqapi.startTokenRefresh()
    try {
      await this.qqapi.getAccessToken()
      const url = await this.qqapi.getGateway()
      this.connect(url)
    } catch (err) {
      this.lastError = String(err?.message || err).slice(0, 200)
      this.state = 'reconnecting'
      this.log.error(`transport start failed, retry in ${RECONNECT_MAX_MS / 1000}s:`, this.lastError)
      this.reconnectTimer?.()
      this.reconnectTimer = this.timer.timeout(() => {
        this.reconnectTimer = null
        this.start()
      }, RECONNECT_MAX_MS)
    }
  }

  connect(url = this.qqapi.gatewayUrl) {
    if (this.stopped) return
    if (!url) {
      this.start()
      return
    }
    this.state = 'connecting'
    this.log.info(`connecting WS (attempt ${this.reconnectAttempt + 1})`)
    const ws = new this.WebSocketClass(url)
    this.ws = ws

    ws.onopen = () => {
      this.log.debug('WS open, awaiting hello(op10)')
    }

    ws.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        this.log.warn('invalid WS JSON frame:', String(ev.data).slice(0, 160))
        return
      }
      this.handleMessage(msg)
    }

    ws.onclose = (ev) => {
      if (ev?.code === 4009) {
        this.log.info('WS close code=4009 (normal ~30min timeout), reconnecting')
      } else {
        this.log.warn(`WS close code=${ev?.code ?? '?'} reason=${ev?.reason || ''}`)
      }
      if (this.ws === ws) this.ws = null
      this.stopHeartbeat()
      if (!this.stopped) {
        this.state = 'reconnecting'
        this.scheduleReconnect()
      } else {
        this.state = 'stopped'
      }
    }

    ws.onerror = (ev) => {
      const e = ev?.error
      const parts = []
      if (e?.name) parts.push(String(e.name))
      if (e?.message) parts.push(String(e.message))
      if (e?.code) parts.push(`code=${e.code}`)
      if (ev?.type) parts.push(`event=${ev.type}`)
      if (ev?.target?.url) parts.push(`url=${String(ev.target.url).replace(/\?.*$/, '')}`)
      if (e?.cause) parts.push(`cause=${e.cause.code || e.cause.message || String(e.cause)}`)
      const detail = parts.length ? parts.join(' ') : '(no details)'
      this.lastError = detail.slice(0, 200)
      this.log.error('WS error:', detail)
    }
  }

  handleMessage(msg) {
    switch (msg?.op) {
      case WS_OP.HELLO:
        this.heartbeatIntervalMs = msg.d?.heartbeat_interval ?? 41_000
        this.startHeartbeat()
        this.identify()
        break
      case WS_OP.DISPATCH:
        if (msg.s !== undefined && msg.s !== null) this.sequence = msg.s
        if (msg.t === 'READY') {
          this.sessionId = msg.d?.session_id ?? null
          this.botUsername = String(msg.d?.user?.username || '')
          this.resumable = true
          this.reconnectAttempt = 0
          this.state = 'online'
          this.connectedAt = new Date().toISOString()
          this.lastError = null
          this.log.info(`WS READY session=${String(this.sessionId || '').slice(0, 8)}...`)
          this.onReady?.(msg.d)
        } else if (msg.t === 'RESUMED') {
          this.resumable = true
          this.reconnectAttempt = 0
          this.state = 'online'
          this.lastError = null
          this.log.info('WS RESUMED')
          this.onReady?.(msg.d)
        }
        this.onEvent?.(msg)
        break
      case WS_OP.HEARTBEAT_ACK:
        this.awaitingAck = false
        this.lastAckAt = Date.now()
        break
      case WS_OP.RECONNECT:
        this.log.warn('received op7 (RECONNECT), reconnecting with RESUME')
        this.resumable = true
        this.ws?.close(4000, 'op7 reconnect')
        break
      case WS_OP.INVALID_SESSION:
        this.log.warn('received op9 (INVALID_SESSION), clearing session for fresh IDENTIFY')
        this.resumable = false
        this.sessionId = null
        this.sequence = null
        this.ws?.close(4000, 'op9 invalid session')
        break
      default:
        this.log.debug('unhandled WS op:', msg?.op)
    }
  }

  startHeartbeat() {
    this.stopHeartbeat()
    this.awaitingAck = false
    this.lastAckAt = Date.now()
    this.heartbeatTimer = this.timer.interval(() => {
      if (!this.ws || this.ws.readyState !== 1) return
      if (
        this.awaitingAck &&
        Date.now() - this.lastAckAt > this.heartbeatIntervalMs * HEARTBEAT_ACK_TIMEOUT_FACTOR
      ) {
        this.log.warn('heartbeat ack timeout, forcing reconnect')
        this.ws.close(4000, 'heartbeat timeout')
        return
      }
      this.awaitingAck = true
      try {
        this.ws.send(JSON.stringify({ op: WS_OP.HEARTBEAT, d: this.sequence ?? null }))
      } catch (err) {
        this.log.error('heartbeat send failed:', err?.message)
      }
    }, this.heartbeatIntervalMs)
  }

  stopHeartbeat() {
    this.heartbeatTimer?.()
    this.heartbeatTimer = null
  }

  identify() {
    if (!this.ws || this.ws.readyState !== 1) return
    const token = `QQBot ${this.qqapi.token}`
    if (this.resumable && this.sessionId) {
      this.ws.send(
        JSON.stringify({
          op: WS_OP.RESUME,
          d: { token, session_id: this.sessionId, seq: this.sequence ?? null },
        }),
      )
    } else {
      this.ws.send(
        JSON.stringify({
          op: WS_OP.IDENTIFY,
          d: { token, intents: WS_INTENTS, shard: [0, 1] },
        }),
      )
    }
  }

  scheduleReconnect() {
    if (this.stopped) return
    this.reconnectTimer?.()
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt)
    this.reconnectAttempt += 1
    this.reconnectTimer = this.timer.timeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  stop() {
    this.stopped = true
    this.state = 'stopped'
    this.stopHeartbeat()
    this.reconnectTimer?.()
    this.reconnectTimer = null
    try {
      this.ws?.close(4000, 'dsh-qq stop')
    } catch {
      /* ignore close errors */
    }
    this.ws = null
  }
}
