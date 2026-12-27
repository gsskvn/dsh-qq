/**
 * Cordis 4 strict-proxy-safe service accessor.
 *
 * In Cordis 4, reading `ctx.<service>` directly on a context that did NOT list
 * `<service>` in `inject` throws `cannot get property "<service>" without inject`.
 * Calling `ctx.get('<service>')` safely returns `undefined` when unavailable.
 * For plain mock objects without `get()`, fall back to direct property lookup.
 */

export function getService(ctx, name) {
  if (!ctx || !name) return null
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(name) ?? null
    } catch {
      return null
    }
  }
  return ctx[name] ?? null
}
