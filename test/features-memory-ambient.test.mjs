import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config } from '../src/core/config.js'
import { createQqHub } from '../src/hub.js'
import { QqInstance } from '../src/bridge/instance.js'
import { assembleInboundText, formatSenderNotice } from '../src/bridge/prompts.js'
import { cleanOutboundText } from '../src/core/text.js'
import { AmbientBuffer } from '../src/features/ambient.js'
import {
  archiveMemories,
  extractMemoryTag,
  extractPrivateOnlyMemoryTag,
  extractSharedMemoryTag,
  formatMemoryPromptSections,
  listMemoryArchives,
  writeMemory,
  writePrivateOnlyMemory,
  writeSharedMemory,
} from '../src/features/memory.js'

function mkTemp() {
  return mkdtempSync(join(tmpdir(), 'dsh-qq-mem-'))
}

test('AmbientBuffer preserves frozen snapshot for <qq-quote N>', () => {
  const buf = new AmbientBuffer(3)
  buf.push('qq:group:G1', { sender: 'A', text: 'msg1', messageId: 'm1' })
  buf.push('qq:group:G1', { sender: 'B', text: 'msg2', messageId: 'm2' })
  const wrapped = buf.wrapWithAmbient('qq:group:G1', 'current')
  assert.match(wrapped, /\[1\] A：msg1/)
  assert.match(wrapped, /\[2\] B：msg2/)

  // New ambient traffic arrives during generation — lastRender snapshot MUST remain frozen.
  buf.push('qq:group:G1', { sender: 'C', text: 'msg3', messageId: 'm3' })
  buf.push('qq:group:G1', { sender: 'D', text: 'msg4', messageId: 'm4' })
  const list = buf.renderedList('qq:group:G1')
  assert.equal(list.length, 2)
  assert.equal(list[0].messageId, 'm1')
  assert.equal(list[1].messageId, 'm2')
})

test('AmbientBuffer preserves image-only GIF entries and carries over same-author recent images once', () => {
  const buf = new AmbientBuffer(5)
  const now = 1_700_000_000_000
  buf.push('qq:group:G1', {
    sender: 'Owner',
    authorOpenid: 'U1',
    text: '',
    attachments: [{ url: 'https://multimedia.nt.qq.com.cn/sticker.gif', content_type: 'image/gif', filename: 'a.gif' }],
    at: now - 10_000,
  })
  // Other user must NOT receive U1's image
  assert.equal(buf.takeRecentAuthorImages('qq:group:G1', 'U2', { now }).length, 0)
  // Stale image must NOT be carried over
  assert.equal(buf.takeRecentAuthorImages('qq:group:G1', 'U1', { maxAgeMs: 5_000, now }).length, 0)
  // Same author within window receives it ONCE
  const got = buf.takeRecentAuthorImages('qq:group:G1', 'U1', { now })
  assert.equal(got.length, 1)
  assert.equal(got[0].url, 'https://multimedia.nt.qq.com.cn/sticker.gif')
  assert.equal(buf.takeRecentAuthorImages('qq:group:G1', 'U1', { now }).length, 0)
})

test('Memory tags extract cleanly and unclosed <qq-private-memory> strips to EOF', () => {
  assert.equal(extractMemoryTag('hi <qq-memory>记住这个</qq-memory> bye'), '记住这个')
  assert.equal(extractSharedMemoryTag('<qq-shared>共享</qq-shared>'), '共享')
  assert.equal(extractPrivateOnlyMemoryTag('<qq-private-memory>私密</qq-private-memory>'), '私密')

  const cleaned = cleanOutboundText('你好呀<qq-private-memory>秘密内容不能泄露')
  assert.equal(cleaned, '你好呀')
})

test('Private-only memory is physically excluded from group turns even for owner', () => {
  const dir = mkTemp()
  try {
    const cfg = Config({
      instance: { id: 'comp', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      memory: { enabled: true, maxBytes: 4096, privateOnlyMaxBytes: 1024, shared: { enabled: true, maxBytes: 2048 } },
    })

    const rMain = writeMemory(dir, '统一公开记忆', 4096)
    const rPriv = writePrivateOnlyMemory(dir, '只在私聊说的秘密', 1024)
    const rShared = writeSharedMemory(dir, '跨会话共享', 2048)
    assert.equal(rMain.ok, true)
    assert.equal(rPriv.ok, true)
    assert.equal(rShared.ok, true)

    const tooBig = writeMemory(dir, 'x'.repeat(5000), 4096)
    assert.equal(tooBig.ok, false)
    assert.equal(tooBig.reason, 'too-large')

    const privSections = formatMemoryPromptSections({
      cfg,
      chat: { kind: 'user', id: 'U1' },
      isOwner: true,
      wsPath: dir,
      dataCwd: dir,
      pendingReceipts: [rMain, tooBig],
    }).join('\n')
    assert.match(privSections, /统一公开记忆/)
    assert.match(privSections, /只在私聊说的秘密/)
    assert.match(privSections, /跨会话共享/)
    assert.match(privSections, /记忆已保存/)
    assert.match(privSections, /超出上限/)

    // Group turn EVEN FOR OWNER must NOT include private-only memory!
    const grpSections = formatMemoryPromptSections({
      cfg,
      chat: { kind: 'group', id: 'G1' },
      isOwner: true,
      wsPath: dir,
      dataCwd: dir,
    }).join('\n')
    assert.match(grpSections, /统一公开记忆/)
    assert.doesNotMatch(grpSections, /只在私聊说的秘密/)

    const arch = archiveMemories({ dataCwd: dir, wsPath: dir, intervalDays: 7, now: Date.now() })
    assert.equal(arch.ok, true)
    assert.equal(arch.archived.length, 3)
    const archList = listMemoryArchives(dir)
    assert.equal(archList.length, 3)
    const skipped = archiveMemories({ dataCwd: dir, wsPath: dir, intervalDays: 7, now: Date.now() + 1000 })
    assert.equal(skipped.skipped, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assembleInboundText separates ambient background and places senderNotice right before current speaker', () => {
  const buf = new AmbientBuffer(5)
  buf.push('qq:group:G1', { sender: 'GroupOwner', text: '你知道我想问什么', messageId: 'm1' })
  const ambientSection = buf.renderSection('qq:group:G1')
  assert.match(ambientSection, /——以上是群聊背景，下面是本轮当前消息——/)

  // Regression #1: senderNotice + current speaker tag MUST appear AFTER memory and ambient background
  const promptDirected = assembleInboundText({
    visibilityTag: '【群消息】',
    extraSections: ['MEMORY_BLOCK_TEXT'],
    ambientSection,
    senderNotice: formatSenderNotice('UserA', { directed: true }),
    sender: 'UserA',
    body: '张三是谁',
  })
  const idxMem = promptDirected.indexOf('MEMORY_BLOCK_TEXT')
  const idxAmbient = promptDirected.indexOf('[1] GroupOwner：你知道我想问什么')
  const idxSep = promptDirected.indexOf('——以上是群聊背景，下面是本轮当前消息——')
  const idxNotice = promptDirected.indexOf('下面这条是「UserA」发来的')
  const idxBody = promptDirected.indexOf('【当前发言·UserA】：张三是谁')
  assert.ok(idxMem >= 0 && idxAmbient > idxMem && idxSep > idxAmbient && idxNotice > idxSep && idxBody > idxNotice)
  assert.doesNotMatch(promptDirected, /不是对你说的/)

  // Regression #2: undirected random chime-in warns clearly and shows who was @-mentioned
  const promptUndirected = assembleInboundText({
    visibilityTag: '【群消息】',
    ambientSection,
    senderNotice: formatSenderNotice('PeerBot', { directed: false, mentionedOthers: ['GroupOwner'] }),
    sender: 'PeerBot',
    body: '@GroupOwner 听说又有新朋友找你啦',
  })
  assert.match(promptUndirected, /⚠️ 注意：下面这条不是对你说的/)
  assert.match(promptUndirected, /PeerBot @了「GroupOwner」/)
  assert.match(promptUndirected, /【当前发言·PeerBot】：@GroupOwner 听说又有新朋友找你啦/)
})

test('QqInstance preserves @other and sets directed=false on random chime-in, directed=true on @bot', async () => {
  const dir = mkTemp()
  try {
    const cfg = Config({
      instance: { id: 'grp-test', mode: 'companion' },
      session: { cwd: dir, scope: 'shared' },
      access: { allowFrom: ['*'], groupAllowFrom: ['*'], ownerOpenids: ['USER_A'] },
      group: { ambientContextSize: 10, noMentionChance: 1 },
      memory: { enabled: false },
      features: { stickers: { enabled: false }, meme: { enabled: false }, music: { enabled: false } },
      media: { imagesEnabled: false, voiceInbound: false, filesEnabled: false },
      ops: { outbound: { batchWindowMs: 0, batchMaxWaitMs: 0 } },
    })
    const delivered = []
    const inst = new QqInstance({
      ctx: {},
      config: cfg,
      hub: createQqHub(),
      randomFn: () => 0,
    })
    inst.initCore()
    inst.transport = { botUsername: 'MyBot' }
    inst.sessionMap.deliver = async (msg) => { delivered.push(msg) }

    // 1. Seed ambient message from GroupOwner (force no-reply check by temporarily lowering chance)
    inst.cfg.group.noMentionChance = 0
    await inst.handleDispatch({
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'm1',
        group_openid: 'G1',
        content: '你知道我想问什么',
        author: { member_openid: 'OWNER_G', username: 'GroupOwner' },
      },
    })
    assert.equal(delivered.length, 0)

    // 2. PeerBot @s GroupOwner -> triggers random chime-in with directed=false
    inst.cfg.group.noMentionChance = 1
    await inst.handleDispatch({
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'm2',
        group_openid: 'G1',
        content: '<@OWNER_G> 听说又有新朋友找你啦',
        author: { member_openid: 'PEER_B', username: 'PeerBot' },
        mentions: [{ id: 'OWNER_G', is_you: false, bot: false, username: 'GroupOwner' }],
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].text, /⚠️ 注意：下面这条不是对你说的/)
    assert.match(delivered[0].text, /PeerBot @了「GroupOwner」/)
    assert.match(delivered[0].text, /【当前发言·PeerBot】：@GroupOwner 听说又有新朋友找你啦/)

    // 3. UserA @s bot asking 张三是谁 -> directed=true, clean separation from GroupOwner ambient line
    await inst.handleDispatch({
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'm3',
        group_openid: 'G1',
        content: '<@BOT_SELF> 张三是谁',
        author: { member_openid: 'USER_A', username: 'UserA' },
        mentions: [{ id: 'BOT_SELF', is_you: true, bot: true, username: 'MyBot' }],
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(delivered.length, 2)
    assert.doesNotMatch(delivered[1].text, /不是对你说的/)
    assert.match(delivered[1].text, /——以上是群聊背景，下面是本轮当前消息——\n（系统信息，不用回应：下面这条是「UserA」发来的/)
    assert.match(delivered[1].text, /【当前发言·UserA】：张三是谁/)
    assert.ok(inst._learnedBotOpenIds.has('BOT_SELF'))
    await inst.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
