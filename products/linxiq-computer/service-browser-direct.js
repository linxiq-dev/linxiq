import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { RTCPeerConnection } from 'werift'

const PROTOCOL = 'linxiq-resource-v1'
const WINDOW = 128 * 1024
const CHUNK = 16 * 1024
const PEERS = 4
const LEASE = 4_500
const delay = (ms, signal) => new Promise(resolve => {
  if (signal.aborted) { resolve(); return }
  const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
  const timer = setTimeout(finish, ms).unref()
  signal.addEventListener('abort', finish, { once: true })
})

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

/** Owns the authenticated host signaling poll and all DataChannels for the current account. */
export function startBrowserDirectHost({ call, gateway, addresses = browserLanAddresses, iceServers = [{ urls: 'stun:stun.l.google.com:19302' }] }) {
  const peers = new Map(), stop = new AbortController()
  const path = '/api/v1/services/browser-direct'
  const post = (body, signal) => call('POST', path, body, { signal: AbortSignal.any([stop.signal, signal]) })

  function open(binding) {
    const iface = addresses()
    if (!iface.udp4 && !iface.udp6) return
    const pc = new RTCPeerConnection({ iceLite: true, iceStunWithIceLite: iceServers.length > 0, iceStunGatherTimeout: 0.23, iceServers,
      iceUseIpv4: !!iface.udp4, iceUseIpv6: !!iface.udp6, iceInterfaceAddresses: iface, iceUseLinkLocalAddress: false,
      iceAdditionalHostAddresses: Object.values(iface), maxMessageSize: CHUNK + 4, bundlePolicy: 'max-bundle' })
    const controller = new AbortController()
    const state = { binding, controller, keepUntil: performance.now() + LEASE }
    peers.set(binding.id, state)
    const end = (notify = true) => {
      if (controller.signal.aborted) return
      controller.abort(); clearTimeout(state.gatherTimer)
      state.shutdown?.()
      peers.delete(binding.id)
      void pc.close().catch(() => {})
      if (notify && !stop.signal.aborted) void post({ op: 'close', id: binding.id }, AbortSignal.timeout(1200)).catch(() => {})
    }
    state.end = end
    pc.connectionStateChange.subscribe(value => { if (value === 'failed' || value === 'closed') end() })
    pc.onDataChannel.subscribe(channel => {
      if (state.shutdown || channel.label !== PROTOCOL || channel.protocol !== PROTOCOL || !channel.ordered ||
          channel.maxPacketLifeTime != null || channel.maxRetransmits != null || !gateway.directRoute(binding)) { end(); return }
      state.shutdown = serveResources(channel, binding, gateway, end)
    })
    const queued = [], sent = new Set()
    let answer, publishing = false
    const publish = async () => {
      if (!answer || publishing || controller.signal.aborted || (!state.first && !queued.length)) return
      publishing = true
      try {
        while (!controller.signal.aborted && (state.first || queued.length)) {
          const sdp = state.first ? answer : undefined
          state.first = false
          await post({ op: 'signal', id: binding.id, ...(sdp && { sdp }), candidates: queued.splice(0) },
            AbortSignal.any([controller.signal, AbortSignal.timeout(1200)]))
        }
      } catch { end() } finally { publishing = false }
    }
    pc.onIceCandidate.subscribe(candidate => {
      if (!candidate || sent.size >= 16 || controller.signal.aborted) return
      const { candidate: line, sdpMid, sdpMLineIndex } = candidate.toJSON()
      const parts = line.split(' '), address = parts[4]
      if (sdpMLineIndex !== 0 || !isIP(address) || !['host', 'srflx'].includes(parts[7]) ||
          parts[7] === 'host' && !Object.values(iface).includes(address) || sent.has(line)) return
      sent.add(line)
      queued.push({ candidate: line, sdpMid, sdpMLineIndex })
      state.gatherTimer ??= setTimeout(() => { state.gatherTimer = undefined; void publish() }, 15).unref()
    })
    void (async () => {
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: binding.sdp })
        const local = await pc.createAnswer()
        // Offer/answer do not carry ICE addresses. The browser initiates ICE checks, including LAN checks;
        // incoming authenticated STUN checks teach the passive host its peer-reflexive address.
        answer = local.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gm, '')
        state.first = true
        const ready = pc.setLocalDescription(local)
        void publish()
        await ready
      } catch { end() }
    })()
  }

  const checkLocal = () => {
    for (const state of peers.values()) if (state.keepUntil <= performance.now() || !gateway.directRoute(state.binding)) state.end()
  }
  const timer = setInterval(checkLocal, 250).unref()
  void (async () => {
    let rev = ''
    while (!stop.signal.aborted) {
      try {
        const view = await post({ op: 'poll', rev }, AbortSignal.timeout(peers.size ? 5_000 : 24_000))
        if (stop.signal.aborted) return
        rev = view.rev
        const received = new Set(view.items.map(item => item.id))
        for (const [id, state] of peers) if (!received.has(id)) state.end(false)
        for (const item of view.items) {
          const state = peers.get(item.id)
          if (state) state.keepUntil = performance.now() + LEASE
          else if (item.sdp && peers.size < PEERS && gateway.directRoute(item)) open(item)
        }
        checkLocal()
      } catch {
        for (const state of peers.values()) state.end(false)
        rev = ''
        await delay(2500, stop.signal)
      }
    }
  })()
  return {
    check: checkLocal,
    revoke(id) {
      for (const state of peers.values()) if (state.binding.service === id) state.end()
    },
    close() {
      stop.abort(); clearInterval(timer)
      for (const state of peers.values()) state.end(false)
    },
  }
}
