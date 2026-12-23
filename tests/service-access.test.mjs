import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServiceAccess, stablePort } from '../products/linxiq-computer/service-access.js'
import { runMcpBridge } from '../products/linxiq-computer/service-mcp-bridge.js'

const HOST = 'kb-abc123-dev.linxiq.test', SERVER = 'https://remote.test:20443'
const freePort = async () => { const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening'); const { port } = probe.address(); probe.close(); return port }

/** The Remote's workbench list and token exchange, and the service itself (as https://<host>/… behind Cloudflare). */
async function world(t, { directory = false, expiresIn = 900 } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-access-'))
  const seen = { exchanges: 0, requests: [] }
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
    request: (options, onResponse) => httpRequest({ host: '127.0.0.1', port: servicePort, method: options.method, path: options.path, headers: options.headers, agent: false }, onResponse),
    connect: (options, onConnect) => netConnect(servicePort, '127.0.0.1', onConnect),
  }
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    // A Server with the device directory answers it (and refuses the workbench to a sandbox); an older one has none.
    if (url.origin === SERVER && url.pathname === '/api/v1/services/directory') {
      if (!directory) return Response.json({ error: { code: 'METHOD_NOT_FOUND' } }, { status: 404 })
      assert.equal(init.headers.authorization, 'Bearer device-access')
      seen.directory = (seen.directory ?? 0) + 1
      return Response.json({ items: [{ name: '知识库', url: `https://${HOST}/`, own: true }, { name: '别人的看板', url: 'https://board-xyz789-dev.linxiq.test/', own: false }] })
    }
    if (url.origin === SERVER && url.pathname === '/api/v1/workbench/services') {
      if (directory) return Response.json({ error: { code: 'ACCOUNT_AUTH_REQUIRED' } }, { status: 401 })
      assert.equal(init.headers.authorization, 'Bearer device-access')
      return Response.json({ items: [{ name: '知识库', url: `https://${HOST}/` }], shared: [{ name: '别人的看板', url: 'https://board-xyz789-dev.linxiq.test/' }] })
    }
    if (url.origin === SERVER && url.pathname === '/oauth/token') {
      const form = new URLSearchParams(String(init.body))
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange')
      assert.equal(form.get('subject_token'), 'device-access')
      seen.exchanges++
      const actor = form.get('linxiq_actor')
      seen.actors = [...(seen.actors ?? []), actor]
      // An actor the Server does not take (another account's, gone): invalid_request.
      if (actor === 'not-ours') return Response.json({ error: 'invalid_request' }, { status: 400 })
      return Response.json({ access_token: `svc-token-${seen.exchanges}-${new URL(form.get('resource')).hostname}${actor ? `-for-${actor}` : ''}`, expires_in: expiresIn, token_type: 'Bearer' })
    }
    if (url.hostname === HOST) {
      seen.requests.push({ method: init.method, url: url.pathname + url.search, headers: init.headers, body: init.body })
      return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json', 'mcp-session-id': 's-1' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const make = () => createServiceAccess({ home, server: () => SERVER, account: () => 'owner@example.test', token: async () => 'device-access', fetch, upstream })
  const access = make()
  t.after(async () => { access.close(); service.close(); service.closeAllConnections(); await rm(home, { recursive: true, force: true }) })
  return { access, make, seen }
}
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject).end()
  })
}

test('找服务：https 地址、主机名、名称都行；分享给我的也算；账号里没有的不行', async t => {
  const { access } = await world(t)
  assert.equal((await access.resolve(`https://${HOST}/mcp?x=1`)).path, '/mcp?x=1')
  assert.equal((await access.resolve(HOST)).name, '知识库')
  assert.equal((await access.resolve('知识库')).host, HOST)
  assert.equal((await access.resolve('别人的看板')).host, 'board-xyz789-dev.linxiq.test')
  await assert.rejects(access.resolve('https://evil.example/'), { code: 'SERVICE_TARGET_UNKNOWN' })
  await assert.rejects(access.resolve('没有这个'), { code: 'SERVICE_TARGET_UNKNOWN' })
})

test('沙箱这类电脑读不了工作台：按名字找服务用设备自己的服务目录', async t => {
  const { access, seen } = await world(t, { directory: true })
  assert.equal((await access.resolve('知识库')).host, HOST)
  assert.equal((await access.resolve('别人的看板')).host, 'board-xyz789-dev.linxiq.test')
  assert.equal(seen.directory, 1)
})

test('令牌：用设备凭据换一次，之后用缓存；剩不到一分钟就重新换', async t => {
  const fresh = await world(t)
  const first = await fresh.access.accessToken('知识库')
  assert.equal(first.token, `svc-token-1-${HOST}`); assert.equal(first.host, HOST)
  await fresh.access.accessToken(HOST)
  assert.equal(fresh.seen.exchanges, 1)
  const short = await world(t, { expiresIn: 30 })
  await short.access.accessToken('知识库'); await short.access.accessToken('知识库')
  assert.equal(short.seen.exchanges, 2)
})

test('本机入口：程序连 127.0.0.1，灵栖带上令牌转给服务；服务自己的 Authorization 不动，流式回答原样转；重启后还在；断开后端口释放', async t => {
  const { access, make, seen } = await world(t)
  const port = await freePort()
  const entry = await access.connect('知识库', port)
  assert.deepEqual(entry, { name: '知识库', host: HOST, url: `http://127.0.0.1:${port}`, port, listening: true })
  // The same service again: the same entry.
  assert.equal((await access.connect(`https://${HOST}/`)).port, port)
  const answer = await get(port, '/api/items?limit=2', { authorization: 'Bearer app-own' })
  assert.equal(answer.status, 200); assert.deepEqual(JSON.parse(answer.body), { ok: true, path: '/api/items?limit=2' })
  const reached = seen.requests.at(-1)
  assert.equal(reached.headers['linxiq-token'], `svc-token-1-${HOST}`)
  assert.equal(reached.headers.authorization, 'Bearer app-own')
  assert.equal(reached.headers.host, HOST)
  const events = await get(port, '/events')
  assert.equal(events.body, 'data: one\n\ndata: two\n\n')
  // A WebSocket upgrade goes through too.
  const socket = netConnect(port, '127.0.0.1')
  await once(socket, 'connect')
  socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
  const [handshake] = await once(socket, 'data')
  assert.match(String(handshake), /^HTTP\/1.1 101/)
  socket.write('ping'); const [echo] = await once(socket, 'data'); assert.equal(String(echo), 'ping')
  socket.destroy()
  assert.equal(seen.requests.find(item => item.upgrade).headers['linxiq-token'], `svc-token-1-${HOST}`)
  // Another linxiq (a restart) opens the kept entry again.
  access.close()
  const again = make()
  await again.start()
  assert.equal((await get(port, '/after-restart')).status, 200)
  assert.deepEqual(again.connections().items.map(item => item.url), [`http://127.0.0.1:${port}`])
  assert.deepEqual(await again.disconnect('知识库'), { removed: '知识库' })
  await assert.rejects(get(port, '/gone'))
  again.close()
})

test('本机入口的默认端口：按服务固定；单次调用带着令牌，回答给 Agent', async t => {
  const { access, seen } = await world(t)
  assert.equal(stablePort(HOST), stablePort(HOST))
  assert.ok(stablePort(HOST) >= 18100 && stablePort(HOST) < 18900)
  const result = await access.call({ target: '知识库', method: 'post', path: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
  assert.equal(result.status, 201); assert.equal(result.headers['mcp-session-id'], 's-1'); assert.equal(JSON.parse(result.body).ok, true)
  const sent = seen.requests.at(-1)
  assert.equal(sent.method, 'POST'); assert.equal(sent.url, '/mcp')
  assert.equal(sent.headers['linxiq-token'], `svc-token-1-${HOST}`); assert.equal(sent.headers['content-type'], 'application/json')
})

test('stdio 桥接：一行一条 JSON-RPC；带上令牌、会话号、协议版本；JSON 和事件流的回答都一行一条写回', async () => {
  const input = new PassThrough(), output = new PassThrough()
  const lines = []
  output.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean)))
  const sent = []
  const fetch = async (url, init) => {
    const message = JSON.parse(init.body)
    sent.push({ url, headers: init.headers, message })
    if (message.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }),
        { headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-9' } })
    }
    if (!('id' in message)) return new Response(null, { status: 202 })
    return new Response(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}\n\ndata: {"jsonrpc":"2.0","id":${message.id},"result":{"done":true}}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } })
  }
  const running = runMcpBridge({ endpoint: `https://${HOST}/mcp`, token: async () => 'svc-token', input, output, fetch })
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'x' } }) + '\n')
  input.write('not json\n')
  input.end()
  await running
  const ids = lines.map(line => JSON.parse(line)).map(item => item.method ?? item.id ?? item.error?.code)
  assert.ok(ids.includes(1) && ids.includes(2) && ids.includes('notifications/progress') && ids.includes(-32700))
  assert.equal(sent[0].headers['linxiq-token'], 'svc-token')
  assert.equal(sent[0].headers['mcp-session-id'], undefined)
  assert.equal(sent[1].headers['mcp-session-id'], 'sess-9'); assert.equal(sent[1].headers['mcp-protocol-version'], '2025-06-18')
  assert.equal(sent[2].headers['mcp-session-id'], 'sess-9')
})

test('替 Agent 调服务：换令牌时带上 linxiq_actor，按 Agent 分开缓存；服务器不认这个 Agent 就当电脑自己调；Agent 开的本机入口也算那个 Agent 的', async t => {
  const { access, seen } = await world(t)
  const asAgent = await access.call({ target: '知识库', path: '/mcp', actor: 'agent-1' })
  assert.equal(asAgent.status, 201)
  assert.equal(seen.requests.at(-1).headers['linxiq-token'], `svc-token-1-${HOST}-for-agent-1`)
  await access.call({ target: '知识库', path: '/mcp', actor: 'agent-1' })
  assert.equal(seen.exchanges, 1, 'cached for that Agent')
  await access.call({ target: '知识库', path: '/mcp' })
  assert.equal(seen.exchanges, 2, "the computer's own token is another")
  assert.equal(seen.requests.at(-1).headers['linxiq-token'], `svc-token-2-${HOST}`)
  await access.call({ target: '知识库', path: '/mcp', actor: 'not-ours' })
  assert.deepEqual(seen.actors.slice(-1), ['not-ours'], 'asked once for it, then the computer token from the cache')
  assert.equal(seen.requests.at(-1).headers['linxiq-token'], `svc-token-2-${HOST}`)
  const entry = await access.connect('知识库', await freePort(), 'agent-2')
  const answer = await get(entry.port, '/mcp')
  assert.equal(answer.status, 200)
  assert.match(seen.requests.at(-1).headers['linxiq-token'], /-for-agent-2$/)
})

test('国内 :20444 规范地址：按 host（含端口）解析、换令牌、建本机回环入口并原样送出 Host 头', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-access-20444-'))
  const cnHost = 'xiaoshuo.app.linxiq.cn:20444'
  const seen = { resources: [], reqHeaders: [] }
  const service = createServer((req, res) => {
    seen.reqHeaders.push(req.headers)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  service.listen(0, '127.0.0.1'); await once(service, 'listening')
  const servicePort = service.address().port
  const upstream = {
    request: (options, onResponse) => {
      assert.equal(options.host, 'xiaoshuo.app.linxiq.cn')
      assert.equal(options.port, 20444)
      assert.equal(options.servername, 'xiaoshuo.app.linxiq.cn')
      return httpRequest({ host: '127.0.0.1', port: servicePort, method: options.method, path: options.path, headers: options.headers, agent: false }, onResponse)
    },
    connect: (_options, onConnect) => netConnect(servicePort, '127.0.0.1', onConnect),
  }
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.origin === SERVER && url.pathname === '/api/v1/services/directory') return Response.json({ error: { code: 'METHOD_NOT_FOUND' } }, { status: 404 })
    if (url.origin === SERVER && url.pathname === '/api/v1/workbench/services') {
      return Response.json({ items: [{ name: '小说工作台', url: `https://${cnHost}/` }], shared: [] })
    }
    if (url.origin === SERVER && url.pathname === '/oauth/token') {
      const form = new URLSearchParams(String(init.body))
      seen.resources.push(form.get('resource'))
      return Response.json({ access_token: 'cn-svc-token', expires_in: 900, token_type: 'Bearer' })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const access = createServiceAccess({ home, server: () => SERVER, account: () => 'owner@example.test', token: async () => 'device-access', fetch, upstream })
  t.after(async () => { access.close(); service.close(); service.closeAllConnections(); await rm(home, { recursive: true, force: true }) })

  assert.equal((await access.resolve(`https://${cnHost}/chapter/1`)).host, cnHost)
  assert.equal((await access.resolve('小说工作台')).host, cnHost)
  const port = await freePort()
  const entry = await access.connect('小说工作台', port)
  assert.equal(entry.host, cnHost)
  const res = await get(port, '/chapter/1')
  assert.equal(res.status, 200)
  assert.deepEqual(seen.resources, [`https://${cnHost}`])
  assert.equal(seen.reqHeaders.at(-1).host, cnHost)
  assert.equal(seen.reqHeaders.at(-1)['linxiq-token'], 'cn-svc-token')
})
