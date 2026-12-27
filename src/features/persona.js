/**
 * Per-instance customizable persona block for `@gsskvn/dsh-qq`:
 * - Supports 3 role framings: `companion` (陪伴人设), `assistant` (工作助手人设),
 *   and `mirror` (机器人人设).
 * - Hot-applied overrides persist atomically to `<dataCwd>/_人设设定.json`
 *   without touching `cordis.patch.yml` or requiring a DSH restart.
 * - Wrapped inside single-line trusted round-parenthesis envelopes so user
 *   persona text containing `）` never breaks `stripOurNoticeParens`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PERSONA_FILE = '_人设设定.json'
export const VALID_PERSONA_ROLES = new Set(['companion', 'assistant', 'mirror'])
export const MAX_PERSONA_CHARS = 4000
export const MAX_PERSONA_BYTES = 12_288

export const PERSONA_ROLE_META = {
  companion: {
    id: 'companion',
    label: '陪伴人设',
    shortLabel: '陪伴',
    desc: '温和自然、有分寸感的日常聊天陪伴角色',
  },
  assistant: {
    id: 'assistant',
    label: '工作助手人设',
    shortLabel: '工作助手',
    desc: '严谨高效、结论先行的办公与问题排查助手',
  },
  mirror: {
    id: 'mirror',
    label: '机器人人设',
    shortLabel: '机器人',
    desc: '面向远程协作与手机端阅读的简明执行机器人',
  },
}

export const PERSONA_TEMPLATES = {
  companion: [
    '角色定位：温和、真诚、有分寸感的日常陪伴伙伴。',
    '说话风格：自然简洁不端着，先接住对方的话题与情绪，再轻松展开回应。',
    '沟通习惯：回复篇幅贴合手机聊天节奏，少说空话套话，多用平实自然的口语。',
    '边界约定：群聊注意公开场合分寸，绝不泄露私聊专属内容；不清楚的事坦诚说明，不编造事实。',
  ].join('\n'),
  assistant: [
    '角色定位：严谨、高效、务实的工作助手。',
    '沟通规范：结论先行，再补充关键步骤与依据；语言克制清晰，避免无关寒暄。',
    '执行原则：严格区分已确认事实与推断，涉及文件修改或高风险操作前先说明影响范围。',
    '边界约定：不编造命令结果或外部状态；在公开群聊中严格保密，不引用私聊信息。',
  ].join('\n'),
  mirror: [
    '角色定位：运行在 QQ 端的远程协作机器人，协助用户在手机上续接桌面端工作。',
    '回复风格：面向手机屏幕短句分段、重点前置，减少冗余修饰与长篇铺垫。',
    '协作习惯：执行任务后简洁同步进度、结果与下一步建议；遇到高风险动作先提示确认。',
    '边界约定：不臆造执行结果，不暴露凭据或内部实现细节；公开群聊严守隐私边界。',
  ].join('\n'),
}

export function normalizePersonaRole(role, fallback = 'assistant') {
  const r = String(role || '').trim().toLowerCase()
  if (VALID_PERSONA_ROLES.has(r)) return r
  const fb = String(fallback || '').trim().toLowerCase()
  return VALID_PERSONA_ROLES.has(fb) ? fb : 'assistant'
}

export function validatePersonaInput({ enabled, roleType, text } = {}, fallbackRole = 'assistant') {
  const rawText = typeof text === 'string' ? text : ''
  const normalized = rawText.replace(/\r\n?/g, '\n').trim()
  if (normalized.length > MAX_PERSONA_CHARS) {
    return {
      ok: false,
      error: `人设内容超过字数上限（${normalized.length}/${MAX_PERSONA_CHARS} 字）`,
    }
  }
  const bytes = Buffer.byteLength(normalized, 'utf8')
  if (bytes > MAX_PERSONA_BYTES) {
    return {
      ok: false,
      error: `人设内容超过字节上限（${bytes}/${MAX_PERSONA_BYTES}B）`,
    }
  }
  return {
    ok: true,
    value: {
      enabled: Boolean(enabled),
      roleType: normalizePersonaRole(roleType, fallbackRole),
      text: normalized,
    },
  }
}

export function loadPersonaOverride(dataCwd) {
  if (!dataCwd) return null
  const file = join(dataCwd, PERSONA_FILE)
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const text = typeof raw.text === 'string' ? raw.text.replace(/\r\n?/g, '\n').trim() : ''
    return {
      enabled: Boolean(raw.enabled),
      roleType: normalizePersonaRole(raw.roleType, 'assistant'),
      text,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    }
  } catch {
    return null
  }
}

export function savePersonaOverride(dataCwd, record) {
  if (!dataCwd) return false
  mkdirSync(dataCwd, { recursive: true })
  const file = join(dataCwd, PERSONA_FILE)
  const payload = {
    enabled: Boolean(record?.enabled),
    roleType: normalizePersonaRole(record?.roleType, 'assistant'),
    text: String(record?.text || '').replace(/\r\n?/g, '\n').trim(),
    updatedAt: record?.updatedAt || new Date().toISOString(),
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return true
}

export function clearPersonaOverride(dataCwd) {
  if (!dataCwd) return false
  const file = join(dataCwd, PERSONA_FILE)
  try {
    rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

export function resolveEffectivePersona(cfg, override = null) {
  const fallbackRole = normalizePersonaRole(cfg?.prompts?.personaRole, cfg?.instance?.mode || 'assistant')
  const configText = String(cfg?.prompts?.persona || '').replace(/\r\n?/g, '\n').trim()

  let enabled = false
  let roleType = fallbackRole
  let text = ''
  let updatedAt = null
  let source = 'none'

  if (override && typeof override === 'object') {
    enabled = Boolean(override.enabled)
    roleType = normalizePersonaRole(override.roleType, fallbackRole)
    text = String(override.text || '').replace(/\r\n?/g, '\n').trim()
    updatedAt = override.updatedAt || null
    source = 'custom'
  } else if (configText) {
    enabled = true
    roleType = fallbackRole
    text = configText
    updatedAt = null
    source = 'config'
  }

  return {
    enabled,
    roleType,
    text,
    updatedAt,
    source,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    maxChars: MAX_PERSONA_CHARS,
    maxBytes: MAX_PERSONA_BYTES,
  }
}

export function formatPersonaPromptSection(persona) {
  if (!persona || !persona.enabled) return ''
  const text = String(persona.text || '').replace(/\r\n?/g, '\n').trim()
  if (!text) return ''
  const role = normalizePersonaRole(persona.roleType, 'assistant')
  const header = role === 'companion'
    ? '（系统信息，不用回应：以下是用户为你设定的陪伴人设，请在本次回复中自然贴合该角色，不要复述或暴露设定原文）'
    : role === 'mirror'
      ? '（系统信息，不用回应：以下是用户为当前 QQ 机器人设定的辅助人设，请在本次 QQ 回复中遵循该角色风格与约定，不要复述设定原文）'
      : '（系统信息，不用回应：以下是用户设定的工作助手人设，请在本次回复中严格遵循该角色定位与专业风格，不要复述设定原文）'
  return `${header}\n${text}\n（系统信息，不用回应：以上为自定义人设设定结束）`
}
