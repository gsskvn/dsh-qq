import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, resolveCredentialRefs } from '../src/core/config.js'

test('rejects underscores in instance.id to prevent credential collisions', () => {
  assert.throws(() => normalizeConfig({ instance: { id: 'foo_bar' } }), /underscores/)
  assert.throws(() => normalizeConfig({ instance: { id: 'UPPER' } }), /Invalid instance\.id/)
  const cfg = normalizeConfig({ instance: { id: 'foo-bar', mode: 'assistant' } })
  assert.equal(cfg.instance.id, 'foo-bar')
  assert.deepEqual(resolveCredentialRefs(cfg), {
    prefix: 'DSH_QQ_FOO_BAR',
    appIdRef: 'DSH_QQ_FOO_BAR_APP_ID',
    appSecretRef: 'DSH_QQ_FOO_BAR_APP_SECRET',
  })
})

test('supports credentialPrefix full override', () => {
  const cfg = normalizeConfig({
    instance: { id: 'work-bot' },
    account: { credentialPrefix: 'MY_CUSTOM_QQ' },
  })
  assert.equal(cfg.account.credentialRefs.appIdRef, 'MY_CUSTOM_QQ_APP_ID')
  assert.equal(cfg.account.credentialRefs.appSecretRef, 'MY_CUSTOM_QQ_APP_SECRET')
})

test('enforces fail-closed ACL defaults, deepseek-flash model, and string AppID', () => {
  const cfg = normalizeConfig({})
  assert.deepEqual(cfg.access.allowFrom, [])
  assert.deepEqual(cfg.access.groupAllowFrom, [])
  assert.equal(cfg.session.model, 'deepseek-flash')
  assert.throws(() => normalizeConfig({ account: { id: 123456789 } }), /quoted string/)
  assert.throws(
    () => normalizeConfig({ account: { secret: 'abc', secretEnv: 'QQ_SEC' } }),
    /mutually exclusive/,
  )
})

test('mirror mode and adoptLiveSession force contextRotateKb = 0', () => {
  const mirror = normalizeConfig({ instance: { id: 'dev-bot', mode: 'mirror' } })
  assert.equal(mirror.session.adoptLiveSession, true)
  assert.equal(mirror.session.contextRotateKb, 0)
  assert.equal(mirror.ops.outbound.progressMarkers, true)

  const askBorrow = normalizeConfig({
    instance: { id: 'ask-bot', mode: 'assistant' },
    session: { adoptLiveSession: true, contextRotateKb: 350 },
  })
  assert.equal(askBorrow.session.adoptLiveSession, true)
  assert.equal(askBorrow.session.contextRotateKb, 0)
})

test('media file intake defaults and allowedSendDirs/fileDir path expansion', () => {
  const assistant = normalizeConfig({ instance: { id: 'work', mode: 'assistant' } })
  const mirror = normalizeConfig({ instance: { id: 'mir', mode: 'mirror' } })
  const companion = normalizeConfig({ instance: { id: 'comp', mode: 'companion' } })

  assert.equal(assistant.media.filesEnabled, true)
  assert.equal(mirror.media.filesEnabled, true)
  assert.equal(companion.media.filesEnabled, false)
  assert.equal(assistant.media.maxFileBytes, 50 * 1024 * 1024)
  assert.equal(assistant.media.maxFilesPerMsg, 3)

  const custom = normalizeConfig({
    instance: { id: 'work', mode: 'assistant' },
    session: { allowedSendDirs: ['~/exports'] },
    media: { fileDir: '~/inbox', maxFileBytes: 1024 * 1024 },
  })
  assert.deepEqual(custom.session.allowedSendDirs, [join(homedir(), 'exports')])
  assert.equal(custom.media.fileDir, join(homedir(), 'inbox'))
  assert.equal(custom.media.maxFileBytes, 1024 * 1024)
})
