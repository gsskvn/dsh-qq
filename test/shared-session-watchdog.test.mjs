import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import {
  formatChatScopeNotice,
  formatVisibilityTag,
} from '../src/bridge/prompts.js'
import {
  formatReadableTitle,
  makeSafeSessionId,
  roundStamp,
  SessionMap,
  SHARED_SESSION_KEY,
} from '../src/bridge/session-map.js'
import { TurnContext, TurnRegistry } from '../src/bridge/turn-context.js'
import { Outbound, resolveChatKey } from '../src/bridge/outbound.js'
import { clearBotSentHistory, isBotSentText } from '../src/core/router.js'

function mkTemp() {
  return mkdtempSync(join(tmpdir(), 'dsh-qq-shared-'))
}

test('config defaults unified memory & larger budget when session.scope=shared', () => {
  const cfg = Config({ instance: { id: 'comp', mode: 'companion' }, session: { scope: 'shared' } })
  assert.equal(cfg.session.scope, 'shared')
  assert.equal(cfg.memory.mode, 'unified')
  assert.equal(cfg.memory.maxBytes, 12288)
  assert.equal(cfg.memory.privateOnlyMaxBytes, 4096)
  assert.equal(cfg.memory.perChat, false)
  assert.equal(cfg.session.workspaceIsolation, false)

  const custom = Config({
    instance: { id: 'comp', mode: 'companion' },
    session: { scope: 'shared' },
    memory: { maxBytes: 16384, privateOnlyMaxBytes: 6144 },
  })
  assert.equal(custom.memory.maxBytes, 16384)
  assert.equal(custom.memory.privateOnlyMaxBytes, 6144)

  assert.throws(() => Config({ session: { scope: 'invalid' } }), /Invalid session\.scope/)
})

test('prompts emit strong group visibility warnings in shared session mode', () => {
  const grpTag = formatVisibilityTag({ kind: 'group', id: 'G1' }, {
    sharedSession: true,
    chatLabel: '测试群',
    sender: 'Alice',
    isOwner: false,
  })
  assert.match(grpTag, /所有人可见/)
  assert.match(grpTag, /严禁提及私聊内容/)
  assert.match(grpTag, /测试群/)
  assert.match(grpTag, /Alice/)

  const privTag = formatVisibilityTag({ kind: 'user', id: 'U1' }, {
    sharedSession: true,
    sender: 'Owner',
    isOwner: true,
  })
  assert.match(privTag, /仅双方可见/)
  assert.match(privTag, /管理员/)

  const scopeNotice = formatChatScopeNotice({ kind: 'group', id: 'G1' }, { sharedSession: true })
  assert.match(scopeNotice, /统一记忆/)
  assert.match(scopeNotice, /严禁/)
})

test('SessionMap shared scope reuses one safe sessionId across private and group chats', async () => {
  const dir = mkTemp()
  try {
    const createdIds = []
    const archived = []
    const renamed = []
    const attached = []
    const agents = new Map()
    const ctx = {
      agents: {
        get: (id) => agents.get(id) || null,
        create: async ({ sessionId }) => {
          createdIds.push(sessionId)
          const agent = {
            session: { id: sessionId, readonlyView: true },
            followup: async () => {},
            dispose: async () => { agents.delete(sessionId) },
          }
          agents.set(sessionId, agent)
          return { agent }
        },
        resume: async ({ resumeSessionId }) => {
          const agent = {
            session: { id: resumeSessionId, readonlyView: true },
            followup: async () => {},
            dispose: async () => { agents.delete(resumeSessionId) },
          }
          agents.set(resumeSessionId, agent)
          return { agent }
        },
      },
      workspaceRegistry: {
        archiveSession: async (id) => { archived.push(id) },
        resolveByPath: async () => ({
          sessionIds: [],
          attachSession: async (id) => { attached.push(id) },
        }),
      },
      sessionTitle: {
        get: (sessionObj) => {
          assert.equal(typeof sessionObj, 'object', 'sessionTitle.get must receive session object, not string')
          return { title: '', source: { kind: 'fallback' } }
        },
        rename: async (sessionObj, title) => {
          assert.equal(typeof sessionObj, 'object', 'sessionTitle.rename must receive session object, not string')
          renamed.push({ id: sessionObj.id, title })
        },
      },
    }

    const cfg = Config({
      instance: { id: 'comp', mode: 'companion', title: 'BotName' },
      session: { cwd: dir, scope: 'shared' },
    })
    const sm = new SessionMap({ ctx, config: cfg })
    sm.init(dir)

    assert.equal(makeSafeSessionId('comp', SHARED_SESSION_KEY, 0), 'qq-comp-shared-g0')

    const r1 = await sm.deliver({
      chatKey: 'qq:user:U1',
      chat: { kind: 'user', id: 'U1' },
      authorOpenid: 'U1',
      text: 'hi',
    })
    const r2 = await sm.deliver({
      chatKey: 'qq:group:G1',
      chat: { kind: 'group', id: 'G1' },
      authorOpenid: 'U2',
      text: 'hello group',
    })
    assert.equal(r1.sessionId, 'qq-comp-shared-g0')
    assert.equal(r2.sessionId, 'qq-comp-shared-g0')
    assert.equal(createdIds.length, 1)
    assert.equal(sm.chatForSession(r1.sessionId).chatKey, 'qq:group:G1')

    const res = await sm.reset('qq:user:U1')
    assert.equal(res.generation, 1)
    assert.deepEqual(archived, ['qq-comp-shared-g0'])
    assert.match(res.titleSuffix, /^ · \d{2}-\d{2} \d{2}:\d{2}$/)

    const r3 = await sm.deliver({
      chatKey: 'qq:user:U1',
      chat: { kind: 'user', id: 'U1' },
      authorOpenid: 'U1',
      chatLabel: '私聊：测试',
      text: 'after reset',
    })
    assert.equal(r3.sessionId, 'qq-comp-shared-g1')
    assert.ok(attached.includes('qq-comp-shared-g0'))
    assert.ok(attached.includes('qq-comp-shared-g1'))
    assert.ok(renamed.some((x) => x.id === 'qq-comp-shared-g1' && /^\[BotName\] 私聊：测试（\d{2}-\d{2} \d{2}:\d{2}）$/.test(x.title)))
    assert.equal(
      formatReadableTitle({ instanceTitle: 'BotName', chatLabel: '群：测试群', shared: true, titleSuffix: ' · 12-26 08:58' }),
      '[BotName] 群：测试群（12-26 08:58）',
    )
    assert.equal(roundStamp(new Date(2026, 11, 25, 9, 5)), ' · 12-25 09:05')
    sm.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Outbound turn watchdog cancels hung QQ turn and notifies chat', async () => {
  const sent = []
  let cancelled = false
  const handlers = new Map()
  const ctx = {
    on: (ev, fn) => handlers.set(ev, fn),
    agents: {
      get: () => ({ cancel: async () => { cancelled = true } }),
    },
  }
  const cfg = Config({
    instance: { id: 'watch', mode: 'assistant' },
    session: { processingTimeoutMs: 1_000 },
    ops: { outbound: { deliverWindowMs: 0 } },
  })
  const timers = []
  const fakeTimer = {
    timeout(fn, ms) {
      const entry = { fn, ms, cleared: false }
      timers.push(entry)
      return () => { entry.cleared = true }
    },
  }
  const tr = new TurnRegistry()
  const sm = {
    chatForSession: () => ({ kind: 'user', id: 'U1', chatKey: 'qq:user:U1' }),
    agentForChat: () => ({ cancel: async () => { cancelled = true } }),
  }
  const ob = new Outbound({
    ctx,
    config: cfg,
    sessionMap: sm,
    turnRegistry: tr,
    timer: fakeTimer,
    send: async (chat, opts) => {
      sent.push({ chat, text: opts.blocks?.[0]?.text })
      return { id: 'm1' }
    },
  })
  ob.install()

  const turnCtx = new TurnContext({
    instanceId: 'watch',
    mode: 'assistant',
    chatKey: 'qq:user:U1',
    chat: { kind: 'user', id: 'U1' },
    msgId: 'in1',
  })
  tr.enqueuePending('sess-1', {
    chatKey: 'qq:user:U1',
    chat: { kind: 'user', id: 'U1' },
    msgId: 'in1',
    turnCtx,
  })
  ob.onSessionEvent({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 42 } })

  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 1_000)
  // Trigger watchdog timeout callback directly
  timers[0].fn()
  await new Promise((r) => setImmediate(r))

  assert.equal(cancelled, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /处理超时/)
  assert.equal(tr.hasOpenQqTurns('sess-1'), false)
  assert.equal(turnCtx.disposed, true)
  ob.dispose()
})

test('Outbound.flush resolves missing chatKey for noteBotSent and ambient renderedList', async () => {
  clearBotSentHistory()
  const renderedCalls = []
  const ob = new Outbound({
    ctx: {},
    config: Config({ instance: { id: 'qtest', mode: 'companion' }, ops: { outbound: { deliverWindowMs: 0, autoQuoteChance: 0 } } }),
    sessionMap: { chatForSession: () => null },
    turnRegistry: new TurnRegistry(),
    ambient: {
      renderedList: (k) => {
        renderedCalls.push(k)
        return [{ messageId: 'amb-msg-1' }]
      },
    },
    send: async () => ({ id: 'sent-1' }),
  })

  // Chat object intentionally lacks `.chatKey` (mirrors legacy/runtime bug)
  assert.equal(resolveChatKey({}, { kind: 'group', id: 'G100' }), 'qq:group:G100')
  ob.buffers.set('s1::1', {
    bufKey: 's1::1',
    sessionId: 's1',
    turn: 1,
    chat: { kind: 'group', id: 'G100' },
    texts: ['<qq-quote 1/>\n白薅的只有这一项呗，那俩是收费的'],
    desc: { msgId: 'in-1', quoteId: 'in-1', passiveUsed: 0, turnCtx: null },
    flushTimer: null,
    maxTimer: null,
  })
  await ob.flush('s1::1', { final: true })
  assert.deepEqual(renderedCalls, ['qq:group:G100'])
  assert.equal(isBotSentText('qq:group:G100', '白薅的只有这一项呗'), true)
  clearBotSentHistory()
})

test('SessionMap archives old sessions on reset, resume failure, and stale workspace scan without touching user sessions', async () => {
  const dir = mkTemp()
  try {
    const archivedCalls = []
    const agents = new Map()
    const wsObj = {
      path: dir,
      sessionIds: ['qq-comp-shared-g0', 'qq-comp-shared-g1', 'session-user-keep-me'],
      attachSession: async (id) => { if (!wsObj.sessionIds.includes(id)) wsObj.sessionIds.push(id) },
    }
    let failAllResumes = false
    const ctx = {
      agents: {
        get: (id) => agents.get(id) || null,
        create: async ({ sessionId }) => {
          const agent = { session: { id: sessionId, readonlyView: true }, followup: async () => {}, dispose: async () => { agents.delete(sessionId) } }
          agents.set(sessionId, agent)
          return { agent }
        },
        resume: async ({ resumeSessionId }) => {
          if (failAllResumes) {
            throw new Error('corrupt resume')
          }
          const agent = { session: { id: resumeSessionId, readonlyView: true }, followup: async () => {}, dispose: async () => { agents.delete(resumeSessionId) } }
          agents.set(resumeSessionId, agent)
          return { agent }
        },
      },
      workspaceRegistry: {
        archiveSession: async (id, opts) => { archivedCalls.push({ id: String(id), opts }) },
        resolveByPath: async () => wsObj,
      },
    }
    const cfg = Config({ instance: { id: 'comp', mode: 'companion' }, session: { cwd: dir, scope: 'shared' } })
    const sm = new SessionMap({ ctx, config: cfg })
    sm.init(dir)
    // Seed a legacy qq: entry
    sm.entries.set('qq:group:OLD', { sessionId: 'qq:group:OLD#9', generation: 9, chat: { kind: 'group', id: 'OLD' }, handle: null, createdAt: Date.now(), titleSuffix: '', extra: {} })

    await sm.deliver({ chatKey: 'qq:group:G1', chat: { kind: 'group', id: 'G1' }, authorOpenid: 'U1', text: 'hi' })
    const archivedIds = archivedCalls.map((c) => c.id)
    assert.ok(archivedIds.includes('qq-comp-shared-g1'))
    assert.ok(archivedIds.includes('qq:group:OLD#9'))
    assert.equal(archivedIds.includes('session-user-keep-me'), false)
    assert.equal(archivedIds.includes('qq-comp-shared-g0'), false)

    // Simulate resume failure -> old session archived before creating g1
    agents.clear()
    sm.setupDone.clear()
    failAllResumes = true
    archivedCalls.length = 0
    await sm.deliver({ chatKey: 'qq:group:G1', chat: { kind: 'group', id: 'G1' }, authorOpenid: 'U1', text: 'after fail' })
    failAllResumes = false
    assert.ok(archivedCalls.some((c) => c.id === 'qq-comp-shared-g0' && c.opts?.stopActivity === true))

    // Explicit reset archives active g1 with { stopActivity: true }
    archivedCalls.length = 0
    await sm.reset('qq:group:G1')
    assert.ok(archivedCalls.some((c) => c.id === 'qq-comp-shared-g1' && c.opts?.stopActivity === true))
    sm.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
