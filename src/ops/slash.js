/**
 * Host-intercepted slash command dispatcher.
 *
 * Security invariant: `/重启`, `/new`, `/approve`, `/always`, `/revoke` are
 * handled directly by the host and NEVER forwarded to the LLM turn.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const RESTART_LOG_FILE = '_重启记录.json'

export function readRestartLog(dataCwd, now = Date.now()) {
  try {
    const file = join(dataCwd, RESTART_LOG_FILE)
    if (!existsSync(file)) return []
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((t) => typeof t === 'number' && now - t < 60 * 60 * 1000)
  } catch {
    return []
  }
}

export function canRestartNow(logTimestamps, { now = Date.now(), maxPerHour = 3, minGapMs = 180_000 } = {}) {
  const recent = (Array.isArray(logTimestamps) ? logTimestamps : []).filter((t) => now - t < 60 * 60 * 1000)
  if (recent.length >= maxPerHour) {
    return { ok: false, reason: `1 小时内重启已达上限（${maxPerHour} 次），请稍后再试。` }
  }
  const latest = recent.length ? Math.max(...recent) : 0
  if (latest > 0 && now - latest < minGapMs) {
    const waitSec = Math.ceil((minGapMs - (now - latest)) / 1000)
    return { ok: false, reason: `重启过于频繁，请等待 ${waitSec} 秒后再试。` }
  }
  return { ok: true }
}

function recordRestart(dataCwd, now = Date.now()) {
  try {
    mkdirSync(dataCwd, { recursive: true })
    const file = join(dataCwd, RESTART_LOG_FILE)
    const list = readRestartLog(dataCwd, now)
    list.push(now)
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch {
    /* non-fatal */
  }
}

export class SlashHandler {
  constructor({
    config,
    acl,
    sessionMap,
    approval,
    hub,
    logger = null,
    getStatus,
    reply,
    getPrivacyState = null,
    onUpdateSwitches = null,
    onVoiceTest = null,
  }) {
    this.cfg = config
    this.acl = acl
    this.sessionMap = sessionMap
    this.approval = approval
    this.hub = hub
    this.log = logger ?? { info: () => {}, warn: () => {}, error: () => {} }
    this.getStatus = getStatus
    this.reply = reply
    this.getPrivacyState = typeof getPrivacyState === 'function' ? getPrivacyState : null
    this.onUpdateSwitches = typeof onUpdateSwitches === 'function' ? onUpdateSwitches : null
    this.onVoiceTest = typeof onVoiceTest === 'function' ? onVoiceTest : null
  }

  /**
   * Returns true if text was consumed as a slash command.
   */
  async handle(msg) {
    const text = String(msg?.text || '').trim()
    if (!text.startsWith('/')) return false

    const parts = text.slice(1).trim().split(/\s+/)
    const cmd = (parts[0] || '').toLowerCase()
    const args = parts.slice(1)
    if (!cmd) return false

    const chat = { ...msg.chat, chatKey: msg.chatKey }
    const isOwner = this.acl.isOwner(msg.authorOpenid)
    const send = (body) => this.reply(chat, body, msg.replyTo?.messageId)

    switch (cmd) {
      case 'help': {
        const lines = [
          '可用命令：',
          '/help — 显示帮助',
          '/ping — 存活检查',
          '/me — 查看当前会话与你的身份信息',
          '/status — 查看本实例连接状态',
        ]
        if (isOwner) {
          lines.push(
            '/new — 重置当前会话（借用网页活会话时受保护禁止）',
            '/隐私 [开|关] — 查看或切换隐私模式（区分私聊与群聊记忆）',
            '/approve /always /revoke — 远程审批控制',
          )
          if (this.cfg?.ops?.restart?.enabled && this.hub?.getRestartProvider?.()) {
            lines.push('/重启 — 远程重启 DSH')
          }
        }
        await send(lines.join('\n'))
        return true
      }

      case 'ping': {
        const st = this.getStatus?.() || {}
        await send(`pong（${this.cfg.instance.id} / ${st.state || 'unknown'}）`)
        return true
      }

      case 'me': {
        const info = this.sessionMap.info(msg.chatKey)
        await send(
          [
            `实例：${this.cfg.instance.id}（${this.cfg.instance.mode}）`,
            `你的 openid：${msg.authorOpenid || '(未知)'}`,
            `是否管理员：${isOwner ? '是' : '否'}`,
            `当前会话：${info.sessionId}（第 ${info.generation} 代，${info.live ? '在线' : '休眠'}${info.adoptLive ? '，借用活会话' : ''}）`,
          ].join('\n'),
        )
        return true
      }

      case 'status': {
        const st = this.getStatus?.() || {}
        await send(
          `实例 ${this.cfg.instance.id}：状态=${st.state || 'unknown'}，队列=${st.queueDepth ?? 0}，重连=${st.reconnectAttempt ?? 0}${st.lastError ? `，最近错误=${st.lastError}` : ''}`,
        )
        return true
      }

      case 'new': {
        if (!isOwner) {
          await send('只有管理员可以重置会话。')
          return true
        }
        if (this.sessionMap.adoptLive) {
          await send('该实例借用了网页正在运行的活会话，已保护禁止 /new（请在网页端操作）。')
          return true
        }
        const { generation } = await this.sessionMap.reset(msg.chatKey)
        await send(`已开启新会话（第 ${generation} 代）。`)
        return true
      }

      case 'approve':
      case 'always':
      case 'reject': {
        if (!isOwner) {
          await send('只有管理员可以执行审批操作。')
          return true
        }
        const action = cmd === 'approve' ? 'allow-once' : cmd
        const res = await this.approval.resolveLatest(msg.chatKey, action, msg.authorOpenid)
        if (!res.ok && cmd === 'always' && typeof this.approval.enableAlways === 'function') {
          const pre = this.approval.enableAlways(chat)
          await send(pre.message)
          return true
        }
        await send(res.ok ? `已处理审批：${action}` : res.message)
        return true
      }

      case 'revoke': {
        if (!isOwner) {
          await send('只有管理员可以撤销审批策略。')
          return true
        }
        const res = this.approval.revokeAlways(chat)
        await send(res.message)
        return true
      }

      case 'privacy':
      case '隐私': {
        if (!isOwner) {
          await send('只有管理员可以切换隐私模式。')
          return true
        }
        const rawArg = (args[0] || '').trim().toLowerCase()
        if (!rawArg) {
          const st = this.getPrivacyState ? this.getPrivacyState() : { enabled: Boolean(this.cfg?.privacy?.enabled) }
          await send(
            st.enabled
              ? '隐私模式：已开启（私聊专属记忆按用户隔离，群聊严禁泄露私聊内容）\n用法：/隐私 开  或  /隐私 关'
              : '隐私模式：已关闭（群聊与私聊共用同一套记忆，不加载私聊专属记忆）\n用法：/隐私 开  或  /隐私 关',
          )
          return true
        }
        if (['on', '开', '开启', 'true', '1'].includes(rawArg)) {
          this.onUpdateSwitches?.({ privacyMode: true })
          await send('🔒 已开启隐私模式（即时生效）：私聊将启用专属记忆并按人隔离，群聊严禁泄露私聊内容。')
          return true
        }
        if (['off', '关', '关闭', 'false', '0'].includes(rawArg)) {
          this.onUpdateSwitches?.({ privacyMode: false })
          await send('🌐 已关闭隐私模式（即时生效）：群聊与私聊共用同一套记忆，不加载私聊专属记忆（原有文件保留不删）。')
          return true
        }
        await send('用法：/隐私  查看状态；/隐私 开  开启；/隐私 关  关闭。')
        return true
      }

      case 'voicetest':
      case '语音测试': {
        if (!isOwner) {
          await send('只有管理员可以执行语音测试。')
          return true
        }
        if (!this.onVoiceTest) {
          await send('当前实例未接入语音测试能力。')
          return true
        }
        const sample = args.join(' ').trim() || '你好，这是一条语音测试。'
        const res = await this.onVoiceTest(chat, sample, msg.replyTo?.messageId)
        if (res && res.ok) {
          await send(`✅ 语音测试成功（provider=${res.provider}，${res.bytes}B）`)
        } else {
          await send(`❌ 语音测试失败：${res?.message || '所有语音提供方均不可用'}`)
        }
        return true
      }

      case '重启':
      case 'restart': {
        if (!isOwner) {
          await send('只有管理员可以执行远程重启。')
          return true
        }
        if (!this.cfg?.ops?.restart?.enabled) {
          await send('当前实例未启用远程重启 DSH（ops.restart.enabled=false）。')
          return true
        }
        const provider = this.hub?.getRestartProvider?.()
        if (!provider) {
          await send('当前环境未注册 DSH 重启提供方（可通过 ctx.qq.registerRestartProvider 扩展注册）。')
          return true
        }
        const dataCwd = this.cfg.session.dataCwd
        const stamps = readRestartLog(dataCwd)
        const gate = canRestartNow(stamps, {
          maxPerHour: this.cfg.ops.restart.maxPerHour,
          minGapMs: this.cfg.ops.restart.minGapMs,
        })
        if (!gate.ok) {
          await send(gate.reason)
          return true
        }
        try {
          const res = await provider.restart({
            instanceId: this.cfg.instance.id,
            backendPid: process.pid,
            chatKey: msg.chatKey,
            chat,
            owner: msg.authorOpenid,
            dataCwd,
            reason: args.join(' ') || 'owner slash /重启',
          })
          if (!res?.ok) {
            await send(`重启未启动：${res?.message || '未知原因'}`)
          } else {
            recordRestart(dataCwd)
            await send('正在安排远程重启 DSH，请稍候（上线后会发回执）…')
          }
        } catch (err) {
          this.log.error('restartProvider.restart failed:', err?.message)
          await send(`重启触发失败：${err?.message || err}`)
        }
        return true
      }

      default: {
        // Check extension commands registered on ctx.qq hub.
        const ext = this.hub?.getCommand?.(this.cfg.instance.id, cmd)
        if (!ext) return false
        if (ext.ownerOnly && !isOwner) {
          await send('只有管理员可以使用该命令。')
          return true
        }
        if (ext.privateOnly && chat.kind !== 'user') {
          await send('该命令仅限私聊使用。')
          return true
        }
        try {
          const res = await ext.handler({ msg, args, chat, isOwner, reply: send, config: this.cfg })
          if (typeof res === 'string' && res.trim()) await send(res)
        } catch (err) {
          this.log.warn(`extension command /${cmd} failed:`, err?.message)
          await send(`命令执行失败：${err?.message || err}`)
        }
        return true
      }
    }
  }
}
