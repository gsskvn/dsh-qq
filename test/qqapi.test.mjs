import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQApi } from '../src/core/qqapi.js'

function mockRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }
}

test('uploadMedia handles 1-based parts sequentially and caches file_info', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-api-'))
  const file = join(dir, 'sample.bin')
  writeFileSync(file, Buffer.from('0123456789ABCDEF')) // 16 bytes -> two 8-byte parts
  const puts = []
  const calls = []

  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body })
    if (url.includes('getAppAccessToken')) return mockRes(200, { access_token: 'tok-1234567890', expires_in: 7200 })
    if (url.endsWith('/upload_prepare')) {
      return mockRes(200, {
        upload_id: 'up-1',
        parts: [
          { index: 2, block_size: 8, presigned_url: 'https://put.example/p2' },
          { index: 1, block_size: 8, presigned_url: 'https://put.example/p1' },
        ],
      })
    }
    if (init.method === 'PUT') {
      puts.push({ url, data: Buffer.from(init.body).toString('utf8'), auth: init.headers?.Authorization })
      return mockRes(200, '')
    }
    if (url.endsWith('/upload_part_finish')) return mockRes(200, {})
    if (url.endsWith('/files')) return mockRes(200, { file_info: 'fi-xyz', ttl: 86400 })
    return mockRes(404, { message: 'unexpected' })
  }

  try {
    const api = new QQApi({ id: '10001', secret: 'fake', fetchImpl })
    const fi1 = await api.uploadMedia({ kind: 'group', id: 'g1' }, file, { fileType: 1 })
    const fi2 = await api.uploadMedia({ kind: 'group', id: 'g1' }, file, { fileType: 1 })
    assert.equal(fi1, 'fi-xyz')
    assert.equal(fi2, 'fi-xyz')
    assert.equal(puts.length, 2)
    assert.equal(puts[0].data, '01234567')
    assert.equal(puts[1].data, '89ABCDEF')
    assert.equal(puts[0].auth, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendMessage strips quote on transient failure with NEW msg_seq, does NOT retry 11255, returns null on failure', async () => {
  const sentBodies = []
  let mode = 'quote-fail'
  const fetchImpl = async (url, init = {}) => {
    if (url.includes('getAppAccessToken')) return mockRes(200, { access_token: 'tok-1234567890', expires_in: 7200 })
    const body = JSON.parse(init.body)
    sentBodies.push(body)
    if (mode === 'quote-fail' && sentBodies.length === 1) return mockRes(400, { err_code: 40001, message: 'bad quote' })
    if (mode === 'perm-fail') return mockRes(400, { err_code: 11255, message: 'forbidden' })
    return mockRes(200, { id: 'msg-ok' })
  }

  const api = new QQApi({ id: '10001', secret: 'fake', fetchImpl, sleepImpl: async () => {} })
  const ok = await api.sendMessage({ kind: 'user', id: 'u1' }, { blocks: [{ type: 'text', text: 'hi' }], quoteId: 'q1' })
  assert.equal(ok.id, 'msg-ok')
  assert.equal(sentBodies.length, 2)
  assert.ok(sentBodies[0].message_reference)
  assert.equal(sentBodies[1].message_reference, undefined)
  assert.ok(sentBodies[1].msg_seq > sentBodies[0].msg_seq)

  sentBodies.length = 0
  mode = 'perm-fail'
  const fail = await api.sendMessage({ kind: 'user', id: 'u1' }, { blocks: [{ type: 'text', text: 'hi' }], quoteId: 'q2' })
  assert.equal(fail, null)
  assert.equal(sentBodies.length, 1) // Never retries 11255!
})

test('msg_type matches channel=1, user/group text=0, markdown=2 and rate limit retries with fresh seq', async () => {
  const sentBodies = []
  let count = 0
  const fetchImpl = async (url, init = {}) => {
    if (url.includes('getAppAccessToken')) return mockRes(200, { access_token: 'tok-1234567890', expires_in: 7200 })
    const body = JSON.parse(init.body)
    sentBodies.push(body)
    count += 1
    if (count === 1) return mockRes(429, { err_code: 50015014, message: 'busy' })
    return mockRes(200, { id: 'ok' })
  }
  const api = new QQApi({ id: '10001', secret: 'fake', fetchImpl, sleepImpl: async () => {} })
  await api.sendMessage({ kind: 'group', id: 'g1' }, { blocks: [{ type: 'text', text: 'hi' }] })
  assert.equal(sentBodies.length, 2)
  assert.equal(sentBodies[0].msg_type, 0)
  assert.ok(sentBodies[1].msg_seq > sentBodies[0].msg_seq)

  sentBodies.length = 0
  await api.sendMessage({ kind: 'channel', id: 'c1' }, { blocks: [{ type: 'text', text: 'hi' }], markdown: '**hi**' })
  assert.equal(sentBodies[0].msg_type, 1)

  sentBodies.length = 0
  await api.sendMessage({ kind: 'user', id: 'u1' }, { blocks: [{ type: 'text', text: 'hi' }], markdown: '**hi**' })
  assert.equal(sentBodies[0].msg_type, 2)
})
