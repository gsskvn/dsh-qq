/**
 * Context-size guard, disk-persisted cooldown warnings, auto-rotation
 * (STRICTLY disabled when `adoptLiveSession === true`), and one-shot
 * `rotateHandoff` persistence.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const CONTEXT_STATE_FILE = '_上下文提醒状态.json'

export class ContextGuard {
  constructor({ config, dataCwd = '', logger = null, nowFn = Date.now }) {
    this.cfg = config
    this.dataCwd = String(dataCwd || '').trim()
    this.log = logger ?? { info: () => {}, warn: () => {} }
    this.nowFn = nowFn
    this.lastWarnAt = new Map() // sessionId -> epoch ms
    this.lastRotateAt = new Map() // sessionId -> epoch ms
    this.handoffs = new Map() // entryKey -> string (one-shot)
    if (this.dataCwd) this._load()
  }

  _statePath() {
    return join(this.dataCwd, CONTEXT_STATE_FILE)
  }

  _load() {
    try {
      const file = this._statePath()
      if (!existsSync(file)) return
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (data && typeof data === 'object') {
        for (const [k, v] of Object.entries(data.lastWarnAt || {})) {
          if (typeof v === 'number' && Number.isFinite(v)) this.lastWarnAt.set(k, v)
        }
        for (const [k, v] of Object.entries(data.lastRotateAt || {})) {
          if (typeof v === 'number' && Number.isFinite(v)) this.lastRotateAt.set(k, v)
        }
      }
    } catch {
      /* non-fatal */
    }
  }

  _save() {
    if (!this.dataCwd) return
    try {
      mkdirSync(this.dataCwd, { recursive: true })
      const file = this._statePath()
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
      const payload = {
        lastWarnAt: Object.fromEntries(this.lastWarnAt),
        lastRotateAt: Object.fromEntries(this.lastRotateAt),
      }
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
      renameSync(tmp, file)
    } catch {
      /* non-fatal */
    }
  }

  setHandoff(entryKey, summaryText) {
    if (!entryKey || !summaryText) return
    const lines = String(summaryText).trim().split(/\r?\n/)
    const limit = Math.max(0, Number(this.cfg?.session?.rotateHandoffLines) || 12)
    if (limit <= 0) return
    this.handoffs.set(entryKey, lines.slice(-limit).join('\n'))
  }

  takeHandoff(entryKey) {
    const val = this.handoffs.get(entryKey) || ''
    if (val) this.handoffs.delete(entryKey)
    return val
  }

  evaluate(sessionId, sizeBytes) {
    const kb = Math.round((Number(sizeBytes) || 0) / 1024)
    const adoptLive = Boolean(this.cfg?.session?.adoptLiveSession)
    const now = this.nowFn()

    const rotateKb = adoptLive ? 0 : (Number(this.cfg?.session?.contextRotateKb) || 0)
    const rotateCooldownMs = (Number(this.cfg?.session?.contextRotateCooldownMin) || 30) * 60_000
    if (rotateKb > 0 && kb >= rotateKb) {
      const prev = this.lastRotateAt.get(sessionId) || 0
      if (now - prev >= rotateCooldownMs) {
        this.lastRotateAt.set(sessionId, now)
        this._save()
        return { action: 'rotate', kb }
      }
    }

    const warnKb = Number(this.cfg?.session?.contextWarnKb) || 0
    const warnCooldownMs = (Number(this.cfg?.session?.contextWarnCooldownH) || 6) * 60 * 60_000
    if (this.cfg?.session?.contextWarn && warnKb > 0 && kb >= warnKb) {
      const prev = this.lastWarnAt.get(sessionId) || 0
      if (now - prev >= warnCooldownMs) {
        this.lastWarnAt.set(sessionId, now)
        this._save()
        return { action: 'warn', kb }
      }
    }

    return { action: 'none', kb }
  }
}
