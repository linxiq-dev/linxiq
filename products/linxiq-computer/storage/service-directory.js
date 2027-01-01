/** Current 1.0 authenticated directory for the direct service channel. The SDK
 * supplies a verified peer deviceId, NOT an application-supplied userId.
 * Controller/companion devices are intentionally excluded from the ordinary
 * devices list: explicit includeCompanion=1 is necessary here. */
import { waitFor } from '../service-call-deadline.js'

const SERVICE_LIST_TTL = 15_000
// Direct TCP negotiation RPC has a 2500ms budget. Bound a directory lookup so
// failed/unreachable directory calls do not leave unbounded host-side work.
const DIRECTORY_TIMEOUT = 2000
const error = (code, message) => Object.assign(new Error(message), { code })
export const serviceDirectDenied = () => error('SERVICE_DIRECT_DENIED', '服务直连未获授权或不再可用')
export const serviceDirectUnavailable = () => error('SERVICE_DIRECT_UNAVAILABLE', '服务直连路径暂不可用')
const explicitDenialCodes = new Set(['SERVICE_DIRECT_DENIED','PERMISSION_DENIED','AUTH_INVALID','AUTH_REQUIRED','DEVICE_REVOKED','PAUSED'])
export const isServiceDirectDenial = error => explicitDenialCodes.has(error?.code)
const unavailable = () => error('SERVICE_DIRECT_DIRECTORY_UNAVAILABLE', '暂时无法核实服务直连授权')

export function createServiceDirectory({ server, token, enabled, device, check, fetch: request = globalThis.fetch }) {
  let generation = 0, servicesCache, ownerCache
  const pending = new Map()
  const snapshot = () => {
    if (!enabled() || !device() || !server()) throw serviceDirectDenied()
    return JSON.stringify([new URL(server()).origin, device(), generation])
  }
  const assertScope = scope => { if (snapshot() !== scope) throw serviceDirectDenied() }
  async function list(path, scope) {
    const key = scope + '\n' + path
    if (pending.has(key)) return pending.get(key).promise
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(DIRECTORY_TIMEOUT)])
    const row = { controller, promise: null }
    row.promise = (async () => {
      let response
      const discard = value => { try { value?.body?.cancel?.().catch(() => {}) } catch {} }
      try {
        const auth = await waitFor(signal, token)
        assertScope(scope)
        const url = new URL(path, server())
        response = await waitFor(signal, () => request(url, {
          redirect: 'error', headers: { authorization: 'Bearer ' + auth }, signal,
        }), discard)
        signal.throwIfAborted()
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) throw serviceDirectDenied()
          throw unavailable()
        }
        const body = await waitFor(signal, () => response.json())
        signal.throwIfAborted()
        assertScope(scope)
        if (!Array.isArray(body?.items)) throw unavailable()
        return body.items
      } catch (cause) {
        discard(response)
        if (isServiceDirectDenial(cause)) throw serviceDirectDenied()
        throw unavailable()
      } finally { if (pending.get(key) === row) pending.delete(key) }
    })()
    pending.set(key,row)
    return row.promise
  }

  function checkPeer(peer, directOnly) {
    if (!peer?.deviceId || !peer.connectionId || !peer.signal || peer.signal.aborted ||
        !enabled() || peer.organization || peer.assist ||
        (directOnly && !['LAN','P2P'].includes(peer.mode)) ||
        !check(peer,'services')) throw serviceDirectDenied()
  }

  async function authorize(peer, { directOnly = true } = {}) {
    checkPeer(peer, directOnly)
    const scope = snapshot()
    let rows
    try { rows = await waitFor(peer.signal, () => list('/api/v1/devices?includeCompanion=1',scope)) }
    catch (cause) { if(peer.signal.aborted) throw serviceDirectDenied(); throw cause }
    checkPeer(peer, directOnly)
    assertScope(scope)
    const exact = id => rows.filter(row => row?.id === id)
    const callers = exact(peer.deviceId), hosts = exact(device())
    // Canonical IDs only. Do not accept aliases, self-reported userId, unknown
    // roles, ambiguous rows or non-active devices. The response is scoped by
    // the host's server-validated credential and both devices must have the same owner.
    const caller=callers[0], owner=hosts[0]
    if (callers.length !== 1 || hosts.length !== 1 ||
        caller.role !== 'client' || owner.role !== 'host' ||
        caller.status !== 'active' || owner.status !== 'active' ||
        typeof caller.userId !== 'string' || !caller.userId || caller.userId !== owner.userId) throw serviceDirectDenied()
    ownerCache = { scope, userId:owner.userId }
    return caller.userId
  }

  /** Eligibility is not authorization. Services of a different owner retain
   * their independently authenticated HTTPS access, without attempting a
   * same-account device link to that publisher. */
  async function eligible(service) {
    if (typeof service?.userId !== 'string' || !service.userId) return false
    const scope = snapshot()
    if (ownerCache?.scope !== scope) {
      const rows = await list('/api/v1/devices?includeCompanion=1',scope)
      assertScope(scope)
      const hosts=rows.filter(row=>row?.id===device())
      const owner=hosts[0]
      if(hosts.length!==1 || owner.role!=='host' || owner.status!=='active' ||
          typeof owner.userId!=='string' || !owner.userId) throw serviceDirectDenied()
      ownerCache = { scope, userId:owner.userId }
    }
    return service.userId===ownerCache.userId
  }

  async function lookup(host, { fresh: force = false } = {}) {
    const wanted = String(host ?? '').toLowerCase()
    if (!wanted) throw serviceDirectDenied()
    const scope = snapshot()
    const fresh = !force && servicesCache?.scope === scope && Date.now() - servicesCache.at <= SERVICE_LIST_TTL
    const find = list => list.filter(row => String(row?.host ?? '').toLowerCase() === wanted)
    let matches = fresh ? find(servicesCache.items) : []
    // Refresh once even if a previously fresh list lacks a newly published
    // service. Never use the removed storage/service endpoint or stale data if refresh fails.
    if (!fresh || matches.length === 0) {
      const items = await list('/api/v1/services',scope)
      assertScope(scope)
      servicesCache = { scope, at:Date.now(), items }
      matches = find(items)
    }
    if (matches.length !== 1) throw serviceDirectDenied()
    const row=matches[0]
    if (typeof row.id !== 'string' || !row.id || typeof row.deviceId !== 'string' || !row.deviceId ||
        typeof row.userId !== 'string' || !row.userId || !Number.isSafeInteger(row.version) || row.version < 1 ||
        row.status !== 'active') throw serviceDirectDenied()
    return { ...row, device:row.deviceId, user:row.userId }
  }

  return { authorize, lookup, eligible, validatePeer: peer=>checkPeer(peer,false), clear() {
    generation++; servicesCache=undefined; ownerCache=undefined
    for (const row of pending.values()) row.controller.abort()
    pending.clear()
  } }
}
