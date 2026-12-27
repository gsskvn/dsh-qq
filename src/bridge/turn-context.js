/**
 * Explicit per-turn state container and turn-ID-bound registry.
 *
 * Security invariants:
 * - Authorization (owner, testMode, image ownership, shared-memory visibility,
 *   approval clicker identity) MUST read from the TurnContext bound to the
 *   EXACT DSH `turn` id — never from a global or chat-level `lastAuthor`.
 * - Web turns on borrowed live sessions (mirror / assistant) MUST NEVER consume or
 *   evict a queued QQ TurnContext.
 */

let nextTurnSeq = 1

export class TurnContext {
  constructor({
    instanceId,
    mode,
    chatKey,
    chat,
    sessionId = null,
    authorOpenid = '',
    sender = '',
    isOwner = false,
    userText = '',
    rawContent = '',
    msgId = null,
    quoteId = null,
    images = [],
    originals = [],
    testMode = false,
    triggerWord = '',
    ambientSnapshot = [],
    abortController = null,
  }) {
    this.turnId = `turn-${nextTurnSeq++}`
    this.createdAt = Date.now()
    this.instanceId = instanceId
    this.mode = mode
    this.chatKey = chatKey
    this.chat = chat
    this.sessionId = sessionId
    this.authorOpenid = String(authorOpenid || '')
    this.sender = String(sender || '')
    this.isOwner = Boolean(isOwner)
    this.userText = String(userText || '')
    this.rawContent = String(rawContent || '')
    this.msgId = msgId || null
    this.quoteId = quoteId || null
    this.images = Array.isArray(images) ? images : []
    this.originals = Array.isArray(originals) ? originals : []
    this.testMode = Boolean(testMode)
    this.triggerWord = String(triggerWord || '')
    this.ambientSnapshot = Array.isArray(ambientSnapshot) ? ambientSnapshot : []
    this.abortController = abortController ?? new AbortController()
    this.meta = {}
    this.disposed = false
  }

  dispose() {
    this.disposed = true
    this.images = []
    this.originals = []
    this.ambientSnapshot = []
    this.meta = {}
  }
}

/**
 * Tracks pending (followup enqueued, awaiting `turn/start`) and active (bound to
 * a concrete DSH `turn` id) QQ turn descriptors per sessionId.
 */
export class TurnRegistry {
  constructor() {
    this.pendingBySession = new Map() // sessionId -> descriptor[]
    this.boundBySession = new Map() // sessionId -> Map<turnId, descriptor>
    this.webTurnsBySession = new Map() // sessionId -> Set<turnId>
  }

  /**
   * Queue a QQ turn descriptor before `turn/start` fires.
   * Descriptor shape: `{ chatKey, chat, msgId, quoteId, passiveUsed, turnCtx }`
   */
  enqueuePending(sessionId, descriptor) {
    if (!sessionId || !descriptor) return null
    const desc = {
      chatKey: descriptor.chatKey || descriptor.chat?.chatKey || '',
      chat: descriptor.chat || null,
      msgId: descriptor.msgId || null,
      quoteId: descriptor.quoteId || null,
      passiveUsed: 0,
      turnCtx: descriptor.turnCtx || null,
      boundTurn: null,
      enqueuedAt: Date.now(),
    }
    if (desc.turnCtx) desc.turnCtx.sessionId = sessionId
    const q = this.pendingBySession.get(sessionId) || []
    q.push(desc)
    this.pendingBySession.set(sessionId, q)
    return desc
  }

  /** Roll back a pending descriptor if `agent.followup()` throws. */
  rollbackPending(sessionId, target) {
    if (!sessionId || !target) return false
    const q = this.pendingBySession.get(sessionId)
    if (!q) return false
    const idx = q.findIndex((d) => d === target || d.turnCtx === target)
    if (idx < 0) return false
    const [removed] = q.splice(idx, 1)
    if (q.length === 0) this.pendingBySession.delete(sessionId)
    removed?.turnCtx?.dispose?.()
    return true
  }

  /**
   * Called on `turn/start`. Binds the oldest pending QQ descriptor to `turnId`.
   * If no QQ descriptor is pending, explicitly records `turnId` as a web turn
   * so it can NEVER hijack QQ routing or approval.
   */
  bindTurnStart(sessionId, turnId) {
    if (!sessionId || turnId === null || turnId === undefined) return null
    const q = this.pendingBySession.get(sessionId)
    if (q && q.length > 0) {
      const desc = q.shift()
      if (q.length === 0) this.pendingBySession.delete(sessionId)
      desc.boundTurn = turnId
      const map = this.boundBySession.get(sessionId) || new Map()
      map.set(turnId, desc)
      this.boundBySession.set(sessionId, map)
      return desc
    }
    const webSet = this.webTurnsBySession.get(sessionId) || new Set()
    webSet.add(turnId)
    this.webTurnsBySession.set(sessionId, webSet)
    return null
  }

  getBound(sessionId, turnId) {
    if (!sessionId || turnId === null || turnId === undefined) return null
    return this.boundBySession.get(sessionId)?.get(turnId) || null
  }

  isWebTurn(sessionId, turnId) {
    if (!sessionId || turnId === null || turnId === undefined) return false
    return Boolean(this.webTurnsBySession.get(sessionId)?.has(turnId))
  }

  /**
   * Resolve the active bound QQ turn for approval requests.
   * - If `turnId` is provided: exact match only (web turn -> null!).
   * - If `turnId` is absent: only return a QQ turn when EXACTLY ONE QQ turn is
   *   bound AND ZERO web turns are open (never guess during ambiguity).
   */
  resolveForApproval(sessionId, turnId = null) {
    if (!sessionId) return null
    if (turnId !== null && turnId !== undefined) {
      if (this.isWebTurn(sessionId, turnId)) return null
      return this.getBound(sessionId, turnId)
    }
    const webOpen = this.webTurnsBySession.get(sessionId)?.size || 0
    if (webOpen > 0) return null
    const bound = this.boundBySession.get(sessionId)
    if (!bound || bound.size !== 1) return null
    return bound.values().next().value
  }

  endTurn(sessionId, turnId) {
    if (!sessionId || turnId === null || turnId === undefined) return null
    const webSet = this.webTurnsBySession.get(sessionId)
    if (webSet?.has(turnId)) {
      webSet.delete(turnId)
      if (webSet.size === 0) this.webTurnsBySession.delete(sessionId)
      return null
    }
    const map = this.boundBySession.get(sessionId)
    if (!map) return null
    const desc = map.get(turnId) || null
    if (desc) {
      map.delete(turnId)
      if (map.size === 0) this.boundBySession.delete(sessionId)
    }
    return desc
  }

  openTurnCount(sessionId) {
    const p = this.pendingBySession.get(sessionId)?.length || 0
    const b = this.boundBySession.get(sessionId)?.size || 0
    const w = this.webTurnsBySession.get(sessionId)?.size || 0
    return p + b + w
  }

  hasOpenQqTurns(sessionId) {
    return (this.pendingBySession.get(sessionId)?.length || 0) > 0
      || (this.boundBySession.get(sessionId)?.size || 0) > 0
  }

  clearSession(sessionId) {
    const q = this.pendingBySession.get(sessionId)
    if (q) {
      for (const d of q) d.turnCtx?.dispose?.()
      this.pendingBySession.delete(sessionId)
    }
    const map = this.boundBySession.get(sessionId)
    if (map) {
      for (const d of map.values()) d.turnCtx?.dispose?.()
      this.boundBySession.delete(sessionId)
    }
    this.webTurnsBySession.delete(sessionId)
  }

  clearAll() {
    const keys = new Set([
      ...this.pendingBySession.keys(),
      ...this.boundBySession.keys(),
      ...this.webTurnsBySession.keys(),
    ])
    for (const sid of keys) this.clearSession(sid)
  }
}
