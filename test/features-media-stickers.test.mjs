import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createQqHub } from '../src/hub.js'
import { Config } from '../src/core/config.js'
import { QqInstance } from '../src/bridge/instance.js'
import {
  assertSafeMediaUrl,
  detectImageFormat,
  downloadFiles,
  downloadImages,
  extractQuotedFileAttachments,
  extractQuotedImageUrls,
  formatForwardedRecord,
  formatInboundFilesNotice,
  inspectGif,
  isFileAttachment,
  isForwardedRecord,
  isImageAttachment,
  isVoiceAttachment,
  sanitizeInboundFilename,
} from '../src/features/media.js'
import {
  evaluateStickerPermission,
  forgetSticker,
  getStickerPath,
  keepSticker,
  listStickers,
  MemeLibrary,
  parseForgetTags,
  parseKeepTags,
  parseMemeTags,
  parseStickerTags,
  pickStickIndex,
} from '../src/features/stickers.js'

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

function makeTwoFrameGif() {
  // Valid 2x2 GIF89a with 2-color GCT and LZW-encoded frames (minCodeSize=2, clear=4, eoi=5).
  const pack = (codes) => {
    let bits = 0, n = 0
    const bytes = []
    for (const [c, w] of codes) {
      bits |= c << n
      n += w
      while (n >= 8) { bytes.push(bits & 0xff); bits >>>= 8; n -= 8 }
    }
    if (n > 0) bytes.push(bits & 0xff)
    return bytes
  }
  const enc0 = pack([[4, 3], [0, 3], [0, 3], [0, 3], [0, 4], [5, 4]])
  const enc1 = pack([[4, 3], [1, 3], [1, 3], [1, 3], [1, 4], [5, 4]])
  return Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x02, 0x00, 0x02, 0x00, // 2x2
    0x80, 0x00, 0x00, // GCT flag, 2 colors
    0xff, 0x00, 0x00, // red
    0x00, 0x00, 0xff, // blue
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, 0x02, enc0.length, ...enc0, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, 0x02, enc1.length, ...enc1, 0x00,
    0x3b, // trailer
  ])
}

test('assertSafeMediaUrl blocks SSRF vectors and allows Tencent media suffixes', () => {
  assert.equal(assertSafeMediaUrl('https://multimedia.nt.qq.com/a.png'), 'https://multimedia.nt.qq.com/a.png')
  assert.equal(assertSafeMediaUrl('https://multimedia.nt.qq.com.cn/a.png'), 'https://multimedia.nt.qq.com.cn/a.png')
  assert.equal(assertSafeMediaUrl('https://multimedia.nt.qq.com.cn./a.png'), 'https://multimedia.nt.qq.com.cn/a.png')
  assert.equal(assertSafeMediaUrl('https://foo.qcloud.com/b.jpg'), 'https://foo.qcloud.com/b.jpg')
  assert.equal(assertSafeMediaUrl('https://foo.myqcloud.com/b.jpg'), 'https://foo.myqcloud.com/b.jpg')

  assert.throws(() => assertSafeMediaUrl('http://multimedia.nt.qq.com/a.png'), /https only/)
  assert.throws(() => assertSafeMediaUrl('https://127.0.0.1/a.png'), /IP literal/)
  assert.throws(() => assertSafeMediaUrl('https://[::1]/a.png'), /IP literal/)
  assert.throws(() => assertSafeMediaUrl('https://localhost/a.png'), /rejected/)
  assert.throws(() => assertSafeMediaUrl('https://a.qq.com../x.png'), /malformed/)
  assert.throws(() => assertSafeMediaUrl('https://user:pass@multimedia.nt.qq.com/a.png'), /credentials/)
  assert.throws(() => assertSafeMediaUrl('https://evil.example.com/a.png'), /allowlist/)
})

test('downloadImages stores native DSH attachment refs and extracts quoted image URLs', async () => {
  const saved = []
  const attachmentsService = {
    saveImages: async (items) => {
      saved.push(...items)
      return items.map((it, i) => ({ attachmentId: `att-${saved.length - items.length + i + 1}`, bytes: it.data.length, mediaType: it.mediaType }))
    },
  }
  const gif = makeTwoFrameGif()
  const res = await downloadImages(
    [{ url: 'https://multimedia.nt.qq.com.cn/cat.gif', content_type: 'image/gif', filename: 'cat.gif' }],
    {
      fetchImpl: async () => ({
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/gif' : String(gif.length)) },
        arrayBuffer: async () => gif.buffer.slice(gif.byteOffset, gif.byteOffset + gif.byteLength),
      }),
      gifFrames: true,
      gifFrameCount: 2,
      attachmentsService,
    },
  )
  assert.equal(res.originals.length, 1)
  assert.equal(res.blocks.length, 2)
  assert.equal(res.blocks[0].type, 'image')
  assert.equal(res.blocks[0].attachment.attachmentId, 'att-1')
  assert.equal(res.blocks[0].analysis, undefined)
  assert.equal(res.blocks[1].type, 'image')
  assert.equal(res.blocks[1].attachment.attachmentId, 'att-2')
  assert.equal(res.blocks[1].analysis, true)

  const quotedUrls = extractQuotedImageUrls({
    msg_elements: [{
      reply_msg: {
        attachments: [{ url: 'https://multimedia.nt.qq.com.cn/quoted.png', content_type: 'image/png' }],
      },
    }],
  })
  assert.deepEqual(quotedUrls, ['https://multimedia.nt.qq.com.cn/quoted.png'])

  // Real QQ Bot API places quoted attachments directly on msg_elements[] items.
  const directQuotedUrls = extractQuotedImageUrls({
    msg_elements: [{
      content: '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">',
      attachments: [{ url: 'https://multimedia.nt.qq.com.cn/direct-gif.gif', content_type: 'image/gif' }],
    }],
  })
  assert.deepEqual(directQuotedUrls, ['https://multimedia.nt.qq.com.cn/direct-gif.gif'])
})

test('inspectGif counts frames and generates PNG contact sheet', () => {
  const gif = makeTwoFrameGif()
  assert.equal(detectImageFormat(gif).ext, '.gif')
  const info = inspectGif(gif, { maxFrames: 4 })
  assert.equal(info.frameCount, 2)
  assert.equal(detectImageFormat(info.contactSheetPng).ext, '.png')

  assert.equal(isForwardedRecord({ forwarded_messages: [{ sender: 'A', content: 'hi' }] }), true)
  const fwd = formatForwardedRecord({
    forwarded_messages: [
      { sender: 'A', content: '<faceType=1,faceId="1">hi', attachments: [{ url: 'https://evil.test/x.png' }, { url: 'https://gchat.qpic.cn/ok.png' }] },
    ],
  })
  assert.match(fwd.text, /\[表情\]hi/)
  assert.deepEqual(fwd.imageUrls, ['https://gchat.qpic.cn/ok.png'])
})

test('stickers use original image count, enforce permissions, and self-heal', () => {
  // Crucial regression: 1 original GIF + 1 generated contact sheet => nImgs=2, nOrigs=1!
  assert.deepEqual(pickStickIndex({ which: null }, 2, 1), { ok: true, index: 0 })
  assert.deepEqual(pickStickIndex({ which: 2 }, 2, 2), { ok: true, index: 1 })
  assert.equal(pickStickIndex({ which: null }, 2, 2).ok, false)

  assert.equal(evaluateStickerPermission({ action: 'forget', isOwner: false }).allowed, false)
  assert.equal(evaluateStickerPermission({ action: 'forget', isOwner: true }).allowed, true)
  assert.equal(evaluateStickerPermission({ action: 'keep', keepScope: 'owner-images', isOwner: false, chatKind: 'group', imageFromOwner: false }).allowed, false)
  assert.equal(evaluateStickerPermission({ action: 'keep', keepScope: 'anyone', isOwner: false, chatKind: 'group' }).allowed, false)
  assert.equal(evaluateStickerPermission({ action: 'keep', keepScope: 'anyone', isOwner: true, chatKind: 'group' }).allowed, true)

  assert.deepEqual(parseKeepTags('<qq-keep 2>笑死</qq-keep>'), [{ which: 2, name: '笑死' }])
  assert.deepEqual(parseForgetTags('<qq-forget 笑死>重复</qq-forget>'), [{ name: '笑死', reason: '重复' }])
  assert.deepEqual(parseStickerTags('<qq-sticker>笑死</qq-sticker>'), ['笑死'])
  assert.deepEqual(parseMemeTags('<qq-meme>happy</qq-meme>'), [{ mood: 'happy', keyword: '' }])

  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-stk-'))
  try {
    assert.equal(keepSticker(dir, '../bad', TINY_PNG).ok, true)
    assert.equal(keepSticker(dir, '开心', TINY_PNG).ok, true)
    assert.ok(getStickerPath(dir, '开心'))
    assert.equal(listStickers(dir).length, 2)
    assert.equal(forgetSticker(dir, '开心').ok, true)
    assert.equal(getStickerPath(dir, '开心'), null)

    const memeDir = join(dir, 'memes')
    mkdirSync(join(memeDir, 'happy'), { recursive: true })
    writeFileSync(join(memeDir, 'happy', 'smile.png'), TINY_PNG)
    const lib = new MemeLibrary(memeDir)
    assert.match(lib.pick('happy'), /smile\.png$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeInboundFilename neutralizes traversal, illegal chars, reserved names, and keeps Chinese names', () => {
  assert.equal(sanitizeInboundFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeInboundFilename('..\\..\\secret\\a:b*c?.pdf'), 'a_b_c_.pdf')
  assert.equal(sanitizeInboundFilename('CON.txt'), '_CON.txt')
  assert.equal(sanitizeInboundFilename('nul'), '_nul')
  assert.equal(sanitizeInboundFilename('   ...   '), 'attachment.bin')
  assert.equal(sanitizeInboundFilename('报审表（终版）.pdf'), '报审表（终版）.pdf')
})

test('attachment classifiers cleanly separate image, voice, and file attachments', () => {
  assert.equal(isImageAttachment({ content_type: 'image/jpeg', url: 'https://multimedia.nt.qq.com/1.jpg' }), true)
  assert.equal(isImageAttachment({ url: 'https://multimedia.nt.qq.com/1.pdf', filename: '1.pdf' }), false)
  assert.equal(isVoiceAttachment({ content_type: 'voice', url: 'https://multimedia.nt.qq.com/a.silk' }), true)
  assert.equal(isVoiceAttachment({ url: 'https://multimedia.nt.qq.com/a.mp3', filename: 'a.mp3' }), true)
  assert.equal(isFileAttachment({ content_type: 'file', filename: 'doc.pdf', url: 'https://grouptalk.c2c.qq.com/x' }), true)
  assert.equal(isFileAttachment({ content_type: 'image/png', url: 'https://multimedia.nt.qq.com/1.png' }), false)
  assert.equal(isFileAttachment({ content_type: 'voice', url: 'https://multimedia.nt.qq.com/a.silk' }), false)
})

test('downloadFiles saves QQ file attachments, disambiguates duplicates, enforces limits, and leaves no .part files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-files-'))
  try {
    const payload = Buffer.from('%PDF-1.4 fake report content')
    const fixedNow = () => new Date(2026, 11, 26, 9, 30, 45).getTime()
    const makeStreamRes = (buf, { status = 200, clen = buf.length, ctype = 'application/octet-stream' } = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ctype : String(clen)) },
      body: {
        getReader: () => {
          let done = false
          return {
            read: async () => {
              if (done) return { done: true }
              done = true
              return { done: false, value: buf }
            },
            cancel: async () => {},
          }
        },
      },
    })

    const res = await downloadFiles(
      [
        { content_type: 'image/png', filename: 'skip.png', url: 'https://multimedia.nt.qq.com/skip.png' },
        { content_type: 'voice', filename: 'skip.silk', url: 'https://multimedia.nt.qq.com/skip.silk' },
        { content_type: 'file', filename: '台账.pdf', size: payload.length, url: 'https://grouptalk.c2c.qq.com/a' },
        { content_type: 'file', filename: '台账.pdf', size: payload.length, url: 'https://grouptalk.c2c.qq.com/b' },
        { content_type: 'file', filename: 'evil.pdf', size: 100, url: 'https://evil.example.com/c' },
        { content_type: 'file', filename: 'declared-big.zip', size: 999999, url: 'https://grouptalk.c2c.qq.com/d' },
        { content_type: 'file', filename: 'stream-big.bin', size: 10, url: 'https://grouptalk.c2c.qq.com/e' },
      ],
      {
        destDir: dir,
        maxFiles: 10,
        maxBytes: 1024,
        nowFn: fixedNow,
        fetchImpl: async (url) => {
          if (url.endsWith('/e')) return makeStreamRes(Buffer.alloc(2048), { clen: 10 })
          return makeStreamRes(payload)
        },
      },
    )

    assert.equal(res.saved.length, 2)
    assert.equal(res.saved[0].savedName, '20261226-093045_台账.pdf')
    assert.equal(res.saved[1].savedName, '20261226-093045_台账-2.pdf')
    assert.deepEqual(readFileSync(res.saved[0].path), payload)
    assert.equal(res.failed.length, 3)
    assert.match(res.failed[0].reason, /allowlist/)
    assert.match(res.failed[1].reason, /FILE_TOO_LARGE/)
    assert.match(res.failed[2].reason, /FILE_TOO_LARGE/)
    assert.equal(readdirSync(dir).some((f) => f.startsWith('.part-')), false)

    const notice = formatInboundFilesNotice(res)
    assert.match(notice, /台账\.pdf/)
    assert.match(notice, /已保存到：/)
    assert.match(notice, /自动下载失败/)

    const quotedFiles = extractQuotedFileAttachments({
      msg_elements: [{
        attachments: [
          { content_type: 'file', filename: 'quoted.xlsx', url: 'https://grouptalk.c2c.qq.com/q' },
          { content_type: 'image/png', filename: 'img.png', url: 'https://multimedia.nt.qq.com/img.png' },
        ],
      }],
    })
    assert.equal(quotedFiles.length, 1)
    assert.equal(quotedFiles[0].filename, 'quoted.xlsx')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('QqInstance.deliverBatch auto-downloads file-only C2C messages and injects saved path notice', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'dsh-qq-inst-ws-'))
  const inboxDir = join(wsDir, 'inbox')
  try {
    const fileBytes = Buffer.from('hello docx payload')
    const cfg = Config({
      instance: { id: 'work-test', mode: 'assistant' },
      session: { cwd: wsDir },
      media: { filesEnabled: true, fileDir: inboxDir },
    })
    const inst = new QqInstance({
      ctx: {},
      config: cfg,
      hub: createQqHub(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/octet-stream' : String(fileBytes.length)) },
        arrayBuffer: async () => fileBytes.buffer.slice(fileBytes.byteOffset, fileBytes.byteOffset + fileBytes.byteLength),
      }),
    })
    const delivered = []
    inst.sessionMap = {
      deliver: async (msg) => { delivered.push(msg) },
      workspacePath: () => wsDir,
    }

    await inst.deliverBatch('qq:user:TESTUSER', [{
      chatKey: 'qq:user:TESTUSER',
      chat: { kind: 'user', id: 'TESTUSER' },
      authorOpenid: 'TESTUSER',
      sender: 'Tester',
      text: '',
      rawContent: '',
      attachments: [
        { content_type: 'file', filename: '合同.pdf', size: fileBytes.length, url: 'https://grouptalk.c2c.qq.com/doc1' },
      ],
      replyTo: { chatId: 'TESTUSER', messageId: 'm1' },
      raw: {},
    }])

    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].extraBlocks.length, 0)
    assert.match(delivered[0].text, /\[发来文件\]/)
    assert.match(delivered[0].text, /合同\.pdf/)
    assert.match(delivered[0].text, /已保存到：/)
    const savedFiles = readdirSync(inboxDir)
    assert.equal(savedFiles.length, 1)
    assert.equal(existsSync(join(inboxDir, savedFiles[0])), true)
    assert.deepEqual(readFileSync(join(inboxDir, savedFiles[0])), fileBytes)
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})
