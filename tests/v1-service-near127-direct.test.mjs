import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import test from 'node:test'
import {
  createDirectTcpEndpoint,
  DataChannelMuxSession,
  dialDirectTcpOffer,
  isAllowedDirectAddress,
  normalizeRemoteIp,
} from '../products/linxiq-computer/direct-tcp.js'
import {
  createBrowserDirectBridge,
  browserLanAddresses,
  DIRECT_RTC_PROTOCOL,
  DIRECT_RTC_WINDOW,
} from '../products/linxiq-computer/service-browser-direct.js'
import { normalizeDirectMode } from '../products/linxiq-computer/service-direct-resource.js'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { decodeWorkbenchData } from '../products/linxiq-computer/service-workbench-channel.js'
import { directServices, isSafeLoopbackBrowserRequest, servicePeerHost } from '../products/linxiq-computer/storage/service-peer.js'

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

function createMemoryDcPair() {
  const makeSide = () => ({
    label: 'linxiq-p2p',
    protocol: 'linxiq-mux-v2',
    readyState: 'open',
    bufferedAmount: 0,
    onMsg: [],
    onCls: [],
    peer: null,
    send(data) {
      if (this.readyState !== 'open' || !this.peer || this.peer.readyState !== 'open') return
      const copy = Buffer.isBuffer(data) ? Buffer.from(data) : data
      queueMicrotask(() => {
        if (this.peer.readyState !== 'open') return
        for (const fn of this.peer.onMsg) fn(copy)
      })
    },
    close() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      for (const fn of this.onCls) fn()
      if (this.peer && this.peer.readyState !== 'closed') this.peer.close()
    },
    onMessage(fn) { this.onMsg.push(fn) },
    onClose(fn) { this.onCls.push(fn) },
  })
  const a = makeSide()
  const b = makeSide()
  a.peer = b
  b.peer = a
  return [a, b]
}

function rawHttpGet({ port, path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method: 'GET', path, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('Default directMode is auto_sw and virtual NICs are filtered out of browser ICE candidates', () => {
  assert.equal(normalizeDirectMode(undefined), 'auto_sw')
  assert.equal(normalizeDirectMode(''), 'auto_sw')
  assert.equal(normalizeDirectMode('off'), 'off')
  assert.equal(normalizeDirectMode('opt_in'), 'opt_in')

  const addrs = browserLanAddresses({
    'Ethernet': [{ family: 'IPv4', internal: false, address: '192.168.1.42' }],
    'Tailscale': [{ family: 'IPv4', internal: false, address: '100.74.113.25' }],
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.24.160.1' }],
    'Clash': [{ family: 'IPv4', internal: false, address: '198.18.0.1' }],
    'docker0': [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    'Loopback': [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  })
  assert.deepEqual(addrs, ['192.168.1.42', '100.74.113.25'])
})

test('Direct-TCP defense-in-depth: normalizeRemoteIp & non-private WAN IP guard + 0-RTT optimistic stream open', async () => {
  assert.equal(normalizeRemoteIp('::ffff:192.168.1.10'), '192.168.1.10')
  assert.equal(normalizeRemoteIp('::ffff:8.8.8.8'), '8.8.8.8')
  assert.equal(isAllowedDirectAddress(normalizeRemoteIp('::ffff:8.8.8.8')), false)
  assert.equal(isAllowedDirectAddress(normalizeRemoteIp('::ffff:100.74.113.25')), true)

  const endpoint = createDirectTcpEndpoint({ addresses: () => ['127.0.0.1'], allowLoopback: true })
  const received = new Map()
  try {
    const offer = await endpoint.createOffer({
      context: 'test-0rtt',
      onStream: async (meta, stream) => {
        // Simulate async host route check while client already pipelines data 0-RTT!
        await new Promise(r => setTimeout(r, 10))
        const chunks = []
        for await (const c of stream) chunks.push(c)
        const body = Buffer.concat(chunks)
        received.set(meta.idx, body)
        stream.end(Buffer.from(`ack:${meta.idx}:${sha256(body)}`))
        return true
      },
    })
    assert.ok(offer)
    const sess = await dialDirectTcpOffer(offer, { allowLoopback: true, timeoutMs: 2000 })
    try {
      // Open 8 concurrent 0-RTT streams and immediately write without waiting FRAME_OPEN_OK
      const tasks = Array.from({ length: 8 }, async (_, idx) => {
        const payload = randomBytes(128 * 1024)
        const st = await sess.openStream({ idx }, { optimistic: true })
        st.end(payload)
        const out = []
        for await (const c of st) out.push(c)
        assert.equal(Buffer.concat(out).toString('utf8'), `ack:${idx}:${sha256(payload)}`)
      })
      await Promise.all(tasks)
      assert.equal(received.size, 8)
    } finally {
      sess.close()
    }
  } finally {
    endpoint.close()
  }
})

test('DataChannelMuxSession: 0-RTT multi-stream binary multiplexing (zero Base64, 2 MiB window)', async () => {
  const [dcClient, dcServer] = createMemoryDcPair()
  const serverMux = new DataChannelMuxSession(dcServer, {
    role: 'server',
    onStream: async (meta, stream) => {
      const chunks = []
      for await (const c of stream) chunks.push(c)
      const body = Buffer.concat(chunks)
      stream.end(Buffer.from(`${meta.id}:${body.length}:${sha256(body)}`))
      return true
    },
  })
  const clientMux = new DataChannelMuxSession(dcClient, { role: 'client' })
  try {
    const blobs = Array.from({ length: 6 }, (_, i) => ({ id: i, buf: randomBytes(300 * 1024) }))
    await Promise.all(blobs.map(async ({ id, buf }) => {
      const st = await clientMux.openStream({ id }, { optimistic: true })
      st.end(buf)
      const resp = []
      for await (const c of st) resp.push(c)
      assert.equal(Buffer.concat(resp).toString('utf8'), `${id}:${buf.length}:${sha256(buf)}`)
    }))
  } finally {
    clientMux.close()
    serverMux.close()
  }
})

test('Loopback proxy DNS Rebinding & public-web CSRF guard (isSafeLoopbackBrowserRequest + serviceAccess.openSmart)', async () => {
  assert.equal(isSafeLoopbackBrowserRequest({ url: '/api/v1', headers: { host: '127.0.0.1:18123' } }, 18123), true)
  assert.equal(isSafeLoopbackBrowserRequest({ url: '/api/v1', headers: { host: 'localhost:18123' } }, 18123), true)
  assert.equal(isSafeLoopbackBrowserRequest({ url: '/api/v1', headers: { host: 'evil.com:18123' } }, 18123), false)
  assert.equal(isSafeLoopbackBrowserRequest({ url: '/api/v1', headers: { host: '127.0.0.1:18123', 'sec-fetch-site': 'cross-site' } }, 18123), false)
  assert.equal(isSafeLoopbackBrowserRequest({ url: '/api/v1', headers: { host: '127.0.0.1:18123', origin: 'https://evil.com' } }, 18123), false)
  assert.equal(isSafeLoopbackBrowserRequest({ url: '//evil.com/x', headers: { host: '127.0.0.1:18123' } }, 18123), false)

  // Local upstream app simulating 创作工作台 (no auth) and cliproxyapi (with local secret auth)
  let seenAuth = ''
  const upstream = createServer((req, res) => {
    seenAuth = String(req.headers.authorization ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ url: req.url, authSeen: Boolean(seenAuth) }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port

  const gw = createGateway({
    edgeKey: () => undefined,
    route: id => {
      if (id === 'svc-auth') {
        return {
          id: 'svc-auth',
          name: 'AuthApp',
          target: new URL(`http://127.0.0.1:${upPort}`),
          host: 'authapp.dev-app.linxiq.test',
          version: 1,
          authorization: 'Bearer local-secret-only',
          active: true,
        }
      }
      if (id === 'svc-remote') {
        return {
          id: 'svc-remote',
          name: 'RemoteApp',
          target: new URL(`http://127.0.0.1:${upPort}`),
          host: 'remoteapp.dev-app.linxiq.test',
          version: 1,
          active: true,
        }
      }
      return undefined
    },
  })

  // Set up real Layer 2 LAN TCP host & client for remoteapp
  const remoteService = {
    id: 'svc-remote',
    name: 'RemoteApp',
    host: 'remoteapp.dev-app.linxiq.test',
    device: 'dev-host',
    deviceId: 'dev-host',
    user: 'user-1',
    userId: 'user-1',
    version: 1,
    status: 'active',
  }
  const hostTcp = createDirectTcpEndpoint({ allowLoopback: true })
  const peerHost = servicePeerHost({
    authorize: async () => 'user-1',
    lookup: async h => (h === remoteService.host ? remoteService : null),
    open: gw.peer,
    device: () => 'dev-host',
    tcpEndpoint: hostTcp,
    useNativeWorker: false,
    allowLoopback: true,
  })
  const peerClient = directServices({
    connect: async () => ({
      client: {
        getStats: () => ({ mode: 'LAN' }),
        rpc: async (method, data) => {
          assert.equal(method, 'service.direct')
          return peerHost(data, { deviceId: 'dev-client', connectionId: 'conn-1', mode: 'LAN', signal: new AbortController().signal })
        },
      },
    }),
    lookup: async h => (h === remoteService.host ? remoteService : null),
    enabled: () => true,
    device: () => 'dev-client',
    tcpEndpoint: createDirectTcpEndpoint({ allowLoopback: true }),
    useNativeWorker: false,
    allowLoopback: true,
  })

  const access = createServiceAccess({
    home: process.env.TEMP || '/tmp',
    direct: peerClient,
    server: () => 'https://dev.linxiq.test',
    account: () => 'user-1',
    token: async () => 'lxq_dev_testtoken',
    fetch: async () => new Response(JSON.stringify({ items: [remoteService] }), { status: 200, headers: { 'content-type': 'application/json' } }),
  })

  const localServices = {
    hostSuffix: () => '.dev-app.linxiq.test',
    peer: gw.peer,
    resolveLocal: host => {
      if (host === 'wb.dev-app.linxiq.test') {
        return { id: 'svc-wb', name: 'WB', host, target: `http://127.0.0.1:${upPort}`, localPort: upPort, version: 1, hasAuthorization: false, active: true }
      }
      if (host === 'authapp.dev-app.linxiq.test') {
        return { id: 'svc-auth', name: 'AuthApp', host, target: `http://127.0.0.1:${upPort}`, localPort: upPort, version: 1, hasAuthorization: true, active: true }
      }
      return undefined
    },
  }

  try {
    // 1. Non-service URL -> instant null
    assert.equal(await access.openSmart('https://github.com/linxiq-dev', { localServices }), null)

    // 2. Same-machine service without private auth -> direct 0ms http://127.0.0.1:<upPort>/path
    const localUrl = await access.openSmart('https://wb.dev-app.linxiq.test/m/qingheng/?tab=1', { localServices })
    assert.equal(localUrl, `http://127.0.0.1:${upPort}/m/qingheng/?tab=1`)

    // 3. Same-machine service WITH private auth -> stable local loopback proxy injecting secret on host
    const authUrl = await access.openSmart('https://authapp.dev-app.linxiq.test/v1/models', { localServices })
    assert.ok(authUrl && authUrl.startsWith('http://127.0.0.1:') && authUrl.endsWith('/v1/models'))
    const authPort = Number(new URL(authUrl).port)
    const okRes = await rawHttpGet({ port: authPort, path: '/v1/models', headers: { host: `127.0.0.1:${authPort}` } })
    assert.equal(okRes.status, 200)
    assert.equal(seenAuth, 'Bearer local-secret-only')
    // DNS Rebinding & CSRF rejected 403!
    const rebindRes = await rawHttpGet({ port: authPort, path: '/v1/models', headers: { host: `evil.example:${authPort}` } })
    assert.equal(rebindRes.status, 403)
    const csrfRes = await rawHttpGet({ port: authPort, path: '/v1/models', headers: { host: `127.0.0.1:${authPort}`, 'sec-fetch-site': 'cross-site' } })
    assert.equal(csrfRes.status, 403)

    // 4. Remote LAN service -> deterministic stablePort loopback proxy with NO /s/<id> prefix!
    const lanUrl = await access.openSmart('https://remoteapp.dev-app.linxiq.test/gallery/cover.png', { localServices })
    assert.ok(lanUrl && lanUrl.startsWith('http://127.0.0.1:') && lanUrl.endsWith('/gallery/cover.png'))
    assert.equal(lanUrl.includes('/s/'), false)
    const lanPort = Number(new URL(lanUrl).port)
    const lanOk = await rawHttpGet({ port: lanPort, path: '/gallery/cover.png', headers: { host: `127.0.0.1:${lanPort}` } })
    assert.equal(lanOk.status, 200)
    assert.equal(JSON.parse(lanOk.body.toString('utf8')).url, '/gallery/cover.png')
    const lanRebind = await rawHttpGet({ port: lanPort, path: '/gallery/cover.png', headers: { host: `attacker.test:${lanPort}` } })
    assert.equal(lanRebind.status, 403)
  } finally {
    access.close()
    peerClient.close()
    peerHost.close()
    gw.close()
    upstream.close()
  }
})

test('Layer 3 browser direct: 24 concurrent PNG streams succeed without BUSY rejection (MAX_STREAMS_PER_PEER=64)', async () => {
  const pngPayload = randomBytes(16 * 1024)
  const upstream = createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(pngPayload.length) })
      res.end(pngPayload)
    }, 20)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port

  const serviceId = '33333333-3333-4333-8333-333333333333'
  const userId = '44444444-4444-4444-8444-444444444444'
  const host = 'gallery.dev-app.linxiq.test'
  const gw = createGateway({
    edgeKey: () => undefined,
    route: id => id === serviceId ? {
      id: serviceId,
      name: 'Gallery',
      target: new URL(`http://127.0.0.1:${upPort}`),
      host,
      version: 1,
      directMode: 'auto_sw',
      directPaths: [],
      active: true,
    } : undefined,
  })

  // Inject an in-memory DataChannel mock adapter so we deterministically test 24 simultaneous streams!
  const [browserDc, hostDc] = createMemoryDcPair()
  hostDc.label = 'linxiq-direct'
  hostDc.protocol = DIRECT_RTC_PROTOCOL
  hostDc.onOpen = fn => queueMicrotask(fn)

  const bridge = createBrowserDirectBridge({
    gateway: gw,
    createPeerConnection: async () => ({
      async acceptOfferAndCreateAnswer() { return 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' },
      async addIceCandidate() {},
      onIceCandidate() {},
      onConnectionStateChange() {},
      onDataChannel(cb) { queueMicrotask(() => cb(hostDc)) },
      close() { hostDc.close() },
    }),
  })

  try {
    let answered = false
    const ok = bridge.onOffer({
      t: 'rtc.offer',
      id: 'peer_24streams_abcdef1234',
      service: serviceId,
      host,
      version: 1,
      user: userId,
      expiresAt: Date.now() + 30_000,
      sdp: 'v=0',
      candidates: [],
    }, frame => { if (frame.t === 'rtc.answer') answered = true; return true })
    assert.equal(ok, true)
    await new Promise(r => setTimeout(r, 220))
    assert.equal(answered, true)

    const N = 24
    const results = new Map()
    const allDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Only ${results.size}/${N} completed`)), 8000)
      browserDc.onMessage(msg => {
        if (typeof msg === 'string') {
          const ctrl = JSON.parse(msg)
          if (ctrl.t === 'error') { clearTimeout(timer); reject(new Error(`Stream ${ctrl.id} errored: ${ctrl.code}`)); return }
          if (ctrl.t === 'head') results.set(ctrl.id, { status: ctrl.status, chunks: [] })
          if (ctrl.t === 'end') {
            const entry = results.get(ctrl.id)
            if (entry) entry.done = true
            if ([...results.values()].filter(v => v.done).length === N) { clearTimeout(timer); resolve() }
          }
          return
        }
        const { id, data } = decodeWorkbenchData(msg, 64 * 1024)
        results.get(id)?.chunks.push(Buffer.from(data))
      })
    })

    for (let i = 1; i <= N; i++) {
      browserDc.send(JSON.stringify({ t: 'get', id: i, method: 'GET', path: `/assets/cover-${i}.png`, headers: {}, window: DIRECT_RTC_WINDOW }))
    }
    await allDone
    for (let i = 1; i <= N; i++) {
      const got = Buffer.concat(results.get(i).chunks)
      assert.equal(results.get(i).status, 200)
      assert.equal(sha256(got), sha256(pngPayload))
    }
  } finally {
    browserDc.close()
    bridge.close()
    gw.close()
    upstream.close()
  }
})

test('Layer 2 WAN P2P: real bidirectional Rust linxiq-rtc-worker Offer/Answer + DataChannelMuxSession streams 2 MiB HTTP response with SHA-256 parity', async () => {
  const blob = randomBytes(2 * 1024 * 1024)
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(blob.length) })
    res.end(blob)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port

  const service = {
    id: 'svc-p2p-2m',
    name: 'P2PApp',
    host: 'p2papp.dev-app.linxiq.test',
    device: 'dev-host',
    deviceId: 'dev-host',
    user: 'user-1',
    userId: 'user-1',
    version: 1,
    status: 'active',
  }
  const gw = createGateway({
    edgeKey: () => undefined,
    route: id => id === service.id ? {
      id: service.id,
      name: service.name,
      target: new URL(`http://127.0.0.1:${upPort}`),
      host: service.host,
      version: 1,
      active: true,
    } : undefined,
  })

  // Force LAN TCP unavailable (empty addresses) so directServices MUST use WAN P2P binary WebRTC DataChannel!
  const emptyTcp = createDirectTcpEndpoint({ addresses: () => [] })
  const peerHost = servicePeerHost({
    authorize: async () => 'user-1',
    lookup: async h => (h === service.host ? service : null),
    open: gw.peer,
    device: () => 'dev-host',
    tcpEndpoint: emptyTcp,
    useNativeWorker: true,
  })
  const ac = new AbortController()
  const peerClient = directServices({
    connect: async () => ({
      client: {
        getStats: () => ({ mode: 'Relay' }), // Even on relay control WS, WAN P2P WebRTC punches directly!
        rpc: async (method, data) => {
          assert.equal(method, 'service.direct')
          return peerHost(data, { deviceId: 'dev-client', connectionId: 'conn-p2p', mode: 'Relay', signal: ac.signal })
        },
      },
    }),
    lookup: async h => (h === service.host ? service : null),
    enabled: () => true,
    device: () => 'dev-client',
    tcpEndpoint: emptyTcp,
    useNativeWorker: true,
  })

  try {
    const conn = await peerClient.connectStream(service)
    assert.ok(conn && conn.stream, 'WAN P2P binary DataChannel should connect')
    assert.equal(conn.transport, 'p2p-rtc')

    const got = await new Promise((resolve, reject) => {
      const req = httpRequest({ method: 'GET', path: '/big.bin', headers: { host: service.host, connection: 'close' }, createConnection: () => conn.stream }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(got.status, 200)
    assert.equal(got.body.length, blob.length)
    assert.equal(sha256(got.body), sha256(blob))
  } finally {
    ac.abort()
    peerClient.close()
    peerHost.close()
    gw.close()
    upstream.close()
  }
})

