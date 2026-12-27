/**
 * `@gsskvn/dsh-qq` main plugin entry.
 *
 * Clean, zero-dependency ESM plugin for DeepSeek Harness (DSH 0.3.x / 0.4.x).
 * Optional services (`webServer`, `credentials`) are never placed in top-level
 * `inject` so headless or older hosts never stall during boot.
 */

import { Config, normalizeConfig } from './core/config.js'
import { getService } from './core/ctx.js'
import { createQqHub, getSharedHub } from './hub.js'
import { QqInstance } from './bridge/instance.js'
import { installStatusRoute } from './ops/status-route.js'
import { installHubTools } from './ops/tools.js'

export const name = '@gsskvn/dsh-qq'
export const inject = []
export { Config, normalizeConfig, createQqHub, QqInstance }

/** Alias of createQqHub kept for extension registry callers. */
export function createExtensionRegistry() {
  return createQqHub()
}

export function apply(ctx, rawConfig = {}) {
  let cfg
  try {
    cfg = Config(rawConfig)
  } catch (err) {
    console.error('[@gsskvn/dsh-qq] invalid config, instance disabled:', err?.message)
    return null
  }

  const existingQq = getService(ctx, 'qq')
  const logger = getService(ctx, 'logger')
  const hub = existingQq ?? getSharedHub(logger)
  if (ctx && typeof ctx.provide === 'function' && !existingQq) {
    try {
      ctx.provide('qq', hub)
    } catch {
      /* another instance or hub already provided ctx.qq */
    }
  }

  const disposeRoute = installStatusRoute(ctx, hub)
  const disposeTools = installHubTools(ctx, hub)
  const instance = new QqInstance({ ctx, config: cfg, hub })
  instance.initCore()
  void instance.start()

  // React to DSH credential updates automatically (stops old transport cleanly & reconnects).
  const { appIdRef, appSecretRef } = cfg.account.credentialRefs
  const credDisposers = []
  try {
    if (typeof ctx?.on === 'function') {
      const d = ctx.on('credentials/updated', (ref) => {
        if (ref && ref !== appIdRef && ref !== appSecretRef) return
        void instance.start({ forceRestart: true })
      })
      if (typeof d === 'function') credDisposers.push(d)
    }
    const remote = getService(ctx, 'remote')
    if (remote && typeof remote.$on === 'function') {
      const d = remote.$on('credentials/updated', (ref) => {
        if (typeof ref === 'string' && ref && ref !== appIdRef && ref !== appSecretRef) return
        void instance.start({ forceRestart: true })
      })
      if (typeof d === 'function') credDisposers.push(d)
    }
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['credentials'], () => {
        if (!instance._started) void instance.start()
      })
    }
  } catch {
    /* optional listener */
  }

  const cleanup = () => {
    while (credDisposers.length) {
      const d = credDisposers.pop()
      try { d?.() } catch { /* ignore */ }
    }
    disposeTools?.()
    disposeRoute?.()
    void instance.stop()
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => cleanup, `@gsskvn/dsh-qq:${cfg.instance.id}`)
  }

  return instance
}
