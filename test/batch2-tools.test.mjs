import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QqInstance } from '../src/bridge/instance.js'
import {
  installStatusRoute,
  MEMORY_ARCHIVE_ROUTE_PATH,
  PUSH_ROUTE_PATH,
  VOICE_PREVIEW_ROUTE_PATH,
  VOICE_TEST_ROUTE_PATH,
} from '../src/ops/status-route.js'
import { writeMemory, writePrivateOnlyMemory, writeSharedMemory } from '../src/features/memory.js'

function mkTemp(prefix = 'dsh-qq-b2-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createRouteHarness(hub) {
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
  const dispose = installStatusRoute(ctx, hub)
  const post = async (path, body, headers = { 'content-type': 'application/json' }, method = 'POST') => {
    let code = 0
    let resp = ''
    await routes.get(`POST ${path}`)(
      { method, url: path, headers, body },
      { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
    )
    return { code, json: resp ? JSON.parse(resp) : null }
  }
  return { post, dispose }
}

test('memoryArchiveEnabled toggle works and locks when memory and privacy are both off', () => {
  const dir = mkTemp()
  const mirDir = mkTemp('dsh-qq-b2-mirsw-')
  try {
    const compCfg = Config({
      instance: { id: 'comp', mode: 'companion', title: 'Comp' },
      session: { cwd: dir, scope: 'shared' },
      memory: { enabled: true, archive: { enabled: false } },
      privacy: { enabled: true },
    })
    const comp = new QqInstance({ ctx: null, config: compCfg, hub: createQqHub() })
    comp.initCore()
    const compSw = comp.getFeatureSwitches().switches.find((s) => s.key === 'memoryArchiveEnabled')
    assert.equal(compSw?.locked, false)
    assert.equal(compSw?.value, false)
    comp.updateFeatureSwitches({ memoryArchiveEnabled: true })
    assert.equal(comp.cfg.memory.archive.enabled, true)
    comp.stop()

    const mirrorCfg = Config({
      instance: { id: 'mir', mode: 'mirror', title: 'Mir' },
      session: { cwd: mirDir, adoptLiveSession: true },
      memory: { enabled: false, shared: { enabled: false }, archive: { enabled: false } },
      privacy: { enabled: false },
    })
    const mir = new QqInstance({ ctx: null, config: mirrorCfg, hub: createQqHub() })
    mir.initCore()
    const mirSw = mir.getFeatureSwitches().switches.find((s) => s.key === 'memoryArchiveEnabled')
    assert.equal(mirSw?.locked, true)
    mir.updateFeatureSwitches({ memoryArchiveEnabled: true })
    assert.equal(mir.cfg.memory.archive.enabled, false)
    mir.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(mirDir, { recursive: true, force: true })
  }
})

test('POST /memory-archive snapshots enabled memories, refuses borrowed workspace AGENTS.md, and enforces CSRF', async () => {
  const dir = mkTemp()
  const mirDir = mkTemp('dsh-qq-b2-mir-')
  try {
    writeMemory(dir, 'unified memo', 4096)
    writeSharedMemory(dir, 'shared memo', 2048)
    writePrivateOnlyMemory(dir, 'private memo', 2048)

    writeMemory(mirDir, 'code workspace AGENTS must NOT be archived', 4096)

    const hub = createQqHub()
    const comp = new QqInstance({
      ctx: null,
      hub,
      config: Config({
        instance: { id: 'comp', mode: 'companion' },
        session: { cwd: dir, scope: 'shared' },
        privacy: { enabled: true },
        memory: { enabled: true, mode: 'unified', shared: { enabled: true } },
      }),
    })
    comp.initCore()

    const mir = new QqInstance({
      ctx: null,
      hub,
      config: Config({
        instance: { id: 'mir', mode: 'mirror' },
        session: { cwd: mirDir, adoptLiveSession: true },
        privacy: { enabled: false },
        memory: { enabled: false, shared: { enabled: false } },
      }),
    })
    mir.initCore()

    const { post, dispose } = createRouteHarness(hub)

    assert.equal((await post(MEMORY_ARCHIVE_ROUTE_PATH, { instanceId: 'comp' }, { origin: 'https://evil.example', host: 'localhost:3000', 'content-type': 'application/json' })).code, 403)
    assert.equal((await post(MEMORY_ARCHIVE_ROUTE_PATH, { instanceId: 'comp' }, { 'content-type': 'text/plain' })).code, 415)
    assert.equal((await post(MEMORY_ARCHIVE_ROUTE_PATH, { instanceId: 'comp' }, { 'content-type': 'application/json' }, 'GET')).code, 405)

    const ok = await post(MEMORY_ARCHIVE_ROUTE_PATH, { instanceId: 'comp' })
    assert.equal(ok.code, 200)
    assert.equal(ok.json.archived.length, 3)
    assert.ok(ok.json.archives.length >= 3)
    assert.ok(ok.json.archived.every((a) => !a.fileName.includes('/') && !a.fileName.includes('\\')))

    const refused = await post(MEMORY_ARCHIVE_ROUTE_PATH, { instanceId: 'mir' })
    assert.equal(refused.code, 400)
    assert.equal(existsSync(join(mirDir, '_记忆归档')), false)

    // Privacy-only on borrowed session archives ONLY _私聊记忆.md, never workspace AGENTS.md
    mir.updateFeatureSwitches({ privacyMode: true })
    writePrivateOnlyMemory(mirDir, 'only private', 2048)
    const privOnly = await post(MEMORY_ARCHIVE_ROUTE_PATH, { instanceId: 'mir' })
    assert.equal(privOnly.code, 200)
    assert.equal(privOnly.json.archived.length, 1)
    assert.equal(privOnly.json.archived[0].name, 'private-only')

    dispose()
    comp.stop()
    mir.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(mirDir, { recursive: true, force: true })
  }
})

test('POST /voice-preview and /voice-test support provider override, limits, and 0-quota preview', async () => {
  const dir = mkTemp()
  try {
    const hub = createQqHub()
    const fakeAudio = Buffer.alloc(1200, 0x42)
    const usedProviders = []
    hub.registerTtsProvider({
      id: 'local',
      synthesize: async () => {
        usedProviders.push('local')
        return { audio: fakeAudio, ext: '.mp3' }
      },
    })
    hub.registerTtsProvider({
      id: 'edge',
      synthesize: async () => {
        usedProviders.push('edge')
        return null
      },
    })

    const inst = new QqInstance({
      ctx: null,
      hub,
      config: Config({
        instance: { id: 'vbot', mode: 'companion' },
        session: { cwd: dir },
        access: { ownerOpenids: ['OWNER1'] },
        voice: { enabled: true, maxChars: 20, chain: ['edge', 'local'] },
      }),
    })
    inst.initCore()
    const sentMedia = []
    inst.qqapi = {
      uploadMedia: async () => ({ file_info: 'fi-1' }),
      sendMediaMessage: async (chat, fileInfo, opts) => {
        sentMedia.push({ chat, fileInfo, opts })
        return { id: 'msg-v1' }
      },
    }

    const { post, dispose } = createRouteHarness(hub)

    const preview = await post(VOICE_PREVIEW_ROUTE_PATH, { instanceId: 'vbot', text: '测试试听', provider: 'local' })
    assert.equal(preview.code, 200)
    assert.equal(preview.json.provider, 'local')
    assert.equal(preview.json.mime, 'audio/mpeg')
    assert.equal(Buffer.from(preview.json.audioBase64, 'base64').length, 1200)
    assert.equal(sentMedia.length, 0) // 0 QQ quota used!

    const tooLong = await post(VOICE_PREVIEW_ROUTE_PATH, { instanceId: 'vbot', text: 'x'.repeat(25) })
    assert.equal(tooLong.code, 400)

    const badProvider = await post(VOICE_PREVIEW_ROUTE_PATH, { instanceId: 'vbot', text: 'hi', provider: 'unknown' })
    assert.equal(badProvider.code, 400)

    const failedAll = await post(VOICE_PREVIEW_ROUTE_PATH, { instanceId: 'vbot', text: 'hi', provider: 'edge' })
    assert.equal(failedAll.code, 502)

    const vt = await post(VOICE_TEST_ROUTE_PATH, { instanceId: 'vbot', text: '管理员测试', provider: 'local' })
    assert.equal(vt.code, 200)
    assert.equal(sentMedia.length, 1)
    assert.equal(sentMedia[0].chat.id, 'OWNER1')

    // No-owner instance rejects /voice-test
    const noOwner = new QqInstance({
      ctx: null,
      hub,
      config: Config({ instance: { id: 'noown', mode: 'assistant' }, session: { cwd: dir } }),
    })
    noOwner.initCore()
    noOwner.qqapi = inst.qqapi
    const noOwnRes = await post(VOICE_TEST_ROUTE_PATH, { instanceId: 'noown', text: 'hi' })
    assert.equal(noOwnRes.code, 400)

    // Send failure returns 502
    inst.qqapi.sendMediaMessage = async () => null
    const sendFail = await post(VOICE_TEST_ROUTE_PATH, { instanceId: 'vbot', text: 'hi', provider: 'local' })
    assert.equal(sendFail.code, 502)

    dispose()
    inst.stop()
    noOwner.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('POST /push validates ACL targets, allowedSendDirs, path traversal, and platform errors', async () => {
  const ws = mkTemp('dsh-qq-b2-ws-')
  const extraDir = mkTemp('dsh-qq-b2-extra-')
  const outsideDir = mkTemp('dsh-qq-b2-out-')
  try {
    mkdirSync(ws, { recursive: true })
    const okWsFile = join(ws, 'note.txt')
    const okExtraFile = join(extraDir, 'report.txt')
    const badFile = join(outsideDir, 'secret.txt')
    writeFileSync(okWsFile, 'workspace file')
    writeFileSync(okExtraFile, 'allowed dir file')
    writeFileSync(badFile, 'outside secret')

    const hub = createQqHub()
    const inst = new QqInstance({
      ctx: null,
      hub,
      config: Config({
        instance: { id: 'helper', mode: 'assistant' },
        session: { cwd: ws, allowedSendDirs: [extraDir] },
        access: {
          ownerOpenids: ['OWNER1234'],
          allowFrom: ['OWNER1234', 'USER_OK_1'],
          groupAllowFrom: ['GROUP_OK_1'],
        },
      }),
    })
    inst.initCore()

    const pushed = []
    let nextResult = { id: 'm1' }
    inst.qqapi = {
      sendMessage: async (chat, opts) => {
        pushed.push({ type: 'text', chat, opts })
        return nextResult
      },
      uploadMedia: async (chat, path, opts) => {
        pushed.push({ type: 'upload', chat, path, opts })
        return { file_info: 'fi' }
      },
      sendMediaMessage: async (chat, info, opts) => {
        pushed.push({ type: 'media', chat, info, opts })
        return nextResult
      },
    }

    const { post, dispose } = createRouteHarness(hub)

    // Owner DM text
    const r1 = await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'owner', text: 'hello' })
    assert.equal(r1.code, 200)
    assert.equal(r1.json.targetId, 'OWNER1234')

    // Allowlisted group text
    const r2 = await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'group', targetId: 'GROUP_OK_1', text: 'hi group' })
    assert.equal(r2.code, 200)
    assert.equal(r2.json.targetKind, 'group')

    // Unauthorized group & user rejected with 403
    assert.equal((await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'group', targetId: 'GROUP_BAD_9', text: 'no' })).code, 403)
    assert.equal((await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'user', targetId: 'USER_BAD_9', text: 'no' })).code, 403)

    // Relative workspace file
    const r3 = await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'owner', filePath: 'note.txt', mediaKind: 'file', fileName: 'my-note.txt' })
    assert.equal(r3.code, 200)
    assert.equal(pushed.find((x) => x.type === 'upload')?.opts?.fileName, 'my-note.txt')

    // Allowed extra send dir file
    const r4 = await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'owner', filePath: okExtraFile, mediaKind: 'file' })
    assert.equal(r4.code, 200)

    // Traversal & outside file rejected with 400
    assert.equal((await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'owner', filePath: '../secret.txt' })).code, 400)
    assert.equal((await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'owner', filePath: badFile })).code, 400)

    // Platform null return mapped to 502
    nextResult = null
    assert.equal((await post(PUSH_ROUTE_PATH, { instanceId: 'helper', targetType: 'owner', text: 'quota' })).code, 502)

    dispose()
    inst.stop()
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(extraDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('doctor.mjs supports all and memory --full --privacy modes', () => {
  const dir = mkTemp('dsh-qq-b2-doc-')
  try {
    writeMemory(dir, 'main body content', 4096)
    writePrivateOnlyMemory(dir, 'secret private body', 2048)

    const allJson = JSON.parse(execFileSync(
      process.execPath,
      ['scripts/doctor.mjs', 'all', '--cwd', dir, '--scope', 'shared', '--privacy', '--title', 'Demo', '--json'],
      { encoding: 'utf8' },
    ))
    assert.equal(allJson.title, 'Demo')
    assert.ok(Array.isArray(allJson.health.checks))

    const memOut = execFileSync(
      process.execPath,
      ['scripts/doctor.mjs', 'memory', '--cwd', dir, '--scope', 'shared', '--privacy', '--full'],
      { encoding: 'utf8' },
    )
    assert.match(memOut, /main body content/)
    assert.match(memOut, /secret private body/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
