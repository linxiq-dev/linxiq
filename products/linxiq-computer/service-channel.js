/**
 * The channel of the service workbench (services.js): where this computer's network lets no Cloudflare Tunnel connect
 * (a cloud sandbox that cuts HTTP/2 to the tunnel's edge and drops the UDP QUIC needs) but plain HTTPS gets out, the
 * computer holds a connection at the linxiq-edge Worker on its own d-… hostname, and the Worker sends its services'
 * requests down it. Each request goes to the local gateway (service-gateway.js), which checks its Linxiq-Assertion
 * exactly as it does behind the tunnel: the channel carries requests, it decides nothing.
 *
 *   createChannel({ host, ticket, gatewayPort, Tunnel, log })
 *     host           this computer's d-… hostname (the Server's publisher answer)
 *     ticket(fresh)  the Server's ticket for the channel (services.js: POST /api/v1/services/channel), renewed hourly
 *     gatewayPort()  where the gateway listens
 *     Tunnel         a WebSocket over long polls (the SDK's TunnelWebSocket) for a proxy that strips WebSockets
 *   start() / stop() / status() → { running, connected, transport, last }
 *
 * The protocol is linxiq-edge's (worker.js, the Channel Durable Object): JSON text frames, and bodies in binary frames
 * (a kind byte, the request's id as 4 bytes, the bytes), sent as '~' and base64 over long polls. Each side keeps at
 * most WINDOW bytes of a body ahead of the other's acks.
 */
import { request as httpRequest } from 'node:http'

const WINDOW = 1024 * 1024
const CHUNK = 64 * 1024
const PING_MS = 30_000
const RENEW_MS = 30 * 60_000
const RETRY_MS = [1000, 3000, 10_000, 30_000]
/** After a WebSocket that did not open, long polls for this long before a WebSocket is tried again. */
const POLLS_FOR_MS = 10 * 60_000
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host'])

const frameOf = (kind, id, bytes) => {
  const frame = Buffer.allocUnsafe(5 + bytes.length)
  frame[0] = kind; frame.writeUInt32BE(id, 1); bytes.copy(frame, 5)
  return frame
}

export function createChannel({ host, ticket, gatewayPort, Tunnel, WebSocketImpl = globalThis.WebSocket, log = () => {},
  transport = () => process.env.LINXIQ_CHANNEL_TRANSPORT || 'auto' }) {
  let socket, mode, stopped = true, connected = false, timer, ping, renew, failures = 0, last = '', pollsUntil = 0, since = 0
  /** Requests in progress: id → { req, res, sent, acked, paused }. */
  const open = new Map()

  function send(frame) {
    if (!socket || socket.readyState !== 1) return false
    // Over long polls every frame is text.
    socket.send(typeof frame === 'string' || mode === 'ws' ? frame : '~' + frame.toString('base64'))
    return true
  }

  function connect() {
    if (stopped || socket) return
    const asked = transport()
    mode = asked === 'https' || asked === 'ws' ? asked : !Tunnel || Date.now() >= pollsUntil ? 'ws' : 'https'
    if (mode === 'https' && !Tunnel) mode = 'ws'
    const url = `wss://${host}/_linxiq/channel`
    let opened = false
    const current = socket = mode === 'ws' ? new WebSocketImpl(url) : new Tunnel(url)
    if (mode === 'ws') current.binaryType = 'arraybuffer'
    current.onopen = async () => {
      opened = true
      try { if (current === socket) current.send(JSON.stringify({ t: 'hello', ticket: await ticket(false) })) }
      catch (error) { last = `ticket: ${error.message}`; current.close() }
    }
    current.onmessage = event => { if (current === socket) receive(event.data) }
    current.onerror = event => { last = event?.message ?? event?.error?.message ?? 'error' }
    current.onclose = event => {
      if (current !== socket) return
      socket = undefined; connected = false
      clearInterval(ping); clearInterval(renew)
      for (const entry of open.values()) { entry.req?.destroy(); entry.res?.destroy() }
      open.clear()
      // A WebSocket the network did not let open: long polls to the same place, now.
      if (mode === 'ws' && !opened && Tunnel && transport() === 'auto') { pollsUntil = Date.now() + POLLS_FOR_MS; failures = 0; connect(); return }
      if (event?.code === 4001) last = 'the Worker refused the ticket'
      else if (event?.code) last = `closed (${event.code}${event.reason ? ` ${event.reason}` : ''})`
      if (stopped) return
      const delay = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]
      timer = setTimeout(connect, delay); timer.unref?.()
    }
  }

  function receive(data) {
    if (typeof data === 'string' && data.startsWith('~')) data = Buffer.from(data.slice(1), 'base64')
    if (typeof data !== 'string') {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (bytes.length < 5 || bytes[0] !== 1) return
      const id = bytes.readUInt32BE(1), entry = open.get(id), body = bytes.subarray(5)
      if (!entry?.req) return
      entry.req.write(body, () => send(JSON.stringify({ t: 'ack', id, n: body.length })))
      return
    }
    let message
    try { message = JSON.parse(data) } catch { return }
    if (message.t === 'ready') {
      connected = true; failures = 0; since = Date.now(); last = ''
      log(`services: channel connected (${mode === 'ws' ? 'WebSocket' : 'HTTPS'})`)
      ping = setInterval(() => send('{"t":"ping"}'), PING_MS); ping.unref?.()
      renew = setInterval(async () => {
        try { send(JSON.stringify({ t: 'ticket', ticket: await ticket(true) })) } catch (error) { log(`services: channel ticket: ${error.message}`) }
      }, RENEW_MS); renew.unref?.()
      return
    }
    const id = message.id
    if (message.t === 'req' && Number.isInteger(id)) forward(message)
    else if (message.t === 'end') open.get(id)?.req?.end()
    else if (message.t === 'abort') { const entry = open.get(id); open.delete(id); entry?.req?.destroy(); entry?.res?.destroy() }
    else if (message.t === 'ack' && Number.isInteger(message.n)) {
      const entry = open.get(id)
      if (!entry) return
      entry.acked += message.n
      if (entry.paused && entry.sent - entry.acked < WINDOW) { entry.paused = false; entry.res?.resume() }
    }
  }

  /** One request to the gateway, as the visitor sent it to the Worker (the Worker's assertion included). */
  function forward({ id, m: method, p: path, h: pairs }) {
    const headers = {}
    for (const [name, value] of Array.isArray(pairs) ? pairs : []) {
      const key = String(name).toLowerCase()
      if (HOP.has(key)) continue
      headers[key] = headers[key] === undefined ? String(value) : `${headers[key]}, ${value}`
    }
    if (typeof path !== 'string' || !path.startsWith('/')) { send(JSON.stringify({ t: 'err', id })); return }
    const entry = { sent: 0, acked: 0, paused: false }
    open.set(id, entry)
    const req = entry.req = httpRequest({ host: '127.0.0.1', port: gatewayPort(), method, path, headers }, res => {
      entry.res = res
      const raw = []
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) if (!HOP.has(res.rawHeaders[i].toLowerCase())) raw.push([res.rawHeaders[i], res.rawHeaders[i + 1]])
      send(JSON.stringify({ t: 'res', id, s: res.statusCode, h: raw }))
      res.on('data', chunk => {
        for (let at = 0; at < chunk.length; at += CHUNK) {
          const piece = chunk.subarray(at, at + CHUNK)
          send(frameOf(2, id, piece))
          entry.sent += piece.length
        }
        if (entry.sent - entry.acked >= WINDOW && !entry.paused) { entry.paused = true; res.pause() }
      })
      res.on('end', () => { if (open.get(id) === entry) { open.delete(id); send(JSON.stringify({ t: 'end', id })) } })
      res.on('error', () => { if (open.get(id) === entry) { open.delete(id); send(JSON.stringify({ t: 'err', id })) } })
    })
    req.on('error', () => { if (open.get(id) === entry) { open.delete(id); send(JSON.stringify({ t: 'err', id })) } })
  }

  return {
    start() {
      if (!stopped) return
      stopped = false; failures = 0
      connect()
    },
    stop() {
      stopped = true; clearTimeout(timer)
      const current = socket
      socket = undefined; connected = false
      clearInterval(ping); clearInterval(renew)
      for (const entry of open.values()) { entry.req?.destroy(); entry.res?.destroy() }
      open.clear()
      current?.close()
    },
    status: () => ({ running: !stopped, connected, ...(connected ? { transport: mode, since } : {}), ...(last ? { last } : {}) }),
  }
}
