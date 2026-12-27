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
    const snapshot = await pluginHost.status()
    const installed = snapshot?.installed ?? []
    const nextActive = new Set()

    for (const plugin of installed) {
      if (!plugin.running || !plugin.enabled) continue

      // Verify 24h Ed25519 entitlement lease when configured for commercial plugins
      if (typeof getLease === 'function' && leasePublicKeys) {
        const leaseRecord = getLease(plugin.id)
        if (leaseRecord) {
          const pubKey = typeof leasePublicKeys === 'string'
            ? leasePublicKeys
            : (leasePublicKeys[leaseRecord.keyId] ?? Object.values(leasePublicKeys)[0])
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
        ? { name: t, description: `${plugin.name || plugin.id}: ${t}`, inputSchema: { type: 'object', properties: {} } }
        : {
          name: t.name,
          description: t.description || `${plugin.name || plugin.id}: ${t.name}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          ...(t.annotations ? { annotations: t.annotations } : {}),
        }))

      nextActive.add(plugin.id)
      gateway.registerPlugin({
        id: plugin.id,
        tools,
        async call(toolName, args, ctx) {
          const response = await pluginHost.call(
            plugin.id,
            {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: toolName, arguments: args ?? {} },
            },
            { signal: ctx?.signal },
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
