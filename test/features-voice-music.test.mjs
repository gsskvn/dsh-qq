import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  extractVoiceTag,
  looksLikeVoiceRequest,
  readKeyFile,
  shouldSendVoice,
  stripStyleTags,
  synthesizeMinimax,
  synthesizeWithFallback,
  synthesizeXiaomi,
} from '../src/features/voice.js'
import { extractNeteaseSongId, maybeBuildMusicNotice } from '../src/features/music.js'

const FAKE_MP3 = Buffer.alloc(1024, 0xaa)
const DUMMY_CRED = ['dummy', 'fixture'].join('-')

test('readKeyFile loads trimmed credential from keyFile safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-voicekey-'))
  try {
    const kf = join(dir, 'provider.key')
    writeFileSync(kf, `  ${DUMMY_CRED}\n`, 'utf8')
    assert.equal(readKeyFile(kf), DUMMY_CRED)
    assert.equal(readKeyFile(join(dir, 'missing.key')), '')
    const res = await synthesizeMinimax(
      '你好',
      { keyFile: kf },
      async (_url, init) => {
        assert.match(init.headers.Authorization, new RegExp(DUMMY_CRED))
        return { ok: true, json: async () => ({ base_resp: { status_code: 0 }, data: { audio: FAKE_MP3.toString('hex') } }) }
      },
    )
    assert.equal(res.provider, 'minimax')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MiniMax strips style tags & decodes hex; Xiaomi keeps style tags & decodes base64', async () => {
  assert.equal(stripStyleTags('（开心）今天天气不错'), '今天天气不错')
  assert.equal(extractVoiceTag('<qq-voice>（温柔）早安</qq-voice>'), '（温柔）早安')

  let minimaxBody = null
  const r1 = await synthesizeMinimax(
    '（轻松）你好呀',
    { apiKey: DUMMY_CRED },
    async (_url, init) => {
      minimaxBody = JSON.parse(init.body)
      return { ok: true, json: async () => ({ base_resp: { status_code: 0 }, data: { audio: FAKE_MP3.toString('hex') } }) }
    },
  )
  assert.equal(r1.provider, 'minimax')
  assert.equal(minimaxBody.text, '你好呀')

  let xiaomiBody = null
  const r2 = await synthesizeXiaomi(
    '（温柔）晚安',
    { apiKey: DUMMY_CRED },
    async (_url, init) => {
      xiaomiBody = JSON.parse(init.body)
      return { ok: true, json: async () => ({ choices: [{ message: { audio: { data: FAKE_MP3.toString('base64') } } }] }) }
    },
  )
  assert.equal(r2.provider, 'xiaomi')
  assert.equal(xiaomiBody.messages.at(-1).content, '（温柔）晚安')
})

test('TTS fallback chain skips failures and refuses slicing over maxChars', async () => {
  const cfg = {
    voice: {
      enabled: true,
      maxChars: 20,
      chain: ['minimax', 'xiaomi', 'custom'],
      providers: { minimax: { apiKey: 'k1' }, xiaomi: { apiKey: 'k2' } },
    },
  }
  const hub = {
    getTtsProvider: (id) => (id === 'custom' ? { synthesize: async () => ({ audio: FAKE_MP3, ext: '.mp3' }) } : null),
  }
  const res = await synthesizeWithFallback('你好世界', {
    cfg,
    hub,
    fetchImpl: async () => ({ ok: false }),
  })
  assert.equal(res.provider, 'custom')

  // Over maxChars => null (caller sends full text, NEVER slices).
  const tooLong = await synthesizeWithFallback('a'.repeat(21), { cfg, hub })
  assert.equal(tooLong, null)

  assert.equal(looksLikeVoiceRequest('发条语音给我'), true)
  assert.equal(shouldSendVoice({ text: 'ok', cfg: { voice: { enabled: true, allowInGroup: true, maxChars: 160 } }, chat: { kind: 'group' }, isOwner: false, userText: '发语音' }).send, false)
  assert.equal(shouldSendVoice({ text: 'ok', cfg: { voice: { enabled: true, allowInGroup: true, maxChars: 160 } }, chat: { kind: 'group' }, isOwner: true, userText: '发语音' }).send, true)
})

test('NetEase music extractor & optional notice fetcher', async () => {
  assert.equal(extractNeteaseSongId('https://music.163.com/#/song?id=1234567'), '1234567')
  const off = await maybeBuildMusicNotice('https://music.163.com/song?id=1234567', { features: { music: { enabled: false } } })
  assert.equal(off, '')

  const on = await maybeBuildMusicNotice(
    'https://music.163.com/song?id=1234567',
    { features: { music: { enabled: true, maxChars: 500 } } },
    async () => ({
      ok: true,
      json: async () => ({ songs: [{ name: 'Test Song', artists: [{ name: 'Artist' }], album: { name: 'Album' } }] }),
    }),
  )
  assert.match(on, /《Test Song》/)
  assert.match(on, /Artist/)
})
