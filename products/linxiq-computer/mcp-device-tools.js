import { PassThrough } from 'node:stream'
import { linesOf } from './lines.js'
import { serveLocalMcp } from './local-mcp.js'

/**
 * The retained account-device tools inside the sole 1.0 MCP gateway.
 *
 * Each gateway session gets the existing local-MCP state machine (operator/task state, browser resume,
 * request-ID deduplication and OWN_UI enforcement), without exposing its retired CLI or canvas surface.
 * The gateway owns HTTP security, cloud-drive context and the new v1 storage/vault tools.
 */
export function createMcpDeviceTools({ controller, version, masterName, masterId, previewFactory, allowedTools } = {}) {
  const allowed = new Set(allowedTools ?? [
    'link_devices', 'link_computer', 'link_command', 'link_files', 'link_browser', 'link_browser_profiles',
    'link_assist', 'link_preview', 'link_feedback', 'link_flows', 'link_secrets', 'link_services',
  ])
  const retired = new Set(['link_canvas', 'link_conventions', 'link_ssh', 'link_agent', 'link_jev', 'link_mcp_hub'])
  const permitted = name => allowed.has(name) || (!allowedTools && typeof name === 'string' && /^link_[a-z][a-z0-9_]{1,127}$/.test(name) && !retired.has(name))
  const sessions = new Map()
  const listeners = new Set()

  async function open(sessionId, agentLabel) {
    const input = new PassThrough(), output = new PassThrough()
    const pending = new Map(), calls = new Map()
    let nextId = 0, closed = false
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
    const served = serveLocalMcp({ controller: sessionController, version, masterName, masterId, preview, input, output })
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
      requestFor(method, params, requestId) {
        const innerId = `gateway-${++nextId}`
        if (requestId !== undefined) calls.set(requestId, innerId)
        return request(method, params, innerId).finally(() => { if (requestId !== undefined) calls.delete(requestId) })
      },
      call(name, args, requestId) {
        return this.requestFor('tools/call', { name, arguments: args ?? {} }, requestId)
      },
      cancel(requestId, reason) {
        const innerId = calls.get(requestId)
        if (innerId !== undefined && !closed) input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled',
          params: { requestId: innerId, ...(reason !== undefined ? { reason: String(reason) } : {}) } }) + '\n')
      },
      async close() {
        if (closed) return
        closed = true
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
        protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: String(agentLabel || 'unknown-agent').slice(0, 128), version: '1.0-gateway' },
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
  return {
    onNotification(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async list(sessionId, agentLabel) {
      const session = await get(sessionId, agentLabel)
      const listed = await session.request('tools/list', {})
      return (listed?.tools ?? []).filter(tool => permitted(tool?.name))
    },
    async call(sessionId, agentLabel, name, args, { requestId } = {}) {
      if (!permitted(name)) throw Object.assign(new Error(`Tool is not available in the 1.0 gateway: ${name}`), { code: 'METHOD_NOT_FOUND' })
      const session = await get(sessionId, agentLabel)
      return session.call(name, args, requestId)
    },
    async resource(sessionId, agentLabel, method, params, { requestId } = {}) {
      const session = await get(sessionId, agentLabel)
      return session.requestFor(method, params, requestId)
    },
    async cancel(sessionId, requestId, reason) {
      const opening = sessions.get(sessionId)
      if (opening) (await opening.catch(() => null))?.cancel(requestId, reason)
    },
    async closeSession(sessionId) {
      const opening = sessions.get(sessionId)
      sessions.delete(sessionId)
      if (opening) await (await opening.catch(() => null))?.close()
    },
    async close() { const ids = [...sessions.keys()]; await Promise.all(ids.map(id => this.closeSession(id))) },
  }
}
