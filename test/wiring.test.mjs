import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QqInstance } from '../src/bridge/instance.js'
import { WS_OP } from '../src/core/websocket.js'
import { isSameOriginOrLoopback } from '../src/ops/status-route.js'

class FakeWs {
  constructor() { this.readyState = 1 }
  send() {}
  close() { this.readyState = 3 }
}

function mockFetch(sentTexts) {
  return async (url, init = {}) => {
    if (url.includes('getAppAccessToken')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok-xyz123456', expires_in: 7200 }) }
    }
    if (url.endsWith('/gateway')) {
      return { ok: true, status: 200, json: async () => ({ url: 'wss://ws.example' }) }
    }
    if (url.includes('/messages')) {
      sentTexts.push(JSON.parse(init.body).content)
      return { ok: true, status: 200, json: async () => ({ id: `out-${sentTexts.length}` }) }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
}

test('end-to-end wiring: borrowed live session + dual-key test mode + pending restart notice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-wire-'))
  try {
    const events = []
    const sentTexts = []
    const receivedPrompts = []
    const ctx = {
      on: (name, fn) => { events.push({ name, fn }) },
      agents: {
        get: (id) =>
          id === 'session-live-work'
            ? {
                session: { id: 'session-live-work' },
                followup: async (msg) => {
                  receivedPrompts.push(msg.content[0].text)
                  for (const e of events) {
                    if (e.name === 'session/event') {
                      e.fn({ id: 'session-live-work' }, { type: 'turn/start', data: { turn: 1 } })
                      e.fn(
                        { id: 'session-live-work' },
                        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '收到啦 TestWord' }] } } },
                      )
                      e.fn({ id: 'session-live-work' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
                    }
                  }
                },
              }
            : undefined,
      },
      credentials: {
        resolve: async (ref) => {
          if (ref === 'DSH_QQ_WORK_BOT_APP_ID') return { value: '100000001' }
          if (ref === 'DSH_QQ_WORK_BOT_APP_SECRET') return { value: 'fake-cred-value' }
          return { value: '' }
        },
      },
    }

    writeFileSync(
      join(dir, '.qq-sessions.json'),
      JSON.stringify({ 'qq:user:owner-1': { sessionId: 'session-live-work', generation: 0 } }),
    )

    const hub = createQqHub()
    let pendingNotice = { instanceId: 'work-bot', chatKey: 'qq:user:owner-1', owner: 'owner-1', expiresAt: Date.now() + 60_000 }
    hub.registerRestartProvider({
      id: 'fake-win',
      restart: async () => ({ ok: true }),
      takePendingNotice: async () => {
        const n = pendingNotice
        pendingNotice = null
        return n
      },
    })

    const cfg = normalizeConfig({
      instance: { id: 'work-bot', mode: 'mirror' },
      session: { cwd: dir, workspaceIsolation: false, adoptLiveSession: true },
      prompts: { timeNotice: true, chatScopeNotice: true, visibilityTag: true },
      access: { allowFrom: ['owner-1'], ownerOpenids: ['owner-1'] },
      features: { testMode: { enabled: true, triggerWord: 'TestWord' } },
      ops: { outbound: { batchWindowMs: 0, deliverWindowMs: 0, deliverMaxWaitMs: 0, autoQuoteChance: 0 } },
    })

    const inst = new QqInstance({ ctx, config: cfg, hub, fetchImpl: mockFetch(sentTexts), WebSocketClass: FakeWs })
    const started = await inst.start()
    assert.equal(started, true)

    // Simulate WS READY -> pending restart notice sent!
    inst.transport.handleMessage({ op: WS_OP.DISPATCH, s: 1, t: 'READY', d: { session_id: 'ws-1', user: { username: 'WorkBot' } } })
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(sentTexts.some((t) => t.includes('已重启完成')))

    // Simulate owner sending trigger word message -> stripped from reply, timeNotice with period included!
    await inst.handleDispatch({
      t: 'C2C_MESSAGE_CREATE',
      d: { id: 'm1', content: 'TestWord 汇报进度', author: { user_openid: 'owner-1', username: 'Owner' } },
    })
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(receivedPrompts.length, 1)
    assert.match(receivedPrompts[0], /（系统信息，不用回应：现在是 .*(凌晨|早上|上午|中午|下午|晚上|深夜)/)
    assert.match(receivedPrompts[0], /管理员触发的测试模式/)
    assert.ok(sentTexts.some((t) => t.includes('收到啦') && !t.includes('TestWord')))

    await inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('late-registered storageProvider takes effect dynamically and forceRestart cleanly replaces transport', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-late-'))
  try {
    const hub = createQqHub()
    const cfg = normalizeConfig({
      instance: { id: 'late-bot', mode: 'assistant' },
      session: { cwd: dir, workspaceIsolation: false },
    })
    const sent = []
    const inst = new QqInstance({ ctx: { credentials: { get: async () => 'x' } }, config: cfg, hub, fetchImpl: mockFetch(sent), WebSocketClass: FakeWs })
    inst.initCore()

    // Register storage provider AFTER initCore!
    hub.registerStorageProvider({
      id: 'late-compat',
      resolveWorkspace: (chatKey) => join(dir, 'custom-ws', chatKey.replace(/:/g, '_')),
    }, { instanceIds: ['late-bot'] })
    assert.ok(inst.sessionMap.workspacePath('qq:user:u1').includes('custom-ws'))

    // Start twice with forceRestart replaces transport cleanly.
    await inst.start({ appId: '100000002', appSecret: 'sec-1' })
    const firstTransport = inst.transport
    await inst.start({ appId: '100000002', appSecret: 'sec-2', forceRestart: true })
    assert.equal(firstTransport.stopped, true)
    assert.notEqual(inst.transport, firstTransport)
    await inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status route origin guard allows loopback/same-origin and blocks cross-origin', () => {
  assert.equal(isSameOriginOrLoopback({ headers: { host: '127.0.0.1:3000' } }), true)
  assert.equal(isSameOriginOrLoopback({ headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }), true)
  assert.equal(isSameOriginOrLoopback({ headers: { host: '127.0.0.1:3000', origin: 'http://localhost:5173' } }), true)
  assert.equal(isSameOriginOrLoopback({ headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' } }), false)
})

test('apply wires ctx.on(credentials/updated) and ctx.inject([credentials])', async () => {
  const { apply } = await import('../src/index.js')
  const listeners = new Map()
  const injectedDeps = []
  let cleanup = null
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-apply-'))
  try {
    const ctx = {
      on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
      inject: (deps, _cb) => { injectedDeps.push(deps) },
      effect: (fn) => { cleanup = fn() },
      get: () => null,
    }
    const inst = apply(ctx, {
      instance: { id: 'cred-test', mode: 'assistant' },
      session: { cwd: dir, workspaceIsolation: false },
    })
    assert.ok(inst)
    assert.ok(listeners.has('credentials/updated'))
    assert.ok(injectedDeps.some((d) => Array.isArray(d) && d.includes('credentials')))
    cleanup?.()
    assert.equal(listeners.has('credentials/updated'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('strict Cordis 4 Proxy rejects direct ctx.<service> reads and apply() still succeeds via getService()', async () => {
  const { apply } = await import('../src/index.js')
  const FORBIDDEN = new Set([
    'qq', 'agents', 'credentials', 'remote', 'webServer', 'tools',
    'approval', 'workspaceRegistry', 'agentPresets', 'sessionTitle', 'logger',
  ])
  const provided = new Map()
  let cleanup = null
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-strict-'))
  try {
    const base = {
      get: (name) => provided.get(name) ?? undefined,
      provide: (name, val) => { provided.set(name, val) },
      on: () => () => {},
      inject: (_deps, _cb) => {},
      effect: (fn) => { cleanup = fn() },
    }
    const strictCtx = new Proxy(base, {
      get(target, prop) {
        if (typeof prop === 'string' && FORBIDDEN.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`)
        }
        return target[prop]
      },
    })
    const inst = apply(strictCtx, {
      instance: { id: 'strict-test', mode: 'assistant' },
      session: { cwd: dir, workspaceIsolation: false },
    })
    assert.ok(inst)
    assert.ok(provided.has('qq'))
    cleanup?.()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
