/**
 * `linxiq service mcp <服务>`: an MCP server over stdio for MCP clients that only start local commands. Each message
 * read on stdin (JSON-RPC, one per line) goes to the service's Streamable HTTP endpoint with this computer's token
 * (service-access.js: Linxiq-Token); each message of the answer (a JSON body, or the events of a text/event-stream)
 * comes back on stdout, one per line. The session id and protocol version the service gives are sent on.
 */
import { createInterface } from 'node:readline'

/**
 * @param {{ endpoint: string, token: () => Promise<string>, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream,
 *   fetch?: typeof fetch, log?: (line: string) => void }} options
 * @returns {Promise<void>} when stdin ends and the last answers are out
 */
export async function runMcpBridge({ endpoint, token, input = process.stdin, output = process.stdout, fetch: request = globalThis.fetch, log = () => {} }) {
  let session, protocol, initializing = Promise.resolve()
  const inflight = new Set()
  const write = message => { output.write(JSON.stringify(message) + '\n') }
  const fail = (message, text) => { if (message && 'id' in message && message.method) write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: text } }) }
  const deliver = (message, asked) => {
    if (asked?.method === 'initialize' && message?.id === asked.id && typeof message.result?.protocolVersion === 'string') protocol = message.result.protocolVersion
    write(message)
  }

  async function send(message) {
    let response
    try {
      response = await request(endpoint, { method: 'POST', body: JSON.stringify(message), headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'linxiq-token': await token(),
        ...(session ? { 'mcp-session-id': session } : {}), ...(protocol ? { 'mcp-protocol-version': protocol } : {}) } })
    } catch (error) { fail(message, `连不上服务：${error.message}`); return }
    session = response.headers.get('mcp-session-id') ?? session
    if (response.status === 202 || response.status === 204) { await response.body?.cancel(); return }
    if (!response.ok) { fail(message, `服务回答 HTTP ${response.status}`); await response.body?.cancel(); return }
    const type = response.headers.get('content-type') ?? ''
    if (type.includes('text/event-stream')) {
      // Server-sent events: each event's data lines make one JSON-RPC message.
      const decoder = new TextDecoder()
      let buffered = '', data = []
      const event = () => { if (data.length) { try { deliver(JSON.parse(data.join('\n')), message) } catch { log('mcp bridge: an event that is not JSON') } } data = [] }
      for await (const chunk of response.body) {
        buffered += decoder.decode(chunk, { stream: true })
        let at
        while ((at = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, at).replace(/\r$/, ''); buffered = buffered.slice(at + 1)
          if (line === '') event()
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        }
      }
      event()
      return
    }
    const body = await response.json().catch(() => undefined)
    for (const item of Array.isArray(body) ? body : body ? [body] : []) deliver(item, message)
  }

  const lines = createInterface({ input, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    let message
    try { message = JSON.parse(line) } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue }
    // initialize goes first and alone: its answer brings the session and the protocol version the rest carry.
    if (message?.method === 'initialize') { initializing = send(message); await initializing; continue }
    await initializing
    const job = send(message).finally(() => inflight.delete(job))
    inflight.add(job)
  }
  await Promise.all(inflight)
}
