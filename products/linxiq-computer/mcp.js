/**
 * A minimal MCP server for one connector, carried as JSON-RPC messages inside the Remote peer channel
 * (method `link.mcp`). It implements what controllers use: initialize, ping, tools/list, tools/call.
 * Pushed events do not use MCP; they have their own channel (docs/device-connectors.md, 7.2).
 */
import { compactImage } from './images.js'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2025-11-25'])

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } })
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result })

/**
 * Convert a device-tools result ({ text, images }) to MCP tool content. Screenshots become image
 * items; `_meta` keeps each image's attachment ID, which the text refers to.
 */
/** What one result may carry: the encrypted channel takes 4 MB per message, with room for the envelope. */
export const MAX_RESULT_BYTES = 3_800_000

function sniffBase64Mime(dataBase64, fallback) {
  if (typeof dataBase64 !== 'string') return fallback
  if (dataBase64.startsWith('iVBORw0KGgo')) return 'image/png'
  if (dataBase64.startsWith('/9j/')) return 'image/jpeg'
  if (dataBase64.startsWith('UklGR')) return 'image/webp'
  return fallback
}

export function toolContent(value) {
  const images = (Array.isArray(value?.images) ? value.images : []).map(compactImage).map(image => {
    const mediaType = sniffBase64Mime(image?.dataBase64, image?.mediaType)
    return mediaType && mediaType !== image?.mediaType ? { ...image, mediaType } : image
  })
  const imageBytes = images.reduce((sum, image) => sum + (image.dataBase64?.length ?? 0), 0)
  if (imageBytes + (value?.text?.length ?? 0) > MAX_RESULT_BYTES) {
    // Sent as is it would fail on the channel with a generic error; say how to get a smaller one.
    return { content: [{ type: 'text', text: `The result is too large to send (${(imageBytes / 1e6).toFixed(1)} MB of images; the limit is ${(MAX_RESULT_BYTES / 1e6).toFixed(1)} MB). Ask again with a smaller args.max_image_dimension (for example 1280), or read one window (get_window_state with pid and window_id) instead of the whole desktop.` }], isError: true }
  }
  return {
    content: [
      { type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value ?? {}) },
      ...images.map(image => ({ type: 'image', data: image.dataBase64, mimeType: image.mediaType })),
    ],
    _meta: { 'linxiq.com/images': images.map(({ attachmentId, mediaType, name, width, height }) => ({ attachmentId, mediaType, name, width, height })),
      ...(value?.invitation ? { 'linxiq.com/handoff': value.invitation } : {}) },
  }
}

/**
 * @param {{ name: string, version: string, connector: string, tools: () => Iterable<{name, description, inputSchema}>,
 *           call: (name: string, args: object, options: { requestId?: string, signal?: AbortSignal }) => Promise<object> }} server
 * @returns {(message: object, options?: { signal?: AbortSignal }) => Promise<object | null>}  null for notifications
 */
export function mcpServer(server) {
  // Calls in flight by request id, so notifications/cancelled can stop the one it names.
  const running = new Map()
  // caller: { deviceId, name } of the controller (link_canvas names it on what it draws).
  return async function handle(message, { signal, caller } = {}) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(message?.id, -32600, 'Invalid request')
    }
    const { id, method, params = {} } = message
    const notification = id === undefined
    if (notification) {
      if (method === 'notifications/cancelled') running.get(params?.requestId)?.abort(new Error(String(params?.reason ?? 'Cancelled by the caller')))
      return null
    }
    try {
      switch (method) {
        case 'initialize': {
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION
          return rpcResult(id, {
            protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: server.name, version: server.version },
            instructions: `linxiq ${server.connector} connector of this device.`,
          })
        }
        case 'ping': return rpcResult(id, {})
        case 'tools/list': return rpcResult(id, { tools: [...server.tools()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
        case 'tools/call': {
          if (typeof params.name !== 'string') return rpcError(id, -32602, 'tools/call needs a tool name')
          const args = params.arguments ?? {}
          if (!args || typeof args !== 'object' || Array.isArray(args)) return rpcError(id, -32602, 'arguments must be an object')
          const requestId = params._meta?.['linxiq.com/requestId']
          const own = new AbortController()
          const stop = () => own.abort(signal.reason)
          if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true })
          running.set(id, own)
          try {
            return rpcResult(id, toolContent(await server.call(params.name, args, { requestId, signal: own.signal, caller })))
          } catch (error) {
            // A tool failure is a result the model sees, not a protocol error.
            return rpcResult(id, { content: [{ type: 'text', text: own.signal.aborted ? `Cancelled: ${own.signal.reason?.message ?? 'by the caller'}` : String(error?.message ?? error) }], isError: true })
          } finally {
            running.delete(id)
            signal?.removeEventListener('abort', stop)
          }
        }
        default: return rpcError(id, -32601, `Method not found: ${method}`)
      }
    } catch (error) {
      return rpcError(id, -32603, String(error?.message ?? error))
    }
  }
}
