import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QqInstance } from '../src/bridge/instance.js'
import { cleanOutboundText, stripKaomoji } from '../src/core/text.js'
import { decideExpressionTurn, formatChatScopeNotice, formatOnlyMentionNotice, formatSenderNotice, looksLikeStickerRequest } from '../src/bridge/prompts.js'
import { COMPANION_SHARED_MEMORY_HEADER, ensureSharedHeader, formatMemoryPromptSections, SHARED_MEMORY_HEADER, writeMemory } from '../src/features/memory.js'
import { formatStickerListNotice } from '../src/features/stickers.js'
import { installStatusRoute, SWITCHES_ROUTE_PATH } from '../src/ops/status-route.js'

function mkTemp() {
  return mkdtempSync(join(tmpdir(), 'dsh-qq-expr-'))
}

test('Config sets kaomoji and sticker chance defaults by mode and clamps ratios', () => {
  const comp = Config({ instance: { id: 'c1', mode: 'companion' } })
  assert.equal(comp.features.kaomoji.enabled, true)
  assert.equal(comp.features.kaomoji.chance, 0.2)
  assert.equal(comp.features.stickers.chance, 0.15)

  const mir = Config({ instance: { id: 'm1', mode: 'mirror' } })
  assert.equal(mir.features.kaomoji.enabled, false)

  const work = Config({ instance: { id: 'a1', mode: 'assistant' } })
  assert.equal(work.features.kaomoji.enabled, false)

  const clamped = Config({
    instance: { id: 'c2', mode: 'companion' },
    features: { kaomoji: { enabled: true, chance: 2.5 }, stickers: { chance: -0.4 } },
  })
  assert.equal(clamped.features.kaomoji.chance, 1)
  assert.equal(clamped.features.stickers.chance, 0)
})

test('updateFeatureSwitches applies boolean + numeric overrides atomically in two phases and persists', () => {
  const dir = mkTemp()
  try {
    const cfg1 = Config({
      instance: { id: 'bot', mode: 'assistant' },
      session: { cwd: dir },
      features: { kaomoji: { enabled: false, chance: 0.2 }, stickers: { enabled: false, chance: 0.15 } },
    })
    const inst1 = new QqInstance({ ctx: null, config: cfg1, hub: createQqHub() })
    inst1.initCore()

    // Locked while kaomojiEnabled=false
    const snap0 = inst1.getFeatureSwitches()
    assert.equal(snap0.switches.find((s) => s.key === 'kaomojiChance')?.locked, true)
    assert.equal(snap0.switches.find((s) => s.key === 'stickerChance')?.locked, true)
    inst1.updateFeatureSwitches({ kaomojiChance: 0.55 })
    assert.equal(inst1.cfg.features.kaomoji.chance, 0.2)

    // Turning kaomojiEnabled=true and adjusting kaomojiChance=0.45 in the SAME patch succeeds
    inst1.updateFeatureSwitches({ kaomojiEnabled: true, kaomojiChance: 0.45 })
    assert.equal(inst1.cfg.features.kaomoji.enabled, true)
    assert.equal(inst1.cfg.features.kaomoji.chance, 0.45)
    inst1.stop()

    // Persisted across restart
    const cfg2 = Config({
      instance: { id: 'bot', mode: 'assistant' },
      session: { cwd: dir },
      features: { kaomoji: { enabled: false, chance: 0.2 }, stickers: { enabled: false, chance: 0.15 } },
    })
    const inst2 = new QqInstance({ ctx: null, config: cfg2, hub: createQqHub() })
    inst2.initCore()
    assert.equal(inst2.cfg.features.kaomoji.enabled, true)
    assert.equal(inst2.cfg.features.kaomoji.chance, 0.45)

    // Reset restores defaults
    inst2.resetFeatureSwitches()
    assert.equal(inst2.cfg.features.kaomoji.enabled, false)
    assert.equal(inst2.cfg.features.kaomoji.chance, 0.2)
    inst2.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('POST /switches accepts valid numeric probabilities and ignores invalid/non-numeric values', async () => {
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
    const inst = new QqInstance({
      ctx: null,
      hub,
      config: Config({
        instance: { id: 'comp', mode: 'companion' },
        session: { cwd: dir },
        features: { stickers: { enabled: true, chance: 0.15 }, kaomoji: { enabled: true, chance: 0.2 } },
      }),
    })
    inst.initCore()
    const dispose = installStatusRoute(ctx, hub)

    const callPost = async (body) => {
      let code = 0
      let resp = ''
      await routes.get(`POST ${SWITCHES_ROUTE_PATH}`)(
        { method: 'POST', url: SWITCHES_ROUTE_PATH, headers: { 'content-type': 'application/json' }, body },
        { writeHead: (c) => { code = c }, end: (b) => { resp = b } },
      )
      return { code, json: JSON.parse(resp) }
    }

    const ok = await callPost({ instanceId: 'comp', switches: { kaomojiChance: 0.35, stickerChance: 0.25 } })
    assert.equal(ok.code, 200)
    assert.equal(inst.cfg.features.kaomoji.chance, 0.35)
    assert.equal(inst.cfg.features.stickers.chance, 0.25)

    // Invalid string ignored; out-of-range clamped to 1
    await callPost({ instanceId: 'comp', switches: { kaomojiChance: 'bad', stickerChance: 9 } })
    assert.equal(inst.cfg.features.kaomoji.chance, 0.35)
    assert.equal(inst.cfg.features.stickers.chance, 1)

    dispose()
    inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decideExpressionTurn schedules mutually exclusive sticker/kaomoji/plain buckets', () => {
  const cfg = Config({
    instance: { id: 'c', mode: 'companion' },
    features: { stickers: { enabled: true, chance: 0.2 }, kaomoji: { enabled: true, chance: 0.3 } },
  })
  assert.equal(decideExpressionTurn({ cfg, randomFn: () => 0.05 }).mode, 'sticker')
  assert.equal(decideExpressionTurn({ cfg, randomFn: () => 0.35 }).mode, 'kaomoji')
  assert.equal(decideExpressionTurn({ cfg, randomFn: () => 0.8 }).mode, 'plain')

  // Explicit sticker request overrides 0% roll
  const zeroCfg = Config({
    instance: { id: 'c', mode: 'companion' },
    features: { stickers: { enabled: true, chance: 0 }, kaomoji: { enabled: false, chance: 0.2 } },
  })
  assert.equal(looksLikeStickerRequest('发个表情包看看'), true)
  const forced = decideExpressionTurn({ cfg: zeroCfg, userText: '发个表情包看看', randomFn: () => 0.99 })
  assert.equal(forced.mode, 'sticker')
  assert.match(forced.notice, /严禁使用颜文字/)

  // Sum > 1 normalizes mutually exclusive 2-way choice
  const highCfg = Config({
    instance: { id: 'c', mode: 'companion' },
    features: { stickers: { enabled: true, chance: 0.8 }, kaomoji: { enabled: true, chance: 0.8 } },
  })
  assert.equal(decideExpressionTurn({ cfg: highCfg, randomFn: () => 0.4 }).mode, 'sticker')
  assert.equal(decideExpressionTurn({ cfg: highCfg, randomFn: () => 0.6 }).mode, 'kaomoji')

  // Work bots (mirror/assistant with both disabled) get zero prompt noise
  const mirCfg = Config({ instance: { id: 'mir', mode: 'mirror' } })
  assert.equal(decideExpressionTurn({ cfg: mirCfg, randomFn: () => 0.0 }).notice, '')
})

test('stripKaomoji removes kaomoji while preserving normal Chinese parentheses, code, and math', () => {
  assert.equal(stripKaomoji('好的呢 (´▽｀)'), '好的呢')
  assert.equal(stripKaomoji('收到啦 (๑•̀ㅂ•́)و✧！'), '收到啦！')
  assert.equal(stripKaomoji('稍微有点累 (・ω・)'), '稍微有点累')
  assert.equal(stripKaomoji('哎呀 (；´∀｀)'), '哎呀')
  assert.equal(stripKaomoji('休息一下 _(:з」∠)_'), '休息一下')
  assert.equal(stripKaomoji('嗯嗯 (￣^￣)'), '嗯嗯')
  assert.equal(stripKaomoji('今天天气不错（记得带伞）'), '今天天气不错（记得带伞）')
  assert.equal(stripKaomoji('调用 foo(bar) 计算 (a + b) * c'), '调用 foo(bar) 计算 (a + b) * c')
  assert.equal(cleanOutboundText('知道啦 (｡•́︿•̀｡)', { stripKaomoji: true }), '知道啦')
})

test('stickerChance=0 blocks passive <qq-sticker> sends while explicit requests still send', async () => {
  const dir = mkTemp()
  try {
    const stkDir = join(dir, 'stickers')
    writeFileSync(join(dir, 'dummy.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const cfg = Config({
      instance: { id: 'sbot', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      features: { stickers: { enabled: true, chance: 0 }, kaomoji: { enabled: false } },
    })
    const inst = new QqInstance({ ctx: null, config: cfg, hub: createQqHub() })
    inst.initCore()
    const { mkdirSync } = await import('node:fs')
    mkdirSync(stkDir, { recursive: true })
    writeFileSync(join(stkDir, 'smile.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(stkDir, 'index.json'), JSON.stringify({ items: [{ name: '开心', file: 'smile.png' }] }))

    let sentCount = 0
    inst.qqapi = {
      uploadMedia: async () => ({ file_info: 'fi' }),
      sendMediaMessage: async () => { sentCount += 1; return { id: 'm1' } },
    }

    await inst._handleQqRawSideEffects({
      chat: { kind: 'user', id: 'U1', chatKey: 'qq:user:U1' },
      rawText: '嗨<qq-sticker>开心</qq-sticker>',
      turnCtx: { chatKey: 'qq:user:U1', isOwner: true, authorOpenid: 'U1', userText: '普通聊天', images: [], originals: [], testMode: false },
      desc: {},
    })
    assert.equal(sentCount, 0)

    await inst._handleQqRawSideEffects({
      chat: { kind: 'user', id: 'U1', chatKey: 'qq:user:U1' },
      rawText: '<qq-sticker>开心</qq-sticker>',
      turnCtx: { chatKey: 'qq:user:U1', isOwner: true, authorOpenid: 'U1', userText: '发个表情包', images: [], originals: [], testMode: false },
      desc: {},
    })
    assert.equal(sentCount, 1)
    inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mode-aware prompt and memory header tones separate companion warmth from work precision', () => {
  const dir = mkTemp()
  try {
    // Shared memory header differs by mode and stays gender-neutral + idempotent
    const workHdr = ensureSharedHeader('条目 A', { mode: 'assistant' })
    const compHdr = ensureSharedHeader('条目 A', { mode: 'companion' })
    assert.ok(workHdr.startsWith(SHARED_MEMORY_HEADER))
    assert.ok(compHdr.startsWith(COMPANION_SHARED_MEMORY_HEADER))
    assert.equal(ensureSharedHeader(workHdr, { mode: 'companion' }), workHdr)
    assert.equal(ensureSharedHeader('# 自定义标题（只有你能看）\n内容', { mode: 'assistant' }), '# 自定义标题（只有你能看）\n内容')
    assert.doesNotMatch(workHdr + compHdr, new RegExp(['关于' + '他', '\u5979', '\u4ed6的'].join('|')))

    // Chat scope, sender, only-mention, and sticker notices differ by mode
    assert.match(formatChatScopeNotice({ kind: 'group' }, { mode: 'assistant' }), /专业/)
    assert.match(formatChatScopeNotice({ kind: 'user' }, { mode: 'companion' }), /放松自然/)
    assert.match(formatSenderNotice('Alice', { mode: 'assistant' }), /发言人为「Alice」/)
    assert.match(formatSenderNotice('Alice', { mode: 'companion' }), /下面这条是「Alice」发来的/)
    assert.match(formatOnlyMentionNotice({ mode: 'assistant' }), /询问需要协助的事项/)
    assert.match(formatOnlyMentionNotice({ mode: 'companion' }), /自然地回应一声/)
    assert.match(formatStickerListNotice(dir, { mode: 'assistant' }), /图库为空/)
    assert.match(formatStickerListNotice(dir, { mode: 'companion' }), /还是空的/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stale-memory nudge fires only for companion owner and sayLogFile sanitizes path traversal', async () => {
  const { utimesSync } = await import('node:fs')
  const dir = mkTemp()
  try {
    writeMemory(dir, 'base memory', 4096)
    const oldSec = (Date.now() - 5 * 24 * 60 * 60 * 1000) / 1000
    utimesSync(join(dir, 'AGENTS.md'), oldSec, oldSec)

    const compCfg = Config({
      instance: { id: 'c-nudge', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      memory: { enabled: true, injectMainInPrompt: false },
    })
    const workCfg = Config({
      instance: { id: 'w-nudge', mode: 'assistant' },
      session: { cwd: dir, scope: 'shared' },
      memory: { enabled: true, injectMainInPrompt: false },
    })
    const compText = formatMemoryPromptSections({ cfg: compCfg, chat: { kind: 'user', id: 'U1' }, isOwner: true, wsPath: dir, dataCwd: dir }).join('\n')
    const workText = formatMemoryPromptSections({ cfg: workCfg, chat: { kind: 'user', id: 'U1' }, isOwner: true, wsPath: dir, dataCwd: dir }).join('\n')
    assert.match(compText, /未更新记忆/)
    assert.doesNotMatch(workText, /未更新记忆/)

    const defaultLogCfg = Config({ instance: { id: 'l1', mode: 'assistant' } })
    assert.equal(defaultLogCfg.ops.logs.sayLogFile, '_回复记录.jsonl')
    const safeLogCfg = Config({ instance: { id: 'l2', mode: 'assistant' }, ops: { logs: { sayLogFile: '../../evil/custom.jsonl' } } })
    assert.equal(safeLogCfg.ops.logs.sayLogFile, 'custom.jsonl')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
