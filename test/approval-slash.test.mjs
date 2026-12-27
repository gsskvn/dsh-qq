import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/core/config.js'
import { Acl } from '../src/core/acl.js'
import { createQqHub } from '../src/hub.js'
import { TurnContext, TurnRegistry } from '../src/bridge/turn-context.js'
import { ApprovalBridge } from '../src/ops/approval.js'
import { SlashHandler, canRestartNow } from '../src/ops/slash.js'

import { routeEvent } from '../src/core/router.js'

test('ApprovalBridge passes web approvals to next(), rejects non-author clicks, and fails closed when send returns null', async () => {
  const registry = new TurnRegistry()
  // No bound QQ turn yet -> web approval MUST call next() instead of hanging!
  const unattributed = new ApprovalBridge({
    ctx: {},
    config: normalizeConfig({ instance: { id: 'ask' } }),
    sessionMap: { chatForSession: () => ({ kind: 'user', id: 'owner-1', chatKey: 'qq:user:owner-1' }) },
    turnRegistry: registry,
    sendKeyboard: async () => { throw new Error('MUST NOT SEND WEB APPROVAL TO QQ') },
  })
  const webOutcome = await unattributed.handle({ agent: { session: { id: 'session-borrowed' } }, toolName: 'run_shell', turn: 99 }, async () => 'web-handled')
  assert.equal(webOutcome, 'web-handled')

  // Bind a real QQ turn.
  registry.enqueuePending('session-borrowed', {
    chatKey: 'qq:user:owner-1',
    chat: { kind: 'user', id: 'owner-1', chatKey: 'qq:user:owner-1' },
    turnCtx: new TurnContext({
      instanceId: 'ask',
      mode: 'assistant',
      chatKey: 'qq:user:owner-1',
      chat: { kind: 'user', id: 'owner-1' },
      authorOpenid: 'owner-1',
      isOwner: true,
    }),
  })
  registry.bindTurnStart('session-borrowed', 7)

  // Falsy sendKeyboard result settles 'unavailable' immediately (never hangs 5 min).
  const failBridge = new ApprovalBridge({
    ctx: {},
    config: normalizeConfig({ instance: { id: 'ask' } }),
    sessionMap: { chatForSession: () => ({ kind: 'user', id: 'owner-1', chatKey: 'qq:user:owner-1' }) },
    turnRegistry: registry,
    sendKeyboard: async () => null,
  })
  assert.equal(await failBridge.handle({ agent: { session: { id: 'session-borrowed' } }, toolName: 'run_shell', turn: 7 }, async () => 'x'), 'unavailable')

  let sentKb = null
  const acks = []
  const policies = []
  const bridge = new ApprovalBridge({
    ctx: { approval: { setPolicy: (_a, p) => policies.push(p) } },
    config: normalizeConfig({ instance: { id: 'ask' } }),
    sessionMap: {
      chatForSession: (sid) => (sid === 'session-borrowed' ? { kind: 'user', id: 'owner-1', chatKey: 'qq:user:owner-1' } : null),
      agentForChat: () => ({ session: { id: 'session-borrowed' } }),
    },
    turnRegistry: registry,
    sendKeyboard: async (_chat, _text, kb) => { sentKb = kb; return { id: 'kb-1' } },
    ackInteraction: async (id, code) => acks.push({ id, code }),
  })

  const promise = bridge.handle({ agent: { session: { id: 'session-borrowed' } }, toolName: 'run_shell', turn: 7 }, async () => 'fallback')
  const allowBtnId = sentKb.content.rows[0].buttons[0].id
  const alwaysBtnId = sentKb.content.rows[0].buttons[1].id

  // Verify live QQ button_id payload priority via router.
  const routedClick = routeEvent({
    t: 'INTERACTION_CREATE',
    d: { id: 'i1', data: { resolved: { button_id: allowBtnId, user_id: 'attacker' } } },
  })
  assert.equal(routedClick?.interaction?.dataId, allowBtnId)
  await bridge.handleInteraction(routedClick.interaction)
  assert.equal(acks[0].code, 2)

  // Real author clicks "always" -> sets policy 'never' and resolves 'allowed-once'.
  await bridge.handleInteraction({ id: 'i2', dataId: alwaysBtnId, userOpenid: 'owner-1' })
  const outcome = await promise
  assert.equal(outcome, 'allowed-once')
  assert.deepEqual(policies, ['never'])
})

test('SlashHandler guards /重启 with owner check, enabled flag, provider, and rate limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qq-rst-'))
  try {
    const replies = []
    let restartCalls = 0
    const hub = createQqHub()
    const cfg = normalizeConfig({
      instance: { id: 'dev-bot', mode: 'mirror' },
      session: { cwd: dir, adoptLiveSession: true },
      access: { allowFrom: ['owner-1'], ownerOpenids: ['owner-1'] },
      ops: { restart: { enabled: true, maxPerHour: 3, minGapMs: 180_000 } },
    })
    const acl = new Acl({ allowFrom: ['owner-1'], ownerOpenids: ['owner-1'] })
    const slash = new SlashHandler({
      config: cfg,
      acl,
      sessionMap: { adoptLive: true, info: () => ({ sessionId: 's', generation: 0, live: true, adoptLive: true }) },
      approval: { resolveLatest: async () => ({ ok: false, message: 'none' }), revokeAlways: () => ({ ok: true, message: 'ok' }) },
      hub,
      getStatus: () => ({ state: 'online', queueDepth: 0, reconnectAttempt: 0 }),
      reply: async (_chat, text) => replies.push(text),
    })

    // Non-owner blocked.
    await slash.handle({ text: '/重启', chat: { kind: 'user', id: 'u2' }, chatKey: 'qq:user:u2', authorOpenid: 'u2' })
    assert.match(replies.at(-1), /只有管理员/)

    // No provider registered -> clear error.
    await slash.handle({ text: '/重启', chat: { kind: 'user', id: 'owner-1' }, chatKey: 'qq:user:owner-1', authorOpenid: 'owner-1' })
    assert.match(replies.at(-1), /未注册/)

    // Register provider -> first call succeeds, second hits minGapMs rate limit.
    hub.registerRestartProvider({
      id: 'win',
      restart: async ({ backendPid }) => {
        restartCalls += 1
        assert.equal(backendPid, process.pid)
        return { ok: true }
      },
    })
    await slash.handle({ text: '/重启', chat: { kind: 'user', id: 'owner-1' }, chatKey: 'qq:user:owner-1', authorOpenid: 'owner-1' })
    assert.equal(restartCalls, 1)
    await slash.handle({ text: '/重启', chat: { kind: 'user', id: 'owner-1' }, chatKey: 'qq:user:owner-1', authorOpenid: 'owner-1' })
    assert.equal(restartCalls, 1)
    assert.match(replies.at(-1), /频繁/)

    // /new blocked on borrowed live session.
    await slash.handle({ text: '/new', chat: { kind: 'user', id: 'owner-1' }, chatKey: 'qq:user:owner-1', authorOpenid: 'owner-1' })
    assert.match(replies.at(-1), /保护禁止/)

    assert.equal(canRestartNow([Date.now() - 1000, Date.now() - 2000, Date.now() - 3000], { maxPerHour: 3 }).ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
