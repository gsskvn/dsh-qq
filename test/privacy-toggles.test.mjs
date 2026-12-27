import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QqInstance } from '../src/bridge/instance.js'
import {
  formatChatScopeNotice,
  formatPrivacyGroupGuardNotice,
  formatVisibilityTag,
} from '../src/bridge/prompts.js'
import {
  formatMemoryPromptSections,
  readPrivateOnlyMemory,
  resolvePrivateMemoryPath,
  writePrivateOnlyMemory,
  writeSharedMemory,
} from '../src/features/memory.js'
import { installStatusRoute, SWITCHES_ROUTE_PATH } from '../src/ops/status-route.js'

function mkTemp() {
  return mkdtempSync(join(tmpdir(), 'dsh-qq-privacy-'))
}

test('Config privacy.enabled defaults by mode and supports explicit override', () => {
  assert.equal(Config({ instance: { id: 'c1', mode: 'companion' } }).privacy.enabled, true)
  assert.equal(Config({ instance: { id: 'm1', mode: 'mirror' } }).privacy.enabled, false)
  assert.equal(Config({ instance: { id: 'a1', mode: 'assistant' } }).privacy.enabled, false)

  assert.equal(Config({ instance: { id: 'a2', mode: 'assistant' }, privacy: { enabled: true } }).privacy.enabled, true)
  assert.equal(Config({ instance: { id: 'c2', mode: 'companion' }, privacy: { enabled: false } }).privacy.enabled, false)
})

test('privacy.enabled=false disables private-only memory injection and uses neutral prompts', () => {
  const dir = mkTemp()
  try {
    const cfg = Config({
      instance: { id: 'work', mode: 'assistant' },
      session: { cwd: dir, scope: 'shared' },
      privacy: { enabled: false },
      memory: { enabled: true, maxBytes: 4096, privateOnlyMaxBytes: 1024 },
    })
    writePrivateOnlyMemory(dir, '旧的私聊秘密', 1024, { isOwner: true, authorOpenid: 'OWNER1' })

    const privSections = formatMemoryPromptSections({
      cfg,
      chat: { kind: 'user', id: 'OWNER1' },
      isOwner: true,
      authorOpenid: 'OWNER1',
      wsPath: dir,
      dataCwd: dir,
    }).join('\n')
    assert.doesNotMatch(privSections, /旧的私聊秘密/)

    const grpTag = formatVisibilityTag({ kind: 'group', id: 'G1' }, { sharedSession: true, privacyMode: false })
    assert.match(grpTag, /所有人可见/)
    assert.doesNotMatch(grpTag, /严禁提及私聊内容/)

    const scopeNotice = formatChatScopeNotice({ kind: 'group', id: 'G1' }, { sharedSession: true, privacyMode: false })
    assert.match(scopeNotice, /共用同一套记忆/)
    assert.doesNotMatch(scopeNotice, /严禁/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('privacy.enabled=true isolates non-owner DMs from owner private memory and blocks group leakage', () => {
  const dir = mkTemp()
  try {
    const cfg = Config({
      instance: { id: 'comp', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      privacy: { enabled: true, isolateSharedInGroup: true },
      memory: { enabled: true, maxBytes: 4096, privateOnlyMaxBytes: 1024, shared: { enabled: true, maxBytes: 2048 } },
    })

    const ownerPath = resolvePrivateMemoryPath(dir, { isOwner: true, authorOpenid: 'OWNER_ID' })
    const guestPath = resolvePrivateMemoryPath(dir, { isOwner: false, authorOpenid: 'GUEST_ID' })
    assert.notEqual(ownerPath, guestPath)

    writePrivateOnlyMemory(dir, '管理员的私聊备忘', 1024, { isOwner: true, authorOpenid: 'OWNER_ID' })
    writePrivateOnlyMemory(dir, '访客自己的私聊记忆', 1024, { isOwner: false, authorOpenid: 'GUEST_ID' })
    writeSharedMemory(dir, '管理员跨会话档案', 2048)

    assert.equal(readPrivateOnlyMemory(dir, { isOwner: true, authorOpenid: 'OWNER_ID' }), '管理员的私聊备忘')
    assert.equal(readPrivateOnlyMemory(dir, { isOwner: false, authorOpenid: 'GUEST_ID' }), '访客自己的私聊记忆')

    // Guest DM sees ONLY their own private memory, never owner's or shared
    const guestSections = formatMemoryPromptSections({
      cfg,
      chat: { kind: 'user', id: 'GUEST_ID' },
      isOwner: false,
      authorOpenid: 'GUEST_ID',
      wsPath: dir,
      dataCwd: dir,
    }).join('\n')
    assert.match(guestSections, /访客自己的私聊记忆/)
    assert.doesNotMatch(guestSections, /管理员的私聊备忘/)
    assert.doesNotMatch(guestSections, /管理员跨会话档案/)

    // Group turn EVEN FOR OWNER must exclude private memory AND shared memory when isolateSharedInGroup=true
    const grpSections = formatMemoryPromptSections({
      cfg,
      chat: { kind: 'group', id: 'G1' },
      isOwner: true,
      authorOpenid: 'OWNER_ID',
      wsPath: dir,
      dataCwd: dir,
    }).join('\n')
    assert.doesNotMatch(grpSections, /管理员的私聊备忘/)
    assert.doesNotMatch(grpSections, /访客自己的私聊记忆/)
    assert.doesNotMatch(grpSections, /管理员跨会话档案/)

    // Guard notice exists even for non-shared instances when chatScopeNotice is off
    const guard = formatPrivacyGroupGuardNotice({ kind: 'group', id: 'G1' }, { chatLabel: '测试群' })
    assert.match(guard, /已开启隐私模式/)
    assert.match(guard, /严禁/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('QqInstance toggles persist across restarts, restore noMentionChance, and /隐私 slash works', async () => {
  const dir = mkTemp()
  try {
    const cfg1 = Config({
      instance: { id: 'demo', mode: 'companion', title: 'DemoBot' },
      session: { cwd: dir, scope: 'shared' },
      access: { allowFrom: ['*'], groupAllowFrom: ['*'], ownerOpenids: ['OWNER'] },
      group: { noMentionChance: 0.15 },
    })
    const inst1 = new QqInstance({ ctx: null, config: cfg1, hub: createQqHub() })
    inst1.initCore()
    const sent = []
    inst1.qqapi = { sendMessage: async (_chat, opts) => { sent.push(opts.blocks[0].text) } }

    assert.equal(inst1.cfg.privacy.enabled, true)
    assert.equal(inst1.cfg.group.noMentionChance, 0.15)

    // Toggle off privacy + group random reply
    inst1.updateFeatureSwitches({ privacyMode: false, groupRandomReply: false })
    assert.equal(inst1.cfg.privacy.enabled, false)
    assert.equal(inst1.cfg.group.noMentionChance, 0)
    assert.equal(existsSync(join(dir, '_功能开关.json')), true)

    // Simulate restart with fresh instance loading persisted overrides
    const cfg2 = Config({
      instance: { id: 'demo', mode: 'companion', title: 'DemoBot' },
      session: { cwd: dir, scope: 'shared' },
      access: { allowFrom: ['*'], groupAllowFrom: ['*'], ownerOpenids: ['OWNER'] },
      group: { noMentionChance: 0.15 },
    })
    const inst2 = new QqInstance({ ctx: null, config: cfg2, hub: createQqHub() })
    inst2.initCore()
    const replies = []
    inst2.qqapi = { sendMessage: async (_chat, opts) => { replies.push(opts.blocks[0].text) } }

    assert.equal(inst2.cfg.privacy.enabled, false)
    assert.equal(inst2.cfg.group.noMentionChance, 0)

    // Re-enable groupRandomReply restores original 0.15 chance
    inst2.updateFeatureSwitches({ groupRandomReply: true })
    assert.equal(inst2.cfg.group.noMentionChance, 0.15)

    // Non-owner cannot toggle /隐私
    await inst2.slash.handle({
      text: '/隐私 开',
      authorOpenid: 'GUEST',
      chatKey: 'qq:user:GUEST',
      chat: { kind: 'user', id: 'GUEST' },
    })
    assert.equal(inst2.cfg.privacy.enabled, false)
    assert.match(replies.at(-1), /只有管理员/)

    // Owner toggles /隐私 开
    await inst2.slash.handle({
      text: '/隐私 开',
      authorOpenid: 'OWNER',
      chatKey: 'qq:user:OWNER',
      chat: { kind: 'user', id: 'OWNER' },
    })
    assert.equal(inst2.cfg.privacy.enabled, true)
    assert.match(replies.at(-1), /已开启隐私模式/)

    // Reset restores defaults
    inst2.updateFeatureSwitches({ voiceEnabled: true })
    assert.equal(inst2.cfg.voice.enabled, true)
    inst2.resetFeatureSwitches()
    assert.equal(inst2.cfg.voice.enabled, false)
    assert.equal(inst2.cfg.privacy.enabled, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET/POST /plugins/dsh-qq/api/switches enforces security guards and updates switches live', async () => {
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
    const cfg = Config({
      instance: { id: 'work', mode: 'assistant', title: 'Helper' },
      session: { cwd: dir, scope: 'per-chat' },
    })
    const inst = new QqInstance({ ctx: null, config: cfg, hub })
    inst.initCore()
    const dispose = installStatusRoute(ctx, hub)

    const callPost = async (body, headers = { 'content-type': 'application/json' }, method = 'POST') => {
      let code = 0
      let resp = ''
      await routes.get(`POST ${SWITCHES_ROUTE_PATH}`)(
        { method, url: SWITCHES_ROUTE_PATH, headers, body },
        { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
      )
      return { code, json: resp ? JSON.parse(resp) : null }
    }

    assert.equal((await callPost({ instanceId: 'work', switches: { privacyMode: true } }, { origin: 'https://evil.example', host: 'localhost:3000', 'content-type': 'application/json' })).code, 403)
    assert.equal((await callPost({ instanceId: 'work', switches: { privacyMode: true } }, { 'content-type': 'text/plain' })).code, 415)
    assert.equal((await callPost({ instanceId: 'work', switches: { privacyMode: true } }, { 'content-type': 'application/json' }, 'GET')).code, 405)

    const ok = await callPost({ instanceId: 'work', switches: { privacyMode: true, musicEnabled: true } })
    assert.equal(ok.code, 200)
    assert.equal(inst.cfg.privacy.enabled, true)
    assert.equal(inst.cfg.features.music.enabled, true)

    const reset = await callPost({ instanceId: 'work', reset: true })
    assert.equal(reset.code, 200)
    assert.equal(inst.cfg.privacy.enabled, false)
    assert.equal(inst.cfg.features.music.enabled, false)

    // Turning privacyMode on for assistant allows private-only memory without touching AGENTS.md
    await callPost({ instanceId: 'work', switches: { privacyMode: true } })
    assert.equal(inst.cfg.privacy.enabled, true)
    assert.equal(inst.cfg.memory.enabled, false)
    await inst._handleQqRawSideEffects({
      chat: { kind: 'user', id: 'U1', chatKey: 'qq:user:U1' },
      rawText: '好呀<qq-private-memory>只限私聊记住</qq-private-memory>',
      turnCtx: { chatKey: 'qq:user:U1', isOwner: true, authorOpenid: 'U1', images: [], originals: [] },
      desc: {},
    })
    assert.equal(readPrivateOnlyMemory(dir, { isOwner: true, authorOpenid: 'U1' }), '只限私聊记住')
    assert.equal(existsSync(join(dir, 'AGENTS.md')), false)

    dispose()
    inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('borrowed live session instances lock memoryEnabled while still allowing privacyMode', () => {
  const dir = mkTemp()
  try {
    const cfg = Config({
      instance: { id: 'mir', mode: 'mirror', title: 'Mirror' },
      session: { cwd: dir, adoptLiveSession: true },
      memory: { enabled: false, shared: { enabled: false } },
      privacy: { enabled: false },
    })
    const inst = new QqInstance({ ctx: null, config: cfg, hub: createQqHub() })
    inst.initCore()

    const snap = inst.getFeatureSwitches()
    const memSw = snap.switches.find((s) => s.key === 'memoryEnabled')
    const sharedSw = snap.switches.find((s) => s.key === 'isolateSharedInGroup')
    const privSw = snap.switches.find((s) => s.key === 'privacyMode')
    assert.equal(memSw?.locked, true)
    assert.equal(sharedSw?.locked, true)
    assert.equal(privSw?.locked, false)

    inst.updateFeatureSwitches({ memoryEnabled: true, isolateSharedInGroup: true, privacyMode: true })
    assert.equal(inst.cfg.memory.enabled, false)
    assert.equal(inst.cfg.privacy.isolateSharedInGroup, false)
    assert.equal(inst.cfg.privacy.enabled, true)
    inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
