import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createQqHub } from '../src/hub.js'
import { Config } from '../src/core/config.js'
import { installStatusRoute } from '../src/ops/status-route.js'
import {
  collectMemoryReport,
  runHealthChecksForDir,
  runReadOnlyProbe,
  summarizeLogsFromDir,
} from '../src/ops/diagnostics.js'
import { writeMemory } from '../src/features/memory.js'

test('diagnostics summarize logs, memories, health checks, and read-only probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-diag-'))
  try {
    const today = new Date().toISOString().slice(0, 10)
    writeFileSync(join(dir, '_回复记录.jsonl'), `${JSON.stringify({ at: `${today}T01:00:00Z`, text: 'hi' })}\n`)
    writeFileSync(join(dir, '_发送留痕.log'), `[${today}T01:00:00Z] SEND fail user:U1\n`)
    writeFileSync(join(dir, '.qq-sessions.json'), JSON.stringify({ 'qq:user:U1': { sessionId: 's1' } }))
    writeMemory(dir, 'hello memory', 4096)

    const logs = summarizeLogsFromDir(dir)
    assert.equal(logs.todayReplies, 1)
    assert.equal(logs.todaySendFails, 1)

    const mem = collectMemoryReport({ cwd: dir, dataCwd: dir, sessionScope: 'shared', memoryCfg: { maxBytes: 4096 } })
    assert.equal(mem.mode, 'unified')
    assert.equal(mem.items[0].bytes, 12)

    const health = runHealthChecksForDir({ cwd: dir, dataCwd: dir })
    assert.equal(health.overall, 'warn') // send fail warning

    const probe = await runReadOnlyProbe({
      id: 'inst-1',
      qqapi: {
        getAccessToken: async () => 'tok',
        getGateway: async () => 'wss://api.sgroup.qq.com/websocket',
      },
    })
    assert.equal(probe.ok, true)
    assert.equal(probe.gatewayHost, 'api.sgroup.qq.com')

    // Offline doctor CLI smoke
    const cliOut = execFileSync(process.execPath, ['scripts/doctor.mjs', 'health', '--cwd', dir, '--json'], { encoding: 'utf8' })
    const parsed = JSON.parse(cliOut)
    assert.ok(Array.isArray(parsed.checks))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status-route mounts all 6 read-only endpoints and blocks cross-origin requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-route-'))
  try {
    const routes = new Map()
    const registeredKinds = []
    const ctx = {
      inject: (_deps, fn) => fn({
        webServer: {
          register: ({ kind, method, path, handler }) => {
            registeredKinds.push(kind)
            routes.set(`${method} ${path}`, handler)
            return () => routes.delete(`${method} ${path}`)
          },
        },
      }),
    }
    const hub = createQqHub()
    const cfg = Config({ instance: { id: 'demo', mode: 'companion' }, session: { cwd: dir, scope: 'shared' } })
    hub.registerInstance({
      id: 'demo',
      mode: 'companion',
      cfg,
      getStatus: () => ({ instanceId: 'demo', mode: 'companion', state: 'ready', queueDepth: 0 }),
      knownIdentities: new Map([['U1', { openid: 'U1', nick: 'Alice', kind: 'user' }]]),
      qqapi: { getAccessToken: async () => 'tok', getGateway: async () => 'wss://api.sgroup.qq.com/ws' },
    })
    hub.registerDashboardSection({ id: 'priv', title: 'Private', read: async () => ({ ok: true }) })

    const dispose = installStatusRoute(ctx, hub)
    assert.ok(registeredKinds.length === 16 && registeredKinds.every((k) => k === 'exact'))
    for (const p of ['status', 'health', 'memories', 'stickers', 'identities', 'probe', 'switches', 'persona', 'credentials']) {
      assert.ok(routes.has(`GET /plugins/dsh-qq/api/${p}`), `missing GET route ${p}`)
    }
    for (const p of ['switches', 'persona', 'credentials', 'memory-archive', 'voice-preview', 'voice-test', 'push']) {
      assert.ok(routes.has(`POST /plugins/dsh-qq/api/${p}`), `missing POST route ${p}`)
    }

    const call = async (path, headers = {}) => {
      let code = 0
      let body = ''
      let respHeaders = {}
      await routes.get(`GET ${path}`)(
        { url: path, headers },
        { writeHead: (c, h) => { code = c; respHeaders = h }, end: (b) => { body = b } },
      )
      return { code, headers: respHeaders, json: JSON.parse(body) }
    }

    const forbidden = await call('/plugins/dsh-qq/api/status', { origin: 'https://evil.example', host: 'localhost:3000' })
    assert.equal(forbidden.code, 403)

    let methodCode = 0
    await routes.get('GET /plugins/dsh-qq/api/status')(
      { method: 'POST', url: '/plugins/dsh-qq/api/status', headers: {} },
      { writeHead: (c) => { methodCode = c }, end: () => {} },
    )
    assert.equal(methodCode, 405)

    const st = await call('/plugins/dsh-qq/api/status')
    assert.equal(st.code, 200)
    assert.equal(st.headers['Cache-Control'], 'no-store')
    assert.equal(st.json.extraSections.length, 1)

    const pr = await call('/plugins/dsh-qq/api/probe')
    assert.equal(pr.json.results[0].ok, true)

    dispose()
    assert.equal(routes.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('client.js registers sidebar/page/settings/plugin slots and does not inject custom remote service', () => {
  const src = readFileSync(join(process.cwd(), 'src/ui/client.js'), 'utf8')
  assert.match(src, /exports\.inject\s*=\s*\['slots',\s*'locale'\]/)
  assert.doesNotMatch(src, /dshQq\.remote/)
  assert.match(src, /sidebar\.panellist/)
  assert.match(src, /name:\s*'main'/)
  assert.match(src, /settings\.section/)
  assert.match(src, /plugins\.bundle\.config/)
  assert.match(src, /level === 'online'/)
  assert.match(src, /level === 'reconnecting'/)
  assert.match(src, /tabTools/)
  assert.match(src, /\/plugins\/dsh-qq\/api\/memory-archive/)
  assert.match(src, /\/plugins\/dsh-qq\/api\/voice-preview/)
  assert.match(src, /\/plugins\/dsh-qq\/api\/voice-test/)
  assert.match(src, /\/plugins\/dsh-qq\/api\/push/)
})

test('health checks treat online as ok and hide AGENTS.md / stale shared memory on borrowed-session bots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-borrow-diag-'))
  try {
    writeFileSync(join(dir, '.qq-sessions.json'), JSON.stringify({ 'qq:user:U1': { sessionId: 'session-live' } }))
    writeFileSync(join(dir, 'AGENTS.md'), 'x'.repeat(5000))
    writeFileSync(join(dir, '_共享记忆.md'), 'legacy shared memory')

    const cfg = Config({
      instance: { id: 'me', mode: 'mirror', title: 'MirrorBot' },
      session: { cwd: dir, adoptLiveSession: true },
      access: { allowFrom: ['U1'], ownerOpenids: ['U1'] },
      memory: { enabled: false, shared: { enabled: false } },
      privacy: { enabled: false },
    })

    const mem = collectMemoryReport({
      cwd: dir,
      dataCwd: dir,
      memoryCfg: cfg.memory,
      sessionScope: cfg.session.scope,
      privacyEnabled: cfg.privacy.enabled,
      adoptLiveSession: cfg.session.adoptLiveSession,
    })
    assert.equal(mem.mode, 'borrowed-session')
    assert.equal(mem.memoryEnabled, false)
    assert.equal(mem.items.length, 0)

    const health = runHealthChecksForDir({
      instanceId: 'me',
      mode: 'mirror',
      cwd: dir,
      dataCwd: dir,
      status: { state: 'online', queueDepth: 0 },
      cfg,
    })
    const conn = health.checks.find((c) => c.id === 'connection')
    const budget = health.checks.find((c) => c.id === 'memory-budget')
    assert.equal(conn?.level, 'ok')
    assert.equal(budget?.level, 'ok')
    assert.match(budget?.detail || '', /无会话\/记忆轮换/)
    assert.equal(health.overall, 'ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
