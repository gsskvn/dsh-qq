import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QqInstance } from '../src/bridge/instance.js'
import { installStatusRoute, PERSONA_ROUTE_PATH } from '../src/ops/status-route.js'
import {
  formatPersonaPromptSection,
  MAX_PERSONA_BYTES,
  MAX_PERSONA_CHARS,
  PERSONA_FILE,
  PERSONA_ROLE_META,
  PERSONA_TEMPLATES,
  resolveEffectivePersona,
  validatePersonaInput,
} from '../src/features/persona.js'

function mkTemp() {
  return mkdtempSync(join(tmpdir(), 'dsh-qq-persona-'))
}

test('PERSONA_TEMPLATES covers companion, assistant, and mirror cleanly', () => {
  for (const role of ['companion', 'assistant', 'mirror']) {
    assert.ok(PERSONA_ROLE_META[role]?.label)
    const tpl = PERSONA_TEMPLATES[role]
    assert.equal(typeof tpl, 'string')
    assert.ok(tpl.length >= 40 && tpl.length <= MAX_PERSONA_CHARS)
    assert.ok(Buffer.byteLength(tpl, 'utf8') <= MAX_PERSONA_BYTES)
    assert.doesNotMatch(tpl, new RegExp(['关于' + '他', '\u5979', '\u4ed6的'].join('|')))
  }
})

test('validatePersonaInput normalizes CRLF, enforces char/byte limits, and falls back roleType', () => {
  const ok = validatePersonaInput({ enabled: true, roleType: 'unknown', text: '  line1\r\nline2  ' }, 'companion')
  assert.equal(ok.ok, true)
  assert.equal(ok.value.enabled, true)
  assert.equal(ok.value.roleType, 'companion')
  assert.equal(ok.value.text, 'line1\nline2')

  const tooManyChars = validatePersonaInput({ enabled: true, roleType: 'assistant', text: 'a'.repeat(MAX_PERSONA_CHARS + 1) })
  assert.equal(tooManyChars.ok, false)
  assert.match(tooManyChars.error, /字数上限/)

  const tooManyBytes = validatePersonaInput({ enabled: true, roleType: 'assistant', text: '中'.repeat(MAX_PERSONA_CHARS + 1) })
  assert.equal(tooManyBytes.ok, false)

  // Surrogate-pair emoji overflow is cleanly rejected before saving
  const emojiOverflow = validatePersonaInput({ enabled: true, roleType: 'assistant', text: '😀'.repeat(3100) })
  assert.equal(emojiOverflow.ok, false)
  assert.match(emojiOverflow.error, /上限/)
})

test('formatPersonaPromptSection omits disabled/blank and wraps each role distinctly', () => {
  assert.equal(formatPersonaPromptSection({ enabled: false, roleType: 'companion', text: 'hi' }), '')
  assert.equal(formatPersonaPromptSection({ enabled: true, roleType: 'companion', text: '   ' }), '')

  const comp = formatPersonaPromptSection({ enabled: true, roleType: 'companion', text: '温和交流（注意分寸）' })
  assert.match(comp, /^（系统信息，不用回应：以下是用户为你设定的陪伴人设/)
  assert.match(comp, /温和交流（注意分寸）/)
  assert.match(comp, /以上为自定义人设设定结束）$/)

  const work = formatPersonaPromptSection({ enabled: true, roleType: 'assistant', text: '结论先行' })
  assert.match(work, /工作助手人设/)

  const mir = formatPersonaPromptSection({ enabled: true, roleType: 'mirror', text: '短句分段' })
  assert.match(mir, /QQ 机器人设定的辅助人设/)
})

test('QqInstance persists custom persona, injects it first on deliverBatch, and resets cleanly', async () => {
  const dir = mkTemp()
  try {
    const cfg1 = Config({
      instance: { id: 'pbot', mode: 'assistant', title: 'Helper' },
      session: { cwd: dir },
      prompts: { timeNotice: false, chatScopeNotice: false, visibilityTag: false },
    })
    const inst1 = new QqInstance({ ctx: null, config: cfg1, hub: createQqHub() })
    inst1.initCore()
    const delivered = []
    inst1.sessionMap = { deliver: async (msg) => { delivered.push(msg.text) }, workspacePath: () => dir, info: () => ({ sessionId: 's1' }) }

    // Default off => nothing injected
    await inst1.deliverBatch('qq:user:U1', [{ chatKey: 'qq:user:U1', chat: { kind: 'user', id: 'U1' }, authorOpenid: 'U1', sender: 'Alice', text: '你好', replyTo: {} }])
    assert.equal(delivered[0].includes('自定义人设'), false)

    // Save custom companion persona
    const saved = inst1.updatePersona({ enabled: true, roleType: 'companion', text: '始终用轻松友好的口吻沟通。' })
    assert.equal(saved.ok, true)
    assert.equal(existsSync(join(dir, PERSONA_FILE)), true)
    const rawDisk = JSON.parse(readFileSync(join(dir, PERSONA_FILE), 'utf8'))
    assert.equal(rawDisk.enabled, true)
    assert.equal(rawDisk.roleType, 'companion')

    await inst1.deliverBatch('qq:user:U1', [{ chatKey: 'qq:user:U1', chat: { kind: 'user', id: 'U1' }, authorOpenid: 'U1', sender: 'Alice', text: '你好', replyTo: {} }])
    assert.match(delivered[1], /^（系统信息，不用回应：以下是用户为你设定的陪伴人设/)
    assert.match(delivered[1], /始终用轻松友好的口吻沟通。/)
    inst1.stop()

    // Persists across restart
    const cfg2 = Config({
      instance: { id: 'pbot', mode: 'assistant', title: 'Helper' },
      session: { cwd: dir },
    })
    const inst2 = new QqInstance({ ctx: null, config: cfg2, hub: createQqHub() })
    inst2.initCore()
    assert.equal(inst2.getPersonaState().enabled, true)
    assert.equal(inst2.getPersonaState().roleType, 'companion')
    assert.equal(inst2.getPersonaState().text, '始终用轻松友好的口吻沟通。')

    // Reset clears file and restores none
    inst2.resetPersona()
    assert.equal(existsSync(join(dir, PERSONA_FILE)), false)
    assert.equal(inst2.getPersonaState().enabled, false)
    assert.equal(inst2.getPersonaState().source, 'none')

    // Config-provided persona disables cleanly via explicit override on reset
    const cfg3 = Config({
      instance: { id: 'pbot2', mode: 'companion' },
      session: { cwd: dir },
      prompts: { persona: '配置默认人设' },
    })
    assert.equal(resolveEffectivePersona(cfg3, null).enabled, true)
    const inst3 = new QqInstance({ ctx: null, config: cfg3, hub: createQqHub() })
    inst3.initCore()
    assert.equal(inst3.getPersonaState().source, 'config')
    inst3.resetPersona()
    assert.equal(inst3.getPersonaState().enabled, false)
    assert.equal(inst3.getPersonaState().text, '')
    inst2.stop()
    inst3.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET/POST /plugins/dsh-qq/api/persona enforces security guards and updates live', async () => {
  const dir = mkTemp()
  try {
    const routes = new Map()
    const ctx = {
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
      ctx: null,
      hub,
      config: Config({ instance: { id: 'demo', mode: 'mirror', title: 'Demo' }, session: { cwd: dir } }),
    })
    inst.initCore()
    const dispose = installStatusRoute(ctx, hub)

    const callGet = async (headers = {}) => {
      let code = 0
      let resp = ''
      await routes.get(`GET ${PERSONA_ROUTE_PATH}`)(
        { method: 'GET', url: PERSONA_ROUTE_PATH, headers },
        { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
      )
      return { code, json: JSON.parse(resp) }
    }
    const callPost = async (body, headers = { 'content-type': 'application/json' }, method = 'POST') => {
      let code = 0
      let resp = ''
      await routes.get(`POST ${PERSONA_ROUTE_PATH}`)(
        { method, url: PERSONA_ROUTE_PATH, headers, body },
        { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
      )
      return { code, json: JSON.parse(resp) }
    }

    const got = await callGet()
    assert.equal(got.code, 200)
    assert.equal(got.json.instances.length, 1)
    assert.ok(got.json.templates.companion && got.json.templates.assistant && got.json.templates.mirror)
    assert.ok(got.json.roles.companion && got.json.roles.assistant && got.json.roles.mirror)

    assert.equal((await callPost({ instanceId: 'demo', enabled: true, roleType: 'mirror', text: 'hi' }, { origin: 'https://evil.example', host: 'localhost:3000', 'content-type': 'application/json' })).code, 403)
    assert.equal((await callPost({ instanceId: 'demo', enabled: true, roleType: 'mirror', text: 'hi' }, { 'content-type': 'text/plain' })).code, 415)
    assert.equal((await callPost({ instanceId: 'demo', enabled: true, roleType: 'mirror', text: 'hi' }, { 'content-type': 'application/json' }, 'GET')).code, 405)

    const bad = await callPost({ instanceId: 'demo', enabled: true, roleType: 'mirror', text: 'x'.repeat(MAX_PERSONA_CHARS + 5) })
    assert.equal(bad.code, 400)

    const saved = await callPost({ instanceId: 'demo', enabled: true, roleType: 'mirror', text: '短句回复，重点前置。' })
    assert.equal(saved.code, 200)
    assert.equal(saved.json.instance.enabled, true)
    assert.equal(saved.json.instance.roleType, 'mirror')
    assert.equal(saved.json.instance.text, '短句回复，重点前置。')

    const reset = await callPost({ instanceId: 'demo', reset: true })
    assert.equal(reset.code, 200)
    assert.equal(reset.json.instance.enabled, false)

    dispose()
    inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
