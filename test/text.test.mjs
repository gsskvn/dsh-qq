import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanOutboundText,
  splitByParagraph,
  rechunkForPassiveBudget,
  chunkText,
  toPlainQQ,
} from '../src/core/text.js'

test('strips paired, unclosed sensitive tags, self-talk, notice parens, versions, and trigger word', () => {
  const leaked = [
    '<think>internal chain</think>',
    'No, don\'t say that',
    'Just the one line. Final: 你好呀',
    '（系统信息，不用回应：现在是 晚上 20:00）',
    '【群消息·所有人可见】',
    '<qq-memory>secret notes',
  ].join('\n')
  assert.equal(cleanOutboundText(leaked), '你好呀')

  const withTrigger = '口令TestWord在这里 <qq-unknown>oops</qq-unknown> r12c34 [表情: 微笑] 哈喽'
  assert.equal(cleanOutboundText(withTrigger, { triggerWord: 'TestWord' }), '口令在这里 哈喽')
})

test('splitByParagraph splits only on blank lines, keeps code fences intact, merges short tail', () => {
  const single = '第一行\n第二行'
  assert.deepEqual(splitByParagraph(single, 4, 3), ['第一行\n第二行'])

  const two = '聊啥\n\n大晚上十一点了你不睡'
  assert.deepEqual(splitByParagraph(two, 4, 3), ['聊啥', '大晚上十一点了你不睡'])

  const shortTail = '这句话挺长的可以发出去\n\n嗯'
  assert.deepEqual(splitByParagraph(shortTail, 4, 3), ['这句话挺长的可以发出去\n\n嗯'])

  const fenced = '前面一句\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\n后面一句'
  assert.deepEqual(splitByParagraph(fenced, 4, 3), ['前面一句', '```js\nconst a = 1\n\nconst b = 2\n```', '后面一句'])
})

test('rechunkForPassiveBudget re-chunks when fitting total budget, never hard-merges when exceeding', () => {
  const p = '甲乙丙丁'.repeat(20) // 240 UTF-8 bytes
  const fits = rechunkForPassiveBudget(p, ['a', 'b', 'c', 'd', 'e', 'f'], {
    replyPassiveLimit: 4,
    textChunkLimit: 100,
  })
  assert.equal(fits.rechunked, true)
  assert.equal(fits.exceededBudget, false)
  assert.ok(fits.chunks.length <= 4)

  const tooBig = '中'.repeat(500) // 1500 bytes > 4 * 100
  const over = rechunkForPassiveBudget(tooBig, chunkText(tooBig, 100), {
    replyPassiveLimit: 4,
    textChunkLimit: 100,
  })
  assert.equal(over.rechunked, false)
  assert.equal(over.exceededBudget, true)
})

test('toPlainQQ strips markdown decorations cleanly', () => {
  assert.equal(toPlainQQ('## 标题\n**加粗** 与 `代码`'), '标题\n加粗 与 代码')
})
