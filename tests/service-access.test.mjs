import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequestImpl } from 'node:http'
import { connect as netConnectImpl } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServiceAccess, stablePort } from '../products/linxiq-computer/service-access.js'

const HOST = 'kb.app.linxiq.com', SERVER = 'https://remote.test'
const freePort = async () => { const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening'); const { port } = probe.address(); probe.close(); return port }

/** A 1.0 control plane (GET /api/v1/services directory) and the service edge behind it. */
async function world(t) {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-access-'))
  const seen = { requests: [], apiCalls: [], badPaths: [] }
  // The service: an HTTP server standing in for https://<HOST> (the upstream is pointed at it).
  const service = createServer((req, res) => {
    seen.requests.push({ method: req.method, url: req.url, headers: req.headers })
    if (req.url === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: one\n\n'); setTimeout(() => { res.end('data: two\n\n') }, 20); return }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  service.on('upgrade', (req, socket) => {
    seen.requests.push({ method: req.method, url: req.url, headers: req.headers, upgrade: true })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', chunk => socket.write(chunk))
  })
  service.listen(0, '127.0.0.1'); await once(service, 'listening')
  const servicePort = service.address().port
  const upstream = {
    request: (options, onResponse) => httpRequestImpl({ host: '127.0.0.1', port: servicePort, method: options.method, path: options.path, headers: options.headers, agent: false }, onResponse),
    connect: (options, onConnect) => netConnectImpl(servicePort, '127.0.0.1', onConnect),
  }
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    seen.apiCalls.push(`${init.method ?? 'GET'} ${url.pathname}`)
    if (url.origin === SERVER && url.pathname === '/api/v1/services') {
      assert.equal(init.headers.authorization, 'Bearer device-access')
      return Response.json({
        items: [
          { id: 's1', name: '知识库', host: HOST, url: `https://${HOST}/`, status: 'active', userId: 'me' },
          { id: 's2', name: '别人的看板', host: 'board.app.linxiq.com', status: 'active', userId: 'other' },
        ],
      })
    }
    if (['/oauth/token', '/api/v1/services/directory', '/api/v1/workbench/services'].includes(url.pathname)) {
      seen.badPaths.push(url.pathname)
      return Response.json({ error: { code: 'METHOD_NOT_FOUND' } }, { status: 404 })
    }
    if (url.hostname === HOST || url.hostname === 'board.app.linxiq.com') {
      seen.requests.push({ method: init.method, url: url.pathname + url.search, headers: init.headers, body: init.body })
      return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json', 'mcp-session-id': 's-1' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const make = () => createServiceAccess({ home, server: () => SERVER, account: () => 'owner@example.test', token: async () => 'device-access', fetch, upstream })
  const access = make()
  t.after(async () => { access.close(); service.close(); service.closeAllConnections(); await rm(home, { recursive: true, force: true }) })
  return { access, make, seen, servicePort }
}
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    httpRequestImpl({ host: '127.0.0.1', port, path, headers, agent: false }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject).end()
  })
}

test('找服务：https 地址、主机名、名称都行；团队共享给我的也算；账号里没有的不行；走 1.0 /api/v1/services', async t => {
  const { access, seen } = await world(t)
  assert.equal((await access.resolve(`https://${HOST}/mcp?x=1`)).path, '/mcp?x=1')
  assert.equal((await access.resolve(HOST)).name, '知识库')
  assert.equal((await access.resolve('知识库')).host, HOST)
  assert.equal((await access.resolve('别人的看板')).host, 'board.app.linxiq.com')
  await assert.rejects(access.resolve('https://evil.example/'), { code: 'SERVICE_TARGET_UNKNOWN' })
  await assert.rejects(access.resolve('没有这个'), { code: 'SERVICE_TARGET_UNKNOWN' })
  assert.deepEqual(seen.badPaths, [])
  assert.ok(seen.apiCalls.includes('GET /api/v1/services'))
})

test('令牌：直接使用本机 DeviceToken 作为 Bearer，不做 /oauth/token 交换', async t => {
  const { access, seen } = await world(t)
  const first = await access.accessToken('知识库')
  assert.equal(first.token, 'device-access')
  assert.equal(first.host, HOST)
  assert.deepEqual(seen.badPaths, [])
  assert.ok(!seen.apiCalls.some(call => call.includes('oauth')))
})

test('本机入口：程序连 127.0.0.1，灵栖用 Authorization: Bearer <DeviceToken> 转给边缘（不用 Linxiq-Token）；流式与 WS 原样转；重启后还在；断开后端口释放', async t => {
  const { access, make, seen } = await world(t)
  const port = await freePort()
  const entry = await access.connect('知识库', port)
  assert.deepEqual(entry, { name: '知识库', host: HOST, url: `http://127.0.0.1:${port}`, port, listening: true })
  assert.equal((await access.connect(`https://${HOST}/`)).port, port)
  const answer = await get(port, '/api/items?limit=2', { authorization: 'Bearer app-own', 'linxiq-custom': 'drop-me', 'x-app': 'keep' })
  assert.equal(answer.status, 200); assert.deepEqual(JSON.parse(answer.body), { ok: true, path: '/api/items?limit=2' })
  const reached = seen.requests.at(-1)
  assert.equal(reached.headers.authorization, 'Bearer device-access')
  assert.equal(reached.headers['linxiq-token'], undefined)
  assert.equal(reached.headers['linxiq-custom'], undefined)
  assert.equal(reached.headers['x-app'], 'keep')
  assert.equal(reached.headers.host, HOST)
  const events = await get(port, '/events')
  assert.equal(events.body, 'data: one\n\ndata: two\n\n')
  const socket = netConnectImpl(port, '127.0.0.1')
  await once(socket, 'connect')
  socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
  const [handshake] = await once(socket, 'data')
  assert.match(String(handshake), /^HTTP\/1\.1 101/)
  socket.write('ping'); const [echo] = await once(socket, 'data'); assert.equal(String(echo), 'ping')
  socket.destroy()
  assert.equal(seen.requests.find(item => item.upgrade).headers.authorization, 'Bearer device-access')
  access.close()
  const again = make()
  await again.start()
  assert.equal((await get(port, '/after-restart')).status, 200)
  assert.deepEqual(again.connections().items.map(item => item.url), [`http://127.0.0.1:${port}`])
  assert.deepEqual(await again.disconnect('知识库'), { removed: '知识库' })
  await assert.rejects(get(port, '/gone'))
  again.close()
})

test('本机入口的默认端口固定；单次 call 带 DeviceToken Bearer 并保留响应关键头', async t => {
  const { access, seen } = await world(t)
  assert.equal(stablePort(HOST), stablePort(HOST))
  assert.ok(stablePort(HOST) >= 18100 && stablePort(HOST) < 18900)
  const result = await access.call({ target: '知识库', method: 'post', path: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
  assert.equal(result.status, 201); assert.equal(result.headers['mcp-session-id'], 's-1'); assert.equal(JSON.parse(result.body).ok, true)
  const sent = seen.requests.at(-1)
  assert.equal(sent.method, 'POST'); assert.equal(sent.url, '/mcp')
  assert.equal(sent.headers.authorization, 'Bearer device-access')
  assert.equal(sent.headers['linxiq-token'], undefined)
  assert.equal(sent.headers['content-type'], 'application/json')
})

test('host:port 形式的服务地址按含端口的 host 匹配并原样送出 Host 头', async t => {
  const cnHost = 'xiaoshuo.app.linxiq.cn:8443'
  const home = await mkdtemp(join(tmpdir(), 'linxiq-access-port-'))
  const seen = { reqHeaders: [] }
  const service = createServer((req, res) => { seen.reqHeaders.push(req.headers); res.writeHead(200); res.end('ok') })
  service.listen(0, '127.0.0.1'); await once(service, 'listening')
  const servicePort = service.address().port
  const upstream = {
    request: (options, onResponse) => {
      assert.equal(options.host, 'xiaoshuo.app.linxiq.cn')
      assert.equal(options.port, 8443)
      return httpRequestImpl({ host: '127.0.0.1', port: servicePort, method: options.method, path: options.path, headers: options.headers, agent: false }, onResponse)
    },
    connect: (_options, onConnect) => netConnectImpl(servicePort, '127.0.0.1', onConnect),
  }
  const fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/v1/services') return Response.json({ items: [{ name: '小说工作台', host: cnHost, url: `https://${cnHost}/`, status: 'active' }] })
    throw new Error(`unexpected fetch ${url}`)
  }
  const access = createServiceAccess({ home, server: () => SERVER, account: () => 'owner@example.test', token: async () => 'lxq_dev_abc', fetch, upstream })
  t.after(async () => { access.close(); service.close(); service.closeAllConnections(); await rm(home, { recursive: true, force: true }) })

  assert.equal((await access.resolve(`https://${cnHost}/chapter/1`)).host, cnHost)
  assert.equal((await access.resolve('小说工作台')).host, cnHost)
  const port = await freePort()
  await access.connect('小说工作台', port)
  const res = await get(port, '/chapter/1')
  assert.equal(res.status, 200)
  assert.equal(seen.reqHeaders.at(-1).host, cnHost)
  assert.equal(seen.reqHeaders.at(-1).authorization, 'Bearer lxq_dev_abc')
})
