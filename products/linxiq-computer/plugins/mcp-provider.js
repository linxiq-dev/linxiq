/**
 * Bridges Linxiq 1.0 PluginHost (M3.8) with the single local MCP Gateway (M3.1).
 *
 * - Reads live tools from running plugins via `pluginHost.status()` / `pluginHost.call()`
 * - Registers plugins dynamically into `mcpGateway` (which handles `wechat_*` -> `link_wechat_*`
 *   without double-prefixing and broadcasts `notifications/tools/list_changed`)
 * - Re-syncs whenever `pluginHost` emits `tools/list_changed` or plugins are enabled/disabled/uninstalled
 * - Enforces optional 24h Ed25519 entitlement lease check (`verifyLease`)
 */
import { verifyPluginLease } from './lease.js'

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
}) {
  const registered = new Set()

  async function sync() {
    let snapshot
    if (typeof pluginHost?.status === 'function') {
      snapshot = await pluginHost.status()
    } else if (typeof pluginHost?.owner === 'function') {
      snapshot = await pluginHost.owner({ action: 'status' }).catch(() => null)
    }
    const installed = snapshot?.installed ?? snapshot?.plugins ?? []
    const nextActive = new Set()

    for (const plugin of installed) {
      const isLive = plugin.running === true || plugin.state === 'ready'
      if (!isLive || !plugin.enabled) continue

      // Verify 24h Ed25519 entitlement lease when configured for commercial plugins
      const resolvedKeys = typeof leasePublicKeys === 'function' ? leasePublicKeys() : leasePublicKeys
      if (typeof getLease === 'function' && resolvedKeys) {
        const leaseRecord = getLease(plugin.id)
        if (leaseRecord) {
          const pubKey = typeof resolvedKeys === 'string'
            ? resolvedKeys
            : (resolvedKeys[leaseRecord.keyId] ?? Object.values(resolvedKeys)[0])
          const ticket = typeof leaseRecord === 'string' ? leaseRecord : leaseRecord.ticket
          try {
            verifyPluginLease(ticket, {
              publicKey: pubKey,
              pluginId: plugin.id,
              userId: userId(),
              deviceId: deviceId(),
            })
          } catch {
            continue
          }
        }
      }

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

      nextActive.add(plugin.id)
      gateway.registerPlugin({
        id: plugin.id,
        ...(typeof plugin.instructions === 'string' && plugin.instructions.trim()
          ? { instructions: plugin.instructions.trim() }
          : {}),
        tools,
        async call(toolName, args, ctx) {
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
    }

    for (const prevId of [...registered]) {
      if (!nextActive.has(prevId)) {
        gateway.unregisterPlugin(prevId)
        registered.delete(prevId)
      }
    }
    for (const id of nextActive) registered.add(id)
    return { active: [...registered] }
  }

  return {
    sync,
    activePlugins: () => [...registered],
  }
}
