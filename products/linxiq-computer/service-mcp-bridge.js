/**
 * `linxiq service mcp <服务>`: an MCP server over stdio for MCP clients that only start local commands. Each message
 * read on stdin (JSON-RPC, one per line) goes to the service's Streamable HTTP endpoint with this computer's token
 * (service-access.js: Linxiq-Token); each message of the answer (a JSON body, or the events of a text/event-stream)
 * comes back on stdout, one per line. The session id and protocol version the service gives are sent on. A session the
 * service has ended (404: idle too long, a stdio service restarted) is opened again with the client's own initialize,
 * and the message sent again, so the MCP client here does not see it.
 */
import { createInterface } from 'node:readline'

/**
 * @param {{ endpoint: string, token: () => Promise<string>, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream,
 *   fetch?: typeof fetch, log?: (line: string) => void }} options
 * @returns {Promise<void>} when stdin ends and the last answers are out
 */
export async function runMcpBridge({ endpoint, token, input = process.stdin, output = process.stdout, fetch: request = globalThis.fetch, log = () => {} }) {
  let session, protocol, initializing = Promise.resolve(), opening, reopened = 0
  /** The client's initialize and whether it said initialized: what opening the session again repeats. */
  let hello, ready = false
  const inflight = new Set()
  const write = message => { output.write(JSON.stringify(message) + '\n') }
  const fail = (message, text) => { if (message && 'id' in message && message.method) write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: text } }) }
  const deliver = (message, asked) => {
    if (asked?.method === 'initialize' && message?.id === asked.id && typeof message.result?.protocolVersion === 'string') protocol = message.result.protocolVersion
    write(message)
  }

  const post = async message => request(endpoint, { method: 'POST', body: JSON.stringify(message), headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'linxiq-token': await token(),
    ...(session ? { 'mcp-session-id': session } : {}), ...(protocol ? { 'mcp-protocol-version': protocol } : {}) } })

  /** A new session with the client's own initialize (its answer kept from the client: it has one); once at a time. */
  function reopen(gone) {
    if (session !== gone) return Promise.resolve(true)
    return opening ??= (async () => {
      session = undefined
      try {
        const response = await post({ ...hello, id: `linxiq-reopen-${++reopened}` })
        await response.body?.cancel()
        session = response.headers.get('mcp-session-id') ?? undefined
        if (!response.ok || !session) return false
        if (ready) await post({ jsonrpc: '2.0', method: 'notifications/initialized' }).then(answer => answer.body?.cancel())
        log('mcp bridge: the service had ended the session; opened a new one')
        return true
      } catch { return false }
    })().finally(() => { opening = undefined })
  }

  async function send(message, again = false) {
    let response
    const asked = session
    try { response = await post(message) } catch (error) { fail(message, `连不上服务：${error.message}`); return }
    if (response.status === 404 && asked && hello && !again && message?.method !== 'initialize') {
      await response.body?.cancel()
      if (await reopen(asked)) { await send(message, true); return }
      fail(message, '服务的会话已结束，重新打开没有成功'); return
    }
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
    if (message?.method === 'initialize') { hello = message; initializing = send(message); await initializing; continue }
    if (message?.method === 'notifications/initialized') ready = true
    await initializing
    const job = send(message).finally(() => inflight.delete(job))
    inflight.add(job)
  }
  await Promise.all(inflight)
}
