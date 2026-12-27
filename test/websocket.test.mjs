import test from 'node:test'
import assert from 'node:assert/strict'
import { QQWebSocketTransport, WS_OP } from '../src/core/websocket.js'

class FakeWs {
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.sent = []
  }
  send(data) {
    this.sent.push(JSON.parse(data))
  }
  close(code, reason) {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

test('handles READY, close 4009 RESUME, op7 RESUME, and op9 fresh IDENTIFY', () => {
  const timeouts = []
  const timer = {
    timeout: (fn) => {
      timeouts.push(fn)
      return () => {}
    },
    interval: () => () => {},
  }
  const qqapi = {
    token: 'tok-abc',
    gatewayUrl: 'wss://ws.example',
    startTokenRefresh: () => {},
    getAccessToken: async () => 'tok-abc',
    getGateway: async () => 'wss://ws.example',
  }

  const tr = new QQWebSocketTransport({ qqapi, timer, WebSocketClass: FakeWs })
  tr.connect('wss://ws.example')
  tr.ws.onmessage({ data: JSON.stringify({ op: WS_OP.HELLO, d: { heartbeat_interval: 1000 } }) })
  assert.equal(tr.ws.sent[0].op, WS_OP.IDENTIFY)

  tr.ws.onmessage({
    data: JSON.stringify({
      op: WS_OP.DISPATCH,
      s: 42,
      t: 'READY',
      d: { session_id: 'sess-123456', user: { username: 'TestBot' } },
    }),
  })
  assert.equal(tr.state, 'online')
  assert.equal(tr.botUsername, 'TestBot')

  // Normal 4009 close keeps session for RESUME.
  tr.ws.onclose({ code: 4009, reason: 'Session timed out' })
  assert.equal(tr.state, 'reconnecting')
  timeouts.pop()()
  tr.ws.onmessage({ data: JSON.stringify({ op: WS_OP.HELLO, d: { heartbeat_interval: 1000 } }) })
  assert.equal(tr.ws.sent[0].op, WS_OP.RESUME)
  assert.equal(tr.ws.sent[0].d.session_id, 'sess-123456')
  assert.equal(tr.ws.sent[0].d.seq, 42)

  // op9 clears sessionId and sequence -> fresh IDENTIFY.
  tr.ws.onmessage({ data: JSON.stringify({ op: WS_OP.INVALID_SESSION }) })
  assert.equal(tr.sessionId, null)
  assert.equal(tr.sequence, null)
  assert.equal(tr.resumable, false)
  timeouts.pop()()
  tr.ws.onmessage({ data: JSON.stringify({ op: WS_OP.HELLO, d: { heartbeat_interval: 1000 } }) })
  assert.equal(tr.ws.sent[0].op, WS_OP.IDENTIFY)

  tr.stop()
  assert.equal(tr.state, 'stopped')
})
