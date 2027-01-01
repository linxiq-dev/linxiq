import { PassThrough } from 'node:stream'
import { linesOf } from './lines.js'
import { serveLocalMcp } from './local-mcp.js'
import { retiredToolMessage } from './mcp-validate.js'

const DEFAULT_ALLOWED_TOOLS = Object.freeze([
  'link_devices', 'link_computer', 'link_command', 'link_files', 'link_browser', 'link_browser_profiles',
  'link_assist', 'link_preview', 'link_feedback', 'link_flows', 'link_secrets', 'link_services',
  'link_canvas', 'link_plugin_events',
])
const RETIRED_TOOLS = new Set(['link_conventions', 'link_wechat_watch', 'link_ssh', 'link_agent', 'link_jev', 'link_mcp_hub', 'link_vault', 'link_env'])
// A request can abandon session creation without cancelling the shared session opening.
function untilAborted(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) { promise.catch(() => {}); return Promise.reject(signal.reason) }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
const DEVICE_TOOL_NAME = /^link_[a-z][a-z0-9_]{1,127}$/

/** Pure tool permission rule shared by list/call (explicit allowedTools replaces the default allowlist). */
export function isMcpDeviceToolPermitted(name, allowedTools) {
  if (allowedTools) return new Set(allowedTools).has(name)
  return DEFAULT_ALLOWED_TOOLS.includes(name) || (typeof name === 'string' && DEVICE_TOOL_NAME.test(name) && !RETIRED_TOOLS.has(name))
}

/**
 * The retained account-device tools inside the sole 1.0 MCP gateway.
 *
 * Each gateway session gets the existing local-MCP state machine (operator/task state, browser resume,
 * request-ID deduplication and OWN_UI enforcement), without exposing retired legacy surfaces.
 * The gateway owns HTTP security, cloud-drive context and the new v1 storage/vault tools.
 */
export function createMcpDeviceTools({ controller, version, masterName, masterId, masterDeviceId, previewFactory, allowedTools } = {}) {
  const permitted = name => isMcpDeviceToolPermitted(name, allowedTools)
  const sessions = new Map()
  const sessionConfigs = new Map() // sessionId -> { clientName, capabilities }
  const listeners = new Set()
  let cacheGeneration = 0
  let warmCatalog = null // in-process warm snapshot shared across MCP sessions (never written to disk)
  const sharedCache = {
    get: () => (warmCatalog && Date.now() - warmCatalog.at < 120_000 ? warmCatalog : null),
    getGeneration: () => cacheGeneration,
    invalidate: () => { cacheGeneration++; warmCatalog = null },
    set: (snap, generation) => { if (generation === cacheGeneration) warmCatalog = snap },
  }

  async function open(sessionId, agentLabel) {
    const cfg = sessionConfigs.get(sessionId)
    const capabilities = cfg?.capabilities && typeof cfg.capabilities === 'object' ? cfg.capabilities : {}
    const input = new PassThrough(), output = new PassThrough()
    const pending = new Map(), calls = new Map()
    let nextId = 0, closed = false
    const REFRESH_BACKOFF_MS = [2_000, 5_000, 10_000]
    let refreshTimer = null, lastToolNames = null, refreshScheduled = false
    const permittedTools = listed => (listed?.tools ?? []).filter(tool => permitted(tool?.name))
    const namesOf = tools => new Set(tools.map(tool => tool?.name).filter(name => typeof name === 'string'))
    const sameNames = (a, b) => !!a && a.size === b.size && [...b].every(name => a.has(name))
    const scheduleInitialRefresh = (incomplete = false, attempt = 0) => {
      if (closed) return
      if (attempt === 0 && refreshScheduled) return
      refreshScheduled = true
      const delayMs = incomplete ? REFRESH_BACKOFF_MS[Math.min(attempt, REFRESH_BACKOFF_MS.length - 1)] : 4_000
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        if (closed) return
        request('tools/list', {}).then(listed => {
          if (closed) return
          const nextNames = namesOf(permittedTools(listed))
          const changed = !sameNames(lastToolNames, nextNames)
          lastToolNames = nextNames
          if (changed) {
            const message = { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} }
            for (const listener of listeners) listener(sessionId, message)
          }
          const stillIncomplete = listed?._meta?.['linxiq.com/discovery']?.complete === false
          if (stillIncomplete && attempt + 1 < REFRESH_BACKOFF_MS.length) {
            scheduleInitialRefresh(true, attempt + 1)
          }
        }).catch(() => {})
      }, delayMs)
      refreshTimer.unref?.()
    }
    const sessionController = { ...controller, agentName: agentLabel }
    // Resource subscriptions are shared by the gateway's one account controller,
    // but each MCP session remains a distinct holder and notification recipient.
    if (typeof controller.subscribeResource === 'function') {
      sessionController.subscribeResource = (deviceId, connector, uri, options) =>
        controller.subscribeResource(sessionId, deviceId, connector, uri, options)
    }
    if (typeof controller.unsubscribeResource === 'function') {
      sessionController.unsubscribeResource = (deviceId, connector, uri, options) =>
        controller.unsubscribeResource(sessionId, deviceId, connector, uri, options)
    }
    if (typeof controller.onResourceNotification === 'function') {
      sessionController.onResourceNotification = listener => controller.onResourceNotification(sessionId, listener)
    }
    const preview = previewFactory?.(agentLabel)
    const served = serveLocalMcp({ controller: sessionController, version, masterName, masterId, masterDeviceId, preview, sharedCache, input, output })
    const fail = error => {
      for (const [, entry] of pending) { clearTimeout(entry.timer); entry.reject(error) }
      pending.clear()
    }
    const reader = (async () => {
      try {
        for await (const line of linesOf(output)) {
          let message
          try { message = JSON.parse(line) } catch { continue }
          if (message.id !== undefined && pending.has(message.id)) {
            const entry = pending.get(message.id)
            pending.delete(message.id)
            clearTimeout(entry.timer)
            if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
            else entry.resolve(message.result)
          } else if (typeof message.method === 'string') {
            for (const listener of listeners) listener(sessionId, message)
          }
        }
      } catch (error) { fail(error) }
    })()
    const request = (method, params, id = `gateway-${++nextId}`) => new Promise((resolve, reject) => {
      if (closed) return reject(new Error('MCP device session is closed'))
      if (pending.has(id)) return reject(new Error(`Duplicate in-flight MCP request ID: ${id}`))
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, 660_000)
      timer.unref?.()
      pending.set(id, { resolve, reject, timer })
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    const session = {
      request,
      async listWithMeta() {
        const listed = await request('tools/list', {})
        const tools = permittedTools(listed)
        lastToolNames = namesOf(tools)
        scheduleInitialRefresh(listed?._meta?.['linxiq.com/discovery']?.complete === false, 0)
        return { tools, _meta: listed?._meta }
      },
      async list() {
        const { tools } = await this.listWithMeta()
        return tools
      },
      requestFor(method, params, requestId, signal) {
        signal?.throwIfAborted()
        if (requestId !== undefined && calls.has(requestId)) throw new Error('Duplicate in-flight MCP request ID')
        const innerId = `gateway-${++nextId}`
        if (requestId !== undefined) calls.set(requestId, innerId)
        const abort = () => {
          if (!closed) input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled',
            params: { requestId: innerId, reason: String(signal.reason?.message ?? signal.reason) } }) + '\n')
          const entry = pending.get(innerId)
          if (entry) { pending.delete(innerId); clearTimeout(entry.timer); entry.reject(signal.reason) }
        }
        // A synchronous listener is installed before writing the request. The mapping stays alive
        // until the response or cancellation, while the reader consumes any late response.
        signal?.addEventListener('abort', abort, { once: true })
        const response = request(method, params, innerId)
        return untilAborted(response, signal).finally(() => {
          signal?.removeEventListener('abort', abort)
          if (requestId !== undefined) calls.delete(requestId)
        })
      },
      call(name, args, requestId, signal) {
        return this.requestFor('tools/call', { name, arguments: args ?? {} }, requestId, signal)
      },
      cancel(requestId, reason) {
        const innerId = calls.get(requestId)
        if (innerId !== undefined && !closed) input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled',
          params: { requestId: innerId, ...(reason !== undefined ? { reason: String(reason) } : {}) } }) + '\n')
      },
      respond(message) {
        if (!closed && message && typeof message === 'object') input.write(JSON.stringify(message) + '\n')
      },
      notify(method, params) {
        if (!closed && typeof method === 'string') input.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n')
      },
      async close() {
        if (closed) return
        closed = true
        if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null }
        input.end()
        try { await served } finally {
          preview?.close()
          fail(new Error('MCP device session is closed'))
          output.end()
          await reader
        }
      },
    }
    served.catch(error => fail(error))
    try {
      await request('initialize', {
        protocolVersion: '2025-06-18', capabilities,
        clientInfo: { name: String(agentLabel || cfg?.clientName || 'unknown-agent').slice(0, 128), version: '1.0-gateway' },
      })
      return session
    } catch (error) {
      await session.close().catch(() => {})
      throw error
    }
  }

  function get(sessionId, agentLabel) {
    if (!sessions.has(sessionId)) {
      const opening = open(sessionId, agentLabel)
      sessions.set(sessionId, opening)
      opening.catch(() => { if (sessions.get(sessionId) === opening) sessions.delete(sessionId) })
    }
    return sessions.get(sessionId)
  }
  let daemonWarming = null
  let daemonWarmRetryTimer = null
  let closedAll = false
  const WARM_RETRY_DELAYS_MS = [2_000, 5_000, 15_000]
  return {
    onNotification(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    configure(sessionId, { clientName, capabilities } = {}) {
      sessionConfigs.set(sessionId, {
        clientName: clientName || 'unknown-agent',
        capabilities: capabilities && typeof capabilities === 'object' ? capabilities : {},
      })
    },
    warm(sessionId, agentLabel) {
      void get(sessionId, agentLabel).catch(() => {})
    },
    /** Proactively populate warmCatalog in the background right after daemon startup or reconnect, retrying with backoff until discovery settles. */
    warmDaemon(attempt = 0) {
      if (closedAll) return Promise.resolve()
      if (daemonWarming || (attempt === 0 && warmCatalog && Date.now() - warmCatalog.at < 60_000)) return daemonWarming ?? Promise.resolve()
      clearTimeout(daemonWarmRetryTimer); daemonWarmRetryTimer = null
      const sid = `__daemon_warm_${Date.now()}_${attempt}`
      let incomplete = false
      daemonWarming = (async () => {
        try {
          const session = await get(sid, 'daemon-warmup')
          const res = await session.listWithMeta()
          incomplete = res?._meta?.['linxiq.com/discovery']?.complete === false || (res?.tools?.length ?? 0) === 0
        } catch {
          incomplete = true
        } finally {
          await this.closeSession(sid).catch(() => {})
          daemonWarming = null
          if (!closedAll && incomplete && attempt < WARM_RETRY_DELAYS_MS.length) {
            daemonWarmRetryTimer = setTimeout(() => {
              daemonWarmRetryTimer = null
              void this.warmDaemon(attempt + 1)
            }, WARM_RETRY_DELAYS_MS[attempt])
            daemonWarmRetryTimer.unref?.()
          }
        }
      })()
      return daemonWarming
    },
    /** Refreshes warm catalog & notifies active MCP sessions (e.g. after a device rename) without dropping active peer links. */
    refreshCatalog() {
      sharedCache.invalidate()
      clearTimeout(daemonWarmRetryTimer); daemonWarmRetryTimer = null
      if (!closedAll) {
        void this.warmDaemon(0)
        for (const sid of sessions.keys()) {
          for (const listener of listeners) {
            try { listener(sid, { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} }) } catch {}
          }
        }
      }
    },
    /** Called when the host control socket recovers from a silence/network disconnect: purge stale peer links & warm cache and re-discover. */
    onControlReconnect() {
      sharedCache.invalidate()
      clearTimeout(daemonWarmRetryTimer); daemonWarmRetryTimer = null
      try { controller?.dropAll?.() } catch { /* ignore */ }
      if (!closedAll) {
        void this.warmDaemon(0)
        for (const sid of sessions.keys()) {
          for (const listener of listeners) {
            try { listener(sid, { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} }) } catch {}
          }
        }
      }
    },
    respond(sessionId, message) {
      const opening = sessions.get(sessionId)
      if (opening) void opening.then(s => s.respond(message)).catch(() => {})
    },
    notify(sessionId, method, params) {
      const opening = sessions.get(sessionId)
      if (opening) void opening.then(s => s.notify(method, params)).catch(() => {})
    },
    async listWithMeta(sessionId, agentLabel) {
      const session = await get(sessionId, agentLabel)
      return session.listWithMeta()
    },
    async list(sessionId, agentLabel) {
      const session = await get(sessionId, agentLabel)
      return session.list()
    },
    isPermitted: permitted,
    async call(sessionId, agentLabel, name, args, { requestId, signal } = {}) {
      if (!permitted(name)) {
        const retired = retiredToolMessage(name)
        const prefixed = typeof name === 'string' && !name.startsWith('link_') ? `link_${name}` : null
        let hint = ''
        if (!retired && prefixed && permitted(prefixed)) {
          hint = ` Did you mean "${prefixed}"? (All Linxiq MCP tools use the "link_" prefix.)`
        }
        throw Object.assign(new Error(retired ? `Tool ${name} is not available in the 1.0 gateway: ${retired}` : `Tool is not available in the 1.0 gateway: ${name}.${hint}`), { code: 'METHOD_NOT_FOUND' })
      }
      signal?.throwIfAborted()
      const session = await untilAborted(get(sessionId, agentLabel), signal)
      return session.call(name, args, requestId, signal)
    },
    async resource(sessionId, agentLabel, method, params, { requestId, signal } = {}) {
      signal?.throwIfAborted()
      const session = await untilAborted(get(sessionId, agentLabel), signal)
      return session.requestFor(method, params, requestId, signal)
    },
    async cancel(sessionId, requestId, reason) {
      const opening = sessions.get(sessionId)
      if (opening) (await opening.catch(() => null))?.cancel(requestId, reason)
    },
    async closeSession(sessionId) {
      sessionConfigs.delete(sessionId)
      const opening = sessions.get(sessionId)
      sessions.delete(sessionId)
      if (opening) await (await opening.catch(() => null))?.close()
    },
    async close() {
      closedAll = true
      clearTimeout(daemonWarmRetryTimer); daemonWarmRetryTimer = null
      warmCatalog = null
      const ids = [...sessions.keys()]
      await Promise.all(ids.map(id => this.closeSession(id)))
    },
  }
}
