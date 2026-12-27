import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { maskAppId, QqInstance } from '../src/bridge/instance.js'
import { CREDENTIALS_ROUTE_PATH, installStatusRoute } from '../src/ops/status-route.js'

function mkTemp() {
  return mkdtempSync(join(tmpdir(), 'dsh-qq-cred-'))
}

function makeFakeCreds(initial = {}) {
  const store = new Map(Object.entries(initial))
  const ops = []
  return {
    store,
    ops,
    service: {
      resolve: async (ref) => (store.has(String(ref)) ? { value: store.get(String(ref)) } : undefined),
      set: async (ref, value) => {
        ops.push({ op: 'set', ref: String(ref) })
        store.set(String(ref), value)
      },
      unset: async (ref) => {
        ops.push({ op: 'unset', ref: String(ref) })
        store.delete(String(ref))
      },
    },
  }
}

test('maskAppId masks middle characters safely without leaking full ID', () => {
  assert.equal(maskAppId(''), '')
  assert.equal(maskAppId('12345'), '*****')
  assert.equal(maskAppId('102345678'), '102****678')
  assert.equal(maskAppId('102345678').includes('345'), false)
})

test('saveCredentials validates inputs, fails closed when credentials service is read-only', async () => {
  const dir = mkTemp()
  try {
    const instNoCreds = new QqInstance({
      ctx: {},
      hub: createQqHub(),
      config: Config({ instance: { id: 'no-cred', mode: 'assistant' }, session: { cwd: dir } }),
    })
    instNoCreds.initCore()

    assert.equal((await instNoCreds.saveCredentials({ appId: '', appSecret: '' })).statusCode, 400)
    assert.equal((await instNoCreds.saveCredentials({ appId: 'bad id!', appSecret: '' })).statusCode, 400)
    assert.equal((await instNoCreds.saveCredentials({ appId: '', appSecret: '123' })).statusCode, 400)
    assert.equal((await instNoCreds.saveCredentials({ appId: '', appSecret: 'valid-secret\nbad' })).statusCode, 400)
    assert.equal((await instNoCreds.saveCredentials({ appId: '102000111', appSecret: 'dummy-secret-val' })).statusCode, 503)
    assert.equal((await instNoCreds.clearCredentials()).statusCode, 503)
    assert.equal((await instNoCreds.getCredentialStatus()).writable, false)
    await instNoCreds.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('QqInstance saveCredentials supports partial updates, masks status, probes, and clears cleanly', async () => {
  const dir = mkTemp()
  try {
    const fake = makeFakeCreds({
      DSH_QQ_BOT_A_APP_ID: '102000999',
      DSH_QQ_BOT_A_APP_SECRET: 'old-dummy-val-123',
    })
    const ctx = {
      get: (k) => (k === 'credentials' ? fake.service : undefined),
    }
    const fakeFetch = async (url) => {
      if (String(url).includes('getAppAccessToken')) {
        return { ok: true, json: async () => ({ access_token: 'tok-ok', expires_in: 7200 }) }
      }
      return { ok: true, json: async () => ({ url: 'wss://api.sgroup.qq.com/websocket' }) }
    }
    const inst = new QqInstance({
      ctx,
      hub: createQqHub(),
      config: Config({ instance: { id: 'bot-a', mode: 'companion', title: 'Bot A' }, session: { cwd: dir } }),
      fetchImpl: fakeFetch,
      WebSocketClass: class FakeWs {
        addEventListener() {}
        send() {}
        close() {}
      },
    })
    inst.initCore()

    const before = await inst.getCredentialStatus()
    assert.equal(before.configured, true)
    assert.equal(before.writable, true)
    assert.equal(before.source, 'credentials')
    assert.equal(before.appIdMasked, '102****999')
    assert.equal(JSON.stringify(before).includes('102000999'), false)
    assert.equal(JSON.stringify(before).includes('old-dummy-val-123'), false)

    // Partial update: only AppSecret provided => AppID preserved
    const updated = await inst.saveCredentials({ appId: '', appSecret: 'new-dummy-val-456' })
    assert.equal(updated.ok, true)
    assert.equal(updated.started, true)
    assert.equal(updated.probe.ok, true)
    assert.equal(updated.probe.gatewayHost, 'api.sgroup.qq.com')
    assert.equal(fake.store.get('DSH_QQ_BOT_A_APP_ID'), '102000999')
    assert.equal(fake.store.get('DSH_QQ_BOT_A_APP_SECRET'), 'new-dummy-val-456')
    assert.equal(JSON.stringify(updated).includes('new-dummy-val-456'), false)
    assert.equal(JSON.stringify(updated).includes('102000999'), false)

    // Clear removes both refs and moves instance to unconfigured
    const cleared = await inst.clearCredentials()
    assert.equal(cleared.ok, true)
    assert.equal(cleared.instance.configured, false)
    assert.equal(cleared.instance.source, 'none')
    assert.equal(fake.store.size, 0)
    assert.equal(inst.getStatus().state, 'unconfigured')
    await inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET/POST /plugins/dsh-qq/api/credentials enforces CSRF guards and updates live', async () => {
  const dir = mkTemp()
  try {
    const fake = makeFakeCreds()
    const routes = new Map()
    const ctx = {
      get: (k) => (k === 'credentials' ? fake.service : undefined),
      inject: (_deps, fn) => fn({
        webServer: {
          register: ({ method, path, handler }) => {
            routes.set(`${method} ${path}`, handler)
            return () => routes.delete(`${method} ${path}`)
          },
        },
      }),
    }
    const hub = createQqHub()
    const inst = new QqInstance({
      ctx,
      hub,
      config: Config({ instance: { id: 'demo-cred', mode: 'assistant' }, session: { cwd: dir } }),
      fetchImpl: async (url) => (String(url).includes('getAppAccessToken')
        ? { ok: true, json: async () => ({ access_token: 'tok-x', expires_in: 7200 }) }
        : { ok: true, json: async () => ({ url: 'wss://api.sgroup.qq.com/websocket' }) }),
      WebSocketClass: class FakeWs {
        addEventListener() {}
        send() {}
        close() {}
      },
    })
    inst.initCore()
    const dispose = installStatusRoute(ctx, hub)

    const callGet = async () => {
      let code = 0
      let resp = ''
      await routes.get(`GET ${CREDENTIALS_ROUTE_PATH}`)(
        { method: 'GET', url: CREDENTIALS_ROUTE_PATH, headers: {} },
        { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
      )
      return { code, json: JSON.parse(resp) }
    }
    const callPost = async (body, headers = { 'content-type': 'application/json' }, method = 'POST') => {
      let code = 0
      let resp = ''
      await routes.get(`POST ${CREDENTIALS_ROUTE_PATH}`)(
        { method, url: CREDENTIALS_ROUTE_PATH, headers, body },
        { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
      )
      return { code, json: JSON.parse(resp) }
    }

    assert.equal((await callPost({ instanceId: 'demo-cred', appId: '102000111' }, { origin: 'https://evil.example', host: 'localhost:3000', 'content-type': 'application/json' })).code, 403)
    assert.equal((await callPost({ instanceId: 'demo-cred', appId: '102000111' }, { 'content-type': 'text/plain' })).code, 415)
    assert.equal((await callPost({ instanceId: 'demo-cred', appId: '102000111' }, { 'content-type': 'application/json' }, 'GET')).code, 405)

    const g0 = await callGet()
    assert.equal(g0.code, 200)
    assert.equal(g0.json.instances[0].configured, false)

    const s1 = await callPost({ instanceId: 'demo-cred', appId: '102000888', appSecret: 'dummy-route-secret' })
    assert.equal(s1.code, 200)
    assert.equal(s1.json.instance.configured, true)
    assert.equal(s1.json.instance.appIdMasked, '102****888')
    assert.equal(JSON.stringify(s1.json).includes('dummy-route-secret'), false)

    const c1 = await callPost({ instanceId: 'demo-cred', clear: true })
    assert.equal(c1.code, 200)
    assert.equal(c1.json.instance.configured, false)

    dispose()
    await inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
