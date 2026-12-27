/**
 * Safe disk cleanup for old QQ-owned session files beyond `sessionKeep`.
 *
 * Security invariants:
 * - ONLY touches `.jsonl.zstd` / `.jsonl` files that unambiguously belong to QQ
 *   (`qq-<inst>-...`, `qq_group_...`, `qq_user_...`, `qq~group~...`, `qq~user~...`).
 * - NEVER touches `session-<uuid>` web sessions or `default-workspace`.
 * - NEVER deletes any sessionId present in `activeSessionIds`.
 * - Always sorts by file `mtimeMs` descending (never by escaped directory numbers).
 */

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function findSessionsDir(userHome = '') {
  const cands = []
  if (process.env.DSH_HOME) cands.push(join(process.env.DSH_HOME, 'sessions'))
  if (userHome) cands.push(join(userHome, '.dsh', 'sessions'))
  if (process.env.USERPROFILE) cands.push(join(process.env.USERPROFILE, '.dsh', 'sessions'))
  if (process.env.HOME) cands.push(join(process.env.HOME, '.dsh', 'sessions'))
  for (const c of cands) {
    try {
      if (existsSync(c)) return c
    } catch {
      /* continue */
    }
  }
  return null
}

function normalizeEscaped(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/~007E/g, '~')
    .replace(/~003A/g, ':')
    .replace(/~0023/g, '#')
}

function bucketForQqSession(filePath, instanceId = '') {
  const norm = normalizeEscaped(filePath)
  // Never touch user web sessions or default-workspace.
  if (/(^|\/)session-[0-9a-f-]{8,}/i.test(norm)) return null
  if (norm.includes('default-workspace')) return null

  const inst = String(instanceId || '').trim().toLowerCase()
  const safeMatch = /(?:^|\/)(qq-([a-z0-9-]+)-(shared|[0-9a-f]{12}))-g\d+/i.exec(norm)
  if (safeMatch) {
    if (inst && safeMatch[2].toLowerCase() !== inst) return null
    return safeMatch[1].toLowerCase()
  }

  // Legacy formats: `qq_group_XXX` / `qq_user_XXX` / `qq~group~XXX` / `qq:user:XXX`
  const legacyMatch = /(qq[_:~](?:group|user)[_:~][0-9A-F]{6,})/i.exec(norm)
  if (legacyMatch && norm.includes('qq-workspace')) {
    return legacyMatch[1].toLowerCase()
  }
  return null
}

export function isQqSessionFile(filePath, instanceId = '') {
  return bucketForQqSession(filePath, instanceId) !== null
}

export function cleanOldSessions({
  sessionsDir = '',
  userHome = '',
  instanceId = '',
  keep = 3,
  activeSessionIds = new Set(),
} = {}) {
  const out = { deleted: 0, kept: 0, bytes: 0, errors: [] }
  const limit = Math.floor(Number(keep) || 0)
  if (limit <= 0) return out

  const dir = sessionsDir || findSessionsDir(userHome)
  if (!dir || !existsSync(dir)) return out

  const active = new Set([...(activeSessionIds || [])].map((id) => normalizeEscaped(id)))
  const groups = new Map()

  const walk = (d) => {
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch (err) {
      out.errors.push(`readdir failed ${d}: ${err?.message || err}`)
      return
    }
    for (const ent of entries) {
      const full = join(d, ent.name)
      if (ent.isDirectory()) {
        walk(full)
        continue
      }
      if (!ent.name.endsWith('.jsonl.zstd') && !ent.name.endsWith('.jsonl')) continue
      const bucket = bucketForQqSession(full, instanceId)
      if (!bucket) continue
      const normFull = normalizeEscaped(full)
      let isActive = false
      for (const sid of active) {
        if (sid && normFull.includes(sid)) {
          isActive = true
          break
        }
      }
      if (isActive) {
        out.kept += 1
        continue
      }
      const list = groups.get(bucket) || []
      list.push(full)
      groups.set(bucket, list)
    }
  }

  walk(dir)

  for (const [, files] of groups) {
    files.sort((a, b) => {
      try {
        return statSync(b).mtimeMs - statSync(a).mtimeMs
      } catch {
        return 0
      }
    })
    for (const file of files.slice(limit)) {
      try {
        const size = statSync(file).size
        rmSync(file, { force: true })
        out.deleted += 1
        out.bytes += size
      } catch (err) {
        out.errors.push(`rm failed ${file}: ${err?.message || err}`)
      }
    }
    out.kept += Math.min(limit, files.length)
  }
  return out
}
