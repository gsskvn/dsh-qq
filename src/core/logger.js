/**
 * Structured logger with fail-soft rolling log file and secret redaction.
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_KEEP_FILES = 10

export function redactSecrets(input, secrets = []) {
  let text = String(input ?? '')
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) {
      text = text.split(s).join('[REDACTED]')
    }
  }
  return text.replace(/(Bearer|QQBot)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]')
}

export function rotateIfNeeded(filePath, { maxBytes = DEFAULT_MAX_BYTES, keepFiles = DEFAULT_KEEP_FILES } = {}) {
  try {
    if (!filePath || !existsSync(filePath)) return false
    const st = statSync(filePath)
    if (st.size < maxBytes) return false
    const oldest = `${filePath}.${keepFiles}`
    if (existsSync(oldest)) rmSync(oldest, { force: true })
    for (let i = keepFiles - 1; i >= 1; i -= 1) {
      const from = `${filePath}.${i}`
      if (existsSync(from)) renameSync(from, `${filePath}.${i + 1}`)
    }
    renameSync(filePath, `${filePath}.1`)
    return true
  } catch {
    return false
  }
}

export function appendRollingLine(filePath, line, opts = {}) {
  if (!filePath) return false
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    rotateIfNeeded(filePath, opts)
    const content = String(line).endsWith('\n') ? String(line) : `${line}\n`
    appendFileSync(filePath, content, 'utf8')
    return true
  } catch {
    return false
  }
}

function formatArgs(args, secrets) {
  return args
    .map((a) => {
      if (a instanceof Error) return a.stack || a.message || String(a)
      if (typeof a === 'object' && a !== null) {
        try {
          return JSON.stringify(a)
        } catch {
          return String(a)
        }
      }
      return String(a)
    })
    .map((s) => redactSecrets(s, secrets))
    .join(' ')
}

export function createLogger({ instanceId = 'default', debug = false, logFile = '', sink = null } = {}) {
  let filePath = logFile || ''
  const secrets = []
  const prefix = `[dsh-qq:${instanceId}]`

  const write = (level, args) => {
    if (level === 'debug' && !debug) return
    const body = formatArgs(args, secrets)
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${prefix} ${body}`
    if (filePath) appendRollingLine(filePath, line)
    if (sink && typeof sink[level] === 'function') sink[level](`${prefix} ${body}`)
    else if (level === 'error') console.error(`${prefix} ${body}`)
    else if (level === 'warn') console.warn(`${prefix} ${body}`)
    else if (debug || level === 'info') console.log(`${prefix} ${body}`)
  }

  return {
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    setLogFile(nextPath) {
      filePath = String(nextPath || '')
    },
    addSecret(secret) {
      if (typeof secret === 'string' && secret.length >= 6 && !secrets.includes(secret)) {
        secrets.push(secret)
      }
    },
  }
}
