#!/usr/bin/env node
/**
 * Zero-dependency offline diagnostics CLI for `@gsskvn/dsh-qq`.
 *
 * Usage:
 *   node scripts/doctor.mjs status --cwd <workspaceDir> [--data-cwd <dir>] [--say-log-file <name>] [--json]
 *   node scripts/doctor.mjs health --cwd <workspaceDir> [--data-cwd <dir>] [--privacy] [--adopt-live] [--no-memory] [--json]
 *   node scripts/doctor.mjs all    --cwd <workspaceDir> [--data-cwd <dir>] [--privacy] [--adopt-live] [--no-memory] [--json]
 *   node scripts/doctor.mjs memory --cwd <workspaceDir> [--data-cwd <dir>] [--scope shared] [--privacy] [--full] [--json]
 *
 * Strictly read-only: never modifies files, sessions, or sends QQ messages.
 */

import { resolve } from 'node:path'
import {
  collectMemoryReport,
  runHealthChecksForDir,
  summarizeLogsFromDir,
} from '../src/ops/diagnostics.js'

const args = process.argv.slice(2)
const cmd = (args[0] && !args[0].startsWith('--') ? args[0] : 'health').toLowerCase()

function flag(name, fallback = '') {
  const idx = args.indexOf(name)
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : fallback
}

function numFlag(name, fallback = 0) {
  const raw = flag(name, '')
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const CMD_SAFE_REPLACEMENTS = [
  [/\u{1F4CD}/gu, '(where)'],
  [/\u{1F4C5}/gu, '(date)'],
  [/\u{26A0}\u{FE0F}?/gu, '[!]'],
  [/\u{2705}/gu, '[OK]'],
  [/\u{274C}/gu, '[X]'],
  [/\u{FE0F}/gu, ''],
]

export function cmdSafe(text) {
  let out = String(text ?? '')
  for (const [re, to] of CMD_SAFE_REPLACEMENTS) out = out.replace(re, to)
  return out
}

const cwd = resolve(flag('--cwd', process.cwd()))
const dataCwd = resolve(flag('--data-cwd', cwd))
const scope = flag('--scope', 'per-chat')
const title = flag('--title', '')
const asJson = args.includes('--json')
const full = args.includes('--full')
const privacyEnabled = args.includes('--privacy')
const adoptLiveSession = args.includes('--adopt-live')
const noMemory = args.includes('--no-memory') || adoptLiveSession
const maxBytes = numFlag('--max-bytes', scope === 'shared' ? 12288 : 3000)
const privateOnlyMaxBytes = numFlag('--private-max-bytes', 4096)
const sharedMaxBytes = numFlag('--shared-max-bytes', 4096)
const sayLogFile = flag('--say-log-file', '_回复记录.jsonl')

const memoryCfg = {
  enabled: !noMemory,
  mode: scope === 'shared' ? 'unified' : 'per-chat',
  maxBytes,
  privateOnlyMaxBytes,
  shared: { enabled: !noMemory, maxBytes: sharedMaxBytes },
}

const diagCfg = {
  privacy: { enabled: privacyEnabled },
  session: { scope, adoptLiveSession, contextRotateKb: adoptLiveSession ? 0 : 350 },
  memory: memoryCfg,
  ops: { logs: { sayLogFile } },
}

function formatStatus(d) {
  const head = title ? `[@gsskvn/dsh-qq doctor] status - ${title}` : `[@gsskvn/dsh-qq doctor] status`
  return [
    head,
    `  cwd:          ${d.cwd}`,
    `  dataCwd:      ${d.dataCwd}`,
    `  今日回复:     ${d.todayReplies}`,
    `  最近发言:     ${d.lastSpokeAt || '(暂无)'}`,
    `  今日发送失败: ${d.todaySendFails}`,
    `  今日ACL拦截:  ${d.todayAclDenies}`,
  ].join('\n')
}

function formatHealth(r) {
  const head = title ? `[@gsskvn/dsh-qq doctor] health - ${title} (overall=${r.overall})` : `[@gsskvn/dsh-qq doctor] health (overall=${r.overall})`
  const lines = [head]
  for (const c of r.checks) {
    lines.push(`  [${c.level.toUpperCase()}] ${c.title}: ${c.detail}`)
  }
  return lines.join('\n')
}

function formatMemory(r) {
  const head = title ? `[@gsskvn/dsh-qq doctor] memory - ${title} (mode=${r.mode})` : `[@gsskvn/dsh-qq doctor] memory (mode=${r.mode})`
  const lines = [head]
  if (!r.items.length) lines.push('  (未找到记忆文件)')
  for (const item of r.items) {
    const pct = Math.round(item.ratio * 100)
    lines.push(`  - ${item.label}: ${item.bytes}/${item.maxBytes}B (${pct}%)${item.overBudget ? ' [OVER]' : ''}`)
  }
  lines.push(`  归档快照: ${r.archives.length} 份`)
  if (full && r.items.length) {
    lines.push('')
    lines.push('  ================ 记忆全文 ================')
    for (const item of r.items) {
      const pct = Math.round(item.ratio * 100)
      lines.push('')
      lines.push(`  --- ${item.label} (${item.bytes}/${item.maxBytes}B, ${pct}%) ---`)
      lines.push(item.content ? cmdSafe(item.content) : '  (空)')
    }
  }
  return lines.join('\n')
}

function print(data, formatter) {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    console.log(cmdSafe(formatter(data)))
  }
}

if (cmd === 'status') {
  const logs = summarizeLogsFromDir(dataCwd, Date.now(), { sayLogFile })
  print({ cwd, dataCwd, title, ...logs }, formatStatus)
} else if (cmd === 'memory') {
  const report = collectMemoryReport({
    cwd,
    dataCwd,
    memoryCfg,
    sessionScope: scope,
    privacyEnabled,
    adoptLiveSession,
  })
  print(report, formatMemory)
} else if (cmd === 'health') {
  const res = runHealthChecksForDir({
    instanceId: title || 'offline',
    cwd,
    dataCwd,
    cfg: diagCfg,
  })
  print(res, formatHealth)
  if (res.overall === 'error') process.exitCode = 1
} else if (cmd === 'all') {
  const logs = summarizeLogsFromDir(dataCwd, Date.now(), { sayLogFile })
  const health = runHealthChecksForDir({
    instanceId: title || 'offline',
    cwd,
    dataCwd,
    cfg: diagCfg,
  })
  print({ cwd, dataCwd, title, status: logs, health }, (d) => `${formatStatus({ cwd: d.cwd, dataCwd: d.dataCwd, ...d.status })}\n\n${formatHealth(d.health)}`)
  if (health.overall === 'error') process.exitCode = 1
} else {
  console.error(`Unknown command "${cmd}". Expected: status | health | memory | all`)
  process.exit(1)
}
