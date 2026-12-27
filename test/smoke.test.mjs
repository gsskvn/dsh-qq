import test from 'node:test'
import assert from 'node:assert/strict'
import { name, inject, Config, createExtensionRegistry, apply } from '../src/index.js'

test('exports public plugin contract', () => {
  assert.equal(name, '@gsskvn/dsh-qq')
  assert.ok(Array.isArray(inject))
  assert.equal(typeof Config, 'function')
  assert.equal(typeof apply, 'function')
  assert.equal(Config['~standard']?.version, 1)
  assert.equal(typeof Config['~standard']?.validate, 'function')
  const ok = Config['~standard'].validate({ instance: { id: 'ok-id', mode: 'assistant' } })
  assert.ok(ok && 'value' in ok && !ok.issues)
  const bad = Config['~standard'].validate({ instance: { id: 'BAD_ID' } })
  assert.ok(Array.isArray(bad?.issues) && bad.issues.length > 0)
})

test('extension registry registers and disposes all hook types', () => {
  const reg = createExtensionRegistry()
  const d1 = reg.registerFeature({ id: 'feat-a' })
  const d2 = reg.registerCommand({ name: 'ping', handler: () => {} })
  const d3 = reg.registerInboundTransformer(() => {})
  const d4 = reg.registerOutboundFilter((_ctx, p) => p)
  const d5 = reg.registerTtsProvider({ id: 'mock', synthesize: async () => null })
  const d6 = reg.registerStorageProvider({ id: 'compat' })
  const d7 = reg.registerRestartProvider({ id: 'win', restart: async () => ({ ok: true }) })

  let snap = reg.snapshot()
  assert.equal(snap.features.length, 1)
  assert.equal(snap.commands.size, 1)
  assert.equal(snap.inboundTransformers.length, 1)
  assert.equal(snap.outboundFilters.length, 1)
  assert.equal(snap.ttsProviders.size, 1)
  assert.equal(snap.storageProviders.length, 1)
  assert.equal(snap.storageProviders[0].id, 'compat')
  assert.equal(snap.restartProvider.id, 'win')

  d1(); d2(); d3(); d4(); d5(); d6(); d7()
  snap = reg.snapshot()
  assert.equal(snap.features.length, 0)
  assert.equal(snap.commands.size, 0)
  assert.equal(snap.inboundTransformers.length, 0)
  assert.equal(snap.outboundFilters.length, 0)
  assert.equal(snap.ttsProviders.size, 0)
  assert.equal(snap.storageProviders.length, 0)
  assert.equal(snap.restartProvider, null)
})
