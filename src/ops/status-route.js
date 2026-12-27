/**
 * Optional read-only HTTP routes registered via `ctx.inject(['webServer'], ...)`.
 *
 * - Singleton per Hub with reference counting so unloading one instance never
 *   removes routes for remaining instances.
 * - NEVER added to top-level `inject` so headless/older hosts never block.
 * - Enforces same-origin/loopback guard and `Cache-Control: no-store`.
 * - Never returns secrets, tokens, or stack traces.
 */

import { getService } from '../core/ctx.js'
import {
  getInstanceDashboardStatus,
  getInstanceHealth,
  getInstanceIdentities,
  getInstanceMemories,
  getInstanceStickers,
  runReadOnlyProbe,
} from './diagnostics.js'
import { checkSendable, verifyRealPath } from './tools.js'
import { PERSONA_ROLE_META, PERSONA_TEMPLATES } from '../features/persona.js'

export const API_PREFIX = '/plugins/dsh-qq/api'
export const STATUS_ROUTE_PATH = `${API_PREFIX}/status`
export const HEALTH_ROUTE_PATH = `${API_PREFIX}/health`
export const MEMORIES_ROUTE_PATH = `${API_PREFIX}/memories`
export const STICKERS_ROUTE_PATH = `${API_PREFIX}/stickers`
export const IDENTITIES_ROUTE_PATH = `${API_PREFIX}/identities`
export const PROBE_ROUTE_PATH = `${API_PREFIX}/probe`
export const SWITCHES_ROUTE_PATH = `${API_PREFIX}/switches`
export const PERSONA_ROUTE_PATH = `${API_PREFIX}/persona`
export const CREDENTIALS_ROUTE_PATH = `${API_PREFIX}/credentials`
export const MEMORY_ARCHIVE_ROUTE_PATH = `${API_PREFIX}/memory-archive`
export const VOICE_PREVIEW_ROUTE_PATH = `${API_PREFIX}/voice-preview`
export const VOICE_TEST_ROUTE_PATH = `${API_PREFIX}/voice-test`
export const PUSH_ROUTE_PATH = `${API_PREFIX}/push`

const TARGET_ID_RE = /^[A-Za-z0-9_-]{4,128}$/

const routeStateByHub = new WeakMap() // hub -> { refCount, disposers }

function isLoopbackHost(value) {
  const s = String(value || '').toLowerCase()
  return s === 'localhost'
    || s.startsWith('localhost:')
    || s === '127.0.0.1'
    || s.startsWith('127.0.0.1:')
    || s === '[::1]'
    || s.startsWith('[::1]:')
}

export function isSameOriginOrLoopback(req) {
  const origin = req?.headers?.origin
  const host = req?.headers?.host
  if (!origin) return true
  try {
    const u = new URL(origin)
    if (host && u.host.toLowerCase() === String(host).toLowerCase()) return true
    return isLoopbackHost(u.host)
  } catch {
    return false
  }
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function selectInstances(hub, req) {
  let targetId = ''
  try {
    const u = new URL(req?.url || '/', 'http://localhost')
    targetId = String(u.searchParams.get('instance') || '').trim()
  } catch {
    targetId = ''
  }
  const all = typeof hub.listInstances === 'function' ? hub.listInstances() : []
  if (!targetId) return all
  return all.filter((i) => i.id === targetId)
}

function wrapReadRoute(handler) {
  return async (req, res) => {
    if (req?.method && req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isSameOriginOrLoopback(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    try {
      const data = await handler(req)
      sendJson(res, 200, { ok: true, plugin: '@gsskvn/dsh-qq', time: new Date().toISOString(), ...data })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err?.message || 'internal error').slice(0, 160) })
    }
  }
}

function readJsonBody(req, maxBytes = 32 * 1024) {
  if (req && req.body !== undefined) {
    if (req.body && typeof req.body === 'object') return Promise.resolve(req.body)
    if (typeof req.body === 'string') {
      try { return Promise.resolve(JSON.parse(req.body)) } catch { return Promise.reject(new Error('invalid JSON body')) }
    }
  }
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        done = true
        reject(new Error('request body too large'))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function wrapWriteRoute(handler) {
  return async (req, res) => {
    if (req?.method && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isSameOriginOrLoopback(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    const contentType = String(req?.headers?.['content-type'] || req?.headers?.['Content-Type'] || '').toLowerCase()
    if (!contentType.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err?.message || 'invalid body').slice(0, 160) })
      return
    }
    try {
      const result = await handler(body, req)
      const status = result?.statusCode || 200
      const payload = result?.body || result
      sendJson(res, status, status >= 400 ? { ok: false, ...payload } : { ok: true, plugin: '@gsskvn/dsh-qq', time: new Date().toISOString(), ...payload })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err?.message || 'internal error').slice(0, 160) })
    }
  }
}

export function installStatusRoute(ctx, hub) {
  if (!ctx || typeof ctx.inject !== 'function' || !hub) return () => {}

  let state = routeStateByHub.get(hub)
  if (!state) {
    state = { refCount: 0, disposers: null }
    routeStateByHub.set(hub, state)
  }
  state.refCount += 1

  if (!state.disposers) {
    const attach = (scopedCtx) => {
      if (state.disposers || state.refCount <= 0) return
      const webServer = getService(scopedCtx, 'webServer')
      if (!webServer || typeof webServer.register !== 'function') return
      const disposers = []
      const reg = (path, handler) => {
        try {
          const d = webServer.register({ kind: 'exact', method: 'GET', path, handler: wrapReadRoute(handler) })
          if (typeof d === 'function') disposers.push(d)
        } catch {
          /* optional decorative route must never fail plugin boot */
        }
      }
      const regPost = (path, handler) => {
        try {
          const d = webServer.register({ kind: 'exact', method: 'POST', path, handler: wrapWriteRoute(handler) })
          if (typeof d === 'function') disposers.push(d)
        } catch {
          /* optional route must never fail plugin boot */
        }
      }

      reg(STATUS_ROUTE_PATH, async (req) => {
        const list = selectInstances(hub, req)
        const instances = list.length
          ? list.map((inst) => getInstanceDashboardStatus(inst))
          : (hub.getStatusSnapshot?.() || [])
        const extraSections = typeof hub.getDashboardSections === 'function'
          ? await hub.getDashboardSections(list.length === 1 ? list[0].id : null)
          : []
        return { instances, extraSections }
      })

      reg(HEALTH_ROUTE_PATH, async (req) => ({
        instances: selectInstances(hub, req).map((inst) => getInstanceHealth(inst)),
      }))

      reg(MEMORIES_ROUTE_PATH, async (req) => ({
        instances: selectInstances(hub, req).map((inst) => getInstanceMemories(inst)),
      }))

      reg(STICKERS_ROUTE_PATH, async (req) => ({
        instances: selectInstances(hub, req).map((inst) => getInstanceStickers(inst)),
      }))

      reg(IDENTITIES_ROUTE_PATH, async (req) => ({
        instances: selectInstances(hub, req).map((inst) => getInstanceIdentities(inst)),
      }))

      reg(PROBE_ROUTE_PATH, async (req) => {
        const list = selectInstances(hub, req)
        const results = []
        for (const inst of list) results.push(await runReadOnlyProbe(inst))
        return { results }
      })

      reg(SWITCHES_ROUTE_PATH, async (req) => ({
        instances: selectInstances(hub, req)
          .map((inst) => (typeof inst.getFeatureSwitches === 'function' ? inst.getFeatureSwitches() : null))
          .filter(Boolean),
      }))

      reg(PERSONA_ROUTE_PATH, async (req) => ({
        instances: selectInstances(hub, req)
          .map((inst) => (typeof inst.getPersonaState === 'function' ? inst.getPersonaState() : null))
          .filter(Boolean),
        roles: PERSONA_ROLE_META,
        templates: PERSONA_TEMPLATES,
      }))

      reg(CREDENTIALS_ROUTE_PATH, async (req) => {
        const instances = []
        for (const inst of selectInstances(hub, req)) {
          if (typeof inst.getCredentialStatus === 'function') {
            instances.push(await inst.getCredentialStatus())
          }
        }
        return { instances }
      })

      regPost(SWITCHES_ROUTE_PATH, async (body) => {
        const instanceId = String(body?.instanceId || '').trim()
        if (!instanceId) {
          return { statusCode: 400, body: { error: 'instanceId is required' } }
        }
        const all = typeof hub.listInstances === 'function' ? hub.listInstances() : []
        const inst = all.find((i) => i.id === instanceId)
        if (!inst) {
          return { statusCode: 404, body: { error: `instance "${instanceId}" not found` } }
        }
        if (body?.reset === true) {
          if (typeof inst.resetFeatureSwitches !== 'function') {
            return { statusCode: 400, body: { error: 'instance does not support resetFeatureSwitches' } }
          }
          return { body: { instance: inst.resetFeatureSwitches() } }
        }
        if (!body?.switches || typeof body.switches !== 'object' || Array.isArray(body.switches)) {
          return { statusCode: 400, body: { error: 'switches object is required' } }
        }
        if (typeof inst.updateFeatureSwitches !== 'function') {
          return { statusCode: 400, body: { error: 'instance does not support updateFeatureSwitches' } }
        }
        return { body: { instance: inst.updateFeatureSwitches(body.switches) } }
      })

      const findInstance = (body) => {
        const instanceId = String(body?.instanceId || '').trim()
        if (!instanceId) return { error: { statusCode: 400, body: { error: 'instanceId is required' } } }
        const all = typeof hub.listInstances === 'function' ? hub.listInstances() : []
        const inst = all.find((i) => i.id === instanceId)
        if (!inst) return { error: { statusCode: 404, body: { error: `instance "${instanceId}" not found` } } }
        return { instanceId, inst }
      }

      regPost(PERSONA_ROUTE_PATH, async (body) => {
        const found = findInstance(body)
        if (found.error) return found.error
        const { inst } = found
        if (body?.reset === true) {
          if (typeof inst.resetPersona !== 'function') {
            return { statusCode: 400, body: { error: 'instance does not support resetPersona' } }
          }
          const res = inst.resetPersona()
          return { body: { instance: res.persona } }
        }
        if (typeof inst.updatePersona !== 'function') {
          return { statusCode: 400, body: { error: 'instance does not support updatePersona' } }
        }
        const res = inst.updatePersona({
          enabled: body?.enabled,
          roleType: body?.roleType,
          text: body?.text,
        })
        if (!res?.ok) {
          return { statusCode: res?.statusCode || 400, body: { error: res?.error || 'persona save failed' } }
        }
        return { body: { instance: res.persona } }
      })

      regPost(CREDENTIALS_ROUTE_PATH, async (body) => {
        const found = findInstance(body)
        if (found.error) return found.error
        const { inst } = found
        if (body?.clear === true) {
          if (typeof inst.clearCredentials !== 'function') {
            return { statusCode: 400, body: { error: 'instance does not support clearCredentials' } }
          }
          const res = await inst.clearCredentials()
          if (!res?.ok) {
            return { statusCode: res?.statusCode || 503, body: { error: res?.error || 'clear credentials failed' } }
          }
          return { body: { instance: res.instance } }
        }
        if (typeof inst.saveCredentials !== 'function') {
          return { statusCode: 400, body: { error: 'instance does not support saveCredentials' } }
        }
        const res = await inst.saveCredentials({
          appId: body?.appId,
          appSecret: body?.appSecret,
        })
        if (!res?.ok) {
          return { statusCode: res?.statusCode || 400, body: { error: res?.error || 'save credentials failed' } }
        }
        return { body: { started: res.started, probe: res.probe || null, instance: res.instance } }
      })

      regPost(MEMORY_ARCHIVE_ROUTE_PATH, async (body) => {
        const found = findInstance(body)
        if (found.error) return found.error
        const { instanceId, inst } = found
        if (typeof inst.archiveMemoryNow !== 'function') {
          return { statusCode: 400, body: { error: 'instance does not support archiveMemoryNow' } }
        }
        const res = await inst.archiveMemoryNow()
        if (!res?.ok) {
          return { statusCode: res?.statusCode || 500, body: { error: res?.message || 'memory archive failed' } }
        }
        return { body: { instanceId, archived: res.archived, archives: res.archives } }
      })

      regPost(VOICE_PREVIEW_ROUTE_PATH, async (body) => {
        const found = findInstance(body)
        if (found.error) return found.error
        const { instanceId, inst } = found
        if (typeof inst.previewVoice !== 'function') {
          return { statusCode: 400, body: { error: 'instance does not support previewVoice' } }
        }
        const text = String(body?.text || '').trim()
        const provider = String(body?.provider || '').trim()
        const res = await inst.previewVoice(text, { provider })
        if (!res?.ok) {
          return { statusCode: res?.statusCode || 502, body: { error: res?.message || 'voice preview failed' } }
        }
        return { body: { instanceId, ...res } }
      })

      regPost(VOICE_TEST_ROUTE_PATH, async (body) => {
        const found = findInstance(body)
        if (found.error) return found.error
        const { instanceId, inst } = found
        const ownerId = inst.cfg?.access?.ownerOpenids?.[0] || ''
        if (!ownerId) {
          return { statusCode: 400, body: { error: '当前实例未配置管理员 openid' } }
        }
        if (!inst.qqapi) {
          return { statusCode: 503, body: { error: '当前实例 QQApi 未启动' } }
        }
        const maxChars = Number(inst.cfg?.voice?.maxChars) || 160
        const text = String(body?.text || '').trim() || '你好，这是一条语音测试。'
        if (text.length > maxChars) {
          return { statusCode: 400, body: { error: `测试文本超过上限（${maxChars} 字）` } }
        }
        const provider = String(body?.provider || '').trim()
        if (typeof inst._runVoiceTest !== 'function') {
          return { statusCode: 400, body: { error: 'instance does not support _runVoiceTest' } }
        }
        const chat = { kind: 'user', id: ownerId, chatKey: `qq:user:${ownerId}` }
        const res = await inst._runVoiceTest(chat, text, undefined, { provider })
        if (!res?.ok) {
          return { statusCode: 502, body: { error: res?.message || 'voice test failed' } }
        }
        return { body: { instanceId, provider: res.provider, bytes: res.bytes } }
      })

      regPost(PUSH_ROUTE_PATH, async (body) => {
        const found = findInstance(body)
        if (found.error) return found.error
        const { instanceId, inst } = found
        const targetType = String(body?.targetType || 'owner').trim().toLowerCase()
        const targetId = String(body?.targetId || '').trim()
        const ownerOpenids = Array.isArray(inst.cfg?.access?.ownerOpenids) ? inst.cfg.access.ownerOpenids : []
        const allowFrom = Array.isArray(inst.cfg?.access?.allowFrom) ? inst.cfg.access.allowFrom : []
        const groupAllowFrom = Array.isArray(inst.cfg?.access?.groupAllowFrom) ? inst.cfg.access.groupAllowFrom : []

        let chat = null
        if (targetType === 'owner') {
          const ownerId = ownerOpenids[0] || ''
          if (!ownerId) return { statusCode: 400, body: { error: '当前实例未配置管理员 openid' } }
          chat = { kind: 'user', id: ownerId, chatKey: `qq:user:${ownerId}` }
        } else if (targetType === 'user') {
          if (!TARGET_ID_RE.test(targetId)) {
            return { statusCode: 400, body: { error: '无效的用户 openid 格式' } }
          }
          if (!ownerOpenids.includes(targetId) && !allowFrom.includes(targetId) && !allowFrom.includes('*')) {
            return { statusCode: 403, body: { error: '目标用户不在当前实例白名单内' } }
          }
          chat = { kind: 'user', id: targetId, chatKey: `qq:user:${targetId}` }
        } else if (targetType === 'group') {
          if (!TARGET_ID_RE.test(targetId)) {
            return { statusCode: 400, body: { error: '无效的群聊 openid 格式' } }
          }
          if (!groupAllowFrom.includes(targetId) && !groupAllowFrom.includes('*')) {
            return { statusCode: 403, body: { error: '目标群聊不在当前实例白名单内' } }
          }
          chat = { kind: 'group', id: targetId, chatKey: `qq:group:${targetId}` }
        } else {
          return { statusCode: 400, body: { error: `不支持的 targetType：${targetType}` } }
        }

        if (!inst.qqapi) {
          return { statusCode: 503, body: { error: '当前实例 QQApi 未启动' } }
        }

        const filePath = String(body?.filePath || '').trim()
        let payload
        let sentType
        if (filePath) {
          const roots = [
            inst.cfg?.session?.cwd,
            ...(Array.isArray(inst.cfg?.session?.allowedSendDirs) ? inst.cfg.session.allowedSendDirs : []),
          ].filter(Boolean)
          const lex = checkSendable(filePath, roots)
          if (!lex.ok) return { statusCode: 400, body: { error: lex.reason } }
          const real = verifyRealPath(lex.full, lex.matchedRoot)
          if (!real.ok) return { statusCode: 400, body: { error: real.reason } }
          const mk = ['file', 'image', 'audio'].includes(body?.mediaKind) ? body.mediaKind : 'file'
          const fileName = String(body?.fileName || '').trim() || undefined
          if (mk === 'image') payload = { imagePath: real.real, fileName }
          else if (mk === 'audio') payload = { audioPath: real.real, fileName }
          else payload = { filePath: real.real, fileName }
          sentType = mk
        } else {
          const cleanText = String(body?.text || '').trim()
          if (!cleanText) return { statusCode: 400, body: { error: '消息内容或本地文件路径至少填一项' } }
          if (cleanText.length > 4000) return { statusCode: 400, body: { error: '文字消息不能超过 4000 字' } }
          payload = { text: cleanText }
          sentType = 'text'
        }

        const res = await inst.push(chat, payload)
        if (!res) {
          return { statusCode: 502, body: { error: '发送失败（可能受 QQ 主动消息配额限制或平台拒绝，请查看 _发送留痕.log）' } }
        }
        return {
          body: {
            instanceId,
            targetKind: chat.kind,
            targetId: chat.id,
            sentType,
            msgId: res?.id || null,
          },
        }
      })

      state.disposers = disposers
    }
    ctx.inject(['webServer'], attach)
  }

  let released = false
  return () => {
    if (released) return
    released = true
    state.refCount = Math.max(0, state.refCount - 1)
    if (state.refCount === 0 && Array.isArray(state.disposers)) {
      for (const d of state.disposers) {
        try { d() } catch { /* ignore */ }
      }
      state.disposers = null
    }
  }
}
