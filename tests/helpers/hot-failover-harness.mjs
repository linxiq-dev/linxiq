/**
 * Shared fixture for hot-failover tests: an in-process WebSocket control hub that mirrors the
 * production data-plane control semantics (no data socket needed for hot relay, relay only after
 * secure.handshake stage 'ready', counter-preserving relay frames, targetDeviceId = recipient),
 * a controllable simulated WebRTC peer-connection broker (blackhole / ICE state / open delay /
 * old peer without the hot ACK channel), and a real HostServerConnection + AdaptiveTransport +
 * ClientSecureTransport link over it.
 *
 * Resolved relative to this file's repo root so the identical file works in linxiq-remote and
 * in linxiq (against linxiq/core synced by scripts/sdk-prepare.mjs).
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

export const repoRoot = new URL('../../', import.meta.url)

export async function loadCore() {
  const rtc = await import(new URL('core/sdk/remote-webrtc/dist/index.js', repoRoot).href)
  const hostMod = await import(new URL('core/runtime/dist/server-connection.js', repoRoot).href)
  const secureMod = await import(new URL('core/runtime/dist/client-secure-transport.js', repoRoot).href)
  const crypto = await import(new URL('core/sdk/remote-crypto/dist/index.js', repoRoot).href)
  const protocol = await import(new URL('core/sdk/remote-protocol/dist/index.js', repoRoot).href)
  const require = createRequire(new URL('core/runtime/package.json', repoRoot))
  const { WebSocketServer } = require('ws')
  return { rtc, hostMod, secureMod, crypto, protocol, WebSocketServer }
}

export const until = async (fn, ms, label) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await delay(10)
  }
  throw new Error(`Timed out waiting for ${label} after ${ms} ms`)
}

// ---------------------------------------------------------------------------
// Simulated WebRTC peer connection + data channels (works through real RtcDataChannelTransport)
// ---------------------------------------------------------------------------

class SimChannel {
  constructor(label, broker, owner) {
    this.label = label
    this.ordered = true
    this.readyState = 'connecting'
    this.bufferedAmount = 0
    this.binaryType = 'arraybuffer'
    this.broker = broker
    this.owner = owner
    this.peer = null
    this.onopenFired = false
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
    this.onbufferedamountlow = null
  }
  send(data) {
    if (this.readyState !== 'open') throw new Error('DataChannel is not open')
    if (!this.broker.directAlive) { this.broker.stats.dropped += 1; return }
    const bytes = typeof data === 'string'
      ? Buffer.from(data)
      : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
    const copy = new Uint8Array(bytes)
    setTimeout(() => {
      if (this.peer && this.peer.readyState === 'open' && this.broker.directAlive) {
        this.broker.stats.delivered += 1
        this.peer.onmessage?.({ data: copy.buffer })
      } else {
        this.broker.stats.dropped += 1
      }
    }, this.broker.delayMs)
  }
  fireOpen() {
    if (this.onopenFired || this.readyState !== 'open') return
    this.onopenFired = true
    this.onopen?.()
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    const peer = this.peer
    setTimeout(() => { this.onclose?.() }, 0)
    if (peer && peer.readyState !== 'closed') {
      peer.readyState = 'closed'
      setTimeout(() => { peer.onclose?.() }, 0)
    }
  }
}

class SimPc {
  constructor(options, broker) {
    this.id = 'pc' + (++broker.seq)
    this.broker = broker
    this.opts = options
    this.connectionState = 'new'
    this.iceConnectionState = 'new'
    this.iceGatheringState = 'new'
    this.signalingState = 'stable'
    this.ondatachannel = null
    this.onicecandidate = null
    this.onconnectionstatechange = null
    this.oniceconnectionstatechange = null
    this.onicegatheringstatechange = null
    this.channels = []
    this.remotePc = null
    this.openedSim = false
    this.pcClosed = false
  }
  createDataChannel(label, init = { ordered: true }) {
    const channel = new SimChannel(label, this.broker, this)
    channel.simInit = init
    this.channels.push(channel)
    if (this.openedSim && this.remotePc) this.broker.openChannelOn(this, this.remotePc, channel)
    return channel
  }
  async createOffer() { return { type: 'offer', sdp: `v=0\r\ns=${this.id}\r\n` } }
  async createAnswer() { return { type: 'answer', sdp: `v=0\r\na=${this.id}\r\n` } }
  async setLocalDescription(desc) {
    this.localDescription = desc
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
    const match = /[sa]=(pc\d+)/.exec(desc.sdp)
    if (match) {
      const other = this.broker.byId.get(match[1])
      if (other) {
        this.remotePc = other
        other.remotePc = this
        if (!this.openedSim) this.broker.notePair(other.openedSim ? other : this)
      }
    }
    this.broker.kickOpenCheck()
  }
  async addIceCandidate() {}
  async getStats() { return new Map() }
  setIceForTest(state) {
    this.iceConnectionState = state
    this.oniceconnectionstatechange?.()
  }
  close() {
    if (this.pcClosed) return
    this.pcClosed = true
    this.connectionState = 'closed'
    this.iceConnectionState = 'closed'
    this.signalingState = 'closed'
    for (const channel of [...this.channels]) channel.close()
  }
}

export function makeSimBroker(options = {}) {
  const broker = {
    seq: 0,
    pcs: [],
    byId: new Map(),
    directAlive: true,
    delayMs: options.delayMs ?? 1,
    openDelayMs: options.openDelayMs ?? 0,
    suppressHotAck: options.suppressHotAck ?? false,
    factoryCreations: 0,
    stats: { dropped: 0, delivered: 0 },
    pendingPairs: new Map(),
    factory: {
      create(o) {
        broker.factoryCreations += 1
        const pc = new SimPc(o, broker)
        broker.pcs.push(pc)
        broker.byId.set(pc.id, pc)
        return pc
      },
    },
    notePair(pc) {
      const other = pc.remotePc
      if (!other) return
      const key = [pc.id, other.id].sort().join('|')
      if (!broker.pendingPairs.has(key)) broker.pendingPairs.set(key, { a: pc, b: other, since: Date.now() })
    },
    openChannelOn(srcPc, dstPc, chLocal) {
      if (chLocal.peer || srcPc.pcClosed || dstPc.pcClosed) return
      if (broker.suppressHotAck && chLocal.label === 'dsh.hf.1.ok') return
      const chRemote = new SimChannel(chLocal.label, broker, dstPc)
      chLocal.peer = chRemote
      chRemote.peer = chLocal
      dstPc.channels.push(chRemote)
      chLocal.readyState = 'open'
      chRemote.readyState = 'open'
      setTimeout(() => {
        if (chRemote.owner.pcClosed) return
        dstPc.ondatachannel?.({ channel: chRemote })
        setTimeout(() => { chLocal.fireOpen(); chRemote.fireOpen() }, 2)
      }, 1)
    },
    kickOpenCheck() {
      if (broker.openTimer) return
      const tick = () => {
        broker.openTimer = undefined
        let openedAny = false
        for (const [key, pair] of [...broker.pendingPairs]) {
          const { a, b } = pair
          if (a.pcClosed || b.pcClosed || a.openedSim) { broker.pendingPairs.delete(key); continue }
          if (broker.directAlive && Date.now() - pair.since >= broker.openDelayMs) {
            broker.pendingPairs.delete(key)
            broker.openPair(a, b)
            openedAny = true
          }
        }
        if (broker.pendingPairs.size > 0 || openedAny) broker.openTimer = setTimeout(tick, 25)
      }
      broker.openTimer = setTimeout(tick, 10)
      broker.openTimer.unref?.()
    },
    openPair(a, b) {
      if (a.openedSim) return
      a.openedSim = true
      b.openedSim = true
      for (const pc of [a, b]) {
        pc.connectionState = 'connected'
        pc.iceConnectionState = 'connected'
        pc.onconnectionstatechange?.()
        pc.oniceconnectionstatechange?.()
      }
      for (const ch of [...a.channels]) if (!ch.peer) broker.openChannelOn(a, b, ch)
      for (const ch of [...b.channels]) if (!ch.peer) broker.openChannelOn(b, a, ch)
    },
    activePcs() {
      // Pcs that currently hold a connected, open pair (both sides).
      return broker.pcs.filter(pc => !pc.pcClosed && pc.openedSim && pc.connectionState === 'connected')
    },
    setIceOnActive(state) {
      for (const pc of broker.activePcs()) pc.setIceForTest(state)
    },
    blackhole() { broker.directAlive = false },
    heal() { broker.directAlive = true; broker.kickOpenCheck() },
    closeActive() {
      for (const pc of broker.activePcs()) {
        for (const ch of [...pc.channels]) ch.close()
      }
    },
    dispose() {
      if (broker.openTimer) clearTimeout(broker.openTimer)
      broker.openTimer = undefined
      for (const pc of broker.pcs) pc.close()
    },
  }
  return broker
}

// ---------------------------------------------------------------------------
// In-process control hub (mirrors Go data-plane control WS behavior for these flows)
// ---------------------------------------------------------------------------

export async function startLocalHub(core, options = {}) {
  const { WebSocketServer } = core
  const { createControlFrame, encodeControlFrame, createRelayDataFrame, encodeRelayDataFrame, PROTOCOL_VERSION } = core.protocol
  const granted = new Set(options.capabilities ?? [
    'transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'transport.relay.attach',
    'transport.webrtc.resume.v1', 'transport.relay.resume.v1', 'device.identity.v1',
  ])
  const sockets = new Set()
  const links = new Map()
  let seq = 0
  let closing = false

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise(resolve => wss.once('listening', resolve))
  const url = `ws://127.0.0.1:${wss.address().port}/ws/v1/connect`

  const sendControl = (ws, type, payload) => {
    if (ws && ws.readyState === 1) ws.send(encodeControlFrame(createControlFrame(type, payload)))
  }
  const sendData = (ws, type, payload) => {
    if (ws && ws.readyState === 1) ws.send(encodeRelayDataFrame(createRelayDataFrame(type, payload)))
  }
  const findPeerSocket = deviceId => [...sockets].find(s => !s.isData && s.deviceId === deviceId)

  // Mirrors Go data-plane handleRelayFrame: stage must be 'ready', hub counter strictly increases
  // per sender end (initialized to -1), delivered to recipient's dataSocket if attached else control WS.
  const hubRelay = (link, senderEnd, payload, rawText) => {
    if (!link || link.stage !== 'ready') return
    const otherEnd = senderEnd === 'host' ? 'client' : 'host'
    const lastKey = senderEnd === 'host' ? 'hostCounter' : 'clientCounter'
    if (!Number.isSafeInteger(payload.counter) || payload.counter <= link[lastKey]) return
    link[lastKey] = payload.counter
    const recipientDeviceId = otherEnd === 'host' ? link.hostDeviceId : link.clientDeviceId
    if (payload.targetDeviceId && payload.targetDeviceId !== recipientDeviceId) return
    // Go hub forwards the verbatim raw bytes (`raw`) to recipient dataSocket if attached, else control WS.
    const text = rawText ?? JSON.stringify(createControlFrame('relay', {
      connectionId: link.id, targetDeviceId: recipientDeviceId, counter: payload.counter, ciphertext: payload.ciphertext,
    }))
    const dst = link.data[otherEnd] ?? findPeerSocket(recipientDeviceId)?.ws
    if (dst && dst.readyState === 1) dst.send(text)
  }

  const dropLink = (link, code) => {
    if (!link || link.dropped) return
    link.dropped = true
    for (const devId of [link.clientDeviceId, link.hostDeviceId]) {
      sendControl(findPeerSocket(devId)?.ws, 'error', { code, message: 'Relay link dropped', retryable: false, connectionId: link.id })
    }
  }

  wss.on('connection', ws => {
    const state = { ws, deviceId: undefined, role: undefined, isData: false, link: null, end: null }
    sockets.add(state)
    ws.on('message', raw => {
      if (state.isData) {
        let frame
        try { frame = JSON.parse(raw.toString()) } catch { return }
        if (frame.type === 'relay' && state.link) hubRelay(state.link, state.end, frame.payload ?? {}, raw.toString())
        else if (frame.type === 'ping') sendData(ws, 'pong', frame.payload ?? {})
        return
      }
      let frame
      try { frame = JSON.parse(raw.toString()) } catch { return }
      const payload = frame.payload ?? {}
      if (frame.type === 'relay.attach' && !state.deviceId) {
        const link = links.get(payload.connectionId)
        if (!link || link.stage === 'pending' || link.stage === 'dropped') { ws.close(4001, 'AUTH_INVALID'); return }
        let end = null
        if (link.tickets.host === payload.ticket && payload.deviceId === link.hostDeviceId && payload.peerDeviceId === link.clientDeviceId) end = 'host'
        else if (link.tickets.client === payload.ticket && payload.deviceId === link.clientDeviceId && payload.peerDeviceId === link.hostDeviceId) end = 'client'
        if (!end || link.data[end]) { ws.close(4001, 'AUTH_INVALID'); return }
        delete link.tickets[end]
        state.isData = true
        state.link = link
        state.end = end
        link.data[end] = ws
        sendData(ws, 'relay.ready', { connectionId: link.id, epoch: 1 })
        return
      }
      if (frame.type === 'hello') {
        state.deviceId = payload.deviceId
        state.role = payload.role
        sendControl(ws, 'hello.ack', {
          protocol: PROTOCOL_VERSION,
          identityId: payload.deviceId,
          serverVersion: '1.0.0-local',
          connectionSessionId: `session-${++seq}`,
          heartbeatIntervalMs: 30_000,
          maxControlFrameBytes: 64 * 1024,
          maxRelayFrameBytes: 1024 * 1024,
          capabilities: (payload.capabilities ?? []).filter(cap => granted.has(cap)),
        })
        return
      }
      if (frame.type === 'ping') { sendControl(ws, 'pong', { nonce: payload.nonce }); return }
      if (frame.type === 'connect.request') {
        const hostSocket = findPeerSocket(payload.hostDeviceId)
        if (!hostSocket) { sendControl(ws, 'error', { code: 'HOST_OFFLINE', message: 'Host offline', retryable: true }); return }
        const connectionId = `conn-${++seq}`
        const link = {
          id: connectionId,
          clientDeviceId: state.deviceId,
          hostDeviceId: hostSocket.deviceId,
          stage: 'pending',
          clientCounter: -1,
          hostCounter: -1,
          data: { client: null, host: null },
          tickets: { host: `host-ticket-${connectionId}`, client: `client-ticket-${connectionId}` },
        }
        links.set(connectionId, link)
        sendControl(hostSocket.ws, 'connect.incoming', {
          connectionId,
          clientDeviceId: state.deviceId,
          clientIdentityKey: hub.clientIdentityKey,
          authorization: 'account',
          preferredTransports: payload.preferredTransports ?? ['lan', 'p2p', 'turn', 'relay'],
          relayEndpoint: url,
          relayTicket: link.tickets.host,
          relayNodeId: 'local-hub',
          relayEpoch: 1,
        })
        return
      }
      const connectionId = payload.connectionId
      const link = connectionId ? links.get(connectionId) : undefined
      if (frame.type === 'connect.accepted') {
        if (!link) return
        if (link.stage === 'pending') link.stage = 'accepted'
        const clientSocket = findPeerSocket(link.clientDeviceId)
        sendControl(clientSocket?.ws, 'connect.accepted', {
          ...payload,
          connectionId,
          relayEndpoint: url,
          relayTicket: link.tickets.client,
          relayNodeId: 'local-hub',
          relayEpoch: 1,
          transports: ['lan', 'p2p', 'turn', 'relay'],
        })
        return
      }
      if (frame.type === 'connect.rejected') {
        if (!link) return
        sendControl(findPeerSocket(link.clientDeviceId)?.ws, 'connect.rejected', { ...payload, connectionId })
        return
      }
      if (!link) return
      const isFromClient = state.deviceId === link.clientDeviceId
      const peerDeviceId = isFromClient ? link.hostDeviceId : link.clientDeviceId
      const peerSocket = findPeerSocket(peerDeviceId)
      if (frame.type === 'secure.handshake') {
        if (payload.step === 1 && isFromClient && link.stage === 'accepted') link.stage = 'handshake'
        else if (payload.step === 2 && !isFromClient && link.stage === 'handshake') link.stage = 'ready'
        sendControl(peerSocket?.ws, 'secure.handshake', { ...payload, connectionId, targetDeviceId: peerDeviceId })
        return
      }
      if (frame.type === 'relay') {
        if (state.deviceId === link.clientDeviceId) hubRelay(link, 'client', payload, raw.toString())
        else if (state.deviceId === link.hostDeviceId) hubRelay(link, 'host', payload, raw.toString())
        return
      }
      if (['signal.offer', 'signal.answer', 'signal.ice', 'transport.selected'].includes(frame.type)) {
        sendControl(peerSocket?.ws, frame.type, { ...payload, connectionId, targetDeviceId: peerDeviceId })
      }
    })
    ws.on('close', () => {
      sockets.delete(state)
      if (state.isData && state.link && state.link.data[state.end] === ws) {
        state.link.data[state.end] = null
        if (!closing && state.link.stage !== 'dropped') dropLink(state.link, 'CONNECTION_FAILED')
      }
    })
  })

  const hub = {
    url,
    httpBase: url.replace(/^ws/, 'http'),
    clientIdentityKey: options.clientIdentityKey,
    links,
    sockets,
    close: async () => {
      closing = true
      for (const state of sockets) { try { state.ws.terminate() } catch { /* ignore */ } }
      sockets.clear()
      await new Promise(resolve => { try { wss.close(() => resolve()) } catch { resolve() } })
      wss.closeAllConnections?.()
    },
  }
  return hub
}

// ---------------------------------------------------------------------------
// Full link fixture: real HostServerConnection + AdaptiveTransport + ClientSecureTransport
// ---------------------------------------------------------------------------

export async function createHotLink(core, hub, broker, overrides = {}) {
  const { hostMod, rtc: rtcMod, secureMod, crypto, protocol } = core
  const { generateKeyPair } = crypto
  const { encodeMessage, decodeMessage } = protocol
  const { HostServerConnection } = hostMod
  const { AdaptiveTransport } = rtcMod
  const { ClientSecureTransport } = secureMod

  const hostKeys = generateKeyPair()
  const clientKeys = generateKeyPair()
  hub.clientIdentityKey = clientKeys.publicKey
  overrides.onKeys?.({ hostKeys, clientKeys })
  const logger = overrides.logger ?? { info() {}, warn() {}, debug() {}, error: (...args) => overrides.onHostError?.(args) }

  const accessTokens = overrides.accessTokens ?? { host: 'u-test:host-1:pro', client: 'u-test:cli-1:pro' }
  const hostApi = {
    baseUrl: hub.httpBase,
    connectionSource: 'linxiq',
    clientVersion: '1.0.0-hot-test',
    identityId: undefined,
    authenticate: async () => ({ accessToken: accessTokens.host }),
    deviceFor: async id => ({ deviceId: id, role: 'client', identityKey: clientKeys.publicKey, name: id, platform: 'darwin', membershipId: 'm-test' }),
    directIceServers: async () => [],
    turnCredentials: async () => [],
  }
  const hostPeers = new Map()
  const hostIdentities = {
    trustedPeer: id => hostPeers.get(id),
    trustPeer: async peer => { hostPeers.set(peer.deviceId, peer); return peer },
  }
  const accepted = []
  const hostMsgs = []
  const hostConnections = {
    accept: async channel => {
      accepted.push(channel)
      channel.onMessage(message => hostMsgs.push(message))
    },
    closeConnection: async () => false,
    close: async () => {},
  }
  const hostConfig = {
    forceRelay: overrides.hostForceRelay ?? false,
    rotatePinnedPeerKey: false,
    reconnect: { enabled: false, initialDelayMs: 100, maxDelayMs: 500, jitter: 0 },
  }
  const hostIdentity = { deviceId: 'host-1', publicKey: hostKeys.publicKey, privateKey: hostKeys.privateKey, name: 'host-1' }
  const host = new HostServerConnection(hostConfig, hostIdentity, hostIdentities, hostApi, hostConnections, logger,
    undefined, async () => broker.factory)
  host.start()

  const changes = []
  const fallbacks = []
  const disconnects = []
  const secureCloses = []
  const transport = new AdaptiveTransport(hub.wsUrl ?? hub.url, {
    role: 'client',
    deviceId: 'cli-1',
    accessToken: accessTokens.client,
    targetDeviceId: 'host-1',
    rtcFactory: broker.factory,
    fetchIceServers: async () => [],
    negotiateTimeoutMs: 2_500,
    initialBackoffMs: 700,
    maxBackoffMs: 4_000,
    stickyWindowMs: 500,
    probeConfirmMs: 80,
    hotAckTimeoutMs: 400,
    ...overrides.transportOptions,
    onTransportChange: event => { changes.push(event); overrides.onTransportChange?.(event) },
    onWebRtcFallback: error => { fallbacks.push(error.message) },
    onDisconnect: detail => { disconnects.push(detail) },
  })
  const secure = new ClientSecureTransport(transport,
    { deviceId: 'cli-1', publicKey: clientKeys.publicKey, privateKey: clientKeys.privateKey },
    { deviceId: 'host-1', publicKey: hostKeys.publicKey, membershipId: 'm-test' })
  const clientMsgs = []
  secure.onMessage(data => clientMsgs.push(decodeMessage(data)))
  secure.onClose(error => { secureCloses.push(error); disconnects.push({ secureClosed: String(error?.message ?? error) }) })

  let clientIdSeq = 0
  let hostIdSeq = 0
  let clientSeq = 0
  let hostSeq = 0

  const link = {
    host, hostApi, transport, secure, broker, accepted, hostMsgs, clientMsgs, changes, fallbacks, disconnects, secureCloses,
    async connect() {
      await until(() => hostApi.identityId !== undefined, 5_000, 'host control online (hello.ack)')
      await secure.connect()
      await until(() => accepted.length >= 1, 5_000, 'host accepted secure channel')
    },
    async sendClient(payload) {
      const seqNo = ++clientSeq
      await secure.send(encodeMessage({ v: 1, id: `c${++clientIdSeq}`, type: 'event', timestamp: Date.now(), payload: { seq: seqNo, ...payload } }))
      return seqNo
    },
    async sendHost(payload) {
      const seqNo = ++hostSeq
      await accepted[0].send({ v: 1, id: `h${++hostIdSeq}`, type: 'event', timestamp: Date.now(), payload: { seq: seqNo, ...payload } })
      return seqNo
    },
    get clientSeq() { return clientSeq },
    get hostSeq() { return hostSeq },
    assertCleanSequences() {
      const cs = clientMsgs.map(m => m.payload.seq)
      const hs = hostMsgs.map(m => m.payload.seq)
      const range = n => Array.from({ length: n }, (_, i) => i + 1)
      if (JSON.stringify(cs) !== JSON.stringify(range(hostSeq))) {
        throw new Error(`client inbox mismatch: expected 1..${hostSeq}, got len=${cs.length} tail=[${cs.slice(-10).join(',')}]`)
      }
      if (JSON.stringify(hs) !== JSON.stringify(range(clientSeq))) {
        throw new Error(`host inbox mismatch: expected 1..${clientSeq}, got len=${hs.length} tail=[${hs.slice(-10).join(',')}]`)
      }
    },
    async close() {
      try { await secure.close() } catch { /* ignore */ }
      try { await host.stop?.() } catch { /* ignore */ }
      try { host.close?.() } catch { /* ignore */ }
    },
  }
  return link
}

// ---------------------------------------------------------------------------
// Optional real Go data-plane binary (compiled to a temp dir; skipped when Go is absent)
// ---------------------------------------------------------------------------

export async function startGoDataPlane({ repoRootUrl = repoRoot, binPath } = {}) {
  const dataPlaneDir = new URL('products/data-plane', repoRootUrl)
  const stateDir = mkdtempSync(join(tmpdir(), 'linxiq-dp-test-'))
  const devicePub = new Map()
  const authServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      const json = body ? JSON.parse(body) : {}
      if (req.url === '/internal/auth/device') {
        const parts = String(json.deviceToken || '').split(':')
        const dev = parts[1]
        res.end(JSON.stringify({
          ok: true, userId: parts[0], deviceId: dev, deviceName: dev, identityPubkey: devicePub.get(dev) || 'pk-' + dev,
          plan: 'pro', status: 'active', inboundMode: 'open', relayBpsLimit: 50_000_000, maxConcurrentChannels: 64,
        }))
        return
      }
      if (req.url === '/internal/auth/link') {
        res.end(JSON.stringify({ ok: true, authorization: 'account', ownerUserId: 'u-test', inboundMode: 'open', readOnly: false }))
        return
      }
      res.end(JSON.stringify({ ok: true, updates: [] }))
    })
  })
  await new Promise(resolve => authServer.listen(0, '127.0.0.1', resolve))
  const authPort = authServer.address().port
  const internalSecret = randomBytes(24).toString('hex')

  const binary = binPath ?? join(stateDir, process.platform === 'win32' ? 'linxiq-dataplane.exe' : 'linxiq-dataplane')
  if (!binPath) {
    await new Promise((resolve, reject) => {
      const build = spawn('go', ['build', '-o', binary, './cmd/linxiq-dataplane'], { cwd: dataPlaneDir, stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      build.stderr.on('data', chunk => { stderr += chunk.toString() })
      build.on('error', reject)
      build.on('exit', code => code === 0 ? resolve() : reject(new Error(`go build failed (${code}): ${stderr}`)))
    })
  }

  const child = spawn(binary, [], {
    env: {
      ...process.env,
      INTERNAL_SECRET: internalSecret,
      CONTROL_PLANE_INTERNAL_URL: `http://127.0.0.1:${authPort}`,
      DP_LISTEN_ADDR: '127.0.0.1:0',
      DP_PROXY_LISTEN_ADDR: '127.0.0.1:0',
      DP_INTERNAL_LISTEN_ADDR: '127.0.0.1:0',
      TURN_LISTEN_ADDR: 'disabled',
      DP_STATE_DIR: stateDir,
      PUBLIC_ORIGIN: 'http://127.0.0.1',
      LINXIQ_ALLOW_DOCKER_NET: '1',
      LINXIQ_ENV: 'dev',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const wsAddr = await new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('Go DP start timeout: ' + buf)), 15_000)
      const onData = chunk => {
        buf += chunk.toString()
        const match = /ws=(\S+)/.exec(buf)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`Go DP exited ${code}: ${buf}`)) })
    })
    return {
      wsAddr,
      httpBase: `http://${wsAddr}`,
      wsUrl: `ws://${wsAddr}/ws/v1/connect`,
      registerKey: (deviceId, publicKey) => devicePub.set(deviceId, publicKey),
      close: async () => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        await delay(200)
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        await new Promise(resolve => authServer.close(() => resolve()))
        rmSync(stateDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
    authServer.close()
    rmSync(stateDir, { recursive: true, force: true })
    throw error
  }
}
