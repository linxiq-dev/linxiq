/**
 * Layer 2 Direct Device-to-Device Service Transport:
 * - Primary fast-path: LAN / Tailscale HKDF + AES-256-GCM encrypted raw TCP (`direct-tcp.js`)
 *   with dual-direction dial (forward + reverse-dial for Windows Firewall friendliness) and
 *   2 MiB multiplexed binary sliding-window streams (300–1000+ Mbps, 0 server relay traffic).
 * - Secondary P2P path: direct `AdaptiveTransport` P2P stream (256 KiB binary chunks) when
 *   devices are across WAN NAT without direct LAN TCP.
 * - Live revocation: every host stream enters `service-gateway.js` via `gateway.peer()` so
 *   pausing, removing, or unsharing a service terminates active direct streams immediately.
 */
import { randomUUID } from 'node:crypto'
import { createServer, request } from 'node:http'
import { Duplex } from 'node:stream'
import { createDirectTcpEndpoint, dialDirectTcpOffer } from '../direct-tcp.js'

const P2P_CHUNK = 256 * 1024
const TCP_DIAL_TIMEOUT_MS = 280
const directMode = mode => mode === 'LAN' || mode === 'P2P'
function denied() { throw Error('服务连接不再可用') }

const waitReadable = socket => new Promise(resolve => {
  const done = () => { clearTimeout(timer); for (const event of ['readable', 'end', 'close']) socket.off(event, done); resolve() }
  const timer = setTimeout(done, 15_000)
  timer.unref?.()
  for (const event of ['readable', 'end', 'close']) socket.once(event, done)
})

function isAuthorizedUser(service, user) {
  if (!service || !user) return false
  if (service.user === user || service.userId === user) return true
  if (Array.isArray(service.userIds) && service.userIds.includes(user)) return true
  return false
}

function attachPeerDuplex(meta, stream, { peer, user, lookup, open, device }) {
  return (async () => {
    const host = String(meta?.host ?? '').toLowerCase()
    const serviceId = String(meta?.service ?? '')
    if (!host || !serviceId || peer.signal.aborted) return false
    const service = await lookup(host).catch(() => null)
    if (!service || service.status === 'paused' || service.status === 'paused_by_plan') return false
    const svcDevice = service.device ?? service.deviceId
    if (svcDevice !== device() || service.id !== serviceId || !isAuthorizedUser(service, user)) return false
    const gatewaySocket = open({ ...service, user }, peer.deviceId)
    const closeBoth = () => {
      if (!gatewaySocket.destroyed) gatewaySocket.destroy()
      if (!stream.destroyed) stream.destroy()
    }
    peer.signal.addEventListener('abort', closeBoth, { once: true })
    gatewaySocket.on('error', closeBoth)
    stream.on('error', closeBoth)
    gatewaySocket.on('close', () => { peer.signal.removeEventListener('abort', closeBoth); if (!stream.destroyed) stream.destroy() })
    stream.on('close', () => { peer.signal.removeEventListener('abort', closeBoth); if (!gatewaySocket.destroyed) gatewaySocket.destroy() })
    stream.pipe(gatewaySocket)
    gatewaySocket.pipe(stream)
    return true
  })().catch(() => false)
}

/**
 * Host-side RPC handler for `service.direct`.
 * Supports:
 *   - `direct_tcp`: issues a single-use LAN/Tailscale encrypted TCP offer (300–1000+ Mbps)
 *   - `direct_tcp_reverse`: host dials out to caller's ephemeral TCP offer (bypasses inbound Windows Firewall)
 *   - `probe` / `open` / `read` / `write` / `close`: P2P RPC stream fallback (256 KiB chunks)
 */
export function servicePeerHost({ authorize, lookup, open, device, tcpEndpoint = createDirectTcpEndpoint(), allowLoopback = false }) {
  const sessions = new Map()
  const tcpSessions = new Set()

  const handle = async function handle(data, peer) {
    if (peer.assist || peer.organization || peer.signal.aborted) denied()
    const op = data?.op

    // LAN / Tailscale Encrypted TCP negotiation (allowed even while peer.mode is relay/LAN/P2P,
    // because two Tailscale/LAN hosts may negotiate TCP while their control WS is still on relay!).
    if (op === 'direct_tcp') {
      const user = await authorize(peer, { directOnly: false })
      const service = await lookup(String(data.host ?? '').toLowerCase())
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      const offer = await tcpEndpoint.createOffer({
        context: `svc:${peer.deviceId}:${device()}`,
        onStream: (meta, stream) => attachPeerDuplex(meta, stream, { peer, user, lookup, open, device }),
        onSession: sess => {
          tcpSessions.add(sess)
          const drop = () => { tcpSessions.delete(sess); sess.close() }
          peer.signal.addEventListener('abort', drop, { once: true })
          const prevClose = sess.onClose
          sess.onClose = () => {
            peer.signal.removeEventListener('abort', drop)
            tcpSessions.delete(sess)
            prevClose?.()
          }
        },
      })
      if (!offer) return { unavailable: true }
      return { tcp: offer }
    }

    if (op === 'direct_tcp_reverse') {
      const user = await authorize(peer, { directOnly: false })
      const service = await lookup(String(data.host ?? '').toLowerCase())
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      if (!data.offer) denied()
      const sess = await dialDirectTcpOffer(data.offer, {
        timeoutMs: TCP_DIAL_TIMEOUT_MS + 120,
        allowLoopback,
        onStream: (meta, stream) => attachPeerDuplex(meta, stream, { peer, user, lookup, open, device }),
      })
      tcpSessions.add(sess)
      const drop = () => { tcpSessions.delete(sess); sess.close() }
      peer.signal.addEventListener('abort', drop, { once: true })
      const prevClose = sess.onClose
      sess.onClose = () => {
        peer.signal.removeEventListener('abort', drop)
        tcpSessions.delete(sess)
        prevClose?.()
      }
      return { connected: true }
    }

    // P2P RPC stream path requires a verified LAN/P2P transport (never burn server relay with RPC streaming).
    if (!directMode(peer.mode)) denied()
    if (op === 'open' || op === 'probe') {
      if (sessions.size >= 128) denied()
      const user = await authorize(peer)
      const service = await lookup(String(data.host ?? '').toLowerCase())
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      if (op === 'probe') return { ready: true, chunk: P2P_CHUNK }
      const socket = open({ ...service, user }, peer.deviceId), id = randomUUID()
      const entry = { socket, connection: peer.connectionId, last: Date.now(), reading: false }
      const close = () => { clearInterval(timer); socket.destroy(); sessions.delete(id); peer.signal.removeEventListener('abort', close) }
      const timer = setInterval(() => { if (Date.now() - entry.last > 60_000) close() }, 15_000).unref()
      socket.on('error', close)
      peer.signal.addEventListener('abort', close, { once: true })
      sessions.set(id, { entry, close })
      return { id }
    }
    const session = sessions.get(data.id)
    if (!session || session.entry.connection !== peer.connectionId) denied()
    const { entry, close } = session, { socket } = entry
    entry.last = Date.now()
    if (op === 'close') { close(); return {} }
    if (op === 'write') {
      const chunk = Buffer.from(data.data, 'base64')
      if (chunk.length > P2P_CHUNK || socket.destroyed) denied()
      await new Promise((resolve, reject) => socket.write(chunk, err => err ? reject(err) : resolve()))
      return {}
    }
    if (op !== 'read' || entry.reading) denied()
    entry.reading = true
    try {
      if (!socket.readableLength && !socket.destroyed && !socket.readableEnded) await waitReadable(socket)
      const bytes = socket.read(Math.min(P2P_CHUNK, socket.readableLength))
      if (bytes) return { data: bytes.toString('base64') }
      if (socket.destroyed || socket.readableEnded) { close(); return { end: true } }
      return {}
    } finally { entry.reading = false }
  }

  handle.close = () => {
    for (const s of [...sessions.values()]) s.close()
    sessions.clear()
    for (const s of [...tcpSessions]) s.close()
    tcpSessions.clear()
    tcpEndpoint.close()
  }
  return handle
}

async function rpcP2pTunnel(client, service) {
  const rpc = data => {
    if (!directMode(client.getStats().mode)) denied()
    return client.rpc('service.direct', data, undefined, { timeoutMs: 30_000 })
  }
  const { id } = await rpc({ op: 'open', service: service.id, host: service.host })
  let reading = false
  const socket = new Duplex({
    highWaterMark: P2P_CHUNK * 4,
    read() {
      if (reading) return
      reading = true
      const pump = async () => {
        while (!socket.destroyed) {
          const reply = await rpc({ op: 'read', id })
          if (reply.end) { socket.push(null); break }
          if (reply.data && !socket.push(Buffer.from(reply.data, 'base64'))) break
        }
        reading = false
      }
      pump().catch(() => socket.destroy(Error('服务连接已中断')))
    },
    write(bytes, _encoding, done) {
      const send = async () => {
        for (let i = 0; i < bytes.length; i += P2P_CHUNK) {
          await rpc({ id, op: 'write', data: bytes.subarray(i, i + P2P_CHUNK).toString('base64') })
        }
      }
      send().then(() => done(), done)
    },
    destroy(err, done) { Promise.resolve().then(() => rpc({ id, op: 'close' })).catch(() => {}); done(err) },
  })
  socket.on('error', () => {})
  socket.setTimeout = () => socket
  return socket
}

/**
 * Client-side Layer 2 direct service router.
 * Exposes:
 *   - `connectStream(service)` -> Duplex over LAN Encrypted TCP (forward or reverse-dial) or P2P, or null
 *   - `open(url)` -> local http://127.0.0.1:<port>/s/<id>/... direct browser proxy for desktop "打开服务"
 */
export function directServices({ connect, lookup, enabled, device, tcpEndpoint = createDirectTcpEndpoint(), allowLoopback = false }) {
  const entries = new Map()
  const tcpSessions = new Map() // deviceId -> { session, inflight }
  const negativeTcpCache = new Map() // deviceId -> until ms (avoid re-probing unreachable WAN TCP every req)

  async function ensureTcpSession(deviceId, client, service) {
    const existing = tcpSessions.get(deviceId)
    if (existing?.session && !existing.session.closed) return existing.session
    if (existing?.inflight) return existing.inflight
    const negUntil = negativeTcpCache.get(deviceId) ?? 0
    if (negUntil > Date.now()) return null

    const inflight = (async () => {
      try {
        // 1. Forward dial: ask target device for ephemeral LAN/Tailscale encrypted TCP offer
        const reply = await client.rpc('service.direct', { op: 'direct_tcp', service: service.id, host: service.host }, undefined, { timeoutMs: 2_500 }).catch(() => null)
        if (reply?.tcp) {
          try {
            const session = await dialDirectTcpOffer(reply.tcp, {
              timeoutMs: TCP_DIAL_TIMEOUT_MS,
              allowLoopback,
              onClose: () => { if (tcpSessions.get(deviceId)?.session === session) tcpSessions.delete(deviceId) },
            })
            tcpSessions.set(deviceId, { session })
            return session
          } catch {
            // Forward dial may be blocked by target Windows Firewall: try reverse-dial!
          }
        }
        // 2. Reverse dial: open ephemeral listener here and ask target host to dial out to us
        let revResolve, revReject, revSession = null
        const revWait = new Promise((res, rej) => { revResolve = res; revReject = rej })
        // Always attach a rejection sink so a timeout or late cleanup can never become an unhandledRejection.
        revWait.catch(() => {})
        const revOffer = await tcpEndpoint.createOffer({
          context: `svc:${device()}:${deviceId}`,
          ttlMs: 3_500,
          onSession: session => {
            revSession = session
            const prevClose = session.onClose
            session.onClose = () => {
              if (tcpSessions.get(deviceId)?.session === session) tcpSessions.delete(deviceId)
              prevClose?.()
            }
            revResolve(session)
          },
        })
        if (revOffer) {
          let timer = null
          try {
            const revAck = await client.rpc('service.direct', { op: 'direct_tcp_reverse', service: service.id, host: service.host, offer: revOffer }, undefined, { timeoutMs: 1_500 })
            if (revAck?.connected) {
              // Arm the wait timer ONLY once the peer confirmed it connected, so slow WAN RPCs never reject an unawaited promise.
              timer = setTimeout(() => revReject(new Error('reverse dial timeout')), TCP_DIAL_TIMEOUT_MS + 500)
              timer.unref?.()
              const session = await revWait
              tcpSessions.set(deviceId, { session })
              return session
            }
            // Peer did not confirm connection; close any raced session cleanly.
            if (revSession && !revSession.closed) revSession.close()
          } catch {
            // Reverse dial not reachable either; close any raced session cleanly.
            if (revSession && !revSession.closed) revSession.close()
          } finally {
            if (timer) clearTimeout(timer)
          }
        }
        negativeTcpCache.set(deviceId, Date.now() + 20_000)
        return null
      } catch {
        negativeTcpCache.set(deviceId, Date.now() + 15_000)
        return null
      } finally {
        const cur = tcpSessions.get(deviceId)
        if (cur?.inflight === inflight) tcpSessions.delete(deviceId)
      }
    })()

    tcpSessions.set(deviceId, { inflight })
    return inflight
  }

  /**
   * Attempt to open a direct binary stream to `service` (LAN Encrypted TCP first, then P2P).
   * Returns `{ stream, transport: 'lan-tcp' | 'p2p' }` or `null` if caller should use Layer 1 HTTPS tunnel.
   */
  async function connectStream(serviceOrHost) {
    if (!enabled()) return null
    const service = typeof serviceOrHost === 'string'
      ? await lookup(serviceOrHost.toLowerCase()).catch(() => null)
      : (serviceOrHost?.id && (serviceOrHost.device || serviceOrHost.deviceId) ? serviceOrHost : await lookup(String(serviceOrHost?.host ?? '').toLowerCase()).catch(() => null))
    const targetDevice = service?.device ?? service?.deviceId
    if (!service || !targetDevice || targetDevice === device()) return null
    if (service.status === 'paused' || service.status === 'paused_by_plan') return null

    const connected = await connect(targetDevice).catch(() => null)
    const client = connected?.client
    if (!client) return null

    // 1. Try LAN/Tailscale encrypted TCP fast-path (300–1000+ Mbps)
    const tcpSess = await ensureTcpSession(targetDevice, client, service)
    if (tcpSess && !tcpSess.closed) {
      try {
        const stream = await tcpSess.openStream({ service: service.id, host: service.host }, { timeoutMs: 2_500 })
        stream.setTimeout = () => stream
        return { stream, transport: 'lan-tcp', service }
      } catch {
        // Fall through to P2P if stream open failed
      }
    }

    // 2. Try direct WAN P2P stream over AdaptiveTransport
    if (directMode(client.getStats().mode)) {
      try {
        const stream = await rpcP2pTunnel(client, service)
        return { stream, transport: 'p2p', service }
      } catch {
        return null
      }
    }
    return null
  }

  async function open(url) {
    const target = new URL(url)
    if (!enabled() || target.protocol !== 'https:') return
    const service = await lookup(target.host.toLowerCase()).catch(() => null)
    const targetDevice = service?.device ?? service?.deviceId
    if (!service || !targetDevice || targetDevice === device()) return

    // Probe whether direct path (LAN TCP or P2P) is actually reachable before launching local proxy
    const probe = await connectStream(service)
    if (!probe) return
    probe.stream.destroy()

    const prefix = '/s/' + encodeURIComponent(service.id)
    let entry = entries.get(service.id)
    if (!entry) {
      const sockets = new Set()
      const forward = async (req, res, head) => {
        const upgrade = !!head
        const fail = () => { if (upgrade || res.headersSent) res.destroy(); else { res.writeHead(502); res.end() } }
        try {
          if (!enabled() || req.headers.host !== new URL(entry.base).host ||
              req.headers.origin && req.headers.origin !== entry.base ||
              ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']) ||
              !req.url.startsWith('/') || req.url.startsWith('//') ||
              req.url.startsWith('/s/') && !req.url.startsWith(prefix + '/')) return fail()
          const path = req.url.startsWith(prefix + '/') ? req.url.slice(prefix.length) : req.url
          const directConn = await connectStream(service)
          if (!directConn) return fail()
          const { stream } = directConn
          if (res.destroyed || !enabled()) { stream.destroy(); return fail() }
          const headers = { ...req.headers, host: service.host, connection: upgrade ? 'Upgrade' : 'close' }
          for (const k of Object.keys(headers)) if (/^(linxiq-|cf-|proxy-|x-forwarded-|forwarded$|transfer-encoding$|keep-alive$)/i.test(k)) delete headers[k]
          if (headers.origin) headers.origin = 'https://' + service.host
          if (headers.referer) headers.referer = 'https://' + service.host + path
          const upstream = request({ method: req.method, path, headers, createConnection: () => stream }, answer => {
            if (upgrade) { answer.destroy(); return fail() }
            const reply = { ...answer.headers }
            delete reply.connection
            const location = reply.location
            if (location?.startsWith('https://' + service.host + '/')) reply.location = location.slice(('https://' + service.host).length)
            res.writeHead(answer.statusCode ?? 502, reply); res.flushHeaders(); answer.pipe(res)
          })
          upstream.on('upgrade', (answer, other, first) => {
            if (!upgrade) return other.destroy()
            const lines = ['HTTP/1.1 101 Switching Protocols']
            for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(answer.rawHeaders[i] + ': ' + answer.rawHeaders[i + 1])
            res.write(lines.join('\r\n') + '\r\n\r\n')
            if (first.length) res.write(first)
            if (head.length) other.write(head)
            other.on('close', () => res.destroy())
            res.pipe(other); other.pipe(res)
          })
          upstream.on('error', fail)
          res.on('close', () => { stream.destroy(); upstream.destroy() })
          res.on('error', () => stream.destroy())
          req.pipe(upstream)
        } catch { fail() }
      }
      const server = createServer((req, res) => forward(req, res))
      server.on('upgrade', forward)
      server.on('connection', s => { try { s.setNoDelay(true) } catch {}; sockets.add(s); s.on('close', () => sockets.delete(s)) })
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      entry = { base: 'http://127.0.0.1:' + server.address().port, close() { server.close(); for (const s of sockets) s.destroy() } }
      entries.set(service.id, entry)
    }
    return entry.base + prefix + target.pathname + target.search + target.hash
  }

  return {
    open,
    connectStream,
    close() {
      for (const e of entries.values()) e.close()
      entries.clear()
      for (const item of tcpSessions.values()) item.session?.close()
      tcpSessions.clear()
      negativeTcpCache.clear()
      tcpEndpoint.close()
    },
  }
}
