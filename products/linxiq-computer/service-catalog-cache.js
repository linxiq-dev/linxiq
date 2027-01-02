// One authenticated directory per account/server. A directory miss refreshes metadata, never the business request.
import { checkServiceDeadline, waitFor } from './service-call-deadline.js'

const changed = () => Object.assign(new Error('服务目录已变化，请重新调用'), { code: 'SERVICE_DIRECTORY_CHANGED' })

export function createServiceCatalogCache({ scope, load, ttlMs, now = () => performance.now() }) {
  let currentScope, generation = 0, snapshot, pending

  function invalidate() {
    generation++
    snapshot = undefined
    const retired = pending
    pending = undefined
    retired?.controller.abort(changed())
  }

  function identity() {
    const key = scope()
    if (key !== currentScope) { invalidate(); currentScope = key }
    return key
  }

  function cached(key) {
    return snapshot?.key === key && now() - snapshot.at < ttlMs ? snapshot.items : undefined
  }

  async function fresh(key, signal) {
    checkServiceDeadline(signal)
    const gen = generation
    const checkIdentity = () => {
      if (gen !== generation || key !== scope()) throw changed()
    }
    let flight = pending
    if (!flight) {
      flight = { controller: new AbortController(), waiters: 0 }
      pending = flight
      const shared = flight.controller.signal
      flight.promise = Promise.resolve().then(() => {
        shared.throwIfAborted()
        checkIdentity()
        return load(shared, checkIdentity)
      }).then(items => {
        shared.throwIfAborted()
        checkIdentity()
        snapshot = { key, items, at: now() }
        return items
      }, error => {
        if (pending === flight && (error?.httpStatus === 401 || error?.httpStatus === 403)) snapshot = undefined
        throw error
      }).finally(() => { if (pending === flight) pending = undefined })
      // The only waiter can abort even before waitFor attaches to this promise.
      flight.promise.catch(() => {})
    }
    flight.waiters++
    try {
      const items = await waitFor(signal, () => flight.promise)
      checkServiceDeadline(signal)
      checkIdentity()
      return items
    } finally {
      if (--flight.waiters === 0 && pending === flight) {
        pending = undefined
        flight.controller.abort()
      }
    }
  }

  return {
    invalidate,
    captureIdentity() {
      const key = identity(), gen = generation
      return () => {
        if (identity() !== key || generation !== gen) throw changed()
      }
    },
    async list(signal) {
      checkServiceDeadline(signal)
      const key = identity()
      return cached(key) ?? fresh(key, signal)
    },
    async find(select, signal) {
      checkServiceDeadline(signal)
      const key = identity(), items = cached(key)
      const hit = items && select(items)
      if (hit) return hit
      // Cold/expired: one read. Cached miss: also exactly one read, joined by concurrent callers.
      return select(await fresh(key, signal))
    },
  }
}
