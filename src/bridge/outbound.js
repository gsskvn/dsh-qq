/**
 * Outbound pipeline (turn-ID-isolated):
 * - Matches sessions via `sessionMap.chatForSession(sessionId)` so BOTH owned
 *   safe sessionIds AND borrowed `session-<uuid>` live web sessions work.
 * - Uses `TurnRegistry` bound to concrete DSH `turn` ids:
 *     - Two overlapping QQ turns (e.g., private + group on a mirror session) each keep their
 *       OWN `chat`, `msgId`, `quoteId`, `passiveUsed`, and `turnCtx`!
 *     - An already-running web turn is NEVER hijacked when a new QQ message arrives.
 *     - `onSayRaw` runs AFTER QQ/mirror gating so web-only turns never pollute `_回复记录.jsonl`.
 * - Enforces unified safety cleaning chain, paragraph splitting, passive-budget
 *   re-chunking (without hard-merging past platform limits), and single-roll autoQuote.
 */

import {
  chunkText,
  cleanOutboundText,
  findUnknownQqTags,
  rechunkForPassiveBudget,
  splitByParagraph,
  textFromBlocks,
  toPlainQQ,
  toQQMarkdown,
} from '../core/text.js'
import { noteBotSent } from '../core/router.js'
import { getService } from '../core/ctx.js'

export const FALLBACK_TEXT = '服务暂时不可用，请稍后重试'

export function resolveChatKey(desc, chat) {
  if (desc?.chatKey) return String(desc.chatKey)
  if (chat?.chatKey) return String(chat.chatKey)
  if (chat?.kind && chat?.id) {
    if (chat.kind === 'channel' && chat.guildId) return `qq:channel:${chat.guildId}:${chat.id}`
    return `qq:${chat.kind}:${chat.id}`
  }
  return ''
}

function defaultTimer() {
  return {
    timeout(fn, ms) {
      const h = setTimeout(fn, ms)
      if (typeof h.unref === 'function') h.unref()
      return () => clearTimeout(h)
    },
  }
}

export class Outbound {
  constructor({
    ctx,
    config,
    logger = null,
    sessionMap,
    turnRegistry,
    send,
    timer = null,
    hub = null,
    ambient = null,
    onSayRaw = null,
    onQqRaw = null,
    randomFn = Math.random,
  }) {
    this.ctx = ctx
    this.cfg = config
    this.log = logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    this.sessionMap = sessionMap
    this.turnRegistry = turnRegistry
    this.send = send
    this.timer = timer ?? defaultTimer()
    this.hub = hub
    this.ambient = ambient
    this.onSayRaw = typeof onSayRaw === 'function' ? onSayRaw : null
    this.onQqRaw = typeof onQqRaw === 'function' ? onQqRaw : null
    this.randomFn = randomFn

    this.buffers = new Map() // `${sessionId}::${turnKey}` -> buffer
    this.turnHasContent = new Map() // `${sessionId}::${turnKey}` -> boolean
    this.watchdogs = new Map() // `${sessionId}::${turnKey}` -> disposer
    this.lastWebAt = new Map() // sessionId -> epoch ms
  }

  install() {
    if (typeof this.ctx?.on !== 'function') return
    this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
  }

  _bufKey(sessionId, turn) {
    return `${sessionId}::${turn === null || turn === undefined ? 'web' : String(turn)}`
  }

  _clearWatchdog(bufKey) {
    const cancel = this.watchdogs.get(bufKey)
    if (cancel) {
      this.watchdogs.delete(bufKey)
      cancel()
    }
  }

  _armWatchdog(bufKey, sessionId, turn, desc) {
    this._clearWatchdog(bufKey)
    const timeoutMs = Number(this.cfg?.session?.processingTimeoutMs) || 0
    if (timeoutMs <= 0 || !desc) return
    const cancel = this.timer.timeout(() => {
      this.watchdogs.delete(bufKey)
      void this._onTurnTimeout(bufKey, sessionId, turn)
    }, timeoutMs)
    this.watchdogs.set(bufKey, cancel)
  }

  async _onTurnTimeout(bufKey, sessionId, turn) {
    const desc = this.turnRegistry?.endTurn?.(sessionId, turn) || null
    if (!desc) return
    const hadContent = Boolean(this.turnHasContent.get(bufKey))
    this.turnHasContent.delete(bufKey)
    this.log.error(`turn watchdog timed out for ${sessionId} turn=${turn}`)

    try {
      desc.turnCtx?.abortController?.abort?.(new Error('TURN_TIMEOUT'))
    } catch {
      /* ignore */
    }
    try {
      const agents = getService(this.ctx, 'agents')
      const agent = this.sessionMap?.agentForChat?.(desc.chat) ?? agents?.get?.(sessionId)
      if (typeof agent?.cancel === 'function') await agent.cancel()
      else if (typeof agent?.abort === 'function') await agent.abort()
    } catch (err) {
      this.log.warn('turn watchdog agent cancel failed:', err?.message)
    }

    const b = this.buffers.get(bufKey)
    if (b) {
      b.flushTimer?.()
      b.maxTimer?.()
      this.buffers.delete(bufKey)
    }

    try {
      if (desc.chat) {
        await this.send(desc.chat, {
          blocks: [{ type: 'text', text: '处理超时，已自动中断本次回复，请稍后重试。' }],
          passive: Boolean(desc.msgId),
          msgId: desc.msgId || undefined,
        })
      }
    } catch (err) {
      this.log.warn('turn watchdog timeout notify failed:', err?.message)
    }

    if (desc.turnCtx) {
      const ctxToClose = desc.turnCtx
      if (this.hub) {
        await this.hub
          .runTurnEnd(ctxToClose, { turn, reason: { kind: 'timeout' }, hadContent })
          .finally(() => ctxToClose.dispose())
      } else {
        ctxToClose.dispose()
      }
    }
  }

  clearSession(sessionId) {
    const prefix = `${sessionId}::`
    for (const key of [...this.watchdogs.keys()]) {
      if (key.startsWith(prefix)) this._clearWatchdog(key)
    }
    for (const key of [...this.buffers.keys()]) {
      if (!key.startsWith(prefix)) continue
      const b = this.buffers.get(key)
      b?.flushTimer?.()
      b?.maxTimer?.()
      this.buffers.delete(key)
    }
    for (const key of [...this.turnHasContent.keys()]) {
      if (key.startsWith(prefix)) this.turnHasContent.delete(key)
    }
  }

  dispose() {
    for (const key of [...this.watchdogs.keys()]) this._clearWatchdog(key)
    for (const b of this.buffers.values()) {
      b?.flushTimer?.()
      b?.maxTimer?.()
    }
    this.buffers.clear()
    this.turnHasContent.clear()
  }

  onSessionEvent(session, event) {
    if (!session || !event || typeof session.id !== 'string') {
      this.log.warn('outbound received malformed session/event payload, skipped')
      return
    }
    const sessionId = session.id
    const mappedChat = this.sessionMap.chatForSession(sessionId)
    if (!mappedChat) return

    const d = event.data ?? {}
    const turn = d.turn ?? null
    const bufKey = this._bufKey(sessionId, turn)

    switch (event.type) {
      case 'user/message': {
        const srcKind = d.message?.source?.kind || d.source?.kind || ''
        if (!String(srcKind).startsWith('plugin:@gsskvn/dsh-qq')) {
          const msgText = textFromBlocks(d.message?.content)
          const isGoalRound = /<goal_round>|^Objective:|\bRound:\s*\d+\/\d+/m.test(msgText)
          if (!isGoalRound) this.lastWebAt.set(sessionId, Date.now())
        }
        return
      }
      case 'turn/start': {
        // Binds oldest pending QQ descriptor to this concrete turnId, OR marks it as a web turn.
        const bound = this.turnRegistry?.bindTurnStart?.(sessionId, turn) || null
        if (bound) this._armWatchdog(bufKey, sessionId, turn, bound)
        return
      }
      case 'assistant/message': {
        const rawText = textFromBlocks(d.message?.content)
        if (!rawText) return

        const desc = this.turnRegistry?.getBound?.(sessionId, turn) || null
        const isQq = Boolean(desc)

        if (!isQq && !this.cfg?.session?.mirrorWebToQQ) {
          this.log.debug(`outbound skipped non-QQ web turn=${turn} for ${sessionId}`)
          return
        }
        if (this.cfg?.session?.pushWhenIdleOnly && !isQq) {
          const last = this.lastWebAt.get(sessionId) || 0
          const idleWindow = this.cfg?.session?.webIdleMs ?? 600_000
          if (Date.now() - last < idleWindow) {
            this.log.debug(`outbound skipped mirror turn (web active) for ${sessionId}`)
            return
          }
        }

        const baseChat = desc?.chat || mappedChat
        const chatKey = resolveChatKey(desc, baseChat)
        const targetChat = baseChat && chatKey ? { ...baseChat, chatKey } : baseChat

        // CRITICAL: record raw model output BEFORE stripping tags or extracting memory,
        // and AFTER isQq/mirror filtering so web-only chat never pollutes QQ logs.
        if (this.onSayRaw) {
          try {
            this.onSayRaw({ sessionId, chat: targetChat, turn, rawText })
          } catch (err) {
            this.log.warn('onSayRaw failed (ignored):', err?.message)
          }
        }
        if (isQq && this.onQqRaw && desc?.turnCtx) {
          try {
            void Promise.resolve(this.onQqRaw({ sessionId, chat: targetChat, turn, rawText, turnCtx: desc.turnCtx, desc }))
              .catch((err) => this.log.warn('onQqRaw failed (ignored):', err?.message))
          } catch (err) {
            this.log.warn('onQqRaw failed (ignored):', err?.message)
          }
        }

        this.turnHasContent.set(bufKey, true)
        this._buffer(bufKey, sessionId, turn, targetChat, desc, rawText)
        return
      }
      case 'turn/end': {
        this._clearWatchdog(bufKey)
        const desc = this.turnRegistry?.endTurn?.(sessionId, turn) || null
        const hadContent = Boolean(this.turnHasContent.get(bufKey))
        this.turnHasContent.delete(bufKey)

        const reasonKind = d.reason?.kind || ''
        if ((desc || this.buffers.has(bufKey)) && reasonKind === 'error' && !hadContent) {
          this.log.error(`turn/end error for ${sessionId} turn=${turn} reason=${JSON.stringify(d.reason).slice(0, 800)}`)
          this._buffer(bufKey, sessionId, turn, desc?.chat || mappedChat, desc, FALLBACK_TEXT)
        }

        void this.flush(bufKey, { final: true })

        if (desc?.turnCtx) {
          const ctxToClose = desc.turnCtx
          if (this.hub) {
            void this.hub
              .runTurnEnd(ctxToClose, { turn, reason: d.reason || null, hadContent })
              .finally(() => ctxToClose.dispose())
          } else {
            ctxToClose.dispose()
          }
        }
        return
      }
      default:
        return
    }
  }

  _buffer(bufKey, sessionId, turn, chat, desc, rawText) {
    const outCfg = this.cfg?.ops?.outbound || {}
    let b = this.buffers.get(bufKey)
    if (!b) {
      b = {
        bufKey,
        sessionId,
        turn,
        chat,
        texts: [],
        desc: desc || { msgId: null, quoteId: null, passiveUsed: 0, turnCtx: null },
        flushTimer: null,
        maxTimer: null,
      }
      this.buffers.set(bufKey, b)
      if ((outCfg.deliverMaxWaitMs ?? 6000) > 0) {
        b.maxTimer = this.timer.timeout(() => {
          void this.flush(bufKey, { final: false })
        }, outCfg.deliverMaxWaitMs ?? 6000)
      }
    }
    b.texts.push(rawText)
    b.flushTimer?.()
    const winMs = outCfg.deliverWindowMs ?? 900
    if (winMs <= 0) {
      void this.flush(bufKey, { final: false })
    } else {
      b.flushTimer = this.timer.timeout(() => {
        void this.flush(bufKey, { final: false })
      }, winMs)
    }
  }

  async flush(bufKey, { final = false } = {}) {
    const b = this.buffers.get(bufKey)
    if (!b) return
    b.flushTimer?.()
    b.maxTimer?.()
    this.buffers.delete(bufKey)

    const outCfg = this.cfg?.ops?.outbound || {}
    const triggerWord = this.cfg?.features?.testMode?.triggerWord || ''

    let combined = b.texts.join('\n\n')
    const unknown = findUnknownQqTags(combined)
    if (unknown.length > 0) {
      this.log.warn(`outbound stripped unknown qq tags: ${unknown.join(', ')}`)
    }

    let quoteReq = null
    const quoteMatch = /<qq[-_]quote(?:\s+(?:n=)?(\d+))?\s*(?:\/?>|>\s*<\/qq[-_]quote>)/i.exec(combined)
    if (quoteMatch) {
      quoteReq = { index: quoteMatch[1] ? Number(quoteMatch[1]) : null }
    }

    if (this.hub && b.desc?.turnCtx) {
      const filtered = await this.hub.runOutboundFilters(b.desc.turnCtx, { text: combined, chat: b.chat, final })
      if (filtered && typeof filtered.text === 'string') combined = filtered.text
    }

    let cleaned = cleanOutboundText(combined, {
      triggerWord,
      stripKaomoji: !this.cfg?.features?.kaomoji?.enabled && this.cfg?.instance?.mode === 'companion',
    })
    if (!cleaned) return

    if (outCfg.plainTextForQQ) cleaned = toPlainQQ(cleaned)
    else if (outCfg.markdownForQQ) cleaned = toQQMarkdown(cleaned)

    if (outCfg.progressMarkers) {
      const marker = final ? (outCfg.doneText ?? '✓ 完成') : (outCfg.progressText ?? '……')
      const alreadyMarked = !final
        ? /(?:…|\.\.\.|正在进行中)\s*$/.test(cleaned)
        : /(?:^|\s)✓/.test(cleaned)
      if (marker && !alreadyMarked && !cleaned.endsWith(marker)) cleaned = `${cleaned} ${marker}`
    }

    const budget = Math.max(1, outCfg.replyPassiveLimit ?? 4)
    const perLimit = Math.max(100, outCfg.textChunkLimit ?? 4000)
    const minChars = outCfg.minSegmentChars ?? 3

    const paragraphs = splitByParagraph(cleaned, budget, minChars)
    let chunks = []
    for (const p of paragraphs) {
      chunks.push(...chunkText(p, perLimit))
    }

    const guard = rechunkForPassiveBudget(cleaned, chunks, {
      replyPassiveLimit: budget,
      textChunkLimit: perLimit,
    })
    if (guard.rechunked) {
      this.log.warn(`outbound re-chunked ${chunks.length} -> ${guard.chunks.length} piece(s) to fit passive budget`)
    } else if (guard.exceededBudget) {
      this.log.warn(`outbound exceeds passive budget (${budget} x ${perLimit}B); sending remaining pieces actively`)
    }
    chunks = guard.chunks

    const chatKey = resolveChatKey(b.desc, b.chat)
    const autoQuote = !quoteReq && Boolean(b.desc?.quoteId) && this.randomFn() < (outCfg.autoQuoteChance ?? 0.2)
    let quoteTargetId = undefined
    if (quoteReq) {
      if (quoteReq.index !== null && typeof this.ambient?.renderedList === 'function') {
        const list = this.ambient.renderedList(chatKey)
        const target = Array.isArray(list) ? list[quoteReq.index - 1] : null
        quoteTargetId = target?.messageId || b.desc?.quoteId || undefined
      } else {
        quoteTargetId = b.desc?.quoteId || undefined
      }
    } else if (autoQuote) {
      quoteTargetId = b.desc.quoteId
    }

    for (let i = 0; i < chunks.length; i += 1) {
      const piece = chunks[i]
      const canPassive = Boolean(b.desc?.msgId) && (b.desc.passiveUsed || 0) < budget
      if (canPassive) b.desc.passiveUsed = (b.desc.passiveUsed || 0) + 1
      const useMarkdown = Boolean(!outCfg.plainTextForQQ && outCfg.markdownForQQ && b.chat?.kind !== 'channel')
      const sendOpts = {
        blocks: [{ type: 'text', text: piece }],
        passive: canPassive,
        msgId: canPassive ? b.desc.msgId : undefined,
        quoteId: i === 0 ? quoteTargetId : undefined,
        markdown: useMarkdown ? piece : undefined,
      }
      try {
        let res = await this.send(b.chat, sendOpts)
        if (!res && useMarkdown) {
          this.log.warn(`markdown send returned null for ${chatKey || b.chat?.chatKey}, retrying plain text`)
          res = await this.send(b.chat, { ...sendOpts, markdown: undefined })
        }
        if (res && chatKey) {
          noteBotSent(chatKey, piece)
          if (b.chat?.kind === 'group' || b.chat?.kind === 'channel') {
            this.ambient?.push(chatKey, {
              sender: this.cfg?.instance?.title || '我',
              text: piece,
              messageId: res?.id || null,
              isMine: true,
              at: Date.now(),
            })
          }
        }
      } catch (err) {
        this.log.error(`outbound send failed for ${chatKey || b.chat?.chatKey}:`, err?.message)
      }
    }
  }
}
