import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QQApi } from '../src/core/qqapi.js'
import {
  chunkText,
  scrubInternalVersion,
  stripInternalTags,
  stripOurNoticeParens,
  stripSelfTalk,
  toPlainQQ,
  toQQMarkdown,
} from '../src/core/text.js'
import {
  extractQuotedVoiceAttachments,
  extractVoiceTags,
  looksLikeVoiceRequest,
  synthesizeEdge,
  synthesizeLocalHttp,
  transcribeVoiceAttachments,
} from '../src/features/voice.js'
import { formatForwardedRecord, isForwardedRecord } from '../src/features/media.js'
import {
  buildMusicNotice,
  extractSongIds,
  fetchSongInfo,
  stripLrc,
} from '../src/features/music.js'
import {
  evaluateStickerPermission,
  moodForStickerName,
  parseForgetTags,
  parseMemeTags,
} from '../src/features/stickers.js'
import {
  formatMemoryPromptSections,
  SHARED_MEMORY_HEADER,
  writeMemory,
  writeSharedMemory,
} from '../src/features/memory.js'
import { ContextGuard, CONTEXT_STATE_FILE } from '../src/features/context-guard.js'
import { cleanOldSessions, isQqSessionFile } from '../src/bridge/session-cleanup.js'
import { Outbound } from '../src/bridge/outbound.js'
import { TurnRegistry } from '../src/bridge/turn-context.js'
import { AmbientBuffer } from '../src/features/ambient.js'
import { matchAddressKeywords, QqInstance } from '../src/bridge/instance.js'
import { SlashHandler } from '../src/ops/slash.js'
import { Acl } from '../src/core/acl.js'

function mkTemp(prefix = 'dsh-qq-b1-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('voice: multi-tag extraction, tight request detector, text fallback, local /tts, edge WS, and inbound voice', async () => {
  assert.deepEqual(
    extractVoiceTags('先<qq-voice>第一句</qq-voice>后<qq-voice>第二句</qq-voice>'),
    ['第一句', '第二句'],
  )
  assert.equal(looksLikeVoiceRequest('发条语音给我听'), true)
  assert.equal(looksLikeVoiceRequest('念一下这句话'), true)
  assert.equal(looksLikeVoiceRequest('刚才那条语音真搞笑'), false)

  // Local HTTP appends /tts and defaults to .mp3
  let localUrl = ''
  const fakeMp3 = Buffer.alloc(1200, 0xab)
  const localRes = await synthesizeLocalHttp(
    '（开心）你好',
    { url: 'http://127.0.0.1:8791/' },
    async (url) => {
      localUrl = url
      return { ok: true, arrayBuffer: async () => fakeMp3 }
    },
  )
  assert.equal(localUrl, 'http://127.0.0.1:8791/tts')
  assert.equal(localRes?.ext, '.mp3')

  // Built-in Edge-TTS WebSocket client handles Buffer frames and settles on turn.end
  const edgeRes = await synthesizeEdge('你好世界', {
    webSocketFactory: () => {
      const ws = new EventEmitter()
      ws.addEventListener = (t, fn) => ws.on(t, fn)
      ws.close = () => {}
      ws.send = (frame) => {
        if (String(frame).includes('Path:ssml')) {
          const hdr = Buffer.from('Path:audio\r\n\r\n', 'utf8')
          const len = Buffer.alloc(2)
          len.writeUInt16BE(hdr.length, 0)
          ws.emit('message', { data: Buffer.concat([len, hdr, Buffer.alloc(1000, 0x11)]) })
          ws.emit('message', { data: 'Path:turn.end\r\n\r\n' })
        }
      }
      setImmediate(() => ws.emit('open'))
      return ws
    },
  })
  assert.equal(edgeRes?.provider, 'edge')
  assert.equal(edgeRes?.audio.length, 1000)

  // Inbound QQ `content_type: "voice"` uses voice_wav_url and emits placeholder when ASR fails
  const quotedVoices = extractQuotedVoiceAttachments({
    msg_elements: [{ attachments: [{ content_type: 'voice', voice_wav_url: 'https://cdn.example/a.wav' }] }],
  })
  assert.equal(quotedVoices.length, 1)
  const asr = await transcribeVoiceAttachments(
    [{ content_type: 'voice', voice_wav_url: 'https://cdn.example/a.wav' }],
    { command: '', fetchImpl: async () => ({ ok: false }) },
  )
  assert.deepEqual(asr, ['（收到一条语音，没能转成文字）'])

  // When voice is disabled, <qq-voice> MUST fall back to sending full plain text!
  const dir = mkTemp()
  try {
    const cfg = Config({
      instance: { id: 'vbot', mode: 'companion' },
      session: { cwd: dir },
      voice: { enabled: false },
    })
    const inst = new QqInstance({ ctx: null, config: cfg, hub: createQqHub() })
    inst.initCore()
    const sent = []
    inst.qqapi = {
      sendMessage: async (_chat, opts) => { sent.push(opts.blocks[0].text); return { id: 'm1' } },
      uploadMedia: async () => null,
    }
    await inst._handleQqRawSideEffects({
      chat: { kind: 'user', id: 'U1', chatKey: 'qq:user:U1' },
      rawText: '<qq-voice>不能吞掉我</qq-voice>',
      turnCtx: { chatKey: 'qq:user:U1', isOwner: true, authorOpenid: 'U1', userText: 'hi', images: [], originals: [], testMode: false },
      desc: { msgId: 'in1', passiveUsed: 0 },
    })
    assert.deepEqual(sent, ['不能吞掉我'])
    inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('forward: parses QQ message_type=102 text format and preserves item 1 forward/quote in batch', async () => {
  const rawForward = [
    '[群聊的聊天记录]',
    '=== 消息 1 ===',
    '[发送者] Alice',
    '[消息内容] 大家看这个',
    '[附件1] 类型:图片 文件名:a.jpg URL:https://multimedia.nt.qq.com.cn/download?rkey=SECRET123&spec=0',
    '=== 消息 2 ===',
    '[发送者] Bob',
    '[消息内容] <faceType=1>笑死',
  ].join('\n')
  assert.equal(isForwardedRecord({ message_type: 102, content: rawForward }), true)
  const fwd = formatForwardedRecord({ rawContent: rawForward })
  assert.match(fwd.text, /转发的群聊记录，共 2 条，其中 1 张图/)
  assert.match(fwd.text, /Alice：大家看这个 \[图片\]/)
  assert.match(fwd.text, /Bob：\[表情\]笑死/)
  assert.doesNotMatch(fwd.text, /SECRET123/)
  assert.equal(fwd.imageUrls.length, 1)
})

test('stickers: permission double-key, forget content syntax, legacy mood map, and meme tag variants', () => {
  // Even keepScope='anyone' MUST reject non-owner actor!
  assert.equal(evaluateStickerPermission({ action: 'keep', keepScope: 'anyone', isOwner: false }).allowed, false)
  assert.equal(evaluateStickerPermission({ action: 'keep', keepScope: 'anyone', isOwner: true }).allowed, true)
  // Forget requires testMode when requireTestMode=true
  assert.equal(evaluateStickerPermission({ action: 'forget', isOwner: true, requireTestMode: true, testMode: false }).allowed, false)
  assert.equal(evaluateStickerPermission({ action: 'forget', isOwner: true, requireTestMode: true, testMode: true }).allowed, true)

  assert.deepEqual(parseForgetTags('<qq-forget 气鼓鼓>重复了</qq-forget>'), [{ name: '气鼓鼓', reason: '重复了' }])
  assert.deepEqual(parseForgetTags('<qq-forget>笑脸</qq-forget>太糊了'), [{ name: '笑脸', reason: '太糊了' }])

  assert.equal(moodForStickerName('气鼓鼓叉腰'), 'angry')
  assert.equal(moodForStickerName('眨眼竖大拇指O'), 'happy')

  const wants = parseMemeTags('<qq-meme mood="daily" keyword="摸鱼"></qq-meme> [表情: 气鼓鼓警告]')
  assert.equal(wants.length, 2)
  assert.equal(wants[0].mood, 'daily')
  assert.equal(wants[0].keyword, '摸鱼')
  assert.equal(wants[1].mood, 'angry')
})

test('text: self-talk Chinese rehearsal, Final preservation, r1c1 scrub, reminder strip, toPlainQQ, and chunkText newline break', () => {
  assert.equal(stripSelfTalk('草稿想想\nFinal: 好呀，晚上见'), '好呀，晚上见')
  assert.equal(stripSelfTalk('这个不在图库里\n好呀我来了'), '好呀我来了')
  assert.equal(stripSelfTalk('正常聊天'), '正常聊天')
  assert.equal(stripSelfTalk('<think>secret</think>'), '')

  assert.equal(scrubInternalVersion('代号 r1c1 和（内部代号 r12c34）'), '代号 和')
  assert.equal(stripInternalTags('嗨<system-reminder>internal</system-reminder>呀'), '嗨呀')
  assert.equal(stripOurNoticeParens('（图库不用动）\n【当前发言·Alice】：\n你好'), '你好')

  const plain = toPlainQQ('```js\nconst x = 1\n```\n| 名字 | 值 |\n| --- | --- |\n| A | 1 |\n---\n*强调*')
  assert.doesNotMatch(plain, /```/)
  assert.doesNotMatch(plain, /---/)
  assert.match(plain, /名字 · 值/)
  assert.match(plain, /强调/)

  const md = toQQMarkdown('| 列1 | 列2 |\n| --- | --- |\n| a | b |')
  assert.match(md, /列1 · 列2/)
  assert.match(md, /- a · b/)

  const chunks = chunkText('aaaaaaaaaa\nbbbbbbbbbb\ncccccccccc', 24)
  assert.equal(chunks[0], 'aaaaaaaaaa\nbbbbbbbbbb')
  assert.equal(chunks[1], 'cccccccccc')
})

test('music: extracts 163cn.tv short link, strips LRC, fetches lyric/tlyric/hotComments with anti-hallucination header', async () => {
  assert.deepEqual(extractSongIds('听听 https://163cn.tv/AbC123 和 https://music.163.com/m/song/123456'), ['123456', 'short:AbC123'])
  assert.equal(stripLrc('[00:12.34]你好\n[00:15.00]世界'), '你好\n世界')

  const info = await fetchSongInfo('short:AbC123', {
    fetchImpl: async (url) => {
      if (url.includes('163cn.tv')) return { ok: true, url: 'https://music.163.com/#/song?id=99999' }
      if (url.includes('song/detail')) {
        return { ok: true, json: async () => ({ songs: [{ name: '晴天', artists: [{ name: '周杰伦' }], album: { name: '叶惠美' } }] }) }
      }
      if (url.includes('song/lyric')) {
        return { ok: true, json: async () => ({ lrc: { lyric: '[00:01.00]故事的小黄花' }, tlyric: { lyric: '[00:01.00]翻译行' } }) }
      }
      return { ok: true, json: async () => ({ hotComments: [{ content: '好听哭了' }] }) }
    },
  })
  const notice = buildMusicNotice(info)
  assert.match(notice, /没有声音/)
  assert.match(notice, /晴天/)
  assert.match(notice, /故事的小黄花/)
  assert.match(notice, /翻译行/)
  assert.match(notice, /好听哭了/)
})

test('qqapi: forces token refresh and retries once on HTTP 401', async () => {
  let tokenCalls = 0
  let postCalls = 0
  const api = new QQApi({
    id: '123',
    secret: 'sec',
    fetchImpl: async (url, init) => {
      if (url.includes('getAppAccessToken')) {
        tokenCalls += 1
        return { ok: true, json: async () => ({ access_token: `tok-${tokenCalls}`, expires_in: 7200 }) }
      }
      postCalls += 1
      if (postCalls === 1) return { ok: false, status: 401, text: async () => 'unauthorized' }
      assert.equal(init.headers.Authorization, 'QQBot tok-1')
      return { ok: true, json: async () => ({ id: 'msg-ok' }) }
    },
  })
  const res = await api.postWithRetry('https://api.sgroup.qq.com/v2/users/U1/messages', 'stale-tok', { content: 'hi', msg_seq: 1 })
  assert.equal(res.id, 'msg-ok')
  assert.equal(tokenCalls, 1)
  assert.equal(postCalls, 2)
})

test('config: processingTimeoutMs allows 0 and defaults to 0 for adoptLiveSession', () => {
  assert.equal(Config({ instance: { id: 'm', mode: 'mirror' } }).session.processingTimeoutMs, 0)
  assert.equal(Config({ instance: { id: 'a', mode: 'assistant' }, session: { adoptLiveSession: true } }).session.processingTimeoutMs, 0)
  assert.equal(Config({ instance: { id: 'c', mode: 'companion' } }).session.processingTimeoutMs, 120_000)
  assert.equal(Config({ instance: { id: 'c2', mode: 'companion' }, session: { processingTimeoutMs: 0 } }).session.processingTimeoutMs, 0)
})

test('session-cleanup: prunes old qq-* files beyond keep and NEVER touches session-* web files', () => {
  const dir = mkTemp('dsh-qq-clean-')
  try {
    const webDir = join(dir, 'ws-a')
    const qqDir = join(dir, 'qq-workspace')
    mkdirSync(webDir, { recursive: true })
    mkdirSync(qqDir, { recursive: true })
    const webFile = join(webDir, 'session-12345678-aaaa-bbbb.jsonl.zstd')
    writeFileSync(webFile, 'web')

    const files = ['g1', 'g2', 'g3', 'g4', 'g5'].map((g, i) => {
      const f = join(qqDir, `qq-companion-shared-${g}.jsonl.zstd`)
      writeFileSync(f, g)
      const t = new Date(1700000000000 + i * 10000)
      utimesSync(f, t, t)
      return f
    })
    assert.equal(isQqSessionFile(webFile, 'companion'), false)
    assert.equal(isQqSessionFile(files[0], 'companion'), true)

    const res = cleanOldSessions({
      sessionsDir: dir,
      instanceId: 'companion',
      keep: 2,
      activeSessionIds: new Set(['qq-companion-shared-g5']),
    })
    assert.equal(res.deleted, 2) // g1, g2 removed; g3, g4 kept + active g5 untouched
    assert.equal(existsSync(webFile), true)
    assert.equal(existsSync(files[0]), false)
    assert.equal(existsSync(files[1]), false)
    assert.equal(existsSync(files[2]), true)
    assert.equal(existsSync(files[4]), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('memory & context-guard: dateAnchor, shared header, injectMainInPrompt=false, and disk cooldown', () => {
  const dir = mkTemp()
  try {
    writeMemory(dir, '测试正文', 4096, { dateAnchor: true, now: Date.parse('2026-12-27T00:00:00Z') })
    assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /^> 📅 2026-12-27/)

    writeSharedMemory(dir, '- 他喜欢安静', 4096, { ensureHeader: true })
    assert.ok(readFileSync(join(dir, '_共享记忆.md'), 'utf8').includes(SHARED_MEMORY_HEADER))

    const cfg = Config({
      instance: { id: 'c', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      memory: { enabled: true, injectMainInPrompt: false },
    })
    const secs = formatMemoryPromptSections({ cfg, chat: { kind: 'user', id: 'U1' }, isOwner: true, wsPath: dir, dataCwd: dir }).join('\n')
    assert.match(secs, /已由系统提示加载/)
    assert.doesNotMatch(secs, /测试正文/)

    const baseTs = Date.parse('2026-12-27T00:00:00Z')
    const g1 = new ContextGuard({ config: Config({ instance: { id: 'c', mode: 'companion' }, session: { contextWarnKb: 100 } }), dataCwd: dir, nowFn: () => baseTs })
    assert.equal(g1.evaluate('s1', 200 * 1024).action, 'warn')
    assert.equal(existsSync(join(dir, CONTEXT_STATE_FILE)), true)

    const g2 = new ContextGuard({ config: Config({ instance: { id: 'c', mode: 'companion' }, session: { contextWarnKb: 100 } }), dataCwd: dir, nowFn: () => baseTs + 10_000 })
    assert.equal(g2.evaluate('s1', 200 * 1024).action, 'none') // cooldown persisted!
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('outbound: bare <qq-quote 3> works, markdown failure falls back to plain text, and bot replies enter ambient', async () => {
  const sent = []
  const ambient = new AmbientBuffer(10)
  ambient.push('qq:group:G1', { sender: 'Alice', text: '第一句', messageId: 'm1', at: 1 })
  ambient.push('qq:group:G1', { sender: 'Bob', text: '第二句', messageId: 'm2', at: 2 })
  ambient.renderSection('qq:group:G1', { clear: false })

  const out = new Outbound({
    ctx: null,
    config: Config({
      instance: { id: 'bot', mode: 'companion', title: '小机器人' },
      ops: { outbound: { markdownForQQ: true, deliverWindowMs: 0 } },
    }),
    sessionMap: { chatForSession: () => null },
    turnRegistry: new TurnRegistry(),
    ambient,
    send: async (_chat, opts) => {
      sent.push(opts)
      if (opts.markdown) return null // simulate QQ rejecting markdown template
      return { id: 'bot-msg-1' }
    },
  })
  out.buffers.set('s1::1', {
    bufKey: 's1::1',
    sessionId: 's1',
    turn: 1,
    chat: { kind: 'group', id: 'G1', chatKey: 'qq:group:G1' },
    texts: ['<qq-quote 2>收到啦'],
    desc: { chatKey: 'qq:group:G1', msgId: 'm2', quoteId: 'm2', passiveUsed: 0, turnCtx: null },
    flushTimer: null,
    maxTimer: null,
  })
  await out.flush('s1::1', { final: true })
  assert.equal(sent.length, 2)
  assert.equal(sent[0].quoteId, 'm2')
  assert.equal(sent[1].markdown, undefined)
  const ambText = ambient.renderSection('qq:group:G1', { clear: false })
  assert.match(ambText, /收到啦/)
})

test('matchAddressKeywords boundary check and SlashHandler /always + /重启 cooldown ordering', async () => {
  assert.equal(matchAddressKeywords('bot 在吗', { alwaysReplyNames: ['Bot'] }), true)
  assert.equal(matchAddressKeywords('Bot助手说今天会议改期', { alwaysReplyNames: ['Bot'] }), false)

  const dir = mkTemp()
  try {
    let alwaysCalled = 0
    const replies = []
    const cfg = Config({
      instance: { id: 'mir', mode: 'mirror' },
      session: { cwd: dir },
      access: { ownerOpenids: ['OWNER'] },
      ops: { restart: { enabled: true } },
    })
    const slash = new SlashHandler({
      config: cfg,
      acl: new Acl({ ownerOpenids: ['OWNER'] }),
      sessionMap: { agentForChat: () => ({ id: 'a1' }) },
      approval: {
        resolveLatest: async () => ({ ok: false, message: 'none' }),
        enableAlways: () => { alwaysCalled += 1; return { ok: true, message: '已开启始终允许' } },
      },
      hub: { getRestartProvider: () => ({ restart: async () => ({ ok: false, message: 'failed' }) }) },
      getStatus: () => ({ state: 'online' }),
      reply: async (_chat, text) => { replies.push(text) },
    })

    await slash.handle({ text: '/always', authorOpenid: 'OWNER', chatKey: 'qq:user:OWNER', chat: { kind: 'user', id: 'OWNER' } })
    assert.equal(alwaysCalled, 1)

    await slash.handle({ text: '/重启', authorOpenid: 'OWNER', chatKey: 'qq:user:OWNER', chat: { kind: 'user', id: 'OWNER' } })
    assert.equal(existsSync(join(dir, '_重启记录.json')), false) // MUST NOT consume cooldown on failure!
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
