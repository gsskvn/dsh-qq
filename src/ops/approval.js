/**
 * Approval bridge: maps DSH `approval/request` waterfall requests to QQ inline
 * buttons (`✅ 允许一次` / `⭐ 始终允许` / `❌ 拒绝`).
 *
 * - Matches sessions via `sessionMap.chatForSession(sessionId)` so borrowed live
 *   borrowed live web sessions (mirror / assistant) also receive QQ approval prompts.
 * - Verifies clicker identity against the active TurnContext's author (fail-closed).
 * - Times out fail-closed to `'unavailable'`.
 */

import { getService } from '../core/ctx.js'

const PREFIX = 'qq_apv_'
const ACTION_ALLOW = 'allow-once'
const ACTION_ALWAYS = 'always'
const ACTION_REJECT = 'reject'

export function buildApprovalKeyboard(requestId, rows = null) {
  const buttons = rows || [
    { id: `${requestId}:${ACTION_ALLOW}`, label: '✅ 允许一次', action: ACTION_ALLOW },
    { id: `${requestId}:${ACTION_ALWAYS}`, label: '⭐ 始终允许', action: ACTION_ALWAYS },
    { id: `${requestId}:${ACTION_REJECT}`, label: '❌ 拒绝', action: ACTION_REJECT },
  ]
  return {
    content: {
      rows: [
        {
          buttons: buttons.map((b) => ({
            id: b.id,
            render_data: {
              label: b.label,
              visited_label: b.label,
              style: b.action === ACTION_REJECT ? 0 : 1,
            },
            action: {
              type: 1,
              permission: { type: 2 },
              data: b.id,
              unsupport_tips: '请更新 QQ 客户端或使用 /approve /always /revoke 命令',
            },
          })),
        },
      ],
    },
  }
}

export class ApprovalBridge {
  constructor({ ctx, config, logger = null, sessionMap, turnRegistry = null, sendKeyboard, ackInteraction = null, timer = null }) {
    this.ctx = ctx
    this.cfg = config
    this.log = logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    this.sessionMap = sessionMap
    this.turnRegistry = turnRegistry
    this.sendKeyboard = sendKeyboard
    this.ackInteraction = ackInteraction
    this.timer = timer ?? {
      timeout(fn, ms) {
        const h = setTimeout(fn, ms)
        if (typeof h.unref === 'function') h.unref()
        return () => clearTimeout(h)
      },
    }
    this.counter = 0
    this.pending = new Map() // requestId -> { resolve, settled, chat, expectedAuthor, agent, cancelTimer }
  }

  install() {
    if (typeof this.ctx?.on !== 'function') return
    this.ctx.on('approval/request', (req, next) => this.handle(req, next))
  }

  async handle(req, next) {
    if (this.cfg?.ops?.approval?.enabled === false) return next()
    const sessionId = req?.agent?.session?.id
    if (!sessionId) return next()

    const chat = this.sessionMap.chatForSession(sessionId)
    if (!chat) return next()

    // CRITICAL for borrowed live sessions (mirror / assistant):
    // ONLY intercept approvals belonging to a verified, bound QQ turn!
    // Otherwise pass straight back to the DSH Web UI via `next()`.
    const turnId = req?.turn ?? req?.turnId ?? req?.agent?.currentTurn ?? null
    const desc = this.turnRegistry?.resolveForApproval?.(sessionId, turnId) || null
    const expectedAuthor = desc?.turnCtx?.authorOpenid || ''
    if (!desc || !expectedAuthor) {
      return next()
    }
    const targetChat = desc.chat || chat

    const requestId = `${PREFIX}${++this.counter}`
    const timeoutMs = this.cfg?.ops?.approval?.timeoutMs ?? 300_000
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000))
    const reason = req.reason ? `（${req.reason}）` : ''
    const text = `⚠️ 需要你的审批：\n操作：${req.toolName || '未知工具'}${reason}\n\n（${minutes} 分钟内有效，超时自动拒绝）`

    let resolvePromise
    const resultPromise = new Promise((resolve) => {
      resolvePromise = resolve
    })

    // Register pending entry BEFORE awaiting sendKeyboard so fast button taps never race.
    const cancelTimer = this.timer.timeout(() => {
      this._settle(requestId, 'unavailable')
    }, timeoutMs)

    this.pending.set(requestId, {
      resolve: resolvePromise,
      settled: false,
      chat: targetChat,
      expectedAuthor,
      agent: req.agent,
      cancelTimer,
    })

    try {
      const sent = await this.sendKeyboard(targetChat, text, buildApprovalKeyboard(requestId))
      if (!sent) {
        this.log.error('approval sendKeyboard returned falsy/null (fail-closed immediately)')
        this._settle(requestId, 'unavailable')
      }
    } catch (err) {
      this.log.error('approval sendKeyboard failed (fail-closed):', err?.message)
      this._settle(requestId, 'unavailable')
    }

    return resultPromise
  }

  _settle(requestId, outcome) {
    const entry = this.pending.get(requestId)
    if (!entry || entry.settled) return false
    entry.settled = true
    entry.cancelTimer?.()
    this.pending.delete(requestId)
    entry.resolve(outcome)
    return true
  }

  async handleInteraction(interaction) {
    const dataId = String(interaction?.dataId || '')
    if (!dataId.startsWith(PREFIX)) return false
    const sep = dataId.indexOf(':')
    if (sep < 0) return false
    const requestId = dataId.slice(0, sep)
    const action = dataId.slice(sep + 1)

    const entry = this.pending.get(requestId)
    if (!entry || entry.settled) {
      await this.ackInteraction?.(interaction.id, 1)
      return true
    }

    // Strict identity check: reject if clicker cannot be verified or mismatches turn author.
    const clicker = String(interaction?.userOpenid || '').trim()
    if (!entry.expectedAuthor || !clicker || clicker !== entry.expectedAuthor) {
      this.log.warn(`approval interaction rejected: clicker=${clicker || '?'} expected=${entry.expectedAuthor || '?'}`)
      await this.ackInteraction?.(interaction.id, 2)
      return true
    }

    await this.ackInteraction?.(interaction.id, 0)
    await this._applyAction(requestId, entry, action)
    return true
  }

  async _applyAction(requestId, entry, action) {
    if (action === ACTION_ALLOW) {
      this._settle(requestId, 'allowed-once')
      return 'allowed-once'
    }
    if (action === ACTION_ALWAYS) {
      try {
        const svc = getService(this.ctx, 'approval')
        svc?.setPolicy?.(entry.agent, 'never')
      } catch (err) {
        this.log.warn('approval setPolicy(never) failed:', err?.message)
      }
      this._settle(requestId, 'allowed-once')
      return 'allowed-once'
    }
    this._settle(requestId, 'rejected')
    return 'rejected'
  }

  /**
   * Resolve the latest pending approval for a chatKey via slash command.
   */
  async resolveLatest(chatKey, action, actorOpenid) {
    for (const [requestId, entry] of [...this.pending.entries()].reverse()) {
      if (entry.chat?.chatKey !== chatKey || entry.settled) continue
      if (entry.expectedAuthor && actorOpenid !== entry.expectedAuthor) {
        return { ok: false, message: '只有发起本次操作的本人可以审批。' }
      }
      const outcome = await this._applyAction(requestId, entry, action)
      return { ok: true, outcome }
    }
    return { ok: false, message: '当前没有待处理的审批请求。' }
  }

  enableAlways(chat) {
    const agent = this.sessionMap.agentForChat(chat)
    if (!agent) return { ok: false, message: '当前没有活跃会话。' }
    try {
      const svc = getService(this.ctx, 'approval')
      svc?.setPolicy?.(agent, 'never')
      return { ok: true, message: '已开启「始终允许」，后续操作将不再重复询问（可用 /revoke 撤销）。' }
    } catch (err) {
      return { ok: false, message: `开启失败：${err?.message || err}` }
    }
  }

  revokeAlways(chat) {
    const agent = this.sessionMap.agentForChat(chat)
    if (!agent) return { ok: false, message: '当前没有活跃会话。' }
    try {
      const svc = getService(this.ctx, 'approval')
      svc?.setPolicy?.(agent, 'ask')
      return { ok: true, message: '已撤销「始终允许」，后续操作将重新询问。' }
    } catch (err) {
      return { ok: false, message: `撤销失败：${err?.message || err}` }
    }
  }

  dispose() {
    for (const requestId of [...this.pending.keys()]) {
      this._settle(requestId, 'cancelled')
    }
  }
}
