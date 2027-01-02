/**
 * Bridges Linxiq 1.0 PluginHost (M3.8) with the single local MCP Gateway (M3.1).
 *
 * - Reads live tools from running plugins via `pluginHost.status()` / `pluginHost.call()`
 * - Registers plugins dynamically into `mcpGateway` (which handles `wechat_*` -> `link_wechat_*`
 *   without double-prefixing and broadcasts `notifications/tools/list_changed`)
 * - Re-syncs whenever `pluginHost` emits `tools/list_changed` or plugins are enabled/disabled/uninstalled
 * - Enforces optional 24h Ed25519 entitlement lease check (`verifyPluginLease`) with online refresh
 *   (single-flight + failure cooldown), persisting via refreshLease, and 7-day offline grace fallback
 *   (signature is always verified; offline grace only tolerates expired exp, never forged tickets).
 */
import { verifyPluginLease, isLeaseAuthorityDenial } from './lease.js'

/**
 * Connect a `PluginHost` instance to `createLocalMcpGateway()` (`registerPlugin` / `unregisterPlugin`).
 *
 * @param {{
 *   pluginHost: {
 *     status: () => Promise<any>,
 *     call: (id: string, message: object, options?: object) => Promise<any>,
 *   },
 *   gateway: {
 *     registerPlugin: (plugin: { id: string, tools: any[], call: Function }) => void,
 *     unregisterPlugin: (id: string) => void,
 *   },
 *   getLease?: (pluginId: string) => any,
 *   leasePublicKeys?: Record<string, string>,
 *   userId?: () => string | undefined,
 *   deviceId?: () => string | undefined,
 * }} options
 */
export function bindPluginHostToMcpGateway({
  pluginHost,
  gateway,
  getLease,
  leasePublicKeys,
  userId = () => undefined,
  deviceId = () => undefined,
  refreshLease = null,
  leaseNow = () => Date.now(),
  refreshCooldownMs = 60_000,
  log = null,
}) {
  const registered = new Map()
  const leaseRequired = new Set()
  const deniedTicket = new Map()
  let issuedSnapshot = 0
  let appliedSnapshot = 0
  const forget = id => {
    if (registered.delete(id)) gateway.unregisterPlugin(id)
  }
  const refreshInFlight = new Map()
  const lastRefreshFailedAt = new Map()
  const lastWarnAt = new Map()

  const invalidLease = message => Object.assign(new Error(message), { code: 'PLUGIN_LEASE_INVALID' })
  const ticketOf = record => typeof record === 'string' ? record : record?.ticket

  // Read the persisted ticket and current identity on every admission. There is
  // no snapshot of rights in the handler and no WAN request on the call path.
  function localLease(pluginId) {
    let record
    try {
      if (typeof getLease !== 'function') return { allowed: true, refresh: false }
      record = getLease(pluginId)
      // Plugins without configured marketplace leases retain existing optional
      // lease behavior. Once seen, deleting a lease cannot make it optional.
      if (record != null) leaseRequired.add(pluginId)
      if (record == null) {
        if (!leaseRequired.has(pluginId)) return { allowed: true, refresh: false }
        throw invalidLease('Plugin entitlement lease is missing')
      }
      const ticket = ticketOf(record)
      const rejected = deniedTicket.get(pluginId)
      const refusal = isLeaseAuthorityDenial(record?.deniedCode) ? record.deniedCode : rejected && rejected.ticket === ticket ? rejected.code : null
      if (refusal) throw Object.assign(new Error('Plugin entitlement renewal was denied'), { code: refusal })
      const resolvedKeys = typeof leasePublicKeys === 'function' ? leasePublicKeys() : leasePublicKeys
      const pubKey = typeof resolvedKeys === 'string'
        ? resolvedKeys
        : (resolvedKeys?.[record?.keyId] ?? Object.values(resolvedKeys ?? {})[0])
      if (!pubKey) throw invalidLease('Plugin entitlement verification key is unavailable')

      // The verifier checks signature and identity even during the documented
      // seven-day offline grace. Its result indicates whether renewal is due.
      const result = verifyPluginLease(ticket, {
        publicKey: pubKey, pluginId, userId: userId(), deviceId: deviceId(),
        offline: true, now: leaseNow,
      })
      return { record, allowed: true, refresh: result.offlineGrace }
    } catch (error) {
      return { record, allowed: false, refresh: true, error: error?.code ? error : invalidLease('Plugin entitlement lease cannot be verified') }
    }
  }

  // Renewal remains single-flight with failure cooldown. The caller always
  // re-reads and verifies the current persisted ticket afterwards; a late
  // refresh's captured ticket/identity is never used for admission.
  function renewLease(pluginId, record) {
    if (typeof refreshLease !== 'function') return null
    const existing = refreshInFlight.get(pluginId)
    if (existing) return existing
    if (leaseNow() - (lastRefreshFailedAt.get(pluginId) ?? -Infinity) < refreshCooldownMs) return null
    const p = Promise.resolve()
      .then(() => refreshLease(pluginId, record))
      .then(() => {
        const current = localLease(pluginId)
        if (current.allowed && !current.refresh) lastRefreshFailedAt.delete(pluginId)
        else lastRefreshFailedAt.set(pluginId, leaseNow())
      })
      .catch(error => {
        // Offline grace tolerates loss of contact, not explicit refusal by
        // the authority. A genuinely new signed ticket can restore access.
        if (isLeaseAuthorityDenial(error?.code)) {
          deniedTicket.set(pluginId, { ticket: ticketOf(record), code: error.code })
        }
        lastRefreshFailedAt.set(pluginId, leaseNow())
      })
      .finally(() => { refreshInFlight.delete(pluginId) })
    refreshInFlight.set(pluginId, p)
    return p
  }

  function warnLease(pluginId) {
    const lastW = lastWarnAt.get(pluginId) ?? 0
    if (leaseNow() - lastW >= 300_000) {
      lastWarnAt.set(pluginId, leaseNow())
      try { log?.(`plugin mcp bridge: ${pluginId} lease invalid and refresh unavailable; withholding tools until a valid lease is available`) } catch {}
    }
  }

  async function sync() {
    const generation = ++issuedSnapshot
    let snapshot
    if (typeof pluginHost?.status === 'function') {
      snapshot = await pluginHost.status()
    } else if (typeof pluginHost?.owner === 'function') {
      snapshot = await pluginHost.owner({ action: 'status' }).catch(() => null)
    }
    const installed = snapshot?.installed ?? snapshot?.plugins ?? []
    // A stale status or lease promise must never re-register a removed plugin.
    // Only supersede an older sync once a newer status has actually returned.
    if (generation < appliedSnapshot) return { active: [...registered.keys()] }
    appliedSnapshot = generation
    const active = installed.filter(plugin => plugin.enabled && (plugin.running === true || plugin.state === 'ready'))
    const activeIds = new Set(active.map(plugin => plugin.id))
    for (const id of registered.keys()) if (!activeIds.has(id)) forget(id)

    function mount(plugin) {
      // A handler retained across remove/regrant cannot use the later mount.
      const mountToken = registered.get(plugin.id) ?? Symbol(plugin.id)
      const rawTools = Array.isArray(plugin.liveTools) && plugin.liveTools.length
        ? plugin.liveTools
        : (Array.isArray(plugin.tools) ? plugin.tools : [])
      const tools = rawTools.map(t => (typeof t === 'string'
        ? { name: t, description: `${plugin.name || plugin.title || plugin.id}: ${t}`, inputSchema: { type: 'object', properties: {} } }
        : {
          name: t.name,
          description: t.description || `${plugin.name || plugin.title || plugin.id}: ${t.name}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          ...(t.annotations ? { annotations: t.annotations } : {}),
        }))

      gateway.registerPlugin({
        id: plugin.id,
        // Only stable route/policy signals belong here; do not fingerprint
        // tokens, lease check times, process handles or diagnostics.
        catalogMetadata: {
          version: plugin.version,
          accessRevision: plugin.accessRevision ?? snapshot?.accessRevision,
          permissions: plugin.permissions,
          liveCatalog: Boolean(plugin.liveTools?.length),
          policies: Array.isArray(plugin.tools) ? plugin.tools.map(t => typeof t === 'string' ? { name: t } : {
            name: t.name, scope: t.scope, effect: t.effect, prepares: t.prepares, approval: t.approval,
          }) : [],
        },
        ...(typeof plugin.instructions === 'string' && plugin.instructions.trim()
          ? { instructions: plugin.instructions.trim() }
          : {}),
        tools,
        async call(toolName, args, ctx) {
          if (registered.get(plugin.id) !== mountToken) {
            throw Object.assign(new Error('Plugin registration is no longer active'), { code: 'PLUGIN_UNAVAILABLE' })
          }
          const admission = localLease(plugin.id)
          if (!admission.allowed) {
            forget(plugin.id)
            throw admission.error
          }
          ctx?.signal?.throwIfAborted()
          // The host separately revalidates current resource and write grants.
          const rpcMsg = {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: toolName, arguments: args ?? {} },
          }
          const response = typeof pluginHost.call === 'function'
            ? await pluginHost.call(plugin.id, rpcMsg, { signal: ctx?.signal })
            : typeof pluginHost.localRpc === 'function'
              ? await pluginHost.localRpc(`plugin:${plugin.id}`, rpcMsg, { connectionId: ctx?.sessionId || 'local-mcp' })
              : await pluginHost.rpc(
                { deviceId: deviceId() || 'local-mcp', connectionId: ctx?.sessionId || 'local-mcp', signal: ctx?.signal },
                `plugin:${plugin.id}`,
                rpcMsg,
              )
          if (response?.error) {
            throw Object.assign(
              new Error(response.error.message || 'Plugin tool call failed'),
              { code: response.error.code || 'PLUGIN_ERROR' },
            )
          }
          return response?.result ?? response
        },
      })
      registered.set(plugin.id, mountToken)
    }

    await Promise.all(active.map(async plugin => {
      // Withhold unverifiable tickets *before* beginning a possible network
      // refresh; healthy plugins and valid signed grace remain usable.
      let admission = localLease(plugin.id)
      if (admission.allowed) mount(plugin)
      else forget(plugin.id)
      if (!admission.refresh) return
      const pending = renewLease(plugin.id, admission.record)
      if (pending) {
        await pending
        if (generation !== appliedSnapshot) return
        admission = localLease(plugin.id)
      }
      if (admission.allowed) mount(plugin)
      else { forget(plugin.id); warnLease(plugin.id) }
    }))
    return { active: [...registered.keys()] }
  }

  return {
    sync,
    activePlugins: () => [...registered.keys()],
  }
}
