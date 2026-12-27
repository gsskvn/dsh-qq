/**
 * Singleton multi-instance hub for `@gsskvn/dsh-qq`.
 *
 * Exposes `ctx.qq` once per DSH host so multiple bot instances share one
 * extension surface without overwriting each other's `provide('qq')`.
 */

import { getService } from './core/ctx.js'

export const name = '@gsskvn/dsh-qq/hub'
export const inject = []

function matchesFilter(filter, meta) {
  if (!filter || typeof filter !== 'object') return true
  if (Array.isArray(filter.instanceIds) && filter.instanceIds.length > 0) {
    if (!filter.instanceIds.includes(meta?.instanceId)) return false
  }
  if (Array.isArray(filter.modes) && filter.modes.length > 0) {
    if (!filter.modes.includes(meta?.mode)) return false
  }
  return true
}

export function createQqHub({ logger = null } = {}) {
  const instances = new Map() // instanceId -> instance facade
  const appIdOwners = new Map() // appId -> instanceId

  const features = []
  const commands = new Map()
  const inboundTransformers = []
  const outboundFilters = []
  const ttsProviders = new Map()
  const storageProviders = []
  const dashboardSections = []
  let restartProvider = null

  const log = logger ?? {
    debug: () => {},
    info: () => {},
    warn: (...args) => console.warn('[@gsskvn/dsh-qq/hub]', ...args),
    error: (...args) => console.error('[@gsskvn/dsh-qq/hub]', ...args),
  }

  function addEntry(list, entry) {
    list.push(entry)
    return () => {
      const idx = list.indexOf(entry)
      if (idx >= 0) list.splice(idx, 1)
    }
  }

  function setMapEntry(map, key, val) {
    if (!key || typeof key !== 'string') throw new Error('Extension key must be a non-empty string')
    map.set(key, val)
    return () => {
      if (map.get(key) === val) map.delete(key)
    }
  }

  function getMeta(instanceId) {
    const inst = instances.get(instanceId)
    return inst ? { instanceId: inst.id, mode: inst.mode } : { instanceId, mode: undefined }
  }

  return {
    // ── Instance lifecycle & single-AppID mutex ──────────────────────────────
    claimAppId(appId, instanceId) {
      const key = String(appId || '').trim()
      if (!key) return () => {}
      const owner = appIdOwners.get(key)
      if (owner && owner !== instanceId) {
        throw new Error(
          `AppID "${key}" is already claimed by instance "${owner}". Only one WS connection per AppID is allowed.`,
        )
      }
      appIdOwners.set(key, instanceId)
      return () => {
        if (appIdOwners.get(key) === instanceId) appIdOwners.delete(key)
      }
    },

    registerInstance(instance) {
      if (!instance?.id || typeof instance.id !== 'string') {
        throw new Error('Instance requires a string id')
      }
      const existing = instances.get(instance.id)
      if (existing && existing !== instance) {
        throw new Error(`Instance id "${instance.id}" is already registered`)
      }
      instances.set(instance.id, instance)
      return () => {
        if (instances.get(instance.id) === instance) instances.delete(instance.id)
      }
    },

    getInstance(instanceId) {
      return instances.get(instanceId) || null
    },

    listInstances() {
      return [...instances.values()]
    },

    getStatusSnapshot() {
      return [...instances.values()].map((inst) => {
        if (typeof inst.getStatus === 'function') return inst.getStatus()
        return {
          instanceId: inst.id,
          mode: inst.mode || 'unknown',
          state: 'unknown',
          connectedAt: null,
          lastError: null,
          reconnectAttempt: 0,
          queueDepth: 0,
        }
      })
    },

    // ── Public proactive push API (replaces regex-based secret scripts) ──────
    async push(instanceId, chat, payload = {}) {
      const inst = instances.get(instanceId)
      if (!inst) throw new Error(`Unknown QQ instance "${instanceId}"`)
      if (typeof inst.push !== 'function') {
        throw new Error(`Instance "${instanceId}" does not support push()`)
      }
      return inst.push(chat, payload)
    },

    // ── Extension registration hooks (all return disposers) ──────────────────
    registerFeature(feature) {
      if (!feature?.id || typeof feature.id !== 'string') {
        throw new Error('Feature requires a string id')
      }
      return addEntry(features, { item: feature, filter: feature.filter ?? null })
    },

    registerCommand(cmd) {
      if (!cmd?.name || typeof cmd.name !== 'string' || typeof cmd.handler !== 'function') {
        throw new Error('Command requires a string name and handler function')
      }
      const normalized = {
        ...cmd,
        name: cmd.name.trim().replace(/^\//, '').toLowerCase(),
      }
      return setMapEntry(commands, normalized.name, { item: normalized, filter: cmd.filter ?? null })
    },

    registerInboundTransformer(fn, filter = null) {
      if (typeof fn !== 'function') throw new Error('Inbound transformer must be a function')
      return addEntry(inboundTransformers, { item: fn, filter })
    },

    registerOutboundFilter(fn, filter = null) {
      if (typeof fn !== 'function') throw new Error('Outbound filter must be a function')
      return addEntry(outboundFilters, { item: fn, filter })
    },

    registerTtsProvider(provider) {
      if (!provider?.id || typeof provider.synthesize !== 'function') {
        throw new Error('TTS provider requires id and synthesize()')
      }
      return setMapEntry(ttsProviders, provider.id, provider)
    },

    registerStorageProvider(provider, filter = null) {
      if (!provider || typeof provider !== 'object') {
        throw new Error('Storage provider must be an object')
      }
      return addEntry(storageProviders, { item: provider, filter })
    },

    registerRestartProvider(provider) {
      if (!provider?.id || typeof provider.restart !== 'function') {
        throw new Error('Restart provider requires id and restart()')
      }
      restartProvider = provider
      return () => {
        if (restartProvider === provider) restartProvider = null
      }
    },

    registerDashboardSection(section) {
      if (!section?.id || typeof section.id !== 'string' || typeof section.read !== 'function') {
        throw new Error('Dashboard section requires string id and read() function')
      }
      return addEntry(dashboardSections, { item: section, filter: section.filter ?? null })
    },

    async getDashboardSections(instanceId = null) {
      const meta = instanceId ? getMeta(instanceId) : null
      const out = []
      for (const entry of dashboardSections) {
        if (meta && !matchesFilter(entry.filter, meta)) continue
        try {
          const data = await entry.item.read({ instanceId })
          out.push({ id: entry.item.id, title: entry.item.title || entry.item.id, data })
        } catch (err) {
          out.push({ id: entry.item.id, title: entry.item.title || entry.item.id, error: String(err?.message || 'read failed') })
        }
      }
      return out
    },

    // ── Scoped queries & fail-soft hook runners ──────────────────────────────
    getFeatures(instanceId) {
      const meta = getMeta(instanceId)
      return features.filter((e) => matchesFilter(e.filter, meta)).map((e) => e.item)
    },

    getCommand(instanceId, cmdName) {
      const key = String(cmdName || '').trim().replace(/^\//, '').toLowerCase()
      const entry = commands.get(key)
      if (!entry) return null
      return matchesFilter(entry.filter, getMeta(instanceId)) ? entry.item : null
    },

    listCommands(instanceId) {
      const meta = getMeta(instanceId)
      const out = []
      for (const entry of commands.values()) {
        if (matchesFilter(entry.filter, meta)) out.push(entry.item)
      }
      return out
    },

    getTtsProvider(id) {
      return ttsProviders.get(id) || null
    },

    getStorageProvider(instanceId) {
      const meta = getMeta(instanceId)
      // Later registrations take priority if multiple match.
      for (let i = storageProviders.length - 1; i >= 0; i -= 1) {
        const entry = storageProviders[i]
        if (matchesFilter(entry.filter, meta)) return entry.item
      }
      return null
    },

    getRestartProvider() {
      return restartProvider
    },

    async runInboundTransformers(turnCtx, event) {
      const meta = { instanceId: turnCtx?.instanceId, mode: turnCtx?.mode }
      for (const entry of inboundTransformers) {
        if (!matchesFilter(entry.filter, meta)) continue
        try {
          await entry.item(turnCtx, event)
        } catch (err) {
          log.warn(`inboundTransformer failed (ignored): ${err?.message || err}`)
        }
      }
      for (const f of features) {
        if (typeof f.item.onInbound !== 'function') continue
        if (!matchesFilter(f.filter, meta)) continue
        try {
          await f.item.onInbound(turnCtx, event)
        } catch (err) {
          log.warn(`feature(${f.item.id}).onInbound failed (ignored): ${err?.message || err}`)
        }
      }
    },

    async runPromptAssemble(turnCtx, sections) {
      const meta = { instanceId: turnCtx?.instanceId, mode: turnCtx?.mode }
      let cur = Array.isArray(sections) ? [...sections] : []
      for (const f of features) {
        if (typeof f.item.onPromptAssemble !== 'function') continue
        if (!matchesFilter(f.filter, meta)) continue
        try {
          const next = await f.item.onPromptAssemble(turnCtx, cur)
          if (Array.isArray(next)) cur = next
        } catch (err) {
          log.warn(`feature(${f.item.id}).onPromptAssemble failed (ignored): ${err?.message || err}`)
        }
      }
      return cur
    },

    async runOutboundFilters(turnCtx, payload) {
      const meta = { instanceId: turnCtx?.instanceId, mode: turnCtx?.mode }
      let cur = payload
      for (const entry of outboundFilters) {
        if (!matchesFilter(entry.filter, meta)) continue
        try {
          const next = await entry.item(turnCtx, cur)
          if (next !== undefined) cur = next
        } catch (err) {
          log.warn(`outboundFilter failed (ignored): ${err?.message || err}`)
        }
      }
      for (const f of features) {
        if (typeof f.item.onOutbound !== 'function') continue
        if (!matchesFilter(f.filter, meta)) continue
        try {
          const next = await f.item.onOutbound(turnCtx, cur)
          if (next !== undefined) cur = next
        } catch (err) {
          log.warn(`feature(${f.item.id}).onOutbound failed (ignored): ${err?.message || err}`)
        }
      }
      return cur
    },

    async runTurnEnd(turnCtx, info) {
      const meta = { instanceId: turnCtx?.instanceId, mode: turnCtx?.mode }
      for (const f of features) {
        if (typeof f.item.onTurnEnd !== 'function') continue
        if (!matchesFilter(f.filter, meta)) continue
        try {
          await f.item.onTurnEnd(turnCtx, info)
        } catch (err) {
          log.warn(`feature(${f.item.id}).onTurnEnd failed (ignored): ${err?.message || err}`)
        }
      }
    },

    snapshot() {
      return {
        instances: [...instances.keys()],
        features: features.map((f) => f.item),
        commands: new Map([...commands.entries()].map(([k, v]) => [k, v.item])),
        inboundTransformers: inboundTransformers.map((e) => e.item),
        outboundFilters: outboundFilters.map((e) => e.item),
        ttsProviders: new Map(ttsProviders),
        storageProviders: storageProviders.map((e) => e.item),
        dashboardSections: dashboardSections.map((e) => e.item),
        restartProvider,
      }
    },
  }
}

const SHARED_HUB_SYMBOL = Symbol.for('@gsskvn/dsh-qq:shared-hub')

export function getSharedHub(logger) {
  if (!globalThis[SHARED_HUB_SYMBOL]) {
    globalThis[SHARED_HUB_SYMBOL] = createQqHub({ logger })
  }
  return globalThis[SHARED_HUB_SYMBOL]
}

export function apply(ctx) {
  const logger = getService(ctx, 'logger')
  const hub = getSharedHub(logger)
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide('qq', hub)
  }
  logger?.info?.('[@gsskvn/dsh-qq/hub] singleton ctx.qq service ready')
  return hub
}
