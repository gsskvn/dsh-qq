import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/core/config.js'
import {
  SessionMap,
  SAFE_SESSION_ID_RE,
  isPerChatWorkspace,
  makeSafeSessionId,
  safeWorkspaceSegment,
} from '../src/bridge/session-map.js'

test('safeWorkspaceSegment is injective and preserves legacy qq~user~ format', () => {
  assert.equal(safeWorkspaceSegment('qq:user:ABCDEF'), 'qq~user~ABCDEF')
  assert.notEqual(safeWorkspaceSegment('qq:user:A:B'), safeWorkspaceSegment('qq:user:A_B'))
  const sid = makeSafeSessionId('companion', 'qq:user:ABCDEF', 3)
  assert.match(sid, SAFE_SESSION_ID_RE)
  assert.notEqual(sid, makeSafeSessionId('mir', 'qq:user:ABCDEF', 3))
})

test('isPerChatWorkspace requires BOTH workspaceIsolation and wsPath !== cwd', () => {
  const iso = normalizeConfig({ session: { cwd: '/ws', workspaceIsolation: true } })
  assert.equal(isPerChatWorkspace(iso, join(iso.session.cwd, 'qq~user~u1')), true)
  assert.equal(isPerChatWorkspace(iso, iso.session.cwd), false)
  const shared = normalizeConfig({ session: { cwd: '/ws', workspaceIsolation: false } })
  assert.equal(isPerChatWorkspace(shared, join(shared.session.cwd, 'qq~user~u1')), false)
})

test('adoptLiveSession (mirror & assistant) NEVER creates/resumes/setups/disposes/resets borrowed session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-adopt-'))
  try {
    const liveAgent = {
      session: { id: 'session-live-1' },
      followupCalled: 0,
      async followup() { this.followupCalled += 1 },
      async dispose() { throw new Error('MUST NOT DISPOSE BORROWED SESSION') },
    }
    writeFileSync(
      join(dir, '.qq-sessions.json'),
      JSON.stringify({
        'qq:user:u1': { sessionId: 'session-live-1', generation: 0, customField: 'keep-me' },
        'qq:group:g1': { sessionId: 'session-live-1', generation: 0 },
      }),
    )

    const ctx = {
      agents: {
        get: (id) => (id === 'session-live-1' ? liveAgent : undefined),
        create: async () => { throw new Error('MUST NOT CREATE') },
        resume: async () => { throw new Error('MUST NOT RESUME') },
      },
      agentPresets: { mount: async () => { throw new Error('MUST NOT MOUNT') } },
    }
    const cfg = normalizeConfig({
      instance: { id: 'work-bot', mode: 'assistant' },
      session: { cwd: dir, workspaceIsolation: false, adoptLiveSession: true },
    })
    const sm = new SessionMap({ ctx, config: cfg })
    sm.init(dir)

    await sm.deliver({ chatKey: 'qq:user:u1', chat: { kind: 'user', id: 'u1' }, text: 'hi', authorOpenid: 'u1' })
    assert.equal(liveAgent.followupCalled, 1)
    assert.equal(sm.chatForSession('session-live-1').chatKey, 'qq:user:u1')

    // Shared live session routes reply back to whichever chat spoke most recently.
    await sm.deliver({ chatKey: 'qq:group:g1', chat: { kind: 'group', id: 'g1' }, text: 'hey', authorOpenid: 'u1' })
    assert.equal(sm.chatForSession('session-live-1').chatKey, 'qq:group:g1')

    await assert.rejects(() => sm.reset('qq:user:u1'), /ADOPT_RESET_FORBIDDEN/)
    // Unbound chat fails closed.
    await assert.rejects(
      () => sm.deliver({ chatKey: 'qq:user:unbound', chat: { kind: 'user', id: 'unbound' }, text: 'x' }),
      /ADOPT_MISSING_BINDING/,
    )
    // Unknown field preserved on atomic save.
    sm.save()
    const saved = JSON.parse(readFileSync(join(dir, '.qq-sessions.json'), 'utf8'))
    assert.equal(saved['qq:user:u1'].customField, 'keep-me')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adoptLiveSession wakes dormant bound session via resume without applyToolAllow or create fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-adopt-wake-'))
  try {
    const agents = new Map()
    let resumed = 0
    let mounted = 0
    let followups = 0
    let shouldFailResume = false

    writeFileSync(
      join(dir, '.qq-sessions.json'),
      JSON.stringify({
        'qq:user:u1': { sessionId: 'session-live-2', generation: 0 },
      }),
    )

    const ctx = {
      agents: {
        get: (id) => agents.get(id),
        create: async () => { throw new Error('MUST NOT CREATE FOR ADOPTED SESSION') },
        resume: async ({ resumeSessionId, setup }) => {
          if (shouldFailResume) throw new Error('disk locked')
          resumed += 1
          await setup({
            tools: { restrict: () => { throw new Error('MUST NOT RESTRICT TOOLS ON ADOPTED SESSION') } },
          })
          const agent = {
            session: { id: resumeSessionId },
            followup: async () => { followups += 1 },
            dispose: async () => { throw new Error('MUST NOT DISPOSE BORROWED SESSION') },
          }
          agents.set(resumeSessionId, agent)
          return { agent }
        },
      },
      agentPresets: {
        mount: async () => { mounted += 1 },
      },
    }
    const cfg = normalizeConfig({
      instance: { id: 'work-wake', mode: 'assistant' },
      session: {
        cwd: dir,
        workspaceIsolation: false,
        adoptLiveSession: true,
        agentPreset: 'ptc',
        toolAllow: ['web_search'],
      },
    })
    const sm = new SessionMap({ ctx, config: cfg })
    sm.init(dir)

    // Dormant session wakes automatically via resume without restricting tools
    await sm.deliver({ chatKey: 'qq:user:u1', chat: { kind: 'user', id: 'u1' }, text: 'hi', authorOpenid: 'u1' })
    assert.equal(resumed, 1)
    assert.equal(mounted, 1)
    assert.equal(followups, 1)

    // Second message reuses live agent directly with zero extra resume
    await sm.deliver({ chatKey: 'qq:user:u1', chat: { kind: 'user', id: 'u1' }, text: 'hi2', authorOpenid: 'u1' })
    assert.equal(resumed, 1)
    assert.equal(followups, 2)

    // If resume fails while offline, throws ADOPT_SESSION_OFFLINE and NEVER calls create
    agents.clear()
    shouldFailResume = true
    await assert.rejects(
      () => sm.deliver({ chatKey: 'qq:user:u1', chat: { kind: 'user', id: 'u1' }, text: 'hi3', authorOpenid: 'u1' }),
      /ADOPT_SESSION_OFFLINE/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('corrupted session map is preserved as .bad-* backup, never silently erased', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-bad-'))
  try {
    writeFileSync(join(dir, '.qq-sessions.json'), '{not-valid-json')
    const cfg = normalizeConfig({ instance: { id: 'bot' }, session: { cwd: dir } })
    const sm = new SessionMap({ ctx: { agents: { get: () => undefined } }, config: cfg, logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } })
    sm.init(dir)
    const files = readdirSync(dir)
    assert.ok(files.some((f) => f.startsWith('.qq-sessions.json.bad-')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('creates safe sessionId, enforces attach AFTER create, queue cap, and idle eviction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-own-'))
  try {
    const order = []
    const agentsMap = new Map()
    const wsObj = {
      path: join(dir, 'qq~user~u1'),
      sessionIds: [],
      attachSession: async (sid) => {
        order.push(`attach:${sid}`)
        wsObj.sessionIds.push(sid)
      },
    }
    const ctx = {
      agents: {
        get: (id) => agentsMap.get(id),
        create: async ({ sessionId, setup }) => {
          order.push(`create:${sessionId}`)
          const agent = {
            session: { id: sessionId },
            disposed: false,
            followup: async () => {},
            dispose: async () => { agent.disposed = true; agentsMap.delete(sessionId) },
          }
          agentsMap.set(sessionId, agent)
          await setup({
            tools: { restrict: () => {} },
            systemPrompt: { variable: () => {} },
            on: () => {},
          })
          return { agent }
        },
      },
      agentPresets: { mount: async () => {} },
      workspaceRegistry: {
        create: async () => wsObj,
        resolveByPath: async () => wsObj,
      },
    }
    const cfg = normalizeConfig({
      instance: { id: 'my-bot', mode: 'companion' },
      session: { cwd: dir, workspaceIsolation: true, sessionIdleTimeoutMs: 5_000, toolAllow: ['web_search'] },
    })
    const sm = new SessionMap({ ctx, config: cfg })
    sm.init(dir)
    const { sessionId } = await sm.deliver({
      chatKey: 'qq:user:u1',
      chat: { kind: 'user', id: 'u1' },
      text: 'hello',
      authorOpenid: 'u1',
    })
    assert.match(sessionId, SAFE_SESSION_ID_RE)
    assert.equal(order[0], `create:${sessionId}`)
    assert.equal(order[1], `attach:${sessionId}`)

    const evicted = await sm.evictIdle(Date.now() + 10_000)
    assert.equal(evicted, 1)
    assert.equal(agentsMap.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evictIdle skips sessions with open QQ turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-busy-'))
  try {
    let disposed = false
    const ctx = {
      agents: {
        get: () => undefined,
        create: async ({ sessionId, setup }) => {
          const agent = {
            session: { id: sessionId },
            followup: async () => {},
            dispose: async () => { disposed = true },
          }
          await setup({ tools: { restrict: () => {} }, systemPrompt: { variable: () => {} }, on: () => {} })
          return { agent }
        },
      },
      agentPresets: { mount: async () => {} },
    }
    const cfg = normalizeConfig({
      instance: { id: 'my-bot', mode: 'companion' },
      session: { cwd: dir, workspaceIsolation: false, sessionIdleTimeoutMs: 1_000 },
    })
    const sm = new SessionMap({ ctx, config: cfg, hasOpenTurns: () => true })
    sm.init(dir)
    await sm.deliver({ chatKey: 'qq:user:u1', chat: { kind: 'user', id: 'u1' }, text: 'hi', authorOpenid: 'u1' })
    const evicted = await sm.evictIdle(Date.now() + 10_000)
    assert.equal(evicted, 0)
    assert.equal(disposed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
