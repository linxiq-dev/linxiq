import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannel } from '../products/linxiq-computer/service-channel.js'
import { createServices } from '../products/linxiq-computer/services.js'

const HOST = 'd-0123456789-dev.linxiq.test'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, ms = 3000) {
  const end = Date.now() + ms
  for (;;) { const value = check(); if (value) return value; if (Date.now() > end) throw new Error('timed out'); await wait(10) }
}

/** A WebSocket (or long-poll socket) the test drives: open(), deliver(data), what was sent. */
function fakeSockets({ failBeforeOpen = false, autoReady = false } = {}) {
  const made = []
  class FakeSocket {
    constructor(url) {
      this.url = url; this.readyState = 0; this.sent = []; made.push(this)
      if (failBeforeOpen) setTimeout(() => { this.readyState = 3; this.onclose?.({ code: 1006 }) })
      else if (autoReady) setTimeout(() => this.open())
    }
    open() { this.readyState = 1; this.onopen?.({}) }
    send(frame) {
      this.sent.push(frame)
      if (autoReady && typeof frame === 'string' && frame.includes('"hello"')) setTimeout(() => this.deliver('{"t":"ready"}'))
    }
    deliver(data) { this.onmessage?.({ data }) }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1000 }) }
  }
  return { FakeSocket, made }
}
const binary = (kind, id, text) => { const body = Buffer.from(text), frame = Buffer.alloc(5 + body.length); frame[0] = kind; frame.writeUInt32BE(id, 1); body.copy(frame, 5); return frame }
const asArrayBuffer = buffer => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length)
/** The frames sent, text parsed and binary decoded (kind, id, bytes). */
function decoded(sent) {
  return sent.map(frame => {
    if (typeof frame === 'string' && !frame.startsWith('~')) return JSON.parse(frame)
    const bytes = typeof frame === 'string' ? Buffer.from(frame.slice(1), 'base64') : Buffer.from(frame)
    return { t: 'body', kind: bytes[0], id: bytes.readUInt32BE(1), bytes: bytes.subarray(5), text: typeof frame === 'string' }
  })
}

/** The gateway: what it got, and a 3 MiB answer with two cookies. */
async function gateway(t) {
  const got = []
  const server = createServer((req, res) => {
    const parts = []
    req.on('data', part => parts.push(part))
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString() })
      res.writeHead(200, [['Content-Type', 'application/octet-stream'], ['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'], ['Content-Length', String(3 * 1024 * 1024)]])
      res.end(Buffer.alloc(3 * 1024 * 1024, 9))
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => server.close())
  return { port: server.address().port, got }
}

test('通道：Worker 送下来的请求原样交给网关（带断言、上传内容）；回应分块送回，超过窗口就等确认', async t => {
  const { port, got } = await gateway(t)
  const { FakeSocket, made } = fakeSockets()
  const tickets = []
  const channel = createChannel({ host: HOST, gatewayPort: () => port, WebSocketImpl: FakeSocket, ticket: async fresh => { tickets.push(fresh); return 'ticket-1' } })
  t.after(() => channel.stop())
  channel.start()
  const socket = made[0]
  assert.equal(socket.url, `wss://${HOST}/_linxiq/channel`)
  assert.equal(socket.binaryType, 'arraybuffer')
  socket.open()
  await until(() => socket.sent.length)
  assert.deepEqual(JSON.parse(socket.sent[0]), { t: 'hello', ticket: 'ticket-1' })
  assert.equal(channel.status().connected, false)
  socket.deliver('{"t":"ready"}')
  assert.equal(channel.status().connected, true); assert.equal(channel.status().transport, 'ws')

  socket.deliver(JSON.stringify({ t: 'req', id: 7, m: 'POST', p: '/echo?x=1', h: [['linxiq-assertion', 'signed'], ['content-type', 'text/plain'], ['host', HOST], ['content-length', '11']], b: 1 }))
  socket.deliver(asArrayBuffer(binary(1, 7, 'hello ')))
  socket.deliver(asArrayBuffer(binary(1, 7, 'world')))
  socket.deliver(JSON.stringify({ t: 'end', id: 7 }))
  await until(() => got.length)
  assert.equal(got[0].method, 'POST'); assert.equal(got[0].url, '/echo?x=1'); assert.equal(got[0].body, 'hello world')
  assert.equal(got[0].headers['linxiq-assertion'], 'signed')
  assert.equal(got[0].headers.host, `127.0.0.1:${port}`)
  // A window's worth, then it waits.
  const window = 1024 * 1024
  await until(() => decoded(socket.sent).filter(frame => frame.t === 'body').reduce((sum, frame) => sum + frame.bytes.length, 0) >= window)
  await wait(100)
  let frames = decoded(socket.sent)
  const res = frames.find(frame => frame.t === 'res')
  assert.equal(res.s, 200)
  assert.deepEqual(res.h.filter(([name]) => name === 'Set-Cookie').map(([, value]) => value), ['a=1', 'b=2'])
  const acks = frames.filter(frame => frame.t === 'ack')
  assert.equal(acks.reduce((sum, frame) => sum + frame.n, 0), 11)
  const sentBody = () => decoded(socket.sent).filter(frame => frame.t === 'body').reduce((sum, frame) => sum + frame.bytes.length, 0)
  assert.ok(sentBody() < window + 1024 * 1024, `${sentBody()} sent before any ack`)
  assert.ok(!frames.some(frame => frame.t === 'end'))
  for (let i = 0; i < 10 && !decoded(socket.sent).some(frame => frame.t === 'end'); i++) {
    socket.deliver(JSON.stringify({ t: 'ack', id: 7, n: sentBody() }))
    await wait(50)
  }
  frames = decoded(socket.sent)
  assert.ok(frames.some(frame => frame.t === 'end' && frame.id === 7))
  assert.equal(sentBody(), 3 * 1024 * 1024)
  assert.deepEqual(tickets, [false])
})

test('通道：WebSocket 打不开就改用长轮询，帧都是文本（内容 base64）；断开后重连，凭证被拒说清楚', async t => {
  const { port, got } = await gateway(t)
  const ws = fakeSockets({ failBeforeOpen: true }), polls = fakeSockets()
  const channel = createChannel({ host: HOST, gatewayPort: () => port, WebSocketImpl: ws.FakeSocket, Tunnel: polls.FakeSocket, ticket: async () => 'ticket-2' })
  t.after(() => channel.stop())
  channel.start()
  const socket = await until(() => polls.made[0])
  assert.equal(ws.made.length, 1)
  socket.open()
  await until(() => socket.sent.length)
  socket.deliver('{"t":"ready"}')
  assert.equal(channel.status().transport, 'https')
  socket.deliver(JSON.stringify({ t: 'req', id: 1, m: 'GET', p: '/', h: [], b: 0 }))
  socket.deliver(JSON.stringify({ t: 'end', id: 1 }))
  await until(() => decoded(socket.sent).some(frame => frame.t === 'body'))
  const body = decoded(socket.sent).find(frame => frame.t === 'body')
  assert.equal(body.text, true); assert.equal(body.kind, 2); assert.equal(body.id, 1)
  assert.equal(got[0].method, 'GET')
  // The Worker refused the ticket: said, and connected again.
  socket.readyState = 3; socket.onclose({ code: 4001 })
  assert.equal(channel.status().connected, false)
  assert.match(channel.status().last, /refused the ticket/)
  await until(() => polls.made.length === 2, 3000)
})

test('服务：隧道连不上就开通道、告诉服务器改走通道；隧道连上并稳定后改回隧道，通道稍后关掉', { skip: process.platform === 'win32' && 'its connector is a shell script' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-channel-'))
  const connector = join(home, 'fake-cloudflared')
  // Registers a connection only after a while (as if the network let it through later).
  await writeFile(connector, '#!/bin/sh\nsleep 0.6\necho "INF Registered tunnel connection connIndex=0 location=tpe01 protocol=http2" >&2\nsleep 30\n')
  await chmod(connector, 0o755)
  process.env.LINXIQ_CLOUDFLARED = connector
  const reports = []
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') {
      return Response.json({ deviceHost: HOST, tunnelToken: 'run-token', edgeKey: 'k'.repeat(43), domain: 'linxiq.test', via: 'tunnel', channel: { ticket: 't0', expiresAt: Date.now() + 3600_000 } })
    }
    if (method === 'POST' && pathname === '/api/v1/services/channel') { reports.push(body.via); return Response.json({ via: body.via, ticket: `t${reports.length}`, expiresAt: Date.now() + 3600_000 }) }
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) return Response.json({ key: 'web', id: 'svc-1', name: body.name, host: 'web-dev.linxiq.test', url: 'https://web-dev.linxiq.test/', version: 1, paused: false })
    if (pathname === '/api/v1/services/device') { await wait(50); return Response.json({ version: 1, items: [] }) }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const { FakeSocket, made } = fakeSockets({ autoReady: true })
  const services = createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch,
    WebSocketImpl: FakeSocket, Tunnel: FakeSocket, timing: { channelAfter: 100, tunnelBack: 300, grace: 100, watch: 30 } })
  t.after(async () => { services.close(); delete process.env.LINXIQ_CLOUDFLARED; await rm(home, { recursive: true, force: true }) })
  const app = createServer((req, res) => res.end('ok'))
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  t.after(() => app.close())
  await services.publish({ name: 'Web', url: `http://127.0.0.1:${app.address().port}` })
  await until(() => reports.includes('channel'))
  assert.equal(made[0].url, `wss://${HOST}/_linxiq/channel`)
  assert.equal(JSON.parse(made[0].sent[0]).ticket, 't0')
  assert.equal(services.list().via, 'channel')
  await until(() => services.list().items[0].status === 'online')
  assert.equal(services.list().channel.connected, true)
  // The tunnel connects: back to it once it has held, and the channel closes after its grace.
  await until(() => reports.includes('tunnel'), 3000)
  assert.deepEqual(reports, ['channel', 'tunnel'])
  await until(() => made[0].readyState === 3, 2000)
  assert.equal(services.list().via, 'tunnel')
  assert.equal(services.list().channel, undefined)
})

test('服务：连接器还在下载时发布照样返回，通道先连上（不等 40 MB 的下载）；列表说清楚经哪条路', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-channel-'))
  delete process.env.LINXIQ_CLOUDFLARED
  const reports = []
  let releaseDownload
  const downloading = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init = {}) => {
    const { pathname, hostname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    // The connector's download (the Server's copy, then GitHub) hangs until the test lets it fail.
    if (pathname.startsWith('/api/v1/resources/cloudflared/') || hostname === 'github.com') { await downloading; throw new Error('blocked') }
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') {
      return Response.json({ deviceHost: HOST, tunnelToken: 'run-token', edgeKey: 'k'.repeat(43), domain: 'linxiq.test', via: 'tunnel', channel: { ticket: 't0', expiresAt: Date.now() + 3600_000 } })
    }
    if (method === 'POST' && pathname === '/api/v1/services/channel') { reports.push(body.via); return Response.json({ via: body.via, ticket: 't1', expiresAt: Date.now() + 3600_000 }) }
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) return Response.json({ key: 'web', id: 'svc-1', name: body.name, host: 'web-dev.linxiq.test', url: 'https://web-dev.linxiq.test/', version: 1, paused: false })
    if (pathname === '/api/v1/services/device') { await wait(50); return Response.json({ version: 1, items: [] }) }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const { FakeSocket } = fakeSockets({ autoReady: true })
  const app = createServer((req, res) => res.end('ok'))
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  const services = createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch,
    WebSocketImpl: FakeSocket, Tunnel: FakeSocket, timing: { channelAfter: 100, tunnelBack: 300, grace: 100, watch: 30 } })
  t.after(async () => { releaseDownload(); services.close(); app.close(); await rm(home, { recursive: true, force: true }) })
  const started = Date.now()
  await services.publish({ name: 'Web', url: `http://127.0.0.1:${app.address().port}` })
  assert.ok(Date.now() - started < 1000, 'publish did not wait for the download')
  assert.equal(services.list().reach, 'none')
  await until(() => reports.includes('channel'))
  await until(() => services.list().items[0].status === 'online')
  assert.equal(services.list().reach, 'channel')
  releaseDownload()
})

test('服务：没有服务器可问时，按原因说清楚（没登录、登录失效、还在连）', async () => {
  for (const why of ['这台电脑还没有登录灵栖账号', '这台电脑在灵栖的登录已失效', '灵栖还在连接服务器，请过几秒再试']) {
    const home = await mkdtemp(join(tmpdir(), 'linxiq-notready-'))
    const services = createServices({ home, server: () => undefined, account: () => undefined, token: async () => { throw new Error('no') }, notReady: () => why })
    await assert.rejects(services.publish({ name: 'Web', url: 'http://127.0.0.1:3000' }), { message: why, code: 'SERVICE_UNSUPPORTED' })
    services.close(); await rm(home, { recursive: true, force: true })
  }
})
