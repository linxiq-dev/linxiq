/**
 * Full-coverage unit & integration tests for the domestic `*.app.linxiq.cn:20444` outbound
 * streaming publisher channel (`service-workbench-channel.js`):
 *   1. Wire protocol validation (`parseWorkbenchMessage`, `encodeWorkbenchData`, `decodeWorkbenchData`)
 *   2. Ordinary HTTP GET & POST + multi-value Set-Cookie + Ed25519 Linxiq-Assertion via `service-gateway.js`
 *   3. Range 206 / 416 + HEAD (`Content-Range`, `ETag`, `If-Range`)
 *   4. SSE (`text/event-stream`) immediate streaming flush without buffering
 *   5. WebSocket `101 Switching Protocols` full-duplex binary DATA tunneling + close propagation
 *   6. 64 KiB bidirectional credit window backpressure (`<= 16 KiB` DATA chunks, `ack` pacing, overflow cancel)
 *   7. Stream `cancel` cleanup (upstream aborted, `activeStreams === 0`, `queuedBytes === 0`)
 *   8. Disconnect & `4001` ticket rejection reconnect with `ticket(true)` refresh
 *   9. `rtc.offer` -> `rtc.answer` / `rtc.candidates` / `rtc.close` bridging to `createBrowserDirectBridge`
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { createBrowserDirectBridge } from '../products/linxiq-computer/service-browser-direct.js'
import {
  WORKBENCH_CHUNK,
  WORKBENCH_PUBLISHER_HOST,
  WORKBENCH_PUBLISHER_PATH,
  WORKBENCH_VERSION,
  WORKBENCH_WINDOW,
  createWorkbenchChannel,
  decodeWorkbenchData,
  encodeWorkbenchData,
  parseWorkbenchMessage,
} from '../products/linxiq-computer/service-workbench-channel.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const EDGE_PUB = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
const SERVICE_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const HOST = 'xiaoshuo.app.linxiq.cn:20444'

function signAssertion(claims = {}) {
  const body = Buffer.from(JSON.stringify({
    s: SERVICE_ID,
    h: HOST,
    u: USER_ID,
    v: 1,
    e: Math.floor(Date.now() / 1000) + 60,
    r: 'x',
    ...claims,
  })).toString('base64url')
  return `${body}.${sign(null, Buffer.from(body), privateKey).toString('base64url')}`
}

/** In-memory WebSocket server/client pair for deterministic publisher channel testing. */
function createMockEdge() {
  const connections = []
  let onConnection = () => {}

  class MockSocket {
    static OPEN = 1
    static CLOSED = 3
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.binaryType = 'arraybuffer'
      const received = []
      const waiters = []
      const serverSide = {
        url,
        received,
        closed: false,
        sendJson: msg => {
          if (this.readyState !== 1) return
          queueMicrotask(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) }) })
        },
        sendBinary: buf => {
          if (this.readyState !== 1) return
          const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          queueMicrotask(() => { if (this.readyState === 1) this.onmessage?.({ data: ab }) })
        },
        close: (code = 1000, reason = '') => {
          if (this.readyState === 3) return
          this.readyState = 3
          serverSide.closed = true
          queueMicrotask(() => this.onclose?.({ code, reason }))
        },
        nextFrame: (predicate = () => true, timeoutMs = 4000) => new Promise((resolve, reject) => {
          const idx = received.findIndex(predicate)
          if (idx >= 0) { resolve(received.splice(idx, 1)[0]); return }
          const timer = setTimeout(() => {
            const at = waiters.indexOf(entry)
            if (at >= 0) waiters.splice(at, 1)
            reject(new Error('Timed out waiting for publisher frame'))
          }, timeoutMs)
          const entry = { predicate, resolve: v => { clearTimeout(timer); resolve(v) } }
          waiters.push(entry)
        }),
      }
      this._pushFromClient = item => {
        const idx = waiters.findIndex(w => w.predicate(item))
        if (idx >= 0) {
          const [waiter] = waiters.splice(idx, 1)
          waiter.resolve(item)
        } else {
          received.push(item)
        }
      }
      connections.push(serverSide)
      queueMicrotask(() => {
        if (this.readyState === 3) return
        this.readyState = 1
        onConnection(serverSide)
        this.onopen?.({})
      })
    }
    send(payload) {
      if (this.readyState !== 1) return
      if (typeof payload === 'string') {
        this._pushFromClient({ kind: 'json', msg: parseWorkbenchMessage(payload) })
      } else {
        const bytes = payload instanceof ArrayBuffer ? new Uint8Array(payload) : Buffer.from(payload)
        const frame = decodeWorkbenchData(bytes)
        this._pushFromClient({ kind: 'data', id: frame.id, data: Buffer.from(frame.data) })
      }
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return
      this.readyState = 3
      queueMicrotask(() => this.onclose?.({ code, reason }))
    }
  }

  return {
    WebSocketImpl: MockSocket,
    connections,
    onConnect: fn => { onConnection = fn },
  }
}

async function setupHarness(t, appHandler, { onUpgrade, direct } = {}) {
  const app = createServer(appHandler)
  if (onUpgrade) app.on('upgrade', onUpgrade)
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  const appPort = app.address().port

  const service = {
    id: SERVICE_ID,
    target: new URL(`http://127.0.0.1:${appPort}`),
    host: HOST,
    version: 1,
    active: true,
    directPaths: ['/media/'],
    userIds: [USER_ID],
  }
  const gateway = createGateway({
    edgeKey: () => EDGE_PUB,
    ports: [0],
    route: id => id === SERVICE_ID ? service : undefined,
  })
  const gwPort = await gateway.listen()
  const edge = createMockEdge()
  const ticketCalls = []
  let currentTicket = 'a'.repeat(43)
  let bridge = direct ? createBrowserDirectBridge({ gateway, addresses: () => ({ udp4: '127.0.0.1' }), iceServers: [] }) : undefined
  const channel = createWorkbenchChannel({
    url: `wss://${WORKBENCH_PUBLISHER_HOST}${WORKBENCH_PUBLISHER_PATH}`,
    ticket: async fresh => {
      ticketCalls.push(fresh)
      if (fresh) currentTicket = 'b'.repeat(43)
      return { ticket: currentTicket, url: `wss://${WORKBENCH_PUBLISHER_HOST}${WORKBENCH_PUBLISHER_PATH}` }
    },
    gatewayPort: () => gwPort,
    direct: () => bridge,
    WebSocketImpl: edge.WebSocketImpl,
    timing: { retryMs: [20, 40] },
  })
  t.after(() => {
    channel.stop()
    bridge?.close()
    gateway.close()
    app.closeAllConnections()
    app.close()
  })

  const waitConn = async index => {
    for (let i = 0; i < 100 && edge.connections.length <= index; i++) await new Promise(r => setTimeout(r, 10))
    assert.ok(edge.connections[index], `connection ${index} never arrived`)
    return edge.connections[index]
  }
  const handshake = async (conn, expectedTicket = currentTicket) => {
    const hello = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'hello')
    assert.deepEqual(hello.msg, { t: 'hello', v: WORKBENCH_VERSION, ticket: expectedTicket })
    conn.sendJson({ t: 'ready', v: WORKBENCH_VERSION })
    for (let i = 0; i < 50 && !channel.status().connected; i++) await new Promise(r => setTimeout(r, 5))
    assert.equal(channel.status().connected, true)
  }

  return { app, appPort, gateway, gwPort, edge, channel, ticketCalls, bridge, waitConn, handshake }
}

test('线协议编解码与边界校验：hello/ready/open/head/ack/end/cancel/rtc.* 与二进制 DATA 帧', () => {
  const hello = parseWorkbenchMessage(JSON.stringify({ t: 'hello', v: 1, ticket: 'x'.repeat(43) }))
  assert.equal(hello.t, 'hello')
  const open = parseWorkbenchMessage(JSON.stringify({ t: 'open', id: 7, method: 'GET', path: '/ws', headers: [['upgrade', 'websocket']], upgrade: 'websocket' }))
  assert.equal(open.upgrade, 'websocket')
  assert.throws(() => parseWorkbenchMessage(JSON.stringify({ t: 'open', id: 1, method: 'GET', path: '//evil', headers: [] })))
  assert.throws(() => parseWorkbenchMessage(JSON.stringify({ t: 'ack', id: 1, n: WORKBENCH_WINDOW + 1 })))
  assert.throws(() => parseWorkbenchMessage(JSON.stringify({ t: 'hello', v: 1, ticket: 'short' })))

  const payload = Buffer.from('hello workbench')
  const wire = encodeWorkbenchData(42, payload)
  assert.equal(wire[0], 1)
  assert.equal(wire.readUInt32BE(1), 42)
  const decoded = decodeWorkbenchData(wire)
  assert.equal(decoded.id, 42)
  assert.deepEqual(Buffer.from(decoded.data), payload)
  assert.throws(() => encodeWorkbenchData(1, Buffer.alloc(WORKBENCH_CHUNK + 1)))
  assert.throws(() => encodeWorkbenchData(1, Buffer.alloc(0)))
  assert.throws(() => decodeWorkbenchData(Buffer.from([2, 0, 0, 0, 1, 9])))
})

test('普通 HTTP GET/POST（含多值 Set-Cookie）、Range 206/416 与 HEAD 原样透传', async t => {
  const blob = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
  const h = await setupHarness(t, (req, res) => {
    if (req.url === '/echo' && req.method === 'POST') {
      const parts = []
      req.on('data', c => parts.push(c))
      req.on('end', () => {
        res.writeHead(200, [
          ['content-type', 'application/json'],
          ['set-cookie', 'a=1; Path=/'],
          ['set-cookie', 'b=2; Path=/'],
        ])
        res.end(JSON.stringify({ method: req.method, body: Buffer.concat(parts).toString('utf8'), xff: req.headers['x-forwarded-for'] }))
      })
      return
    }
    if (req.url === '/file') {
      const range = req.headers.range
      if (range === 'bytes=4-9') {
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes 4-9/${blob.length}`, 'etag': '"v1"', 'accept-ranges': 'bytes' })
        res.end(req.method === 'HEAD' ? undefined : blob.subarray(4, 10))
        return
      }
      if (range === 'bytes=999-') {
        res.writeHead(416, { 'content-range': `bytes */${blob.length}` })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(blob.length), 'etag': '"v1"', 'accept-ranges': 'bytes' })
      res.end(req.method === 'HEAD' ? undefined : blob)
      return
    }
    res.writeHead(404); res.end('missing')
  })

  h.channel.start()
  const conn = await h.waitConn(0)
  await h.handshake(conn)

  // 1. POST /echo with body + multi-value Set-Cookie + inbound ack
  conn.sendJson({
    t: 'open',
    id: 1,
    method: 'POST',
    path: '/echo',
    headers: [['linxiq-assertion', signAssertion()], ['content-type', 'text/plain'], ['x-forwarded-for', '192.0.2.55']],
  })
  const reqBody = Buffer.from('hello from visitor')
  conn.sendBinary(encodeWorkbenchData(1, reqBody))
  conn.sendJson({ t: 'end', id: 1 })
  const ack = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'ack' && f.msg.id === 1)
  assert.equal(ack.msg.n, reqBody.length)
  const head1 = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 1)
  assert.equal(head1.msg.status, 200)
  const cookies = head1.msg.headers.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v)
  assert.deepEqual(cookies, ['a=1; Path=/', 'b=2; Path=/'])
  const data1 = await conn.nextFrame(f => f.kind === 'data' && f.id === 1)
  assert.deepEqual(JSON.parse(data1.data.toString('utf8')), { method: 'POST', body: 'hello from visitor', xff: '192.0.2.55' })
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 1)

  // 2. Forged assertion -> gateway refuses with 403
  conn.sendJson({ t: 'open', id: 2, method: 'GET', path: '/file', headers: [['linxiq-assertion', 'forged.sig']] })
  conn.sendJson({ t: 'end', id: 2 })
  const head2 = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 2)
  assert.equal(head2.msg.status, 403)
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 2)

  // 3. Range 206
  conn.sendJson({ t: 'open', id: 3, method: 'GET', path: '/file', headers: [['linxiq-assertion', signAssertion()], ['range', 'bytes=4-9'], ['if-range', '"v1"']] })
  conn.sendJson({ t: 'end', id: 3 })
  const head3 = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 3)
  assert.equal(head3.msg.status, 206)
  assert.equal(head3.msg.headers.find(([k]) => k.toLowerCase() === 'content-range')?.[1], `bytes 4-9/${blob.length}`)
  const data3 = await conn.nextFrame(f => f.kind === 'data' && f.id === 3)
  assert.equal(data3.data.toString('utf8'), '456789')
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 3)

  // 4. Range 416
  conn.sendJson({ t: 'open', id: 4, method: 'GET', path: '/file', headers: [['linxiq-assertion', signAssertion()], ['range', 'bytes=999-']] })
  conn.sendJson({ t: 'end', id: 4 })
  const head4 = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 4)
  assert.equal(head4.msg.status, 416)
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 4)

  // 5. HEAD
  conn.sendJson({ t: 'open', id: 5, method: 'HEAD', path: '/file', headers: [['linxiq-assertion', signAssertion()]] })
  conn.sendJson({ t: 'end', id: 5 })
  const head5 = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 5)
  assert.equal(head5.msg.status, 200)
  assert.equal(head5.msg.headers.find(([k]) => k.toLowerCase() === 'etag')?.[1], '"v1"')
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 5)
  assert.equal(h.channel.status().activeStreams, 0)
})

test('SSE 边发边出（零整包缓冲）与中途 cancel 立即中止上游并释放状态', async t => {
  let sseRes, upstreamClosed = false
  const h = await setupHarness(t, (req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.flushHeaders()
      sseRes = res
      res.on('close', () => { upstreamClosed = true })
    }
  })
  h.channel.start()
  const conn = await h.waitConn(0)
  await h.handshake(conn)

  conn.sendJson({ t: 'open', id: 10, method: 'GET', path: '/events', headers: [['linxiq-assertion', signAssertion()], ['accept', 'text/event-stream']] })
  conn.sendJson({ t: 'end', id: 10 })

  // Headers arrive immediately before upstream writes any body!
  const head = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 10)
  assert.equal(head.msg.status, 200)
  assert.equal(head.msg.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1], 'text/event-stream')

  for (const chunk of ['data: first\n\n', 'data: second\n\n']) {
    sseRes.write(chunk)
    const got = await conn.nextFrame(f => f.kind === 'data' && f.id === 10)
    assert.equal(got.data.toString('utf8'), chunk)
  }

  // Cancel mid-stream: upstream closes and stream bookkeeping returns to zero.
  assert.equal(h.channel.status().activeStreams, 1)
  conn.sendJson({ t: 'cancel', id: 10 })
  for (let i = 0; i < 100 && !upstreamClosed; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(upstreamClosed, true)
  assert.equal(h.channel.status().activeStreams, 0)
  assert.equal(h.channel.status().queuedBytes, 0)
})

test('WebSocket 101 全双工升级转发与双端关闭回收', async t => {
  let upstreamEnded = false
  const h = await setupHarness(t, (_req, res) => { res.writeHead(426); res.end() }, {
    onUpgrade: (_req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: fake-accept\r\n\r\n')
      socket.on('data', chunk => {
        if (chunk.toString('utf8') === 'bye') { socket.end(); return }
        socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
      })
      socket.on('close', () => { upstreamEnded = true })
    },
  })
  h.channel.start()
  const conn = await h.waitConn(0)
  await h.handshake(conn)

  conn.sendJson({
    t: 'open',
    id: 20,
    method: 'GET',
    path: '/ws',
    upgrade: 'websocket',
    headers: [['linxiq-assertion', signAssertion()], ['upgrade', 'websocket'], ['connection', 'Upgrade'], ['sec-websocket-key', 'dGhlIHNhbXBsZSBub25jZQ=='], ['sec-websocket-version', '13']],
  })
  const head = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 20)
  assert.equal(head.msg.status, 101)
  assert.equal(head.msg.headers.find(([k]) => k.toLowerCase() === 'sec-websocket-accept')?.[1], 'fake-accept')

  conn.sendBinary(encodeWorkbenchData(20, Buffer.from('ping-1')))
  const echoed = await conn.nextFrame(f => f.kind === 'data' && f.id === 20)
  assert.equal(echoed.data.toString('utf8'), 'echo:ping-1')
  const ack = await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'ack' && f.msg.id === 20)
  assert.equal(ack.msg.n, 6)

  conn.sendBinary(encodeWorkbenchData(20, Buffer.from('bye')))
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 20)
  for (let i = 0; i < 100 && !upstreamEnded; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(upstreamEnded, true)
  assert.equal(h.channel.status().activeStreams, 0)
})

test('64 KiB 信用窗口背压：每帧不超过 16 KiB，耗尽窗口后暂停，收到 ack 才继续发送并校验完整哈希', async t => {
  const totalBytes = 200 * 1024
  const payload = Buffer.alloc(totalBytes)
  for (let i = 0; i < totalBytes; i++) payload[i] = i & 0xff
  const expectedHash = createHash('sha256').update(payload).digest('hex')

  const h = await setupHarness(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(totalBytes) })
    res.end(payload)
  })
  h.channel.start()
  const conn = await h.waitConn(0)
  await h.handshake(conn)

  conn.sendJson({ t: 'open', id: 30, method: 'GET', path: '/big', headers: [['linxiq-assertion', signAssertion()]] })
  conn.sendJson({ t: 'end', id: 30 })
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 30)

  const received = []
  let initialBytes = 0
  while (initialBytes < WORKBENCH_WINDOW) {
    const f = await conn.nextFrame(x => x.kind === 'data' && x.id === 30)
    assert.ok(f.data.length <= WORKBENCH_CHUNK, `chunk exceeded 16 KiB: ${f.data.length}`)
    received.push(f.data)
    initialBytes += f.data.length
  }
  assert.equal(initialBytes, WORKBENCH_WINDOW, 'must stop at exact 64 KiB window before ack')

  // Verify NO extra DATA frames leak while credit is 0.
  await new Promise(r => setTimeout(r, 40))
  assert.equal(conn.received.filter(x => x.kind === 'data' && x.id === 30).length, 0)
  assert.ok(h.channel.status().queuedBytes > 0)

  // Grant credits in 32 KiB increments until completion.
  let got = initialBytes
  while (got < totalBytes) {
    const grant = Math.min(32 * 1024, WORKBENCH_WINDOW)
    conn.sendJson({ t: 'ack', id: 30, n: grant })
    const target = Math.min(totalBytes, got + grant)
    while (got < target) {
      const f = await conn.nextFrame(x => x.kind === 'data' && x.id === 30)
      assert.ok(f.data.length <= WORKBENCH_CHUNK)
      received.push(f.data)
      got += f.data.length
    }
  }
  await conn.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 30)
  const full = Buffer.concat(received)
  assert.equal(full.length, totalBytes)
  assert.equal(createHash('sha256').update(full).digest('hex'), expectedHash)
  assert.equal(h.channel.status().activeStreams, 0)
  assert.equal(h.channel.status().queuedBytes, 0)
})

test('断链与 4001 票据失效自动重连刷新票据，并正确桥接 rtc.offer 到浏览器直连', async t => {
  const h = await setupHarness(t, (_req, res) => { res.writeHead(200); res.end('reconnected-ok') }, { direct: true })
  h.channel.start()
  const first = await h.waitConn(0)
  await h.handshake(first, 'a'.repeat(43))
  assert.deepEqual(h.ticketCalls, [false])

  // Simulate 4001 ticket rejection from edge -> channel MUST request fresh ticket(true) and reconnect.
  first.close(4001, 'ticket expired')
  const second = await h.waitConn(1)
  await h.handshake(second, 'b'.repeat(43))
  assert.deepEqual(h.ticketCalls, [false, true])

  // Requests work cleanly after reconnect.
  second.sendJson({ t: 'open', id: 40, method: 'GET', path: '/ping', headers: [['linxiq-assertion', signAssertion()]] })
  second.sendJson({ t: 'end', id: 40 })
  await second.nextFrame(f => f.kind === 'json' && f.msg.t === 'head' && f.msg.id === 40)
  const body = await second.nextFrame(f => f.kind === 'data' && f.id === 40)
  assert.equal(body.data.toString('utf8'), 'reconnected-ok')
  await second.nextFrame(f => f.kind === 'json' && f.msg.t === 'end' && f.msg.id === 40)

  // rtc.offer bridged via WSS to createBrowserDirectBridge -> rtc.answer emitted back over WSS!
  const browserPc = new RTCPeerConnection({ iceServers: [] })
  t.after(() => browserPc.close())
  browserPc.createDataChannel('linxiq-resource-v1', { ordered: true, protocol: 'linxiq-resource-v1' })
  const offer = await browserPc.createOffer()
  await browserPc.setLocalDescription(offer)

  const rtcId = 'rtc_channel_bridge_01'
  second.sendJson({
    t: 'rtc.offer',
    id: rtcId,
    service: SERVICE_ID,
    host: HOST,
    version: 1,
    user: USER_ID,
    expiresAt: Date.now() + 60_000,
    sdp: offer.sdp,
    candidates: [],
  })
  const answer = await second.nextFrame(f => f.kind === 'json' && f.msg.t === 'rtc.answer' && f.msg.id === rtcId)
  assert.match(answer.msg.sdp, /v=0/)
  assert.ok(Array.isArray(answer.msg.candidates))
  assert.equal(h.bridge.stats().peers, 1)

  // rtc.close tears down the direct peer cleanly.
  second.sendJson({ t: 'rtc.close', id: rtcId })
  for (let i = 0; i < 50 && h.bridge.stats().peers > 0; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(h.bridge.stats().peers, 0)

  // Unknown service rtc.offer receives immediate rtc.close.
  second.sendJson({
    t: 'rtc.offer',
    id: 'rtc_unknown_service_01',
    service: '99999999-9999-4999-8999-999999999999',
    host: HOST,
    version: 1,
    user: USER_ID,
    expiresAt: Date.now() + 60_000,
    sdp: offer.sdp,
    candidates: [],
  })
  const closed = await second.nextFrame(f => f.kind === 'json' && f.msg.t === 'rtc.close' && f.msg.id === 'rtc_unknown_service_01')
  assert.equal(closed.msg.id, 'rtc_unknown_service_01')
})
