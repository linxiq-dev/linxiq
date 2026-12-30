import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } from 'werift'

const { WebSocketServer } = createRequire(new URL('../products/linxiq-computer/package.json', import.meta.url))('ws')

import {
  createDirectTcpEndpoint,
  dialDirectTcpOffer,
  isAllowedDirectAddress,
} from '../products/linxiq-computer/direct-tcp.js'
import { createDirectFileHost, fetchFile, sendFile } from '../products/linxiq-computer/file-copy.js'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { directRequest, directResponse, normalizeDirectPaths } from '../products/linxiq-computer/service-direct-resource.js'
import { createBrowserDirectBridge, DIRECT_RTC_PROTOCOL, DIRECT_RTC_WINDOW } from '../products/linxiq-computer/service-browser-direct.js'
import { createNativeRtcWorkerPool, rtcWorkerBinary } from '../products/linxiq-computer/native-rtc-worker.js'
import {
  createWorkbenchChannel,
  decodeWorkbenchData,
  WORKBENCH_VERSION,
  WORKBENCH_VERSION_V2,
} from '../products/linxiq-computer/service-workbench-channel.js'
import { directServices, servicePeerHost } from '../products/linxiq-computer/storage/service-peer.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

test('Layer 2 direct-tcp: RFC1918/Tailscale filter, 1-RTT mutual HMAC auth, replay defense & 4 MiB encrypted stream', async () => {
  assert.equal(isAllowedDirectAddress('192.168.1.10'), true)
  assert.equal(isAllowedDirectAddress('10.0.0.5'), true)
  assert.equal(isAllowedDirectAddress('172.16.8.1'), true)
  assert.equal(isAllowedDirectAddress('100.74.113.25'), true) // Tailscale CGNAT
  assert.equal(isAllowedDirectAddress('8.8.8.8'), false)
  assert.equal(isAllowedDirectAddress('127.0.0.1'), false)
  assert.equal(isAllowedDirectAddress('169.254.1.1'), false)

  const endpoint = createDirectTcpEndpoint({ addresses: () => ['127.0.0.1'], allowLoopback: true })
  const payload = randomBytes(4 * 1024 * 1024) // 4 MiB
  try {
    const offer = await endpoint.createOffer({
      context: 'bench',
      onStream(_meta, stream) {
        stream.end(payload)
        return true
      },
    })

    // Wrong token must fail handshake cleanly
    await assert.rejects(
      () => dialDirectTcpOffer({
        ...offer,
        token: randomBytes(32).toString('base64url'),
      }, { timeoutMs: 1000, allowLoopback: true }),
    )

    // Legitimate dial + full 4 MiB AES-256-GCM encrypted streaming throughput check
    const started = performance.now()
    const session = await dialDirectTcpOffer(offer, { timeoutMs: 2000, allowLoopback: true })
    try {
      const stream = await session.openStream({ op: 'bench' })
      const chunks = []
      for await (const c of stream) chunks.push(c)
      const got = Buffer.concat(chunks)
      const elapsedMs = performance.now() - started
      assert.equal(got.length, payload.length)
      assert.equal(sha256(got), sha256(payload))
      const mbps = (payload.length / (1024 * 1024)) / Math.max(0.001, elapsedMs / 1000)
      assert.ok(mbps > 10, `expected encrypted LAN loopback throughput > 10 MiB/s, got ${mbps.toFixed(1)} MiB/s`)
    } finally {
      session.close()
    }

    // Replaying the single-use token must fail!
    await assert.rejects(
      () => dialDirectTcpOffer(offer, { timeoutMs: 1000, allowLoopback: true }),
    )
  } finally {
    endpoint.close()
  }
})

test('Layer 2 service-peer: forward LAN TCP, reverse-dial firewall bypass & live revocation', async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`direct-ok:${req.url}`)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port

  let active = true
  const gateway = createGateway({
    edgeKey: () => undefined,
    route: id => id === 'svc-1' ? {
      id: 'svc-1',
      name: 'Demo',
      target: new URL(`http://127.0.0.1:${upPort}`),
      host: 'demo.app.linxiq.test',
      version: 1,
      active,
      userIds: ['user-1'],
    } : undefined,
  })

  const svcMeta = () => ({
    id: 'svc-1',
    slug: 'demo',
    host: 'demo.app.linxiq.test',
    device: 'dev-host',
    deviceId: 'dev-host',
    version: 1,
    user: 'user-1',
    status: active ? 'active' : 'paused',
  })
  const peerAc = new AbortController()
  const hostEndpoint = createDirectTcpEndpoint({ addresses: () => ['127.0.0.1'], allowLoopback: true })
  const peerHost = servicePeerHost({
    authorize: async () => 'user-1',
    lookup: async () => svcMeta(),
    open: (svc, dev) => gateway.peer(svc, dev),
    device: () => 'dev-host',
    tcpEndpoint: hostEndpoint,
    allowLoopback: true,
  })

  const clientEndpoint = createDirectTcpEndpoint({ addresses: () => ['127.0.0.1'], allowLoopback: true })
  const direct = directServices({
    enabled: () => true,
    device: () => 'dev-client',
    lookup: async () => svcMeta(),
    connect: async () => ({
      client: {
        getStats: () => ({ mode: 'LAN' }),
        rpc: async (method, params) => {
          assert.equal(method, 'service.direct')
          return peerHost(params, { deviceId: 'dev-client', mode: 'LAN', signal: peerAc.signal })
        },
      },
    }),
    tcpEndpoint: clientEndpoint,
    allowLoopback: true,
  })

  try {
    // 1. Forward direct_tcp
    const conn = await direct.connectStream('demo.app.linxiq.test')
    assert.ok(conn)
    assert.equal(conn.transport, 'lan-tcp')
    const rawResp = await new Promise((resolve, reject) => {
      const bufs = []
      conn.stream.on('data', d => bufs.push(d))
      conn.stream.on('end', () => resolve(Buffer.concat(bufs).toString('utf8')))
      conn.stream.on('error', reject)
      conn.stream.write('GET /hello HTTP/1.1\r\nHost: demo.app.linxiq.test\r\nConnection: close\r\n\r\n')
    })
    assert.ok(rawResp.includes('200 OK'))
    assert.ok(rawResp.includes('direct-ok:/hello'))

    // 2. Reverse-dial bypass when host inbound addresses are blocked (simulating Windows Firewall)
    const blockedEndpoint = createDirectTcpEndpoint({ addresses: () => [], allowLoopback: true })
    const blockedHost = servicePeerHost({
      authorize: async () => 'user-1',
      lookup: async () => svcMeta(),
      open: (svc, dev) => gateway.peer(svc, dev),
      device: () => 'dev-host',
      tcpEndpoint: blockedEndpoint,
      allowLoopback: true,
    })
    const revClientEndpoint = createDirectTcpEndpoint({ addresses: () => ['127.0.0.1'], allowLoopback: true })
    const reverseDirect = directServices({
      enabled: () => true,
      device: () => 'dev-client',
      lookup: async () => svcMeta(),
      connect: async () => ({
        client: {
          getStats: () => ({ mode: 'RELAY' }),
          rpc: async (method, params) => {
            assert.equal(method, 'service.direct')
            return blockedHost(params, { deviceId: 'dev-client', mode: 'RELAY', signal: peerAc.signal })
          },
        },
      }),
      tcpEndpoint: revClientEndpoint,
      allowLoopback: true,
    })
    try {
      const revConn = await reverseDirect.connectStream('demo.app.linxiq.test')
      assert.ok(revConn)
      assert.equal(revConn.transport, 'lan-tcp')
      const revResp = await new Promise((resolve, reject) => {
        const bufs = []
        revConn.stream.on('data', d => bufs.push(d))
        revConn.stream.on('end', () => resolve(Buffer.concat(bufs).toString('utf8')))
        revConn.stream.on('error', reject)
        revConn.stream.write('GET /rev HTTP/1.1\r\nHost: demo.app.linxiq.test\r\nConnection: close\r\n\r\n')
      })
      assert.ok(revResp.includes('direct-ok:/rev'))
    } finally {
      reverseDirect.close()
      blockedHost.close()
    }

    // 3. Live revocation: paused service returns null (refuses new direct stream)
    active = false
    direct.close()
    assert.equal(await direct.connectStream('demo.app.linxiq.test'), null)
  } finally {
    direct.close()
    peerHost.close()
    gateway.close()
    upstream.close()
  }
})

test('Layer 2 file-copy: 2 MiB encrypted LAN TCP sendFile & fetchFile with SHA-256 parity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-file-direct-'))
  const fileEndpoint = createDirectTcpEndpoint({ addresses: () => ['127.0.0.1'], allowLoopback: true })
  const directFileHost = createDirectFileHost({
    allowed: () => true,
    tcpEndpoint: fileEndpoint,
    allowLoopback: true,
  })
  try {
    const src = join(dir, 'src.bin')
    const remoteDst = join(dir, 'remote.bin')
    const returned = join(dir, 'returned.bin')
    const data = randomBytes(2 * 1024 * 1024)
    writeFileSync(src, data)

    let chunkedCalls = 0
    const ask = async () => { chunkedCalls++; throw new Error('chunked path should not be called when direct LAN TCP succeeds') }
    const directRpc = async params => directFileHost(params, { deviceId: 'dev-client' })

    const sendRes = await sendFile({ local: src, path: remoteDst, overwrite: true, ask, directRpc, allowLoopback: true })
    assert.equal(sendRes.transport, 'lan-tcp')
    assert.equal(sendRes.bytes, data.length)
    assert.equal(sha256(readFileSync(remoteDst)), sha256(data))

    const fetchRes = await fetchFile({ path: remoteDst, local: returned, overwrite: true, ask, directRpc, allowLoopback: true })
    assert.equal(fetchRes.transport, 'lan-tcp')
    assert.equal(fetchRes.bytes, data.length)
    assert.equal(sha256(readFileSync(returned)), sha256(data))
    assert.equal(chunkedCalls, 0)
  } finally {
    directFileHost.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Layer 1 service-workbench-channel: v2 negotiation (64 KiB / 2 MiB) & automatic v1 fallback on legacy ingress', async () => {
  const legacyWss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => legacyWss.once('listening', resolve))
  const port = legacyWss.address().port

  const seenVersions = []
  legacyWss.on('connection', ws => {
    ws.once('message', raw => {
      const hello = JSON.parse(raw.toString('utf8'))
      seenVersions.push(hello.v)
      if (hello.v === WORKBENCH_VERSION_V2) {
        ws.close(1002, 'v1 only')
        return
      }
      ws.send(JSON.stringify({ t: 'ready', v: WORKBENCH_VERSION }))
    })
  })

  const channel = createWorkbenchChannel({
    url: `ws://127.0.0.1:${port}/_linxiq/publisher`,
    ticket: async () => 'lxq_dev_1234567890abcdef1234567890abcdef',
    gatewayPort: () => 47831,
    timing: { retryMs: [20, 40] },
  })
  try {
    channel.start()
    const deadline = Date.now() + 3000
    while (!channel.status().connected && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(channel.status().connected, true)
    assert.equal(channel.status().version, WORKBENCH_VERSION)
    assert.deepEqual(seenVersions.slice(0, 2), [WORKBENCH_VERSION_V2, WORKBENCH_VERSION])
  } finally {
    channel.stop()
    legacyWss.close()
  }
})

test('Layer 3 direct-resource policy: strict allowlist, zero cookies, fail-closed on 401/302/Set-Cookie/HTML', () => {
  assert.deepEqual(normalizeDirectPaths(['/videos/', '/api/secret', '/_linxiq/enter', '/assets/../bad', '/media']), ['/videos', '/media'])

  assert.equal(directRequest({ mode: 'off', paths: ['/videos'] }, { method: 'GET', path: '/videos/a.mp4' }).ok, false)
  const reqOk = directRequest({ mode: 'opt_in', paths: [] }, { method: 'GET', path: '/movie.mp4', headers: { range: 'bytes=0-1023', cookie: 'sid=secret', authorization: 'Bearer x' } })
  assert.equal(reqOk.ok, true)
  assert.deepEqual(reqOk.headers, { range: 'bytes=0-1023' })
  assert.equal(directRequest({ mode: 'auto_sw', paths: ['/'] }, { method: 'GET', path: '/api/users' }).ok, false)
  assert.equal(directRequest({ mode: 'auto_sw', paths: ['/'] }, { method: 'POST', path: '/movie.mp4' }).ok, false)

  assert.equal(directResponse({ statusCode: 401, headers: {} }).code, 'POLICY')
  assert.equal(directResponse({ statusCode: 302, headers: { location: '/login' } }).code, 'POLICY')
  assert.equal(directResponse({ statusCode: 200, headers: { 'set-cookie': 'a=1', 'content-type': 'video/mp4' } }).code, 'POLICY')
  assert.equal(directResponse({ statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }).code, 'POLICY')
  const okRes = directResponse({ statusCode: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-9/100' } })
  assert.equal(okRes.ok, true)
  assert.ok(okRes.headers.some(([k, v]) => k === 'cache-control' && v === 'private, no-store'))
})

test('Layer 3 + Layer 4: Browser WebRTC direct 1 MiB DataChannel stream (native Rust worker when built, else werift fallback), fail-closed POLICY & instant revocation', async () => {
  const bin = rtcWorkerBinary()
  const pool = bin ? createNativeRtcWorkerPool({ binary: () => bin }) : null
  if (pool) {
    assert.equal(await pool.ping(), true)
  }

  const blob = randomBytes(1024 * 1024) // 1 MiB media asset
  const upstream = createServer((req, res) => {
    if (req.url === '/media/sample.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(blob.length) })
      res.end(blob)
      return
    }
    if (req.url === '/media/private.bin') {
      res.writeHead(401, { 'www-authenticate': 'Bearer' })
      res.end('unauthorized')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port

  const serviceId = '11111111-1111-4111-8111-111111111111'
  const userId = '22222222-2222-4222-8222-222222222222'
  const host = 'media.app.linxiq.test'

  const gateway = createGateway({
    edgeKey: () => undefined,
    route: id => id === serviceId ? {
      id: serviceId,
      name: 'Media',
      target: new URL(`http://127.0.0.1:${upPort}`),
      host,
      version: 1,
      directMode: 'opt_in',
      directPaths: ['/media'],
      active: true,
    } : undefined,
  })

  const bridge = createBrowserDirectBridge({
    gateway,
    ...(pool ? { createPeerConnection: opts => pool.createPeerConnection(opts) } : { useNativeWorker: false }),
  })

  const browserPc = new RTCPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false })
  const browserDc = browserPc.createDataChannel('linxiq-direct', { ordered: true, protocol: DIRECT_RTC_PROTOCOL })
  const peerId = 'rtcpeer_1234567890abcdef'

  try {
    const answerPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('answer timeout')), 8000)
      const onFrame = frame => {
        if (frame.t === 'rtc.answer') {
          clearTimeout(timer)
          resolve(frame)
        } else if (frame.t === 'rtc.candidates') {
          for (const c of frame.candidates ?? []) {
            void browserPc.addIceCandidate(new RTCIceCandidate({ candidate: c, sdpMid: '0', sdpMLineIndex: 0 })).catch(() => {})
          }
        }
        return true
      }
      browserPc.onIceCandidate.subscribe(c => {
        if (c?.candidate) bridge.onCandidates({ id: peerId, candidates: [c.candidate] })
      })
      void (async () => {
        const offer = await browserPc.createOffer()
        await browserPc.setLocalDescription(offer)
        const accepted = bridge.onOffer({
          t: 'rtc.offer',
          id: peerId,
          service: serviceId,
          host,
          version: 1,
          user: userId,
          expiresAt: Date.now() + 30_000,
          sdp: browserPc.localDescription.sdp,
          candidates: [],
        }, onFrame)
        assert.equal(accepted, true)
      })().catch(reject)
    })

    const ans = await answerPromise
    await browserPc.setRemoteDescription(new RTCSessionDescription(ans.sdp, 'answer'))
    for (const c of ans.candidates ?? []) {
      await browserPc.addIceCandidate(new RTCIceCandidate({ candidate: c, sdpMid: '0', sdpMLineIndex: 0 })).catch(() => {})
    }

    await new Promise((resolve, reject) => {
      if (browserDc.readyState === 'open') { resolve(); return }
      const t = setTimeout(() => reject(new Error('datachannel open timeout')), 8000)
      browserDc.stateChanged.subscribe(st => { if (st === 'open') { clearTimeout(t); resolve() } })
    })

    // Stream 1 MiB binary asset over native Rust WebRTC DataChannel!
    const received = []
    let headStatus = 0
    let pendingCredit = 0
    const streamDone = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stream timeout')), 15_000)
      browserDc.onMessage.subscribe(msg => {
        if (typeof msg === 'string') {
          const ctrl = JSON.parse(msg)
          if (ctrl.id === 1 && ctrl.t === 'head') headStatus = ctrl.status
          else if (ctrl.id === 1 && ctrl.t === 'end') { clearTimeout(t); resolve() }
          else if (ctrl.id === 1 && ctrl.t === 'error') { clearTimeout(t); reject(new Error(ctrl.code)) }
          return
        }
        const { id, data } = decodeWorkbenchData(msg, 64 * 1024)
        if (id === 1) {
          received.push(Buffer.from(data))
          pendingCredit += data.length
          if (pendingCredit >= 256 * 1024) {
            browserDc.send(JSON.stringify({ t: 'credit', id: 1, n: pendingCredit }))
            pendingCredit = 0
          }
        }
      })
    })

    browserDc.send(JSON.stringify({ t: 'get', id: 1, method: 'GET', path: '/media/sample.bin', headers: {}, window: DIRECT_RTC_WINDOW }))
    await streamDone
    const got = Buffer.concat(received)
    assert.equal(headStatus, 200)
    assert.equal(got.length, blob.length)
    assert.equal(sha256(got), sha256(blob))

    // Auth-gated 401 endpoint MUST fail closed with POLICY
    const policyErr = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('policy timeout')), 5000)
      browserDc.onMessage.subscribe(msg => {
        if (typeof msg !== 'string') return
        const ctrl = JSON.parse(msg)
        if (ctrl.id === 2 && ctrl.t === 'error') { clearTimeout(t); resolve(ctrl.code) }
      })
    })
    browserDc.send(JSON.stringify({ t: 'get', id: 2, method: 'GET', path: '/media/private.bin', headers: {}, window: DIRECT_RTC_WINDOW }))
    assert.equal(await policyErr, 'POLICY')

    // Instant revocation closes peer immediately
    bridge.revoke(serviceId, Infinity)
    assert.equal(bridge.status().peers, 0)
  } finally {
    try { browserDc.close() } catch {}
    try { browserPc.close() } catch {}
    bridge.close()
    pool?.close()
    gateway.close()
    upstream.close()
  }
})

test('Feedback #1 MCP cold-start: warmDaemon & link_devices({refresh:true}) retain plugin:wechat[discovering…] while peer re-describes', async () => {
  let simulateRefreshLag = false
  let delayedDescribe
  const homeFull = {
    deviceId: 'dev-home',
    name: 'HOME-PC',
    online: true,
    platform: 'win32',
    describe: {
      product: 'linxiq',
      appVersion: '1.0.0',
      connectors: [
        { type: 'computer', tools: ['computer'] },
        { type: 'plugin:wechat', tools: ['wechat_accounts_read'] },
      ],
    },
  }
  const homePending = {
    deviceId: 'dev-home',
    name: 'HOME-PC',
    online: true,
    platform: 'win32',
  }
  const selfDev = {
    deviceId: 'dev-self',
    name: 'Linux-VM',
    online: true,
    platform: 'linux',
    describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['computer'] }] },
  }

  const deviceTools = createMcpDeviceTools({
    version: '1.0.0',
    masterName: 'Linux-VM',
    masterId: 'dev-self',
    controller: {
      devices: async ({ onDescribed } = {}) => {
        if (!simulateRefreshLag) {
          onDescribed?.(homeFull)
          return [selfDev, homeFull]
        }
        delayedDescribe = () => onDescribed?.(homeFull)
        return [selfDev, homePending]
      },
      resolve: async () => homeFull,
      tools: async (_dev, route) => {
        const type = typeof route === 'string' ? route : (route?.type ?? route?.connector ?? route?.id)
        if (type === 'plugin:wechat') {
          return { tools: [{ name: 'wechat_accounts_read', description: 'read', inputSchema: { type: 'object', properties: {} } }] }
        }
        return { tools: [{ name: 'computer', description: 'c', inputSchema: { type: 'object', properties: {} } }] }
      },
      call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    },
  })

  try {
    // 1. Daemon background warm-up populates warmCatalog!
    await deviceTools.warmDaemon()

    const first = await deviceTools.call('sess-fb1', 'test-agent', 'link_devices', {})
    const firstText = first.content[0].text
    assert.ok(firstText.includes('plugin:wechat[wechat_accounts_read]'), `expected initial wechat tool, got:\n${firstText}`)

    // 2. Direct link_devices({refresh:true}) while HOME-PC describe is still in flight MUST NOT silently omit plugin:wechat!
    simulateRefreshLag = true
    const refreshed = await deviceTools.call('sess-fb1', 'test-agent', 'link_devices', { refresh: true })
    const refreshedText = refreshed.content[0].text
    assert.ok(
      refreshedText.includes('plugin:wechat[wechat_accounts_read]') || refreshedText.includes('plugin:wechat[discovering'),
      `expected plugin:wechat to remain visible (cached or discovering…) during refresh, got:\n${refreshedText}`,
    )

    // 3. Once late describe completes, tools recover cleanly
    simulateRefreshLag = false
    delayedDescribe?.()
    await new Promise(r => setTimeout(r, 80))
    const settled = await deviceTools.call('sess-fb1', 'test-agent', 'link_devices', {})
    assert.ok(settled.content[0].text.includes('plugin:wechat[wechat_accounts_read]'))
  } finally {
    await deviceTools.close()
  }
})
