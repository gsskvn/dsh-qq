import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../src/core/config.js'
import { Outbound, FALLBACK_TEXT } from '../src/bridge/outbound.js'
import { TurnContext, TurnRegistry } from '../src/bridge/turn-context.js'

function makeSessionMap(mapping) {
  return {
    chatForSession: (sid) => mapping[sid] || null,
  }
}

test('overlapping private + group turns on borrowed live session route each reply to its OWN chat and msgId', async () => {
  const sent = []
  const rawLogs = []
  const registry = new TurnRegistry()
  const cfg = normalizeConfig({
    instance: { id: 'dev-mir', mode: 'mirror' },
    session: { mirrorWebToQQ: false },
    ops: { outbound: { deliverWindowMs: 0, deliverMaxWaitMs: 0, autoQuoteChance: 0, progressMarkers: false } },
  })
  const ob = new Outbound({
    ctx: {},
    config: cfg,
    turnRegistry: registry,
    sessionMap: makeSessionMap({ 'session-shared': { kind: 'group', id: 'g-latest', chatKey: 'qq:group:g-latest' } }),
    send: async (chat, opts) => {
      sent.push({ chatKey: chat.chatKey, msgId: opts.msgId, text: opts.blocks[0].text })
      return { id: 'ok' }
    },
    onSayRaw: (entry) => rawLogs.push(entry.rawText),
  })

  // Turn 1 from private chat, Turn 2 from group chat — overlapping!
  registry.enqueuePending('session-shared', {
    chatKey: 'qq:user:priv-1',
    chat: { kind: 'user', id: 'priv-1', chatKey: 'qq:user:priv-1' },
    msgId: 'msg-priv-1',
    quoteId: 'msg-priv-1',
    turnCtx: new TurnContext({ instanceId: 'dev-mir', mode: 'mirror', chatKey: 'qq:user:priv-1', chat: { kind: 'user', id: 'priv-1' } }),
  })
  ob.onSessionEvent({ id: 'session-shared' }, { type: 'turn/start', data: { turn: 1 } })

  // Group turn arrives BEFORE private turn finishes!
  registry.enqueuePending('session-shared', {
    chatKey: 'qq:group:grp-2',
    chat: { kind: 'group', id: 'grp-2', chatKey: 'qq:group:grp-2' },
    msgId: 'msg-grp-2',
    quoteId: 'msg-grp-2',
    turnCtx: new TurnContext({ instanceId: 'dev-mir', mode: 'mirror', chatKey: 'qq:group:grp-2', chat: { kind: 'group', id: 'grp-2' } }),
  })
  ob.onSessionEvent({ id: 'session-shared' }, { type: 'turn/start', data: { turn: 2 } })

  ob.onSessionEvent({ id: 'session-shared' }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '私聊回复<qq-memory>raw</qq-memory>' }] } } })
  ob.onSessionEvent({ id: 'session-shared' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ob.onSessionEvent({ id: 'session-shared' }, { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '群聊回复' }] } } })
  ob.onSessionEvent({ id: 'session-shared' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 25))

  assert.deepEqual(sent, [
    { chatKey: 'qq:user:priv-1', msgId: 'msg-priv-1', text: '私聊回复' },
    { chatKey: 'qq:group:grp-2', msgId: 'msg-grp-2', text: '群聊回复' },
  ])
  assert.equal(rawLogs[0], '私聊回复<qq-memory>raw</qq-memory>')
})

test('already-running web turn is NEVER hijacked when a new QQ message queues pending, and web text stays out of sayLog', async () => {
  const sent = []
  const rawLogs = []
  const registry = new TurnRegistry()
  const cfg = normalizeConfig({
    instance: { id: 'dev', mode: 'mirror' },
    session: { mirrorWebToQQ: false },
    ops: { outbound: { deliverWindowMs: 0, deliverMaxWaitMs: 0, progressMarkers: true, autoQuoteChance: 0 } },
  })
  const ob = new Outbound({
    ctx: {},
    config: cfg,
    turnRegistry: registry,
    sessionMap: makeSessionMap({ 'session-web': { kind: 'user', id: 'u1', chatKey: 'qq:user:u1' } }),
    send: async (_chat, opts) => { sent.push(opts.blocks[0].text); return { id: 'ok' } },
    onSayRaw: (entry) => rawLogs.push(entry.rawText),
  })

  // Web turn 10 starts BEFORE any QQ message arrives.
  ob.onSessionEvent({ id: 'session-web' }, { type: 'turn/start', data: { turn: 10 } })
  // Now a QQ message is queued waiting for turn 11.
  const qqCtx = new TurnContext({ instanceId: 'dev', mode: 'mirror', chatKey: 'qq:user:u1', chat: { kind: 'user', id: 'u1' } })
  registry.enqueuePending('session-web', {
    chatKey: 'qq:user:u1',
    chat: { kind: 'user', id: 'u1', chatKey: 'qq:user:u1' },
    msgId: 'm-qq',
    quoteId: 'm-qq',
    turnCtx: qqCtx,
  })
  // Web turn 10 emits text and ends — MUST NOT leak to QQ, MUST NOT log to sayLog, MUST NOT consume qqCtx!
  ob.onSessionEvent({ id: 'session-web' }, { type: 'assistant/message', data: { turn: 10, message: { content: [{ type: 'text', text: '网页私密输出' }] } } })
  ob.onSessionEvent({ id: 'session-web' }, { type: 'turn/end', data: { turn: 10, reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(sent.length, 0)
  assert.equal(rawLogs.length, 0)
  assert.equal(qqCtx.disposed, false)

  // Now QQ turn 11 starts and errors with no output -> emits fallback text!
  ob.onSessionEvent({ id: 'session-web' }, { type: 'turn/start', data: { turn: 11 } })
  ob.onSessionEvent({ id: 'session-web' }, { type: 'turn/end', data: { turn: 11, reason: { kind: 'error' } } })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(sent.length, 1)
  assert.ok(sent[0].startsWith(FALLBACK_TEXT))
})

test('autoQuote rolls ONCE per flush and only attaches to first chunk; <qq-quote N> uses snapshot', async () => {
  const calls = []
  let rolls = 0
  const registry = new TurnRegistry()
  const cfg = normalizeConfig({
    instance: { id: 'comp', mode: 'companion' },
    ops: { outbound: { deliverWindowMs: 0, deliverMaxWaitMs: 0, autoQuoteChance: 0.2 } },
  })
  const ambient = {
    renderedList: () => [
      { messageId: 'snap-1' },
      { messageId: 'snap-2' },
    ],
  }
  const ob = new Outbound({
    ctx: {},
    config: cfg,
    turnRegistry: registry,
    ambient,
    randomFn: () => { rolls += 1; return 0.1 },
    sessionMap: makeSessionMap({ s1: { kind: 'group', id: 'g1', chatKey: 'qq:group:g1' } }),
    send: async (_chat, opts) => { calls.push(opts); return { id: 'ok' } },
  })

  registry.enqueuePending('s1', { chatKey: 'qq:group:g1', chat: { kind: 'group', id: 'g1', chatKey: 'qq:group:g1' }, msgId: 'in-1', quoteId: 'in-1' })
  ob.onSessionEvent({ id: 's1' }, { type: 'turn/start', data: { turn: 1 } })
  ob.onSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '第一段挺长的\n\n第二段也挺长的' }] } } })
  ob.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(rolls, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].quoteId, 'in-1')
  assert.equal(calls[1].quoteId, undefined)

  calls.length = 0
  registry.enqueuePending('s1', { chatKey: 'qq:group:g1', chat: { kind: 'group', id: 'g1', chatKey: 'qq:group:g1' }, msgId: 'in-2', quoteId: 'in-2' })
  ob.onSessionEvent({ id: 's1' }, { type: 'turn/start', data: { turn: 2 } })
  ob.onSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '<qq-quote 2/>回复第2条' }] } } })
  ob.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls[0].quoteId, 'snap-2')
})
