import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanContent,
  clearBotSentHistory,
  extractLearnedBotIds,
  isBotSentText,
  isMentioningBot,
  noteBotSent,
  routeEvent,
  extractQuoted,
} from '../src/core/router.js'
import { Acl } from '../src/core/acl.js'

test('5-layer @bot detection rejects mentions of other users when identity is known', () => {
  const who = { botOpenIds: ['BOTID1'], botUsername: 'MyBot' }
  assert.equal(isMentioningBot({ content: '<@OTHER> hi', mentions: [{ id: 'OTHER' }] }, who), false)
  assert.equal(isMentioningBot({ content: 'hi', mentions: [{ is_you: true }] }, who), true)
  assert.equal(isMentioningBot({ content: 'hi', mentions: [{ username: 'MyBot', bot: true }] }, who), true)
  assert.equal(isMentioningBot({ content: 'hi', mentions: [{ member_openid: 'BOTID1' }] }, who), true)
  assert.equal(isMentioningBot({ content: '<@BOTID1> hi', mentions: [] }, who), true)
  // Zero identity configured falls back to coarse mention check.
  assert.equal(isMentioningBot({ content: '<@ANY> hi', mentions: [] }, {}), true)
})

test('router preserves voice-only, file-only, and quote-only messages', () => {
  const voiceOnly = routeEvent({
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'm1', content: '', author: { user_openid: 'u1' }, attachments: [{ content_type: 'voice', asr_refer_text: '你好' }] },
  })
  assert.ok(voiceOnly?.message)

  const fileOnly = routeEvent({
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'm2', content: '', author: { user_openid: 'u1' }, attachments: [{ filename: 'doc.pdf', url: 'https://example.com/doc.pdf' }] },
  })
  assert.ok(fileOnly?.message)

  const groupAt = routeEvent({
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'm3', content: '', group_openid: 'g1', author: { member_openid: 'u2' } },
  }, { botOpenIds: ['BOTID1'] })
  assert.equal(groupAt?.message?.isGroupAt, true)
  assert.equal(groupAt?.message?.onlyMention, true)
})

test('ACL is fail-closed and enforces sliding-window rate limit', () => {
  const denies = []
  let now = 1_000
  const emptyAcl = new Acl({ onDeny: (d) => denies.push(d) })
  assert.equal(emptyAcl.check({ kind: 'user', id: 'u1' }, 'u1').allowed, false)
  assert.equal(emptyAcl.check({ kind: 'group', id: 'g1' }, 'u1').allowed, false)
  assert.equal(denies.length, 2)

  const acl = new Acl({ allowFrom: ['u1'], maxPerMin: 2, nowFn: () => now })
  assert.equal(acl.check({ kind: 'user', id: 'u1' }, 'u1', 'qq:user:u1').allowed, true)
  assert.equal(acl.check({ kind: 'user', id: 'u1' }, 'u1', 'qq:user:u1').allowed, true)
  assert.equal(acl.check({ kind: 'user', id: 'u1' }, 'u1', 'qq:user:u1').allowed, false)
  now += 61_000
  assert.equal(acl.check({ kind: 'user', id: 'u1' }, 'u1', 'qq:user:u1').allowed, true)
})

test('extractQuoted reads direct msg_elements[] text and image-only GIF quotes', () => {
  const q1 = extractQuoted({
    msg_elements: [{
      id: 'q-1',
      content: '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">',
      attachments: [{ url: 'https://multimedia.nt.qq.com.cn/a.gif', content_type: 'image/gif' }],
    }],
  }, 'qq:group:G1')
  assert.equal(q1.hasImage, true)
  assert.equal(q1.messageId, 'q-1')
  assert.equal(q1.text, '[表情]')

  const q2 = extractQuoted({
    msg_elements: [{
      attachments: [{ url: 'https://multimedia.nt.qq.com.cn/b.gif', content_type: 'image/gif' }],
    }],
  }, 'qq:group:G1')
  assert.equal(q2.hasImage, true)
  assert.equal(q2.text, '[图片]')
})

test('cleanContent and routeEvent preserve @other mentions while stripping only @bot', () => {
  // 1-arg backwards compatibility
  assert.equal(cleanContent('<@ANY> hi'), 'hi')

  const who = { botOpenIds: [], botUsername: 'MyBot' }
  const evOther = routeEvent({
    t: 'GROUP_MESSAGE_CREATE',
    d: {
      id: 'm10',
      group_openid: 'G1',
      content: '<@OTHERID1> 听说又有新朋友找你啦',
      author: { member_openid: 'BOT_PEER', username: 'PeerBot' },
      mentions: [{ id: 'OTHERID1', is_you: false, bot: false, username: 'GroupOwner' }],
    },
  }, who)
  assert.equal(evOther.ambient.isGroupAt, false)
  assert.equal(evOther.ambient.text, '@GroupOwner 听说又有新朋友找你啦')
  assert.deepEqual(evOther.ambient.mentionedOthers, ['GroupOwner'])

  const evBot = routeEvent({
    t: 'GROUP_MESSAGE_CREATE',
    d: {
      id: 'm11',
      group_openid: 'G1',
      content: '<@BOTID1> 张三是谁',
      author: { member_openid: 'USER_A', username: 'UserA' },
      mentions: [{ id: 'BOTID1', is_you: true, bot: true, username: 'MyBot' }],
    },
  }, who)
  assert.equal(evBot.ambient.isGroupAt, true)
  assert.equal(evBot.ambient.text, '张三是谁')
  assert.deepEqual(evBot.ambient.mentionedOthers, [])
  assert.deepEqual(extractLearnedBotIds(evBot.ambient.raw, who), ['BOTID1'])

  // Learned bot ID strips @bot even when subsequent payload omits is_you / username
  const learnedWho = { botOpenIds: ['BOTID1'], botUsername: 'MyBot' }
  const evBot2 = routeEvent({
    t: 'GROUP_MESSAGE_CREATE',
    d: {
      id: 'm12',
      group_openid: 'G1',
      content: '<@BOTID1> 在吗',
      author: { member_openid: 'USER_A', username: 'UserA' },
      mentions: [{ id: 'BOTID1' }],
    },
  }, learnedWho)
  assert.equal(evBot2.ambient.isGroupAt, true)
  assert.equal(evBot2.ambient.text, '在吗')
})

test('noteBotSent/isBotSentText normalize punctuation, guard short strings, and fallback to kind bucket', () => {
  clearBotSentHistory()
  noteBotSent('qq:group:G1', '第一段话，说得挺清楚！\n\n第二段才是重点呢。')
  assert.equal(isBotSentText('qq:group:G1', '第一段话说得挺清楚'), true)
  assert.equal(isBotSentText('qq:group:G1', '第二段才是重点呢'), true)
  assert.equal(isBotSentText('qq:group:G1', '嗯'), false) // < 4 chars rejected
  assert.equal(isBotSentText('qq:group:G2', '第一段话说得挺清楚'), false)

  // Kind-level pre-warm fallback across restarts
  noteBotSent('__kind__:group', '重启前刚说过的长句子')
  assert.equal(isBotSentText('qq:group:ANY', '重启前刚说过的长句子'), true)
  assert.equal(isBotSentText('qq:user:ANY', '重启前刚说过的长句子'), false)

  // extractQuoted marks fromBot=true via content match OR el.author match
  const qContent = extractQuoted({
    msg_elements: [{ content: '第二段才是重点呢' }],
  }, 'qq:group:G1')
  assert.equal(qContent.fromBot, true)

  const qAuthor = extractQuoted({
    msg_elements: [{ content: '你好啊世界', author: { id: 'BOT_99', username: 'MyBot' } }],
  }, 'qq:group:G9', 0, { botOpenIds: ['BOT_99'], botUsername: 'MyBot' })
  assert.equal(qAuthor.fromBot, true)
  clearBotSentHistory()
})
