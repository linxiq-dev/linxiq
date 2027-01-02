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
import { createHash, randomUUID } from 'node:crypto'
import { createServer, request } from 'node:http'
import { Duplex } from 'node:stream'
import { createDirectTcpEndpoint, DataChannelMuxSession, dialDirectTcpOffer, SKIP_VIRTUAL_IFACE } from '../direct-tcp.js'
import { isServiceDirectDenial, serviceDirectUnavailable } from './service-directory.js'
import { checkServiceDeadline, waitFor } from '../service-call-deadline.js'
import { createNativeRtcWorkerPool } from '../native-rtc-worker.js'

const P2P_CHUNK = 256 * 1024
const P2P_DC_LABEL = 'linxiq-p2p'
const P2P_DC_PROTOCOL = 'linxiq-mux-v2'
const MAX_P2P_PEERS = 16
const TCP_DIAL_TIMEOUT_MS = 280
const PORT_FIRST = 18100, PORT_SPAN = 800
const stablePortForHost = host => PORT_FIRST + (createHash('sha256').update(String(host).toLowerCase()).digest().readUInt32BE(0) % PORT_SPAN)
const directMode = mode => mode === 'LAN' || mode === 'P2P'
function denied() { throw Object.assign(Error('服务连接不再可用'), { code: 'SERVICE_DIRECT_DENIED' }) }

let weriftModPromise
async function loadWerift() {
  weriftModPromise ??= import('werift')
  return weriftModPromise
}

function sanitizeStunUrls(raw) {
  const list = typeof raw === 'function' ? raw() : raw
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    const s = String(item ?? '').trim()
    if (/^stuns?:/i.test(s) && s.length <= 256 && !out.includes(s)) out.push(s)
  }
  return out
}

function wrapWeriftDc(rawDc) {
  const listeners = { message: [], open: [], close: [] }
  rawDc.onMessage?.subscribe?.(data => { for (const fn of listeners.message) fn(data) })
  rawDc.stateChanged?.subscribe?.(st => {
    const s = String(st)
    if (s === 'open') for (const fn of listeners.open) fn()
    if (s === 'closed' || s === 'closing') for (const fn of listeners.close) fn()
  })
  return {
    label: rawDc.label,
    protocol: rawDc.protocol,
    get readyState() { return String(rawDc.readyState ?? 'open') },
    get bufferedAmount() { return Number(rawDc.bufferedAmount ?? 0) },
    send(payload) { rawDc.send(payload) },
    close() { try { rawDc.close() } catch {} },
    onMessage(fn) { listeners.message.push(fn) },
    onOpen(fn) {
      listeners.open.push(fn)
      if (String(rawDc.readyState ?? '') === 'open') queueMicrotask(fn)
    },
    onClose(fn) { listeners.close.push(fn) },
  }
}

async function createWeriftAnswerAdapter({ iceServers }) {
  const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = await loadWerift()
  const pc = new RTCPeerConnection({ iceServers: iceServers.length ? [{ urls: iceServers }] : [], iceUseIpv4: true, iceUseIpv6: false })
  return {
    async acceptOfferAndCreateAnswer(sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp, 'offer'))
      const ans = await pc.createAnswer()
      await pc.setLocalDescription(ans)
      return pc.localDescription?.sdp ?? ans.sdp
    },
    async addIceCandidate(candidate) {
      if (!candidate) return
      try { await pc.addIceCandidate(new RTCIceCandidate({ candidate, sdpMid: '0', sdpMLineIndex: 0 })) } catch {}
    },
    onIceCandidate(cb) { pc.onIceCandidate?.subscribe?.(c => { if (c?.candidate) cb(c.candidate) }) },
    onConnectionStateChange(cb) {
      pc.connectionStateChange?.subscribe?.(s => cb(String(s)))
      pc.iceConnectionStateChange?.subscribe?.(s => { if (['failed', 'closed', 'disconnected'].includes(String(s))) cb(String(s)) })
    },
    onDataChannel(cb) { pc.onDataChannel?.subscribe?.(rawDc => cb(wrapWeriftDc(rawDc))) },
    close() { try { pc.close() } catch {} },
  }
}

async function createWeriftOfferAdapter({ iceServers, label, protocol }) {
  const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = await loadWerift()
  const pc = new RTCPeerConnection({ iceServers: iceServers.length ? [{ urls: iceServers }] : [], iceUseIpv4: true, iceUseIpv6: false })
  const dcListeners = []
  const rawDc = pc.createDataChannel(label, { ordered: true, protocol })
  const wrappedDc = wrapWeriftDc(rawDc)
  wrappedDc.onOpen(() => { for (const fn of dcListeners) fn(wrappedDc) })
  return {
    async createOffer() {
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      return pc.localDescription?.sdp ?? offer.sdp
    },
    async setRemoteAnswer(sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp, 'answer'))
    },
    async addIceCandidate(candidate) {
      if (!candidate) return
      try { await pc.addIceCandidate(new RTCIceCandidate({ candidate, sdpMid: '0', sdpMLineIndex: 0 })) } catch {}
    },
    onIceCandidate(cb) { pc.onIceCandidate?.subscribe?.(c => { if (c?.candidate) cb(c.candidate) }) },
    onConnectionStateChange(cb) {
      pc.connectionStateChange?.subscribe?.(s => cb(String(s)))
      pc.iceConnectionStateChange?.subscribe?.(s => { if (['failed', 'closed', 'disconnected'].includes(String(s))) cb(String(s)) })
    },
    onDataChannel(cb) {
      dcListeners.push(cb)
      if (wrappedDc.readyState === 'open') queueMicrotask(() => cb(wrappedDc))
    },
    close() { try { pc.close() } catch {} },
  }
}

const isUsableP2pCandidate = raw => {
  if (typeof raw !== 'string' || !raw || raw.length > 768) return false
  const s = raw.replace(/^a=/, '')
  if (!s.startsWith('candidate:')) return false
  const fields = s.trim().split(/\s+/)
  if (fields.length < 8 || fields[1] !== '1' || fields[2].toLowerCase() !== 'udp' || fields[6] !== 'typ') return false
  const addr = fields[4]
  if (addr === '127.0.0.1' || addr === '0.0.0.0' || addr.startsWith('169.254.') || addr.startsWith('198.18.')) return false
  return true
}

/** Strict DNS Rebinding & public-web CSRF guard for loopback 127.0.0.1 service proxy entries. */
export function isSafeLoopbackBrowserRequest(req, expectedPort) {
  const allowedHosts = new Set([`127.0.0.1:${expectedPort}`, `localhost:${expectedPort}`])
  const allowedOrigins = new Set([`http://127.0.0.1:${expectedPort}`, `http://localhost:${expectedPort}`])
  const host = String(req.headers?.host ?? '').toLowerCase()
  if (!allowedHosts.has(host)) return false
  const sfs = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase()
  if (sfs === 'cross-site' || sfs === 'same-site') return false
  const origin = String(req.headers?.origin ?? '').toLowerCase()
  if (origin && !allowedOrigins.has(origin)) return false
  if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) return false
  return true
}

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

function attachPeerDuplex(meta, stream, { peer, user, lookup, open, device, authorize, validatePeer }) {
  return (async () => {
    const host = String(meta?.host ?? '').toLowerCase()
    const serviceId = String(meta?.service ?? '')
    if (!host || !serviceId || peer.signal.aborted) return false
    // A reused encrypted session is not a standing authorization. Recheck the
    // current active companion on every newly opened dedicated stream.
    if (await authorize(peer, { directOnly: false }) !== user || peer.signal.aborted || stream.destroyed) return false
    const service = await lookup(host, { fresh: true }).catch(() => null)
    if (peer.signal.aborted || stream.destroyed || !service || service.status === 'paused' || service.status === 'paused_by_plan') return false
    const svcDevice = service.device ?? service.deviceId
    if (svcDevice !== device() || service.id !== serviceId || !isAuthorizedUser(service, user)) return false
    validatePeer(peer)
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
export function servicePeerHost({
  authorize,
  validatePeer = peer=>{if(peer.signal.aborted) denied()},
  lookup,
  open,
  device,
  tcpEndpoint = createDirectTcpEndpoint(),
  iceServers = () => [],
  useNativeWorker = true,
  allowLoopback = false,
}) {
  const sessions = new Map()
  const tcpSessions = new Set()
  const p2pPeers = new Map()
  const nativePool = useNativeWorker ? createNativeRtcWorkerPool() : null

  const dropP2pPeer = id => {
    const entry = p2pPeers.get(id)
    if (!entry) return
    p2pPeers.delete(id)
    try { entry.mux?.close() } catch {}
    try { entry.adapter?.close() } catch {}
  }

  const handle = async function handle(data, peer) {
    if (peer.assist || peer.organization || peer.signal.aborted) denied()
    const op = data?.op

    // Layer 2 WAN P2P Binary Multiplexed WebRTC DataChannel (replaces slow Base64 JSON RPC)
    if (op === 'direct_p2p_offer') {
      if (p2pPeers.size >= MAX_P2P_PEERS) throw serviceDirectUnavailable()
      const user = await authorize(peer, { directOnly: false })
      const service = await lookup(String(data.host ?? '').toLowerCase(), { fresh: true })
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || service.status !== 'active' || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      validatePeer(peer)
      if (typeof data.sdp !== 'string' || !data.sdp || data.sdp.length > 16_000) throw serviceDirectUnavailable()

      const stunUrls = sanitizeStunUrls(iceServers)
      let adapter = null
      if (nativePool?.available()) {
        try { adapter = await nativePool.createPeerConnection({ iceServers: stunUrls }) } catch { adapter = null }
      }
      if (!adapter) adapter = await createWeriftAnswerAdapter({ iceServers: stunUrls })
      if (peer.signal.aborted) { try { adapter.close() } catch {} denied() }

      const p2pId = randomUUID()
      const entry = {
        id: p2pId, connection: peer.connectionId, caller: peer.deviceId, adapter, mux: null,
        serviceId: service.id, host: service.host, version: service.version, user,
        trickleReply: data.trickleReply === 1, gathered: new Set(), received: new Set(),
      }
      const receive = async candidates => {
        for (const c of Array.isArray(candidates) ? candidates.slice(0, 16) : []) {
          if (entry.received.size >= 16) break
          if (!isUsableP2pCandidate(c) || entry.received.has(c)) continue
          if (p2pPeers.get(p2pId) !== entry || peer.signal.aborted) denied()
          validatePeer(peer)
          entry.received.add(c)
          await adapter.addIceCandidate(c)
        }
      }
      entry.receive = receive
      p2pPeers.set(p2pId, entry)
      const onAbort = () => dropP2pPeer(p2pId)
      peer.signal.addEventListener('abort', onAbort, { once: true })

      adapter.onIceCandidate(cand => {
        if (p2pPeers.get(p2pId) === entry && !peer.signal.aborted &&
            entry.gathered.size < 16 && isUsableP2pCandidate(cand)) entry.gathered.add(cand)
      })
      adapter.onConnectionStateChange(st => {
        if (st === 'failed' || st === 'closed') {
          peer.signal.removeEventListener('abort', onAbort)
          dropP2pPeer(p2pId)
        }
      })
      adapter.onDataChannel(dc => {
        if (entry.mux || dc.label !== P2P_DC_LABEL || dc.protocol !== P2P_DC_PROTOCOL) {
          try { dc.close() } catch {}
          return
        }
        entry.mux = new DataChannelMuxSession(dc, {
          role: 'server',
          onStream: (meta, stream) => attachPeerDuplex(meta, stream, { peer, user, lookup, open, device, authorize, validatePeer }),
          onClose: () => {
            peer.signal.removeEventListener('abort', onAbort)
            dropP2pPeer(p2pId)
          },
        })
      })

      try {
        const answerSdp = await adapter.acceptOfferAndCreateAnswer(data.sdp)
        await receive(data.candidates)
        await new Promise(resolve => { const t = setTimeout(resolve, 140); t.unref?.() })
        validatePeer(peer)
        if (p2pPeers.get(p2pId) !== entry || peer.signal.aborted) denied()
        return { id: p2pId, sdp: answerSdp, candidates: [...entry.gathered], ...(entry.trickleReply ? { trickleReply: 1 } : {}) }
      } catch (error) {
        peer.signal.removeEventListener('abort', onAbort)
        dropP2pPeer(p2pId)
        if(isServiceDirectDenial(error))throw error
        throw serviceDirectUnavailable()
      }
    }

    if (op === 'direct_p2p_cand') {
      const entry = p2pPeers.get(data.id)
      if (!entry || entry.connection !== peer.connectionId || entry.caller !== peer.deviceId) return {}
      validatePeer(peer)
      const pull = entry.trickleReply && data.pull === true
      const known = Number.isInteger(data.known) && data.known >= 0 && data.known <= 16 ? data.known : 0
      const additions = (Array.isArray(data.candidates) ? data.candidates.slice(0, 16) : [])
        .filter(c => isUsableP2pCandidate(c) && !entry.received.has(c))
      // Only refresh authority for an actual exchange. Empty capability polls send no host
      // address data; a revoked/removed service cannot disclose newly gathered addresses.
      const sends = pull && entry.gathered.size > known
      if (additions.length || sends) {
        const user = await authorize(peer, { directOnly: false })
        const service = await lookup(entry.host, { fresh: true })
        if (p2pPeers.get(data.id) !== entry || peer.signal.aborted || user !== entry.user ||
            service?.status !== 'active' || service.id !== entry.serviceId ||
            (service.device ?? service.deviceId) !== device() || service.version !== entry.version ||
            !isAuthorizedUser(service, user)) denied()
        validatePeer(peer)
        await entry.receive(additions)
      }
      if (p2pPeers.get(data.id) !== entry || peer.signal.aborted) denied()
      validatePeer(peer)
      return sends ? { candidates: [...entry.gathered] } : {}
    }

    // LAN / Tailscale Encrypted TCP negotiation (allowed even while peer.mode is relay/LAN/P2P,
    // because two Tailscale/LAN hosts may negotiate TCP while their control WS is still on relay!).
    if (op === 'direct_tcp') {
      const user = await authorize(peer, { directOnly: false })
      const service = await lookup(String(data.host ?? '').toLowerCase(), { fresh: true })
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || service.status !== 'active' || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      validatePeer(peer)
      const offer = await tcpEndpoint.createOffer({
        context: `svc:${peer.deviceId}:${device()}`,
        onStream: (meta, stream) => attachPeerDuplex(meta, stream, { peer, user, lookup, open, device, authorize, validatePeer }),
        onSession: sess => {
          if (peer.signal.aborted) { sess.close(); return }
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
      const service = await lookup(String(data.host ?? '').toLowerCase(), { fresh: true })
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || service.status !== 'active' || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      validatePeer(peer)
      if (!data.offer) throw serviceDirectUnavailable()
      const sess = await dialDirectTcpOffer(data.offer, {
        timeoutMs: TCP_DIAL_TIMEOUT_MS + 120,
        allowLoopback,
        onStream: (meta, stream) => attachPeerDuplex(meta, stream, { peer, user, lookup, open, device, authorize, validatePeer }),
      })
      if (peer.signal.aborted) { sess.close(); denied() }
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
    if (!directMode(peer.mode)) throw serviceDirectUnavailable()
    if (op === 'open' || op === 'probe') {
      if (sessions.size >= 128) throw serviceDirectUnavailable()
      const user = await authorize(peer)
      const service = await lookup(String(data.host ?? '').toLowerCase(), { fresh: true })
      const svcDevice = service?.device ?? service?.deviceId
      if (!service || service.status !== 'active' || svcDevice !== device() || service.id !== data.service || !isAuthorizedUser(service, user) || peer.signal.aborted) denied()
      validatePeer(peer)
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
    for (const id of [...p2pPeers.keys()]) dropP2pPeer(id)
    try { nativePool?.close() } catch {}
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
export function directServices({
  connect,
  lookup,
  eligible = () => true,
  enabled,
  device,
  tcpEndpoint = createDirectTcpEndpoint(),
  iceServers = () => [],
  useNativeWorker = true,
  allowLoopback = false,
}) {
  const entries = new Map()
  const tcpSessions = new Map() // deviceId -> { session, inflight }
  const p2pSessions = new Map() // deviceId -> { session, adapter, inflight }
  const negativeTcpCache = new Map() // deviceId -> until ms (avoid re-probing unreachable WAN TCP every req)
  const negativeP2pCache = new Map() // deviceId -> until ms
  const nativePool = useNativeWorker ? createNativeRtcWorkerPool() : null
  let p2pGeneration = 0

  async function ensureP2pSession(deviceId, client, service) {
    const existing = p2pSessions.get(deviceId)
    if (existing?.session && !existing.session.closed) return existing.session
    if (existing?.inflight) return existing.inflight
    const negUntil = negativeP2pCache.get(deviceId) ?? 0
    if (negUntil > Date.now()) return null

    const generation = p2pGeneration
    const current = () => generation === p2pGeneration
    const inflight = (async () => {
      let adapter = null
      try {
        const stunUrls = sanitizeStunUrls(iceServers)
        const buildOfferAdapter = async () => {
          if (nativePool?.available()) {
            try {
              const native = await nativePool.createOfferPeerConnection({
                iceServers: stunUrls,
                label: P2P_DC_LABEL,
                protocol: P2P_DC_PROTOCOL,
              })
              if (native) return native
            } catch { /* fall back to werift */ }
          }
          return createWeriftOfferAdapter({
            iceServers: stunUrls,
            label: P2P_DC_LABEL,
            protocol: P2P_DC_PROTOCOL,
          })
        }
        adapter = await buildOfferAdapter()
        if (!current()) denied()

        const localCands = new Set()
        const sentCands = new Set()
        const remoteCands = new Set()
        let remotePeerId = null
        let dcResolve, dcReject
        const dcReady = new Promise((res, rej) => { dcResolve = res; dcReject = rej })
        dcReady.catch(() => {})

        adapter.onIceCandidate(cand => {
          if (current() && localCands.size < 16 && isUsableP2pCandidate(cand)) localCands.add(cand)
        })
        const receive = async (items, stop = () => false) => {
          for (const c of Array.isArray(items) ? items.slice(0, 16) : []) {
            if (!current() || stop() || remoteCands.size >= 16) return
            if (!isUsableP2pCandidate(c) || remoteCands.has(c)) continue
            remoteCands.add(c)
            await adapter.addIceCandidate(c)
          }
        }
        adapter.onConnectionStateChange(st => {
          if (st === 'failed' || st === 'closed') {
            dcReject(new Error('p2p connection failed'))
            const cur = p2pSessions.get(deviceId)
            if (cur?.adapter === adapter) p2pSessions.delete(deviceId)
          }
        })
        adapter.onDataChannel(dc => {
          if (dc.label === P2P_DC_LABEL) dcResolve(dc)
        })

        const offerSdp = await adapter.createOffer()
        await new Promise(resolve => { const t = setTimeout(resolve, 180); t.unref?.() })

        if (!current()) denied()
        const offeredCands = [...localCands]
        for (const c of offeredCands) sentCands.add(c)
        const reply = await client.rpc('service.direct', {
          op: 'direct_p2p_offer',
          service: service.id,
          host: service.host,
          sdp: offerSdp,
          candidates: offeredCands,
          trickleReply: 1,
        }, undefined, { timeoutMs: 3_500 })
        if (!current()) denied()
        if (!reply?.sdp || !reply?.id) throw new Error('p2p offer rejected')
        remotePeerId = reply.id
        await adapter.setRemoteAnswer(reply.sdp)
        if (!current()) denied()
        await receive(reply.candidates)

        // Preserve the existing 3s DataChannel-open budget. New peers explicitly advertise
        // bidirectional trickle support; old peers still receive ordinary late caller candidates.
        // At most one RPC at a time, only during negotiation; never replay a business stream.
        let stopPump = false, openTimer
        const end = performance.now() + 3_000
        const pump = async () => {
          for (let attempt = 0; attempt < 21 && current() && !stopPump; attempt++) {
            const remaining = end - performance.now()
            if (remaining <= 0) return
            const unsent = [...localCands].filter(c => !sentCands.has(c))
            if (unsent.length || reply.trickleReply === 1) {
              try {
                const answer = await client.rpc('service.direct', {
                  op: 'direct_p2p_cand', id: remotePeerId, candidates: unsent,
                  ...(reply.trickleReply === 1 ? { pull: true, known: remoteCands.size } : {}),
                }, undefined, { timeoutMs: Math.max(1, Math.min(2_000, Math.ceil(remaining))) })
                if (!current() || stopPump || performance.now() >= end) return
                for (const c of unsent) sentCands.add(c)
                if (reply.trickleReply === 1) await receive(answer?.candidates, () => stopPump || performance.now() >= end)
              } catch (error) {
                if (isServiceDirectDenial(error)) throw error
              }
            }
            if (stopPump || !current() || performance.now() >= end) return
            await new Promise(resolve => { const t = setTimeout(resolve, Math.min(150, Math.max(0, end - performance.now()))); t.unref?.() })
          }
        }
        pump().catch(dcReject)
        const dc = await Promise.race([
          dcReady,
          new Promise((_, rej) => { openTimer = setTimeout(() => rej(new Error('p2p dc open timeout')), Math.max(0, end - performance.now())); openTimer.unref?.() }),
        ]).finally(() => { stopPump = true; clearTimeout(openTimer) })
        if (!current()) denied()

        const session = new DataChannelMuxSession(dc, {
          role: 'client',
          onClose: () => {
            if (p2pSessions.get(deviceId)?.session === session) p2pSessions.delete(deviceId)
            try { adapter?.close() } catch {}
          },
        })
        p2pSessions.set(deviceId, { session, adapter })
        return session
      } catch (error) {
        try { adapter?.close() } catch {}
        if (isServiceDirectDenial(error)) throw error
        if (!current()) denied()
        negativeP2pCache.set(deviceId, Date.now() + 25_000)
        return null
      } finally {
        const cur = p2pSessions.get(deviceId)
        if (cur?.inflight === inflight) p2pSessions.delete(deviceId)
      }
    })()

    p2pSessions.set(deviceId, { inflight })
    return inflight
  }

  async function ensureTcpSession(deviceId, client, service) {
    const existing = tcpSessions.get(deviceId)
    if (existing?.session && !existing.session.closed) return existing.session
    if (existing?.inflight) return existing.inflight
    const negUntil = negativeTcpCache.get(deviceId) ?? 0
    if (negUntil > Date.now()) return null

    const inflight = (async () => {
      try {
        // 1. Forward dial: ask target device for ephemeral LAN/Tailscale encrypted TCP offer
        const reply = await client.rpc('service.direct', { op: 'direct_tcp', service: service.id, host: service.host }, undefined, { timeoutMs: 2_500 }).catch(error => { if (isServiceDirectDenial(error)) throw error; return null })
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
          } catch (error) {
            // Reverse dial not reachable either; close any raced session cleanly.
            if (revSession && !revSession.closed) revSession.close()
            if (isServiceDirectDenial(error)) throw error
          } finally {
            if (timer) clearTimeout(timer)
          }
        }
        negativeTcpCache.set(deviceId, Date.now() + 20_000)
        return null
      } catch (error) {
        if (isServiceDirectDenial(error)) throw error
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
  async function connectStream(serviceOrHost, { signal, trace = () => {} } = {}) {
    checkServiceDeadline(signal)
    if (!enabled()) return null
    const note = (stage, error) => {
      try { trace(stage, error ? { code: /^[A-Z_0-9]+$/.test(error?.code ?? '') ? error.code : 'SERVICE_DIRECT_FAILED' } : {}) } catch {}
    }
    const service = await waitFor(signal, () => typeof serviceOrHost === 'string'
      ? lookup(serviceOrHost.toLowerCase()).catch(() => null)
      : (serviceOrHost?.id && (serviceOrHost.device || serviceOrHost.deviceId) ? serviceOrHost : lookup(String(serviceOrHost?.host ?? '').toLowerCase()).catch(() => null)))
    const targetDevice = service?.device ?? service?.deviceId
    if (!service || !targetDevice || targetDevice === device()) return null
    if (service.status === 'paused' || service.status === 'paused_by_plan') return null

    if (!await waitFor(signal, () => eligible(service))) { note('direct_ineligible'); return null }
    const connected = await waitFor(signal, () => connect(targetDevice).catch(error => { note('connect_failed', error); if (isServiceDirectDenial(error)) throw error; return null }))
    const client = connected?.client
    if (!client) return null

    const openOn = async (session, transport) => {
      if (!session || session.closed) return null
      try {
        const stream = await waitFor(signal,
          () => session.openStream({ service: service.id, host: service.host }, { timeoutMs: 2_500, optimistic: true }),
          late => late?.destroy())
        stream.setTimeout = () => stream
        note(transport + '_ready')
        return { stream, transport, service }
      } catch (error) {
        checkServiceDeadline(signal)
        note(transport + '_open_failed', error)
        // A mux that refused an explicitly opened stream already had a valid route; do not silently reroute refusal.
        if (isServiceDirectDenial(error) || /^(Direct|P2P) stream rejected$/.test(error?.message ?? '')) denied()
        return null
      }
    }

    // Prefer an already healthy route before negotiating a new one, keeping the established LAN preference.
    let opened = await openOn(tcpSessions.get(targetDevice)?.session, 'lan-tcp')
    if (opened) return opened
    opened = await openOn(p2pSessions.get(targetDevice)?.session, 'p2p-rtc')
    if (opened) return opened

    // Cancellation only detaches this waiter; a shared handshake may still be needed by another caller.
    note('lan_negotiating')
    const tcpSess = await waitFor(signal, () => ensureTcpSession(targetDevice, client, service))
    opened = await openOn(tcpSess, 'lan-tcp')
    if (opened) return opened

    note('p2p_negotiating')
    const p2pSess = await waitFor(signal, () => ensureP2pSession(targetDevice, client, service))
    opened = await openOn(p2pSess, 'p2p-rtc')
    if (opened) return opened

    if (directMode(client.getStats().mode)) {
      try {
        const stream = await waitFor(signal, () => rpcP2pTunnel(client, service), late => late?.destroy())
        return { stream, transport: 'p2p', service }
      } catch (error) {
        checkServiceDeadline(signal)
        note('legacy_open_failed', error)
        if (isServiceDirectDenial(error)) throw error
      }
    }
    return null
  }

  /** Probes whether a direct Layer 2 path (LAN TCP or WAN P2P) is currently reachable to the target service. */
  async function ensureConnected(serviceOrHost) {
    if (!enabled()) return null
    const service = typeof serviceOrHost === 'string'
      ? await lookup(serviceOrHost.toLowerCase()).catch(() => null)
      : (serviceOrHost?.id && (serviceOrHost.device || serviceOrHost.deviceId) ? serviceOrHost : await lookup(String(serviceOrHost?.host ?? '').toLowerCase()).catch(() => null))
    const targetDevice = service?.device ?? service?.deviceId
    if (!service || !targetDevice || targetDevice === device()) return null
    if (service.status === 'paused' || service.status === 'paused_by_plan') return null
    if (!await eligible(service)) return null
    const connected = await connect(targetDevice).catch(error => { if (isServiceDirectDenial(error)) throw error; return null })
    const client = connected?.client
    if (!client) return null
    const tcpSess = await ensureTcpSession(targetDevice, client, service)
    if (tcpSess && !tcpSess.closed) return { transport: 'lan-tcp', service }
    const p2pSess = await ensureP2pSession(targetDevice, client, service)
    if (p2pSess && !p2pSess.closed) return { transport: 'p2p-rtc', service }
    if (directMode(client.getStats().mode)) return { transport: 'p2p', service }
    return null
  }

  async function open(url) {
    const target = new URL(url)
    if (!enabled() || target.protocol !== 'https:') return
    const service = await lookup(target.host.toLowerCase()).catch(() => null)
    const targetDevice = service?.device ?? service?.deviceId
    if (!service || !targetDevice || targetDevice === device()) return

    // Probe whether direct path (LAN TCP or WAN P2P) is actually reachable before launching local proxy
    const probe = await ensureConnected(service)
    if (!probe) return

    let entry = entries.get(service.id)
    if (!entry) {
      const sockets = new Set()
      let boundPort = 0
      const forward = async (req, res, head) => {
        const upgrade = !!head
        const fail = (status = 502) => {
          if (upgrade || res.headersSent) res.destroy()
          else { res.writeHead(status); res.end() }
        }
        try {
          if (!enabled() || !isSafeLoopbackBrowserRequest(req, boundPort)) return fail(403)
          const path = req.url
          const directConn = await connectStream(service)
          if (!directConn) return fail(502)
          const { stream } = directConn
          if (res.destroyed || !enabled()) { stream.destroy(); return fail(502) }
          const headers = { ...req.headers, host: service.host, connection: upgrade ? 'Upgrade' : 'close' }
          for (const k of Object.keys(headers)) if (/^(linxiq-|cf-|proxy-|x-forwarded-|forwarded$|transfer-encoding$|keep-alive$)/i.test(k)) delete headers[k]
          if (headers.origin) headers.origin = 'https://' + service.host
          if (headers.referer) headers.referer = 'https://' + service.host + path
          const upstream = request({ method: req.method, path, headers, createConnection: () => stream }, answer => {
            if (upgrade) { answer.destroy(); return fail(502) }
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
          upstream.on('error', () => fail(502))
          res.on('close', () => { stream.destroy(); upstream.destroy() })
          res.on('error', () => stream.destroy())
          req.pipe(upstream)
        } catch { fail(502) }
      }
      const server = createServer((req, res) => forward(req, res))
      server.requestTimeout = 0
      server.headersTimeout = 0
      server.on('upgrade', forward)
      server.on('connection', s => { try { s.setNoDelay(true) } catch {}; sockets.add(s); s.on('close', () => sockets.delete(s)) })
      // Deterministic dedicated port per service for stable bookmarks/cookies & strict Origin isolation (fallback to ephemeral if busy).
      const preferredPort = stablePortForHost(service.host)
      await new Promise((resolve, reject) => {
        const tryListen = port => {
          server.once('error', err => {
            if (port !== 0 && ['EADDRINUSE', 'EACCES'].includes(err.code)) tryListen(0)
            else reject(err)
          })
          server.listen(port, '127.0.0.1', () => {
            server.removeAllListeners('error')
            resolve()
          })
        }
        tryListen(preferredPort)
      })
      boundPort = server.address().port
      entry = { base: 'http://127.0.0.1:' + boundPort, close() { server.close(); for (const s of sockets) s.destroy() } }
      entries.set(service.id, entry)
    }
    return entry.base + target.pathname + target.search + target.hash
  }

  return {
    open,
    connectStream,
    ensureConnected,
    close() {
      p2pGeneration++
      for (const e of entries.values()) e.close()
      entries.clear()
      for (const item of tcpSessions.values()) item.session?.close()
      tcpSessions.clear()
      for (const item of p2pSessions.values()) {
        try { item.session?.close() } catch {}
        try { item.adapter?.close() } catch {}
      }
      p2pSessions.clear()
      try { nativePool?.close() } catch {}
      negativeTcpCache.clear()
      negativeP2pCache.clear()
      tcpEndpoint.close()
    },
  }
}
