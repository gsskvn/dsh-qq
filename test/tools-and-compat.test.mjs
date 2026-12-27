import test from 'node:test'
import assert from 'node:assert/strict'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createQqHub } from '../src/hub.js'
import { Config } from '../src/core/config.js'
import { QqInstance } from '../src/bridge/instance.js'
import {
  formatStickerListNotice,
  keepSticker,
  listStickers,
  loadStickers,
  MemeLibrary,
  STICKER_DIR,
  INDEX_FILE,
} from '../src/features/stickers.js'
import {
  checkSendable,
  createMemeTool,
  createSendFileTool,
  installHubTools,
  verifyRealPath,
} from '../src/ops/tools.js'

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

test('stickers/index.json reads canonical { items: [...] }, preserves metadata, and saves back canonically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-stk-canon-'))
  try {
    const sDir = join(dir, STICKER_DIR)
    mkdirSync(sDir, { recursive: true })
    writeFileSync(join(sDir, 'cat.png'), TINY_PNG)
    writeFileSync(
      join(sDir, INDEX_FILE),
      JSON.stringify({
        items: [
          {
            name: '开心',
            file: 'cat.png',
            from: 'sha256:abc（原图 1KB .png）',
            at: '2026-11-24T06:58:49.842Z',
          },
          {
            name: '已丢文件',
            file: 'gone.png',
            from: 'sha256:def',
            at: '2026-11-24T07:00:00.000Z',
          },
        ],
      }, null, 2),
      'utf8',
    )

    const loaded = loadStickers(dir)
    assert.equal(Object.keys(loaded).length, 1)
    assert.equal(loaded['开心'].from, 'sha256:abc（原图 1KB .png）')
    assert.equal(loaded['开心'].at, '2026-11-24T06:58:49.842Z')

    // Saved back in canonical { items: [...] } wrapper after self-heal
    const onDisk = JSON.parse(readFileSync(join(sDir, INDEX_FILE), 'utf8'))
    assert.ok(Array.isArray(onDisk.items))
    assert.equal(onDisk.items.length, 1)
    assert.equal(onDisk.items[0].name, '开心')
    assert.equal(onDisk.items[0].from, 'sha256:abc（原图 1KB .png）')

    keepSticker(dir, '狗狗', TINY_PNG)
    const after = JSON.parse(readFileSync(join(sDir, INDEX_FILE), 'utf8'))
    assert.ok(Array.isArray(after.items))
    assert.equal(after.items.length, 2)
    assert.equal(listStickers(dir).length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('QqInstance _loadChatLabel matches raw group/user IDs and fallback sender names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-chatnames-'))
  try {
    const namesFile = join(dir, '_聊天名字.json')
    writeFileSync(namesFile, JSON.stringify({
      'GROUP123': '测试大群',
      'USER456': '朋友小明',
    }))
    const cfg = Config({
      instance: { id: 'comp', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      prompts: { chatNamesFile: namesFile },
    })
    const inst = new QqInstance({ ctx: {}, config: cfg, hub: createQqHub() })
    assert.equal(inst._loadChatLabel('qq:group:GROUP123', { kind: 'group', id: 'GROUP123' }), '测试大群')
    assert.equal(inst._loadSenderFallback('USER456', ''), '朋友小明')
    assert.equal(inst._loadSenderFallback('USER456', '昵称A'), '昵称A')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('qq_send_file enforces lexical, symlink, hardlink, and size guards plus multi-instance routing', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'dsh-qq-ws-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-qq-out-'))
  try {
    const goodFile = join(ws, 'report.txt')
    writeFileSync(goodFile, 'ok report')
    const secretFile = join(outside, 'outside.txt')
    writeFileSync(secretFile, 'do not send')

    assert.equal(checkSendable('report.txt', ws).ok, true)
    assert.equal(checkSendable('../outside.txt', ws).ok, false)
    assert.equal(checkSendable(`${ws}-evil/a.txt`, ws).ok, false)
    assert.equal(verifyRealPath(goodFile, ws).ok, true)
    assert.equal(verifyRealPath(goodFile, ws, { maxBytes: 2 }).ok, false)

    // Hardlink check (always works without admin on Windows)
    const hardlink = join(ws, 'hard.txt')
    try {
      linkSync(secretFile, hardlink)
      assert.equal(verifyRealPath(hardlink, ws).ok, false)
    } catch {
      /* skip if filesystem disallows hardlinks */
    }

    // Symlink check (may require privilege on Windows)
    const sym = join(ws, 'sym.txt')
    try {
      symlinkSync(secretFile, sym)
      assert.equal(verifyRealPath(sym, ws).ok, false)
    } catch {
      /* skip when OS denies symlink creation */
    }

    const uploads = []
    const sends = []
    const hub = createQqHub()
    const cfgA = Config({ instance: { id: 'inst-a', mode: 'assistant' }, session: { cwd: outside } })
    const cfgB = Config({ instance: { id: 'inst-b', mode: 'assistant' }, session: { cwd: ws } })
    hub.registerInstance({
      id: 'inst-a',
      mode: 'assistant',
      cfg: cfgA,
      sessionMap: { chatForSession: (sid) => (sid === 's-a' ? { kind: 'user', id: 'A' } : null) },
      qqapi: { uploadMedia: async () => 'fi-a', sendMediaMessage: async () => ({ id: 'm-a' }) },
    })
    hub.registerInstance({
      id: 'inst-b',
      mode: 'assistant',
      cfg: cfgB,
      sessionMap: { chatForSession: (sid) => (sid === 's-b' ? { kind: 'user', id: 'B' } : null) },
      qqapi: {
        uploadMedia: async (chat, path, opts) => { uploads.push({ chat, path, opts }); return 'fi-b' },
        sendMediaMessage: async (chat, fi, opts) => { sends.push({ chat, fi, opts }); return { id: 'm-b' } },
      },
    })

    const sendTool = createSendFileTool(hub)
    const ok = await sendTool.execute({ path: 'report.txt' }, { agent: { session: { id: 's-b' } } })
    assert.equal(ok.ok, true)
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].opts.fileType, 4)
    assert.equal(sends[0].chat.id, 'B')

    const denied = await sendTool.execute({ path: secretFile }, { agent: { session: { id: 's-b' } } })
    assert.equal(denied.ok, false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('qq_send_file supports session.allowedSendDirs with full symlink/hardlink guards', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'dsh-qq-ws-primary-'))
  const extra = mkdtempSync(join(tmpdir(), 'dsh-qq-ws-extra-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-qq-ws-outside-'))
  try {
    const relFile = join(ws, 'local.txt')
    writeFileSync(relFile, 'local')
    const extraFile = join(extra, 'deliverable.pdf')
    writeFileSync(extraFile, 'pdf-content')
    const secretFile = join(outside, 'secret.txt')
    writeFileSync(secretFile, 'top-secret')

    assert.equal(checkSendable('local.txt', [ws, extra]).ok, true)
    // Relative path resolves strictly against primary cwd (never searches extra allowed dirs)
    const relExtra = checkSendable('deliverable.pdf', [ws, extra])
    assert.equal(relExtra.matchedRoot, ws)
    assert.equal(verifyRealPath(relExtra.full, relExtra.matchedRoot).ok, false)
    assert.equal(checkSendable(extraFile, [ws, extra]).ok, true)
    assert.equal(checkSendable(extraFile, [ws, extra]).matchedRoot, extra)
    assert.equal(checkSendable(secretFile, [ws, extra]).ok, false)

    // Hardlink inside extra allowed dir must still be rejected
    const hardlink = join(extra, 'hard-secret.txt')
    try {
      linkSync(secretFile, hardlink)
      assert.equal(verifyRealPath(hardlink, extra).ok, false)
    } catch {
      /* skip if filesystem disallows hardlinks */
    }

    // Symlink inside extra allowed dir must still be rejected
    const sym = join(extra, 'sym-secret.txt')
    try {
      symlinkSync(secretFile, sym)
      assert.equal(verifyRealPath(sym, extra).ok, false)
    } catch {
      /* skip when OS denies symlink creation */
    }

    const uploads = []
    const hub = createQqHub()
    const cfg = Config({
      instance: { id: 'work-multi', mode: 'assistant' },
      session: { cwd: ws, allowedSendDirs: [extra] },
    })
    hub.registerInstance({
      id: 'work-multi',
      mode: 'assistant',
      cfg,
      sessionMap: { chatForSession: (sid) => (sid === 's-work' ? { kind: 'user', id: 'U1' } : null) },
      qqapi: {
        uploadMedia: async (_c, p, opts) => { uploads.push({ p, opts }); return 'fi-ok' },
        sendMediaMessage: async () => ({ id: 'm-ok' }),
      },
    })

    const sendTool = createSendFileTool(hub)
    const okExtra = await sendTool.execute({ path: extraFile }, { agent: { session: { id: 's-work' } } })
    assert.equal(okExtra.ok, true)
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].opts.fileType, 4)

    const denyOutside = await sendTool.execute({ path: secretFile }, { agent: { session: { id: 's-work' } } })
    assert.equal(denyOutside.ok, false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(extra, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('qq_meme filters by mood/keyword and installs ref-counted singleton hub tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-meme-'))
  try {
    mkdirSync(join(dir, 'happy'), { recursive: true })
    writeFileSync(join(dir, 'happy', 'dance_cat.png'), TINY_PNG)
    writeFileSync(join(dir, 'happy', 'smile_dog.png'), TINY_PNG)

    const lib = new MemeLibrary(dir)
    assert.match(lib.pick('happy', () => 0, 'dog'), /smile_dog\.png$/)
    assert.match(lib.pick('', () => 0, 'cat'), /dance_cat\.png$/)

    const sent = []
    const hub = createQqHub()
    hub.registerInstance({
      id: 'comp',
      mode: 'companion',
      memeLibrary: lib,
      randomFn: () => 0,
      sessionMap: { chatForSession: (sid) => (sid === 's-c' ? { kind: 'group', id: 'G1' } : null) },
      qqapi: {
        uploadMedia: async (_c, p, o) => ({ p, o }),
        sendMediaMessage: async (c, fi) => { sent.push({ c, fi }); return { id: 'ok' } },
      },
    })

    const tool = createMemeTool(hub)
    const res = await tool.execute({ mood: 'happy', keyword: 'dog' }, { agent: { session: { header: { id: 's-c' } } } })
    assert.equal(res.ok, true)
    assert.match(sent[0].fi.p, /smile_dog\.png$/)
    assert.equal(sent[0].fi.o.fileType, 1)

    const reg = new Map()
    const ctx = {
      inject: (_deps, fn) => fn({
        tools: {
          register: (t) => {
            reg.set(t.name, t)
            return () => reg.delete(t.name)
          },
        },
      }),
    }
    const d1 = installHubTools(ctx, hub)
    const d2 = installHubTools(ctx, hub)
    assert.equal(reg.size, 2)
    d1()
    assert.equal(reg.size, 2) // ref-count still 1
    d2()
    assert.equal(reg.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MemeLibrary scans nested <pack>/memes/<mood>/* (skipping hidden dirs) and formatStickerListNotice lists stickers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-memepack-'))
  try {
    // Hidden cache dir MUST be ignored
    mkdirSync(join(dir, '.send-cache'), { recursive: true })
    writeFileSync(join(dir, '.send-cache', 'cached.gif'), TINY_PNG)
    // Nested DSH meme-pack layout
    mkdirSync(join(dir, 'pack-a', 'memes', 'happy'), { recursive: true })
    mkdirSync(join(dir, 'pack-b', 'memes', 'daily'), { recursive: true })
    writeFileSync(join(dir, 'pack-a', 'memes', 'happy', 'cheer.gif'), TINY_PNG)
    writeFileSync(join(dir, 'pack-b', 'memes', 'daily', 'tea_time.png'), TINY_PNG)

    const lib = new MemeLibrary(dir)
    assert.equal(lib.count(), 2)
    assert.match(lib.pick('happy', () => 0), /cheer\.gif$/)
    assert.match(lib.pick('angry', () => 0), /\.(gif|png)$/) // falls back to all packs when mood empty
    assert.match(lib.pick('', () => 0, 'tea'), /tea_time\.png$/)

    const wsDir = mkdtempSync(join(tmpdir(), 'dsh-qq-stklist-'))
    try {
      assert.match(formatStickerListNotice(wsDir), /还是空的/)
      keepSticker(wsDir, '开心', TINY_PNG)
      keepSticker(wsDir, '狗狗', TINY_PNG)
      const notice = formatStickerListNotice(wsDir)
      assert.match(notice, /2 张贴纸/)
      assert.match(notice, /开心/)
      assert.match(notice, /狗狗/)
    } finally {
      rmSync(wsDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
