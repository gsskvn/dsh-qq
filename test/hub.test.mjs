import test from 'node:test'
import assert from 'node:assert/strict'
import { createQqHub } from '../src/hub.js'

test('single-AppID mutex blocks two instances claiming same AppID', () => {
  const hub = createQqHub()
  const rel = hub.claimAppId('9990000001', 'bot-a')
  assert.throws(() => hub.claimAppId('9990000001', 'bot-b'), /already claimed/)
  // Same instance re-claiming is idempotent.
  assert.doesNotThrow(() => hub.claimAppId('9990000001', 'bot-a'))
  rel()
  assert.doesNotThrow(() => hub.claimAppId('9990000001', 'bot-b'))
})

test('filters features/commands by instanceIds and modes and isolates hook errors', async () => {
  const hub = createQqHub({ logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} } })
  hub.registerInstance({ id: 'bot-comp', mode: 'companion', getStatus: () => ({ instanceId: 'bot-comp', state: 'online' }) })
  hub.registerInstance({ id: 'bot-work', mode: 'assistant', getStatus: () => ({ instanceId: 'bot-work', state: 'idle' }) })

  hub.registerFeature({
    id: 'bad',
    onPromptAssemble: () => { throw new Error('boom') },
  })
  hub.registerFeature({
    id: 'only-comp',
    filter: { modes: ['companion'] },
    onPromptAssemble: (_ctx, sections) => [...sections, 'comp-note'],
  })

  const outComp = await hub.runPromptAssemble({ instanceId: 'bot-comp', mode: 'companion' }, ['base'])
  const outWork = await hub.runPromptAssemble({ instanceId: 'bot-work', mode: 'assistant' }, ['base'])
  assert.deepEqual(outComp, ['base', 'comp-note'])
  assert.deepEqual(outWork, ['base'])
  assert.equal(hub.getStatusSnapshot().length, 2)
})

test('push delegates to target instance push()', async () => {
  const hub = createQqHub()
  let got = null
  hub.registerInstance({
    id: 'dev',
    mode: 'mirror',
    push: async (chat, payload) => {
      got = { chat, payload }
      return { id: 'm1' }
    },
  })
  const res = await hub.push('dev', { kind: 'user', id: 'u1' }, { text: 'progress' })
  assert.deepEqual(res, { id: 'm1' })
  assert.equal(got.payload.text, 'progress')
  await assert.rejects(() => hub.push('missing', { kind: 'user', id: 'u1' }, { text: 'x' }), /Unknown QQ instance/)
})
