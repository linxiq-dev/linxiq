/**
 * Host-side Layer 3 Browser WebRTC Direct Resource Bridge (`linxiq-resource-v2`).
 *
 * Receives `rtc.offer` / `rtc.candidates` / `rtc.close` control frames from the Go Data Plane over
 * the outbound `/_linxiq/publisher` WebSocket, establishes a DataChannel-only RTCPeerConnection
 * directly with the authenticated visitor's browser, and streams safe static/media/Range resources
 * with a 2 MiB sliding window and 64 KiB binary frames directly from the local upstream service.
 *
 * Transport backend priority:
 *   1. Pluggable `createPeerConnection` (Phase 4 isolated Rust native `linxiq-rtc-worker` when bundled)
 *   2. Automatic fallback to pure-JS `werift` (`RTCPeerConnection`)
 */
import { networkInterfaces } from 'node:os'
import { SKIP_VIRTUAL_IFACE } from './direct-tcp.js'
import { createNativeRtcWorkerPool } from './native-rtc-worker.js'
import { encodeWorkbenchData } from './service-workbench-channel.js'

export const DIRECT_RTC_PROTOCOL = 'linxiq-resource-v2'
export const DIRECT_RTC_WINDOW = 2 * 1024 * 1024
/** Keep binary frame (5-byte header + payload) strictly under the universal 64 KiB SCTP max-message-size limit. */
export const DIRECT_RTC_CHUNK = 60 * 1024
const DC_HIGH_WATER = 1024 * 1024
const MAX_PEERS = 16
const MAX_STREAMS_PER_PEER = 64
const MAX_PEER_LIFETIME_MS = 15 * 60_000

let weriftPromise
async function loadWerift() {
  weriftPromise ??= import('werift')
  return weriftPromise
}

/** Private LAN & Tailscale IPv4 addresses on this computer for direct browser ICE host candidates (excludes virtual NICs). */
export function browserLanAddresses(interfaces = networkInterfaces()) {
  const out = []
  const seen = new Set()
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    if (SKIP_VIRTUAL_IFACE.test(name)) continue
    for (const entry of list ?? []) {
      if (!entry || entry.internal) continue
      const family = entry.family === 'IPv4' || entry.family === 4 ? 4 : 0
      if (family !== 4) continue
      const ip = String(entry.address ?? '').trim()
      if (!ip || seen.has(ip)) continue
      const parts = ip.split('.').map(Number)
      if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) continue
      const [a, b] = parts
      const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
      if (!isPrivate) continue
      seen.add(ip)
      out.push(ip)
    }
  }
  return out
}

function virtualInterfaceIps(interfaces = networkInterfaces()) {
  const blocked = new Set()
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    if (!SKIP_VIRTUAL_IFACE.test(name)) continue
    for (const entry of list ?? []) {
      if (entry?.address) blocked.add(String(entry.address).split('%', 1)[0])
    }
  }
  return blocked
}

function isCleanHostCandidate(cand, blockedIps) {
  if (typeof cand !== 'string' || !cand) return false
  const s = cand.replace(/^a=/, '').trim()
  if (!s.startsWith('candidate:')) return false
  const fields = s.split(/\s+/)
  if (fields.length < 8 || fields[2]?.toLowerCase() !== 'udp' || fields[6] !== 'typ') return false
  const ip = fields[4]
  if (!ip || ip === '127.0.0.1' || ip === '0.0.0.0' || ip.startsWith('169.254.') || ip.startsWith('198.18.')) return false
  if (fields[7]?.toLowerCase() === 'host' && blockedIps.has(ip)) return false
  return true
}

function defaultRtcFactory() {
  return async ({ iceServers }) => {
    const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = await loadWerift()
    const pc = new RTCPeerConnection({
      iceServers: iceServers.length ? [{ urls: iceServers }] : [],
      iceUseIpv4: true,
      iceUseIpv6: false,
    })
    return {
      pc,
      async acceptOfferAndCreateAnswer(sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp, 'offer'))
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        return pc.localDescription?.sdp ?? answer.sdp
      },
      async addIceCandidate(candidate) {
        if (!candidate) return
        try {
          await pc.addIceCandidate(new RTCIceCandidate({ candidate, sdpMid: '0', sdpMLineIndex: 0 }))
        } catch { /* ignore malformed/late candidates */ }
      },
      onIceCandidate(cb) {
        pc.onIceCandidate?.subscribe?.(cand => { if (cand?.candidate) cb(cand.candidate) })
      },
      onConnectionStateChange(cb) {
        pc.connectionStateChange?.subscribe?.(state => cb(String(state)))
        pc.iceConnectionStateChange?.subscribe?.(state => {
          const s = String(state)
          if (s === 'failed' || s === 'closed' || s === 'disconnected') cb(s)
        })
      },
      onDataChannel(cb) {
        pc.onDataChannel?.subscribe?.(rawDc => {
          const listeners = { message: [], open: [], close: [] }
          rawDc.onMessage?.subscribe?.(data => {
            for (const fn of listeners.message) fn(data)
          })
          rawDc.stateChanged?.subscribe?.(st => {
            const s = String(st)
            if (s === 'open') for (const fn of listeners.open) fn()
            if (s === 'closed' || s === 'closing') for (const fn of listeners.close) fn()
          })
          cb({
            label: rawDc.label,
            protocol: rawDc.protocol,
            get readyState() { return String(rawDc.readyState ?? 'open') },
            get bufferedAmount() { return Number(rawDc.bufferedAmount ?? 0) },
            send(payload) { rawDc.send(payload) },
            close() { try { rawDc.close() } catch {} },
            onMessage(fn) { listeners.message.push(fn) },
            onOpen(fn) { listeners.open.push(fn) },
            onClose(fn) { listeners.close.push(fn) },
          })
        })
      },
      close() {
        try { pc.close() } catch {}
      },
    }
  }
}

function sanitizeStunUrls(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    const s = String(item ?? '').trim()
    if (/^stuns?:/i.test(s) && s.length <= 256 && !out.includes(s)) out.push(s)
  }
  return out
}

export function createBrowserDirectBridge({
  gateway,
  iceServers = () => [],
  createPeerConnection,
  useNativeWorker = true,
  log = () => {},
  now = () => Date.now(),
}) {
  const peers = new Map()
  const fallbackFactory = defaultRtcFactory()
  const nativePool = !createPeerConnection && useNativeWorker ? createNativeRtcWorkerPool({ log }) : null
  const buildPc = async (opts) => {
    if (createPeerConnection) {
      try {
        const customPc = await createPeerConnection(opts)
        if (customPc) return customPc
      } catch (error) {
        log(`services direct: custom rtc backend unavailable, falling back to werift (${error.message})`)
      }
    } else if (nativePool?.available()) {
      try {
        const nativePc = await nativePool.createPeerConnection(opts)
        if (nativePc) return nativePc
      } catch (error) {
        log(`services direct: native rtc worker unavailable, falling back to werift (${error.message})`)
      }
    }
    return fallbackFactory(opts)
  }

  function closePeer(id, notify = false) {
    const peer = peers.get(id)
    if (!peer) return
    peers.delete(id)
    peer.closed = true
    clearTimeout(peer.lifeTimer)
    for (const st of [...peer.streams.values()]) {
      st.closed = true
      clearTimeout(st.flushTimer)
      try { st.abort?.() } catch {}
    }
    peer.streams.clear()
    try { peer.dc?.close() } catch {}
    try { peer.adapter?.close() } catch {}
    if (notify) {
      try { peer.send({ t: 'rtc.close', id }) } catch {}
    }
  }

  function sendCtrl(peer, msg) {
    if (peer.closed || !peer.dc || peer.dc.readyState !== 'open') return false
    try { peer.dc.send(JSON.stringify(msg)); return true } catch { return false }
  }

  function handleGetRequest(peer, msg) {
    const id = Number(msg.id)
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return
    if (peer.streams.has(id) || peer.streams.size >= MAX_STREAMS_PER_PEER) {
      sendCtrl(peer, { t: 'error', id, code: 'BUSY' })
      return
    }
    const maxWin = Number.isInteger(msg.window) && msg.window >= 64 * 1024 && msg.window <= DIRECT_RTC_WINDOW
      ? msg.window
      : DIRECT_RTC_WINDOW
    const ac = new AbortController()
    const st = {
      id,
      credit: maxWin,
      maxWin,
      queue: [],
      queuedBytes: 0,
      sourceEnded: false,
      closed: false,
      flushTimer: null,
      upstream: null,
      abort: () => ac.abort(),
    }
    peer.streams.set(id, st)

    const dropStream = (errorCode) => {
      if (st.closed) return
      st.closed = true
      clearTimeout(st.flushTimer)
      peer.streams.delete(id)
      st.queue.length = 0
      st.queuedBytes = 0
      try { st.abort() } catch {}
      if (errorCode) sendCtrl(peer, { t: 'error', id, code: errorCode })
    }

    const flush = () => {
      if (st.closed || peer.closed || !peer.dc || peer.dc.readyState !== 'open') return
      while (st.queue.length > 0 && st.credit > 0) {
        if ((peer.dc.bufferedAmount ?? 0) > DC_HIGH_WATER) {
          if (!st.flushTimer) {
            st.flushTimer = setTimeout(() => { st.flushTimer = null; flush() }, 10)
            st.flushTimer.unref?.()
          }
          st.upstream?.pause?.()
          return
        }
        const head = st.queue[0]
        const take = Math.min(DIRECT_RTC_CHUNK, st.credit, head.length)
        const slice = take === head.length ? st.queue.shift() : head.subarray(0, take)
        if (take < head.length) st.queue[0] = head.subarray(take)
        st.queuedBytes -= take
        st.credit -= take
        try {
          peer.dc.send(encodeWorkbenchData(id, slice, DIRECT_RTC_CHUNK))
        } catch {
          dropStream()
          return
        }
      }
      if (st.queuedBytes < DIRECT_RTC_CHUNK * 4 && st.credit > 0) {
        st.upstream?.resume?.()
      }
      if (st.sourceEnded && st.queue.length === 0) {
        st.closed = true
        peer.streams.delete(id)
        sendCtrl(peer, { t: 'end', id })
      }
    }
    st.flush = flush

    void gateway.directRead(peer.binding, {
      method: msg.method,
      path: msg.path,
      headers: msg.headers,
    }, ac.signal).then(res => {
      if (st.closed || peer.closed) {
        try { res.abort?.() } catch {}
        return
      }
      if (!res.ok) {
        dropStream(res.code || 'POLICY')
        return
      }
      st.abort = () => { ac.abort(); try { res.abort?.() } catch {} }
      if (!sendCtrl(peer, { t: 'head', id, status: res.status, headers: res.headers })) {
        dropStream()
        return
      }
      if (String(msg.method ?? 'GET').toUpperCase() === 'HEAD' || !res.stream) {
        st.closed = true
        peer.streams.delete(id)
        sendCtrl(peer, { t: 'end', id })
        try { res.abort?.() } catch {}
        return
      }
      st.upstream = res.stream
      res.stream.on('data', chunk => {
        if (st.closed || peer.closed) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (!buf.length) return
        st.queue.push(buf)
        st.queuedBytes += buf.length
        if (st.queuedBytes >= DIRECT_RTC_WINDOW) res.stream.pause()
        flush()
      })
      res.stream.on('end', () => {
        if (st.closed) return
        st.sourceEnded = true
        flush()
      })
      res.stream.on('error', () => dropStream('UPSTREAM_ERROR'))
    }).catch(() => dropStream('UPSTREAM_ERROR'))
  }

  function attachDataChannel(peer, dc) {
    if (peer.closed || peer.dc || dc.label !== 'linxiq-direct' || dc.protocol !== DIRECT_RTC_PROTOCOL) {
      try { dc.close() } catch {}
      return
    }
    peer.dc = dc
    dc.onOpen(() => {
      if (!peer.closed) {
        try { peer.send({ t: 'rtc.connected', id: peer.id }) } catch {}
      }
    })
    dc.onClose(() => closePeer(peer.id, true))
    dc.onMessage(raw => {
      if (peer.closed) return
      let text
      if (typeof raw === 'string') text = raw
      else if (Buffer.isBuffer(raw)) text = raw.toString('utf8')
      else if (raw instanceof Uint8Array) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
      else return
      let msg
      try { msg = JSON.parse(text) } catch { return }
      if (!msg || typeof msg !== 'object') return
      if (msg.t === 'get') {
        handleGetRequest(peer, msg)
        return
      }
      if (msg.t === 'credit') {
        const st = peer.streams.get(msg.id)
        if (!st || !Number.isInteger(msg.n) || msg.n < 1) return
        st.credit = Math.min(st.maxWin, st.credit + msg.n)
        st.flush?.()
        return
      }
      if (msg.t === 'cancel') {
        const st = peer.streams.get(msg.id)
        if (!st) return
        st.closed = true
        clearTimeout(st.flushTimer)
        peer.streams.delete(msg.id)
        try { st.abort?.() } catch {}
      }
    })
  }

  return {
    onOffer(msg, send) {
      if (peers.size >= MAX_PEERS) return false
      const binding = { id: msg.service, host: msg.host, version: msg.version, user: msg.user }
      if (!gateway.directRoute?.(binding)) return false
      const peer = {
        id: msg.id,
        binding,
        send,
        adapter: null,
        dc: null,
        closed: false,
        streams: new Map(),
        pendingCands: [],
        lifeTimer: null,
      }
      peer.lifeTimer = setTimeout(() => closePeer(msg.id, true), MAX_PEER_LIFETIME_MS)
      peer.lifeTimer.unref?.()
      peers.set(msg.id, peer)

      const stunUrls = sanitizeStunUrls(typeof iceServers === 'function' ? iceServers() : iceServers)
      void (async () => {
        const adapter = await buildPc({ iceServers: stunUrls, lanAddresses: browserLanAddresses() })
        if (peer.closed) { adapter.close(); return }
        peer.adapter = adapter
        let answered = false
        const initialCands = []
        const blockedIps = virtualInterfaceIps()
        adapter.onIceCandidate(cand => {
          if (peer.closed || !cand || !isCleanHostCandidate(cand, blockedIps)) return
          if (!answered) {
            if (initialCands.length < 12) initialCands.push(cand)
          } else {
            peer.send({ t: 'rtc.candidates', id: peer.id, candidates: [cand] })
          }
        })
        adapter.onConnectionStateChange(st => {
          if (st === 'failed' || st === 'closed') closePeer(peer.id, true)
        })
        adapter.onDataChannel(dc => attachDataChannel(peer, dc))

        const answerSdp = await adapter.acceptOfferAndCreateAnswer(msg.sdp)
        for (const c of msg.candidates ?? []) await adapter.addIceCandidate(c)
        for (const c of peer.pendingCands.splice(0)) await adapter.addIceCandidate(c)
        // Brief 150ms gather window so host LAN candidates ride directly in rtc.answer (1 RTT).
        await new Promise(resolve => {
          const t = setTimeout(resolve, 150)
          t.unref?.()
        })
        if (peer.closed) return
        answered = true
        if (!peer.send({ t: 'rtc.answer', id: peer.id, sdp: answerSdp, candidates: initialCands })) {
          closePeer(peer.id, false)
        }
      })().catch(error => {
        log(`services direct: offer failed (${error.message})`)
        closePeer(msg.id, true)
      })
      return true
    },

    onCandidates(msg) {
      const peer = peers.get(msg?.id)
      if (!peer || peer.closed) return
      const list = Array.isArray(msg.candidates) ? msg.candidates : []
      if (!peer.adapter) {
        peer.pendingCands.push(...list.slice(0, 16))
        return
      }
      for (const c of list) void peer.adapter.addIceCandidate(c)
    },

    onClose(id) {
      closePeer(id, false)
    },

    revoke(serviceId, minVersion = Infinity) {
      for (const [id, peer] of [...peers]) {
        if (peer.binding.id === serviceId && peer.binding.version < minVersion) {
          closePeer(id, true)
        }
      }
    },

    close() {
      for (const id of [...peers.keys()]) closePeer(id, true)
      try { nativePool?.close() } catch {}
    },

    status: () => ({ peers: peers.size, nativeWorker: Boolean(nativePool?.available()) }),
  }
}
