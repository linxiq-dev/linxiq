import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { RTCPeerConnection } from 'werift'

const PROTOCOL = 'linxiq-resource-v1'
const WINDOW = 128 * 1024
const CHUNK = 16 * 1024
const PEERS = 4
const LEASE = 4_500
const HEARTBEAT_MS = 3_000
const SESSION_MS = 10 * 60_000

const lan = new BlockList()
lan.addSubnet('10.0.0.0', 8)
lan.addSubnet('172.16.0.0', 12)
lan.addSubnet('192.168.0.0', 16)
const usable6 = new BlockList()
usable6.addSubnet('2000::', 3, 'ipv6')
usable6.addSubnet('fc00::', 7, 'ipv6')
const virtual = /(?:^lo\d*$|^utun|^tun|^tap|^awdl|^llw|tailscale|wireguard|vpn|virtual|vethernet|loopback|vmware|vbox|docker|teredo|isatap)/i

/** Bind only to an eligible LAN interface per family, with no wildcard or VPN candidates. */
export function browserLanAddresses(interfaces = networkInterfaces()) {
  const result = {}
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (virtual.test(name)) continue
    for (const item of addresses ?? []) {
      if (item.internal || item.address.includes('%')) continue
      if (!result.udp4 && isIP(item.address) === 4 && lan.check(item.address, 'ipv4')) result.udp4 = item.address
      if (!result.udp6 && isIP(item.address) === 6 && usable6.check(item.address, 'ipv6')) result.udp6 = item.address
    }
  }
  return result
}

function serveResources(channel, binding, gateway, end) {
  const streams = new Map()
  let lastId = 0, rateStart = 0, frameCount = 0, requests = 0
  const send = message => channel.send(JSON.stringify(message))
  const close = () => {
    for (const state of streams.values()) { state.controller.abort(); state.wake?.() }
    streams.clear()
  }
  channel.bufferedAmountLowThreshold = WINDOW
  channel.bufferedAmountLow.subscribe(() => { for (const state of streams.values()) state.wake?.() })
  channel.stateChanged.subscribe(state => { if (state === 'closed') end() })

  async function room(state) {
    const { signal } = state.controller
    while (!signal.aborted && (!state.credit || channel.bufferedAmount > WINDOW)) {
      await new Promise(resolve => {
        state.wake = () => { clearTimeout(timer); state.wake = undefined; resolve() }
        const timer = setTimeout(() => { state.controller.abort(); state.wake?.() }, 30_000).unref()
      })
    }
    signal.throwIfAborted()
  }

  async function serve(spec, state) {
    const { id } = spec, { signal } = state.controller
    try {
      const response = await gateway.directRead(binding, spec, signal)
      signal.throwIfAborted()
      send({ op: 'head', id, status: response.status, headers: response.headers, length: response.length })
      if (spec.method === 'HEAD') { response.body.resume(); return }
      let sent = 0
      for await (const data of response.body) {
        for (let offset = 0; offset < data.length;) {
          await room(state)
          const size = Math.min(CHUNK, state.credit, data.length - offset)
          if (sent + size > response.length) throw new Error('Unexpected resource size')
          const frame = Buffer.allocUnsafe(size + 4)
          frame.writeUInt32BE(id)
          data.copy(frame, 4, offset, offset + size)
          state.credit -= size; offset += size; sent += size
          channel.send(frame)
        }
      }
      if (sent !== response.length) throw new Error('Incomplete resource')
      send({ op: 'end', id })
    } catch (error) {
      if (!signal.aborted && channel.readyState === 'open') {
        try { send({ op: 'reject', id, reason: error.code === 'POLICY' ? 'policy' : 'transport' }) } catch { end() }
      }
    } finally { streams.delete(id) }
  }

  channel.onMessage.subscribe(raw => {
    try {
      if (typeof raw !== 'string' || raw.length > 1_200 || !gateway.directRoute(binding)) { end(); return }
      const now = Date.now()
      if (now - rateStart >= 1000) { rateStart = now; frameCount = 0; requests = 0 }
      if (++frameCount > 8_192) { end(); return }
      const message = JSON.parse(raw), { op, id } = message
      if (!Number.isInteger(id) || id < 1 || id > 0xffff_fffe) { end(); return }
      if (op === 'get' && id > lastId) {
        lastId = id
        if (streams.size >= 4 || ++requests > 32) { send({ op: 'reject', id, reason: 'busy' }); return }
        const state = { controller: new AbortController(), credit: WINDOW }
        streams.set(id, state)
        void serve(message, state)
      } else if (op === 'cancel') {
        const state = streams.get(id)
        state?.controller.abort(); state?.wake?.()
      } else if (op === 'credit') {
        const state = streams.get(id)
        if (!state) return
        if (!Number.isInteger(message.bytes) || message.bytes < 1 || message.bytes > WINDOW - state.credit) { end(); return }
        state.credit += message.bytes
        state.wake?.()
      } else { end() }
    } catch { end() }
  })
  return close
}

/**
 * WebRTC DataChannel bridge for the domestic workbench WSS (`rtc.offer` / `rtc.answer` / `rtc.candidates` /
 * `rtc.connected` / `rtc.close`). Keeps Werift passive ICE-Lite, 128 KiB credit / 16 KiB frame resource serving,
 * `service-direct-resource.js` allowlist guard, 4.5s handshake lease, `expiresAt` expiry, and instant revocation.
 */
export function createBrowserDirectBridge({
  gateway,
  addresses = browserLanAddresses,
  iceServers = [{ urls: 'stun:stun.l.google.com:19302' }],
  now = Date.now,
  heartbeatMs = HEARTBEAT_MS,
  sessionMs = SESSION_MS,
  createPeerConnection = options => new RTCPeerConnection(options),
}) {
  const peers = new Map()
  let closed = false

  function expiryMs(raw) {
    if (!Number.isSafeInteger(raw) || raw <= 0) return now() + LEASE
    // Accept both unix milliseconds (> 1e12) and unix seconds.
    return raw < 1e12 ? raw * 1000 : raw
  }

  function onOffer(offer, send) {
    if (closed || !offer?.id || peers.has(offer.id) || peers.size >= PEERS) return false
    const binding = {
      id: offer.id,
      service: offer.service,
      host: offer.host,
      version: offer.version,
      user: offer.user,
      sdp: offer.sdp,
      expiresAt: expiryMs(offer.expiresAt),
    }
    if (binding.expiresAt <= now() || !gateway.directRoute(binding)) return false
    const iface = addresses()
    if (!iface.udp4 && !iface.udp6) return false

    const pc = createPeerConnection({
      iceLite: true,
      iceStunWithIceLite: iceServers.length > 0,
      iceStunGatherTimeout: 0.23,
      iceServers,
      iceUseIpv4: !!iface.udp4,
      iceUseIpv6: !!iface.udp6,
      iceInterfaceAddresses: iface,
      iceUseLinkLocalAddress: false,
      iceAdditionalHostAddresses: Object.values(iface),
      maxMessageSize: CHUNK + 4,
      bundlePolicy: 'max-bundle',
    })
    const controller = new AbortController()
    const state = {
      binding,
      pc,
      controller,
      connected: false,
      handshakeUntil: now() + LEASE,
      pendingRemoteCandidates: Array.isArray(offer.candidates) ? [...offer.candidates] : [],
      remoteReady: false,
    }
    peers.set(binding.id, state)

    const end = (notify = true) => {
      if (controller.signal.aborted) return
      controller.abort()
      clearTimeout(state.gatherTimer)
      clearInterval(state.heartbeatTimer)
      state.shutdown?.()
      peers.delete(binding.id)
      void pc.close().catch(() => {})
      if (notify && !closed) {
        try { send({ t: 'rtc.close', id: binding.id }) } catch { /* ignore */ }
      }
    }
    state.end = end

    const markConnected = () => {
      if (state.connected || controller.signal.aborted) return
      state.connected = true
      // The server issues a short handshake ticket in rtc.offer (4s) and extends the live session
      // to sessionMs (10 min) once the browser confirms. Upgrade the local cap accordingly; server
      // rtc.close and local gateway.directRoute() still enforce immediate revocation.
      binding.expiresAt = Math.max(binding.expiresAt, now() + sessionMs)
      if (send({ t: 'rtc.connected', id: binding.id }) === false) { end(false); return }
      state.heartbeatTimer = setInterval(() => {
        if (controller.signal.aborted) return
        if (binding.expiresAt <= now() || !gateway.directRoute(binding)) { end(true); return }
        if (send({ t: 'rtc.connected', id: binding.id }) === false) end(false)
      }, heartbeatMs).unref()
    }

    pc.connectionStateChange.subscribe(value => {
      if (value === 'connected') markConnected()
      else if (value === 'failed' || value === 'closed') end()
    })

    pc.onDataChannel.subscribe(channel => {
      if (state.shutdown || channel.label !== PROTOCOL || channel.protocol !== PROTOCOL || !channel.ordered ||
          channel.maxPacketLifeTime != null || channel.maxRetransmits != null || !gateway.directRoute(binding)) {
        end()
        return
      }
      markConnected()
      state.shutdown = serveResources(channel, binding, gateway, end)
    })

    const queued = [], sent = new Set()
    let answer, sentAnswer = false
    const flushSignals = () => {
      if (!answer || controller.signal.aborted) return
      if (!sentAnswer) {
        sentAnswer = true
        const batch = queued.splice(0, 16)
        if (send({ t: 'rtc.answer', id: binding.id, sdp: answer, candidates: batch }) === false) { end(false); return }
      }
      while (queued.length && !controller.signal.aborted) {
        const batch = queued.splice(0, 16)
        if (send({ t: 'rtc.candidates', id: binding.id, candidates: batch }) === false) { end(false); return }
      }
    }

    pc.onIceCandidate.subscribe(candidate => {
      if (!candidate || sent.size >= 16 || controller.signal.aborted) return
      const { candidate: line, sdpMLineIndex } = candidate.toJSON()
      const parts = line.split(' '), address = parts[4]
      if (sdpMLineIndex !== 0 || !isIP(address) || !['host', 'srflx'].includes(parts[7]) ||
          (parts[7] === 'host' && !Object.values(iface).includes(address)) || sent.has(line)) return
      sent.add(line)
      queued.push(line)
      state.gatherTimer ??= setTimeout(() => { state.gatherTimer = undefined; flushSignals() }, 15).unref()
    })

    void (async () => {
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: binding.sdp })
        state.remoteReady = true
        for (const line of state.pendingRemoteCandidates.splice(0)) {
          if (controller.signal.aborted) return
          await pc.addIceCandidate({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 }).catch(() => {})
        }
        const local = await pc.createAnswer()
        answer = local.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gm, '')
        const ready = pc.setLocalDescription(local)
        flushSignals()
        await ready
      } catch {
        end()
      }
    })()
    return true
  }

  function onCandidates(msg) {
    const state = peers.get(msg?.id)
    if (!state || state.controller.signal.aborted || !Array.isArray(msg.candidates)) return
    for (const line of msg.candidates) {
      if (!state.remoteReady) state.pendingRemoteCandidates.push(line)
      else void state.pc.addIceCandidate({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 }).catch(() => {})
    }
  }

  function onClose(id) {
    peers.get(id)?.end(false)
  }

  const checkLocal = () => {
    const at = now()
    for (const state of [...peers.values()]) {
      if (state.binding.expiresAt <= at || (!state.connected && state.handshakeUntil <= at) || !gateway.directRoute(state.binding)) {
        state.end(true)
      }
    }
  }
  const timer = setInterval(checkLocal, 250).unref()

  return {
    onOffer,
    onCandidates,
    onClose,
    check: checkLocal,
    revoke(serviceId) {
      for (const state of [...peers.values()]) {
        if (state.binding.service === serviceId) state.end(true)
      }
    },
    stats: () => ({ peers: peers.size }),
    close() {
      closed = true
      clearInterval(timer)
      for (const state of [...peers.values()]) state.end(false)
    },
  }
}
