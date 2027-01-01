/**
 * A minimal MCP server for one connector, carried as JSON-RPC messages inside the Remote peer channel
 * (method `link.mcp`). It implements what controllers use: initialize, ping, tools/list, tools/call.
 * Pushed events do not use MCP; they have their own channel (docs/device-connectors.md, 7.2).
 */
import { compactImage } from './images.js'
import { createHash } from 'node:crypto'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const TOOL_RETRY_ONLY_CAPABILITY = 'tool-retry-only-v1'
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

// A shell can return a valid nonzero exit status. Keep that protocol compatible,
// but distinguish it from cancellation, an incomplete process, and unknown results.
function commandOutcome(result, error) {
  const info = (status, code, executionState, message) => ({ status, code, executionState,
    retryPolicy: executionState === 'not-started' ? 'verify-before-retry' : 'inspect-before-retry', message })
  if (error) {
    if (error.requestNotStarted === true || error.code === 'COMMAND_NOT_STARTED') {
      return info('not-started', 'COMMAND_NOT_STARTED', 'not-started', 'The command was not started.')
    }
    if (['REQUEST_RESULT_EXPIRED', 'MAY_HAVE_RUN', 'REQUEST_ID_CONFLICT'].includes(error.code)) {
      return info('unknown', error.code, 'may-have-run', 'The earlier command may have been carried out. Inspect the target before considering a new command.')
    }
    return info('unknown', 'COMMAND_RESULT_UNKNOWN', 'may-have-run', 'No confirmed command result is available. Inspect the target before considering a new command.')
  }
  if (result?.reason === 'connection-broke') return info('interrupted', 'CONNECTION_BROKE', 'may-have-run',
    'The connection broke while the command was running. It may already have made changes. Inspect the target before considering a new command.')
  if (result?.reason === 'timeout') return info('interrupted', 'COMMAND_TIMEOUT', 'may-have-run',
    'The command timed out. It may already have made changes. Inspect the target before considering a new command.')
  if (result?.reason === 'cancelled') return info('interrupted', 'COMMAND_CANCELLED', 'may-have-run',
    'The command was cancelled. It may already have made changes. Inspect the target before considering a new command.')
  if (result?.signal) return info('interrupted', 'COMMAND_TERMINATED', 'may-have-run',
    'The command was terminated. It may already have made changes. Inspect the target before considering a new command.')
  if (!result || result.reason != null || !Number.isSafeInteger(result.exitCode)) return info('unknown', 'COMMAND_RESULT_UNKNOWN', 'may-have-run',
    'The command exit status could not be confirmed. Inspect the target before considering a new command.')
  return info(result.exitCode === 0 ? 'exited-zero' : 'exited-nonzero', result.exitCode === 0 ? 'COMMAND_EXIT_ZERO' : 'COMMAND_EXIT_NONZERO',
    'completed', result.exitCode === 0 ? 'The shell exited with status zero.' : 'The shell exited with a nonzero status; inspect exitCode, stdout and stderr.')
}

function commandToolContent(value, requestId, error, retryOnly) {
  let result
  try {
    const parsed = JSON.parse(value?.text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) result = parsed
  } catch {}
  const outcome = commandOutcome(result, error)
  // Preserve all existing command result fields including partial stdout/stderr;
  // the additive outcome lives in text JSON because downstream MCP gateways may
  // retain content/isError only. Do not change or infer business success from output.
  const payload = { ...(result ?? (typeof value?.text === 'string' ? { unstructuredOutput: value.text } : {})),
    ...(error ? { error: String(error.message ?? error) } : {}),
    commandOutcome: outcome }
  if (typeof requestId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(requestId)) {
    // Only fixed status classes and a one-way request tag; never log args, output or raw errors.
    try { console.log('command outcome', JSON.stringify({
      requestTag: createHash('sha256').update(requestId).digest('hex').slice(0, 16),
      status: outcome.status, code: outcome.code, executionState: outcome.executionState,
      retryOnly: retryOnly === true,
      ...(Number.isSafeInteger(result?.exitCode) || result?.exitCode === null ? { exitCode: result.exitCode } : {}),
    })) } catch {}
  }
  let text = JSON.stringify(payload), outputOmitted = false
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES - 16_384) {
    // The shell's exit status must remain visible even if escaped output would
    // not fit the transport envelope. This was already a tool delivery error.
    outputOmitted = true
    text = JSON.stringify({
      ...(result && typeof result === 'object' ? {
        exitCode: result.exitCode, signal: result.signal, reason: result.reason,
        truncated: true, stdoutBytes: Buffer.byteLength(typeof result.stdout === 'string' ? result.stdout : ''),
        stderrBytes: Buffer.byteLength(typeof result.stderr === 'string' ? result.stderr : ''),
      } : {}),
      commandOutcome: outcome, outputOmitted: true,
      message: 'Output exceeded the response limit; do not repeat the command merely to retrieve its output.',
    })
  }
  const content = toolContent({ ...value, text })
  return outcome.executionState === 'completed' && !outputOmitted ? content : { ...content, isError: true }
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
    // JSON-RPC IDs belong to a connection, not the device-wide ledger.
    // Another authenticated controller may independently use the same ID.
    const rpcKey = requestId => JSON.stringify([caller?.connectionId ?? null, requestId])
    const notification = id === undefined
    if (notification) {
      if (method === 'notifications/cancelled') running.get(rpcKey(params?.requestId))?.abort(new Error(String(params?.reason ?? 'Cancelled by the caller')))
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
          const retryFlag = params._meta?.['linxiq.com/retryOnly']
          if (retryFlag !== undefined && typeof retryFlag !== 'boolean') return rpcError(id, -32602, 'Invalid retryOnly flag')
          const retryOnly = retryFlag === true
          const command = server.connector === 'computer' && params.name === 'command'
          if (retryOnly && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId))) {
            const error = Object.assign(new Error('Cannot retrieve the original result without its request ID; it may already have run.'), { code: 'REQUEST_RESULT_EXPIRED' })
            return rpcResult(id, command ? commandToolContent(undefined, requestId, error, true)
              : { content: [{ type: 'text', text: error.message }], isError: true })
          }
          const runningKey = rpcKey(id)
          if (running.has(runningKey)) return rpcError(id, -32600, 'A request with this JSON-RPC ID is already running')
          const own = new AbortController()
          const stop = () => own.abort(signal.reason)
          if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true })
          running.set(runningKey, own)
          try {
            const value = await server.call(params.name, args, { requestId, signal: own.signal, caller, retryOnly })
            return rpcResult(id, command ? commandToolContent(value, requestId, undefined, retryOnly) : toolContent(value))
          } catch (error) {
            // A tool failure is a result the model sees, not a protocol error.
            if (command) return rpcResult(id, commandToolContent(undefined, requestId, error, retryOnly))
            return rpcResult(id, { content: [{ type: 'text', text: own.signal.aborted ? `Cancelled: ${own.signal.reason?.message ?? 'by the caller'}` : String(error?.message ?? error) }], isError: true })
          } finally {
            running.delete(runningKey)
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
