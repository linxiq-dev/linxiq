import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkAssertion, createGateway, edgePublicKey } from '../products/linxiq-computer/service-gateway.js'
import { createServices, serviceAddress, serviceTarget } from '../products/linxiq-computer/services.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const RAW = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
const HOST = 'opengame.app.linxiq.cn:20444'
const TICKET = 't'.repeat(43)
const PUBLISHER_URL = 'wss://publisher.app.linxiq.cn:20444/_linxiq/publisher'
const publisherPayload = (ticket = TICKET) => ({
  hostSuffix: '.app.linxiq.cn:20444',
  publisherHost: 'publisher.app.linxiq.cn:20444',
  publisherUrl: PUBLISHER_URL,
  assertionPublicKey: RAW,
  ticket,
  expiresAt: Date.now() + 60_000,
})

/** Stub WebSocket that completes hello -> ready in memory without external network calls. */
class StubPublisherSocket {
  static OPEN = 1
  static CLOSED = 3
  constructor(url) {
    this.url = url
    this.readyState = 0
    queueMicrotask(() => {
      if (this.readyState === 3) return
      this.readyState = 1
      this.onopen?.({})
    })
  }
  send(data) {
    if (typeof data !== 'string') return
    const msg = JSON.parse(data)
    if (msg.t === 'hello') {
      queueMicrotask(() => {
        if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ t: 'ready', v: 1 }) })
      })
    }
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}
/** An assertion as the edge Worker writes it. */
function assertion(claims, key = privateKey) {
  const body = Buffer.from(JSON.stringify({ s: 'svc-1', h: HOST, u: 'user-1', v: 1, e: Math.floor(Date.now() / 1000) + 30, r: 'x', ...claims })).toString('base64url')
  return `${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`
}
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject); req.end()
  })
}

test('服务地址只能是本机或局域网，不能是灵栖自己的端口', () => {
  assert.equal(serviceTarget('127.0.0.1:3000'), 'http://127.0.0.1:3000')
  assert.equal(serviceTarget('http://localhost:8765/'), 'http://localhost:8765')
  assert.equal(serviceTarget('https://192.168.1.20:8443'), 'https://192.168.1.20:8443')
  assert.throws(() => serviceTarget('https://192.168.1.20:8443', { localOnly: true }), /只能发布这台电脑自己的地址/)
  for (const bad of ['http://example.com:3000', 'http://8.8.8.8', 'ftp://127.0.0.1:21', 'http://127.0.0.1:47821', 'http://user:pw@127.0.0.1:3000', 'nonsense value']) {
    assert.throws(() => serviceTarget(bad), /只能|端口|格式/, bad)
  }
})

test('服务地址可以是 localhost，也可以带路径和参数：转发到主机和端口，打开落到那一页', () => {
  assert.deepEqual(serviceAddress('http://localhost:5173'), { target: 'http://localhost:5173' })
  assert.deepEqual(serviceAddress('localhost:5173/'), { target: 'http://localhost:5173' })
  assert.deepEqual(serviceAddress('http://localhost:5173/app/dashboard?tab=2&lang=zh#top'),
    { target: 'http://localhost:5173', entry: '/app/dashboard?tab=2&lang=zh#top' })
  assert.deepEqual(serviceAddress('127.0.0.1:8080/?token=abc'), { target: 'http://127.0.0.1:8080', entry: '/?token=abc' })
  assert.deepEqual(serviceAddress('http://[::1]:3000/docs'), { target: 'http://[::1]:3000', entry: '/docs' })
  assert.throws(() => serviceAddress('http://localhost:3000/_linxiq/enter'), /保留的路径/)
  assert.throws(() => serviceAddress('http://localhost:3000/' + 'a'.repeat(600)), /太长/)
})

test('签名断言：伪造、过期、错主机、版本落后、已暂停都不放行', () => {
  const key = edgePublicKey(RAW)
  const route = id => id === 'svc-1' ? { id, target: new URL('http://127.0.0.1:1'), host: HOST, version: 2, active: true } : undefined
  assert.ok(checkAssertion(assertion({ v: 2 }), key, route).service)
  assert.equal(checkAssertion(assertion({ v: 1 }), key, route).refused, 'revoked')
  assert.equal(checkAssertion(assertion({ v: 2, h: 'other-dev.linxiq.test' }), key, route).refused, 'wrong host')
  assert.equal(checkAssertion(assertion({ v: 2, e: Math.floor(Date.now() / 1000) - 1 }), key, route).refused, 'expired')
  assert.equal(checkAssertion(assertion({ v: 2, s: 'svc-2' }), key, route).refused, 'unknown service')
  assert.equal(checkAssertion(assertion({ v: 2 }, generateKeyPairSync('ed25519').privateKey), key, route).refused, 'bad signature')
  assert.equal(checkAssertion('', key, route).refused, 'no assertion')
  assert.equal(checkAssertion(assertion({ v: 2 }), key, id => ({ ...route(id), active: false })).refused, 'paused')
})

test('网关：只转给本机登记的目标，改写 Host/Origin 和跳转地址；撤销时断开已有的 WebSocket', async t => {
  const seen = []
  const app = createServer((req, res) => {
    seen.push(req.headers)
    if (req.url === '/go') { res.writeHead(302, { location: `http://127.0.0.1:${app.address().port}/there` }); res.end(); return }
    res.end('app:' + req.url)
  })
  app.on('upgrade', (req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'); socket.on('data', data => socket.write(data)) })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  let version = 1, active = true, userIds
  const gateway = createGateway({ edgeKey: () => RAW, ports: [0],
    route: id => id === 'svc-1' ? { id, target: new URL(`http://127.0.0.1:${app.address().port}`), host: HOST, version, active, userIds } : undefined })
  const port = await gateway.listen()
  t.after(() => { gateway.close(); app.close() })

  const refused = await get(port, '/hello')
  assert.equal(refused.status, 403); assert.equal(refused.headers['linxiq-refused'], undefined, 'no assertion: nothing for the Worker to recheck')
  // A service this gateway does not serve (just removed here): the Worker asks the Server again (Linxiq-Refused).
  const gone = await get(port, '/hello', { 'linxiq-assertion': assertion({ s: 'svc-gone' }) })
  assert.equal(gone.status, 403); assert.equal(gone.headers['linxiq-refused'], 'unknown service')
  const ok = await get(port, '/hello?x=1', { 'linxiq-assertion': assertion({}), origin: `https://${HOST}`, referer: `https://${HOST}/page`, 'x-forwarded-for': '192.0.2.9' })
  assert.equal(ok.status, 200); assert.equal(ok.body, 'app:/hello?x=1')
  const forwarded = seen.at(-1)
  assert.equal(forwarded.host, `127.0.0.1:${app.address().port}`)
  assert.equal(forwarded.origin, `http://127.0.0.1:${app.address().port}`)
  assert.equal(forwarded.referer, `http://127.0.0.1:${app.address().port}/page`)
  assert.equal(forwarded['x-forwarded-for'], '192.0.2.9')
  assert.equal(forwarded['linxiq-assertion'], undefined)
  const moved = await get(port, '/go', { 'linxiq-assertion': assertion({}) })
  assert.equal(moved.headers.location, `https://${HOST}/there`)

  async function openSocket(userId) {
    const socket = connect(port, '127.0.0.1')
    t.after(() => socket.destroy())
    await once(socket, 'connect')
    socket.write(`GET /ws HTTP/1.1\r\nHost: d-x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nLinxiq-Assertion: ${assertion({ u: userId })}\r\n\r\n`)
    assert.match(String((await once(socket, 'data'))[0]), /^HTTP\/1\.1 101/)
    return socket
  }
  const socket = await openSocket('user-1')
  const removed = await openSocket('user-2')
  userIds = ['user-1']
  const removedClosed = once(removed, 'close')
  gateway.keepUsers('svc-1', userIds)
  await removedClosed
  assert.equal((await get(port, '/hello', { 'linxiq-assertion': assertion({ u: 'user-2' }) })).status, 403)
  socket.write('ping')
  assert.equal(String((await once(socket, 'data'))[0]), 'ping')

  // A global service version still ends all older sessions.
  const socketClosed = once(socket, 'close')
  version = 2
  gateway.revoke('svc-1', 2)
  await socketClosed
  // The old assertion no longer opens anything; paused refuses every one.
  assert.equal((await get(port, '/hello', { 'linxiq-assertion': assertion({ v: 1 }) })).status, 403)
  active = false
  assert.equal((await get(port, '/hello', { 'linxiq-assertion': assertion({ v: 2 }) })).status, 403)
})

test('网关：边生成边发的回应，连上就先送出状态和头，之后来一条送一条', { timeout: 10_000 }, async t => {
  let stream
  const app = createServer((req, res) => {
    if (req.url === '/empty') { res.writeHead(204); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); stream = res
  })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  const gateway = createGateway({ edgeKey: () => RAW, ports: [0],
    route: id => ({ id, target: new URL(`http://127.0.0.1:${app.address().port}`), host: HOST, version: 1, active: true }) })
  const port = await gateway.listen()
  t.after(() => { gateway.close(); app.closeAllConnections(); app.close() })

  const req = request({ host: '127.0.0.1', port, path: '/events', headers: { 'linxiq-assertion': assertion({}) } })
  req.on('error', () => {}); req.end()
  t.after(() => req.destroy())
  // The app has said nothing yet: the visitor already knows it is connected.
  const [res] = await once(req, 'response')
  assert.equal(res.statusCode, 200); assert.equal(res.headers['content-type'], 'text/event-stream')
  for (const piece of ['data: 1\n\n', 'data: 2\n\n']) {
    const got = once(res, 'data')
    stream.write(piece)
    assert.equal(String((await got)[0]), piece)
  }
  const empty = await get(port, '/empty', { 'linxiq-assertion': assertion({}) })
  assert.equal(empty.status, 204); assert.equal(empty.body, '')
})

test('发布：先建国内流式发布通道再登记，支持可选 slug 与 directPaths 回显，移除后清掉本机记录', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-'))
  const calls = []
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    calls.push([method, pathname, body])
    assert.equal(init.headers.authorization, 'Bearer device-token')
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') return Response.json(publisherPayload())
    if (method === 'POST' && pathname === '/api/v1/services/workbench-ticket') return Response.json(publisherPayload('r'.repeat(43)))
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) {
      const slug = body.slug ?? pathname.split('/').pop()
      const host = `${slug}.app.linxiq.cn:20444`
      return Response.json({ key: pathname.split('/').pop(), id: 'svc-1', name: body.name, slug, host, url: `https://${host}/`, version: 1, paused: false, disabled: false, ...(body.directPaths ? { directPaths: body.directPaths } : {}) })
    }
    if (method === 'DELETE') return Response.json({ status: 'removed' })
    if (pathname === '/api/v1/services/device') { await new Promise(resolve => setTimeout(resolve, 50)); return Response.json({ version: 1, items: [] }) }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const services = createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch, WebSocketImpl: StubPublisherSocket })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })

  const published = await services.publish({ name: 'OpenGame', url: 'http://127.0.0.1:3000', slug: 'xiaoshuo', directPaths: ['/assets/'] })
  assert.equal(published.url, 'https://xiaoshuo.app.linxiq.cn:20444/')
  assert.equal(published.slug, 'xiaoshuo')
  assert.deepEqual(published.directPaths, ['/assets/'])
  assert.equal(calls.find(([method, path]) => method === 'PUT' && path.endsWith('/opengame'))[2].entry, undefined)
  assert.equal(calls.find(([method, path]) => method === 'PUT' && path.endsWith('/opengame'))[2].slug, 'xiaoshuo')
  assert.equal(published.key, 'opengame')
  assert.deepEqual(calls.filter(([method]) => method === 'PUT').map(call => call.slice(0, 2)), [['PUT', '/api/v1/services/publisher'], ['PUT', '/api/v1/services/items/opengame']])
  assert.ok(calls[0][2].gatewayPort > 0)
  await new Promise(resolve => setTimeout(resolve, 20))
  const listed = services.list()
  assert.equal(listed.items[0].target, 'http://127.0.0.1:3000')
  assert.equal(listed.items[0].slug, 'xiaoshuo')
  assert.deepEqual(listed.items[0].directPaths, ['/assets/'])
  assert.equal(listed.reach, 'workbench')
  assert.equal(listed.channel.connected, true)
  // Publisher ticket stays in memory only — never written into the local list JSON or any .tunnel file.
  const dir = join(home, 'services'), [list] = (await import('node:fs')).readdirSync(dir).filter(name => name.endsWith('.json'))
  assert.ok(!readFileSync(join(dir, list), 'utf8').includes(TICKET))
  assert.equal(existsSync(join(dir, list.replace('.json', '.tunnel'))), false)
  // A publish just made is not taken back by a poll answer from before it.
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(services.list().items.length, 1)

  assert.deepEqual(await services.remove('OpenGame'), { removed: 'OpenGame' })
  assert.equal(services.list().items.length, 0)
  assert.ok(calls.some(([method, path]) => method === 'DELETE' && path === '/api/v1/services/items/opengame'))
  assert.ok(existsSync(join(dir, list)))
})

test('托盘「服务」页：发布、移除、打开工作台；没有工作台时提示不可用', async () => {
  const { createServicesPage } = await import('../products/linxiq-computer/services-window.js')
  const items = [], opened = [], states = []
  let workbench = 'https://dev.example/app/services'
  const page = createServicesPage({
    list: () => ({ items: items.map(item => ({ ...item, status: 'online' })) }),
    publish: async ({ name, url }) => { if (!url.includes('127.0.0.1')) throw new Error('只能发布这台电脑或局域网里的地址'); const item = { key: name.toLowerCase(), name, target: url, url: `https://${name.toLowerCase()}-x-dev.linxiq.test/` }; items.push(item); return item },
    remove: async key => { const at = items.findIndex(item => item.key === key); const [item] = items.splice(at, 1); return { removed: item.name } },
    workbench: () => workbench, open: url => opened.push(url),
  })
  const view = page.open(message => states.push(message))
  assert.equal(states.at(-1).available, true)
  assert.equal(states.at(-1).workbench, 'https://dev.example/app/services')
  await view.handle({ type: 'publish', name: 'OpenGame', url: 'http://127.0.0.1:3000' })
  assert.equal(states.at(-1).items.length, 1)
  assert.match(states.at(-1).notice, /已发布「OpenGame」/)
  await view.handle({ type: 'publish', name: 'Bad', url: 'http://example.com' })
  assert.match(states.at(-1).error, /只能发布/)
  view.handle({ type: 'open', url: 'https://opengame-x-dev.linxiq.test/' })
  view.handle({ type: 'open', url: 'file:///etc/passwd' })
  assert.deepEqual(opened, ['https://opengame-x-dev.linxiq.test/'])
  await view.handle({ type: 'remove', key: 'opengame' })
  assert.equal(states.at(-1).items.length, 0)
  assert.match(states.at(-1).notice, /已移除「OpenGame」/)
  workbench = undefined
  view.refresh()
  assert.equal(states.at(-1).available, false)
})

test('托盘「服务」页的「打开」：服务走一次性免登录链接，要不到就打开原地址；工作台照常打开', async () => {
  const { createServicesPage } = await import('../products/linxiq-computer/services-window.js')
  const opened = [], asked = []
  let answer = 'https://dev.example/app/service-open#' + 't'.repeat(43)
  const page = createServicesPage({
    list: () => ({ items: [] }), publish: async () => ({}), remove: async () => ({}),
    workbench: () => 'https://dev.example/app/services', open: url => opened.push(url),
    openLink: async url => { asked.push(url); if (answer instanceof Error) throw answer; return answer },
  })
  const view = page.open(() => {})
  await view.handle({ type: 'open', url: 'https://opengame-x-dev.linxiq.test/' })
  assert.deepEqual(asked, ['https://opengame-x-dev.linxiq.test/'])
  assert.equal(opened.at(-1), answer)
  answer = new Error('SERVICE_PAUSED')
  await view.handle({ type: 'open', url: 'https://opengame-x-dev.linxiq.test/' })
  assert.equal(opened.at(-1), 'https://opengame-x-dev.linxiq.test/')
  answer = undefined
  await view.handle({ type: 'open', url: 'https://opengame-x-dev.linxiq.test/' })
  assert.equal(opened.at(-1), 'https://opengame-x-dev.linxiq.test/')
  await view.handle({ type: 'open', url: 'https://dev.example/app/services' })
  assert.equal(opened.at(-1), 'https://dev.example/app/services')
  assert.equal(asked.length, 3, 'the workbench page needs no link')
})

test('托盘「服务」页的卡片写明最近是谁在调用（Remote 的服务列表给 calls），没人调用就不写', async () => {
  const { createServicesPage } = await import('../products/linxiq-computer/services-window.js')
  const now = Date.parse('2026-12-11T10:00:00Z'), states = []
  const owned = [
    { id: 's1', name: 'OpenGame', calls: { total: 128, recent: [
      { actor: { kind: 'person' }, at: now - 3 * 60_000, count: 100 },
      { actor: { kind: 'agent', id: 'd1', name: 'Claude Code' }, at: now - 2 * 3_600_000, count: 20 },
      { actor: { kind: 'connector', id: 'g1', name: 'claude.ai' }, at: now - 2 * 86_400_000, count: 8 }] } },
    { id: 's2', name: '没人用' },
  ]
  const page = createServicesPage({ list: () => ({ items: [] }), publish: async () => ({}), remove: async () => ({}),
    workbench: () => 'https://dev.example/app/services', open: () => {}, now: () => now,
    sharing: { list: async () => ({ owned, shared: [], organizations: [] }) }, canShare: () => true })
  const view = page.open(message => states.push(message))
  await view.refresh(true)
  const [first, second] = states.at(-1).accountServices.owned
  assert.deepEqual(first.recentCalls, { summary: '最近调用 · 7 天内 128 次请求',
    callers: ['你（浏览器）· 3 分钟前', 'Agent「Claude Code」· 2 小时前', '连接器「claude.ai」· 2 天前'] })
  assert.equal(second.recentCalls, undefined)
  assert.equal(owned[0].recentCalls, undefined, 'the list itself is left as it came')
  const { callsView, agoText } = await import('../products/linxiq-computer/activity-text.js')
  assert.equal(agoText(now - 30_000, now), '刚刚')
  assert.deepEqual(callsView({ total: 3, recent: [{ actor: { kind: 'member', name: 'bob@example.test' }, at: now }] }, now).callers, ['bob@example.test（账号外）· 刚刚'])
  assert.equal(callsView({ total: 0, recent: [] }, now), undefined)
})

test('服务模块的一次性打开链接：只认 /app/service-open#<43位令牌>，含 :20444 端口的国内地址原样传给 Remote，拒绝旧 /app/service-route', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-open-'))
  let reply = { url: 'https://dev.example/app/service-open#' + 't'.repeat(43) }
  const calls = []
  const services = createServices({ home: dir, server: () => 'https://192.0.2.9:20443', account: () => 'me@example.test', token: async () => 'access',
    fetch: async (url, init) => { calls.push([init.method, new URL(url).pathname, JSON.parse(init.body)]); return new Response(JSON.stringify(reply), { status: 200 }) } })
  assert.equal(await services.openLink(`https://${HOST}/`), reply.url)
  assert.deepEqual(calls[0], ['POST', '/api/v1/workbench/open', { host: HOST }])
  // A service's own page goes along, to land on.
  assert.equal(await services.openLink(`https://${HOST}/app?tab=2#top`), reply.url)
  assert.deepEqual(calls[1], ['POST', '/api/v1/workbench/open', { host: HOST, page: '/app?tab=2#top' }])
  // Legacy /app/service-route racing page is no longer accepted.
  const legacyRoute = new URL('https://dev.example/app/service-route')
  legacyRoute.searchParams.set('host', HOST)
  legacyRoute.searchParams.set('page', '/app?tab=2#top')
  for (const url of [legacyRoute.href, 'https://dev.example/phish#' + 't'.repeat(43), 'https://dev.example/app/service-open#short', 'http://dev.example/app/service-open#' + 't'.repeat(43), 'javascript:alert(1)', 42]) {
    reply = { url }
    assert.equal(await services.openLink(`https://${HOST}/`), undefined, String(url))
  }
  await rm(dir, { recursive: true, force: true })
})

test('Agent 的服务工具：发布本机应用并记下是哪个 Agent，支持可选 slug、directPaths 只读回显，暂停、恢复、移除；每台电脑最多 10 个，局域网地址不行', async t => {
  const { createServicesTool, agentName } = await import('../products/linxiq-computer/services-tool.js')
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-tool-'))
  const calls = []
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    calls.push([method, pathname, body])
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') return Response.json(publisherPayload())
    if (method === 'POST' && pathname === '/api/v1/services/workbench-ticket') return Response.json(publisherPayload('r'.repeat(43)))
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) {
      const key = pathname.split('/').pop(), slug = body.slug ?? key
      const host = `${slug}.app.linxiq.cn:20444`
      return Response.json({ key, id: `svc-${key}`, name: body.name, slug, host, url: `https://${host}/`, version: 1, paused: false, disabled: false, ...(body.directPaths ? { directPaths: body.directPaths } : {}) })
    }
    if (method === 'PATCH') return Response.json({ key: pathname.split('/').pop(), id: 'svc-1', paused: body.paused, disabled: false, version: 2 })
    if (method === 'DELETE') return Response.json({ status: 'removed' })
    if (method === 'GET' && pathname === '/api/v1/workbench/services') return Response.json({ items: [{ url: 'https://web.app.linxiq.cn:20444/' }], shared: [{ url: 'https://friend.app.linxiq.cn:20444/' }] })
    if (method === 'POST' && pathname === '/api/v1/workbench/open') return Response.json({ url: 'https://dev.example/app/service-open#' + 't'.repeat(43) })
    if (pathname === '/api/v1/services/device') { await new Promise(resolve => setTimeout(resolve, 50)); return Response.json({ version: 1, items: [] }) }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const services = createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch, WebSocketImpl: StubPublisherSocket })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })
  const tool = createServicesTool({ services: () => services })
  const run = (args, caller = { name: 'MacBook-claude-code', assistant: 'Claude Code' }) => tool({ args, options: { caller } }).then(result => JSON.parse(result.text))

  assert.equal(agentName({ name: 'MacBook-codex' }), 'MacBook-codex')
  const published = await run({ action: 'publish', name: 'web', url: 'http://127.0.0.1:3000', slug: 'myweb' })
  assert.deepEqual(published.by, { kind: 'agent', name: 'Claude Code' })
  assert.equal(published.url, 'https://myweb.app.linxiq.cn:20444/')
  assert.deepEqual(calls.find(([method, path]) => method === 'PUT' && path === '/api/v1/services/items/web')[2], { name: 'web', target: 'http://127.0.0.1:3000', slug: 'myweb', by: { kind: 'agent', name: 'Claude Code' } })
  // Owner configures directPaths on the host; link_services list read-only echoes canonical url, status & directPaths.
  await services.publish({ name: 'web', url: 'http://127.0.0.1:3000', slug: 'myweb', directPaths: ['/media/'] })
  await assert.rejects(run({ action: 'publish', name: 'router', url: 'http://192.168.1.1' }), /本机|127\.0\.0\.1|localhost/)
  const listed = await run({ action: 'list' })
  assert.equal(listed.items[0].by.name, 'Claude Code')
  assert.equal(listed.items[0].url, 'https://myweb.app.linxiq.cn:20444/')
  assert.deepEqual(listed.items[0].directPaths, ['/media/'])
  assert.equal((await run({ action: 'pause', name: 'web' })).key, 'web')
  assert.equal((await run({ action: 'resume', key: 'web' })).key, 'web')
  await assert.rejects(run({ action: 'pause' }), /key 或 name/)
  await assert.rejects(run({ action: 'share', name: 'web' }), /action/)
  for (let i = 1; i < 10; i++) await run({ action: 'publish', name: `app${i}`, url: `http://127.0.0.1:${3000 + i}` })
  await assert.rejects(run({ action: 'publish', name: 'app10', url: 'http://127.0.0.1:3010' }), error => error.code === 'SERVICE_DEVICE_LIMIT_REACHED')
  assert.deepEqual(await run({ action: 'remove', name: 'web' }), { removed: 'web' })
  assert.deepEqual(calls.find(([method, path]) => method === 'DELETE' && path === '/api/v1/services/items/web')[2], { by: { kind: 'agent', name: 'Claude Code' } }, 'the Agent says it removed it')
  await assert.rejects(createServicesTool({ services: () => undefined })({ args: { action: 'list' } }), /没有登录/)

  // The Agents' browser: the account's services (its own, shared with it) through a one-use link; other sites as they are.
  assert.match(await services.agentOpenLink('https://friend.app.linxiq.cn:20444/page'), /\/app\/service-open#t{43}$/)
  assert.equal(await services.agentOpenLink('https://example.com/'), undefined)
  assert.equal(await services.agentOpenLink('http://web.app.linxiq.cn:20444/'), undefined)
  assert.equal(calls.filter(([method, path]) => method === 'GET' && path === '/api/v1/workbench/services').length, 1, 'the hostnames are kept a minute')
})

test('stdio 的 MCP 服务：发布前试运行，服务器只记 stdio://localhost/<哈希>（不含命令）；经网关走通 MCP；Agent 发布命令要这台电脑开了远程命令', async t => {
  const { createServicesTool } = await import('../products/linxiq-computer/services-tool.js')
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-stdio-'))
  const fake = join(home, 'fake-mcp.mjs')
  await writeFile(fake, `import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line)
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-fs', version: '1' } } }) + '\\n')
  else if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { echoed: m.method } }) + '\\n') })
`)
  const command = `"${process.execPath}" "${fake}" --token=secret-123`
  const calls = []
  let record
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    calls.push([method, pathname, body])
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') return Response.json(publisherPayload())
    if (method === 'POST' && pathname === '/api/v1/services/workbench-ticket') return Response.json(publisherPayload('r'.repeat(43)))
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) { record = { key: pathname.split('/').pop(), id: 'svc-1', name: body.name, host: HOST, url: `https://${HOST}/`, version: 1, paused: false, disabled: false, target: body.target }; return Response.json(record) }
    if (method === 'DELETE') { record = undefined; return Response.json({ status: 'removed' }) }
    if (pathname === '/api/v1/services/device') { await new Promise(resolve => setTimeout(resolve, 50)); return Response.json({ version: 1, items: record ? [record] : [] }) }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const services = createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch, WebSocketImpl: StubPublisherSocket })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })

  // A command that does not come up: nothing reaches the Server.
  await assert.rejects(services.publish({ name: 'broken', command: 'linxiq-no-such-command-xyz' }), error => error.code === 'SERVICE_COMMAND_FAILED')
  assert.equal(calls.length, 0)
  await assert.rejects(services.publish({ name: 'both', command: 'x', url: 'http://127.0.0.1:3000' }), /只能给一个/)

  // The Agent's tool: no command without remote commands on here.
  let commandsOn = false
  const tool = createServicesTool({ services: () => services, commands: () => commandsOn })
  const run = args => tool({ args, options: { caller: { name: 'MacBook-claude', assistant: 'Claude Code' } } }).then(result => JSON.parse(result.text))
  await assert.rejects(run({ action: 'publish', name: 'fs', command }), /远程命令/)
  commandsOn = true
  const published = await run({ action: 'publish', name: 'fs', command })
  assert.equal(published.mcp, 'stdio')
  assert.equal(published.command, command)
  const sent = calls.find(([method, path]) => method === 'PUT' && path === '/api/v1/services/items/fs')[2]
  assert.match(sent.target, /^stdio:\/\/localhost\/[0-9a-f]{16}$/)
  assert.ok(!JSON.stringify(calls).includes('secret-123'), 'the command (and what it holds) stays on this computer')

  // Through the gateway with the edge assertion: MCP's initialize, then a request in the session.
  const port = calls.find(([, path]) => path === '/api/v1/services/publisher')[2].gatewayPort
  const fetch_ = globalThis.fetch
  const call = (body, headers = {}) => fetch_(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'linxiq-assertion': assertion({ v: 1 }), 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body) })
  const opened = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
  assert.equal(opened.status, 200)
  const session = opened.headers.get('mcp-session-id')
  assert.equal((await opened.json()).result.serverInfo.name, 'fake-fs')
  const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': session })
  assert.deepEqual((await listed.json()).result, { echoed: 'tools/list' })
  assert.equal(services.list().items[0].sessions, 1)
  assert.equal((await call({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'linxiq-assertion': 'forged.x' })).status, 403)

  // The same command again: no new trial, the same target (its grants stay).
  const again = await services.publish({ name: 'fs', command })
  assert.equal(calls.filter(([method, path]) => method === 'PUT' && path === '/api/v1/services/items/fs').at(-1)[2].target, sent.target)
  assert.equal(again.sessions, 1, 'sessions go on')
  assert.deepEqual(await services.remove('fs'), { removed: 'fs' })
  // The last service gone: the gateway closes, and the command's sessions end with it.
  await assert.rejects(call({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'mcp-session-id': session }))
  assert.equal(services.list().items.length, 0)
})

test('服务自己的 Authorization：存在这台电脑上，列表只说“有”；网关替每个访客补上（云端连接器的 Authorization 被灵栖的令牌占了）；给空值就去掉', async t => {
  const seen = []
  // Only what came through the gateway (the heartbeat checks the app directly).
  const app = createServer((req, res) => { if (req.headers['x-forwarded-host']) seen.push(req.headers.authorization); res.end('ok') })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-auth-'))
  let record
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') return Response.json(publisherPayload())
    if (method === 'POST' && pathname === '/api/v1/services/workbench-ticket') return Response.json(publisherPayload('r'.repeat(43)))
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) { record = { key: pathname.split('/').pop(), id: 'svc-1', name: body.name, host: HOST, url: `https://${HOST}/`, version: 1, paused: false, disabled: false, target: body.target }; return Response.json(record) }
    if (pathname === '/api/v1/services/device') { await new Promise(resolve => setTimeout(resolve, 50)); return Response.json({ version: 1, items: record ? [record] : [] }) }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    if (method === 'DELETE') { record = undefined; return Response.json({ status: 'removed' }) }
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const calls = []
  const services = createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch: async (url, init) => { calls.push(init?.body ?? ''); return fetch(url, init) }, WebSocketImpl: StubPublisherSocket })
  t.after(async () => { services.close(); app.close(); await rm(home, { recursive: true, force: true }) })
  const published = await services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, authorization: 'Bearer sk-app-own' })
  assert.equal(published.authorization, true)
  assert.ok(!JSON.stringify(services.list()).includes('sk-app-own'))
  assert.ok(!calls.join('').includes('sk-app-own'), 'never sent to the Server')
  await assert.rejects(services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, authorization: 'a\nb' }), /一行/)
  const dir = join(home, 'services'), [list] = (await import('node:fs')).readdirSync(dir).filter(name => name.endsWith('.json'))
  assert.ok(readFileSync(join(dir, list), 'utf8').includes('sk-app-own'), 'kept in this computer\'s own list (owner-only)')

  const port = JSON.parse(calls.find(body => body.includes('gatewayPort'))).gatewayPort
  const visit = headers => get(port, '/v1/items', { 'linxiq-assertion': assertion({ v: 1 }), ...headers })
  seen.length = 0 // the heartbeat's own check of the app, not a visitor
  assert.equal((await visit({})).body, 'ok')
  assert.equal((await visit({ authorization: 'Bearer something-else' })).status, 200)
  assert.deepEqual(seen, ['Bearer sk-app-own', 'Bearer sk-app-own'])
  // Updating without it keeps it; '' takes it away.
  await services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}` })
  assert.equal(services.list().items[0].authorization, true)
  await services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, authorization: '' })
  assert.equal(services.list().items[0].authorization, undefined)
  await visit({})
  assert.equal(seen.at(-1), undefined)
})

test('服务掉线和恢复各说一次：连着两次没回答才算；没说成就接着说；重启灵栖不重说，也不漏说', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-service-turn-')), turns = []
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), item = { key: 'web', id: 'svc-web', name: 'web', host: 'web.app.linxiq.cn:20444', url: 'https://web.app.linxiq.cn:20444/', version: 1 }
    if (pathname.endsWith('/publisher')) return Response.json(publisherPayload())
    if (pathname.endsWith('/workbench-ticket')) return Response.json(publisherPayload('r'.repeat(43)))
    if (pathname.endsWith('/items/web')) return Response.json(item)
    if (pathname.endsWith('/device')) { await new Promise(resolve => setTimeout(resolve, 50)); return Response.json({ version: 1, items: [item] }) }
    return Response.json({ status: 'ok' })
  }
  let app, fails = 1, away = false, cut = false
  const up = async port => { app = createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1'); await once(app, 'listening'); return app.address().port }, down = () => new Promise(resolve => { app.close(resolve); app.closeAllConnections() })
  const begin = () => createServices({ home, server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => 'device-token', fetch, WebSocketImpl: StubPublisherSocket, timing: { beat: 40 },
    onTurn: async (turn, note) => { turns.push(turn); if (cut) { note.asking(['one', 'two']); note.heard('one'); return new Promise(() => {}) } if (fails-- > 0) throw new Error('not now'); return { told: ['one'], ...(away ? { missed: new Error('two is away') } : {}) } } })
  const until = async (what, find) => { for (let i = 0; i < 300; i++) { if (find()) return; await new Promise(resolve => setTimeout(resolve, 20)) } assert.fail(what) }
  let services = begin()
  t.after(async () => { services.close(); app?.close(); await rm(home, { recursive: true, force: true }) })
  const port = await up(0); await services.publish({ name: 'web', url: `http://127.0.0.1:${port}` }); assert.deepEqual(services.published(), [{ id: 'svc-web', name: 'web' }])
  await new Promise(resolve => setTimeout(resolve, 150)); assert.deepEqual(turns, [], 'all the time there')
  await down(); await until('掉线说了', () => turns.length === 2)
  assert.deepEqual(turns.map(({ id, name, state, since }) => [id, name, state, since]), Array(2).fill(['svc-web', 'web', 'down', turns[0].since]), 'the same turn, once more'); assert.match(turns[0].error, /连接被拒绝/)
  await new Promise(resolve => setTimeout(resolve, 200)); assert.equal(turns.length, 2)
  services.close(); services = begin(); services.start(); await new Promise(resolve => setTimeout(resolve, 300)); assert.equal(turns.length, 2, 'told before the restart')
  await up(port); await until('恢复说了', () => turns.length === 3); assert.deepEqual([turns[2].state, turns[2].since], ['up', turns[0].since])
  await new Promise(resolve => setTimeout(resolve, 200)); assert.equal(turns.length, 3); assert.deepEqual(turns.map(turn => turn.told), [[], [], ['one']])
  // One target that cannot be reached all the while: the other hears that it is down, and that it is back, also after a restart.
  away = true; await down(); await until('掉线说了一半', () => turns.length >= 6); const { since } = turns[4]; assert.ok(since > turns[0].since)
  services.close(); services = begin(); services.start(); await until('重启后还是同一次', () => turns.at(-1).since === since && turns.length >= 8); assert.deepEqual(turns.at(-1).told.slice(0, 1), ['one'])
  const before = turns.length; await up(port); await until('恢复说了', () => turns.at(-1).state === 'up'); assert.ok(turns.length > before); assert.deepEqual([turns.at(-1).since, turns.at(-1).told[0]], [since, 'one'])
  // Its computer loses power while it is being told: one has heard it, of the other nobody knows.
  away = false; const last = turns.length; await until('都听到恢复了', () => turns.length > last || !services.list); await new Promise(resolve => setTimeout(resolve, 100))
  cut = true; await down(); await until('正在说', () => turns.at(-1).state === 'down'); services.close(); cut = false; await up(port); services = begin(); services.start()
  await until('恢复了', () => turns.at(-1).state === 'up'); assert.deepEqual([turns.at(-1).told, turns.at(-1).asked], [['one'], ['two']])
})

test('国内通道重连通过 POST /api/v1/services/workbench-ticket 换一次性票据，且发布请求严格只含允许字段', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-workbench-ticket-'))
  const calls = []
  const sockets = []
  class ReconnectSocket extends StubPublisherSocket {
    constructor(url) {
      super(url)
      sockets.push(this)
    }
  }
  let ticketCalls = 0
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : undefined
    calls.push([method, pathname, body])
    if (method === 'PUT' && pathname === '/api/v1/services/publisher') {
      return Response.json(publisherPayload('a'.repeat(43)))
    }
    if (method === 'POST' && pathname === '/api/v1/services/workbench-ticket') {
      ticketCalls += 1
      return Response.json(publisherPayload('b'.repeat(43)))
    }
    if (method === 'PUT' && pathname.startsWith('/api/v1/services/items/')) {
      return Response.json({
        key: pathname.split('/').pop(),
        id: 'svc-strict',
        name: body.name,
        host: `${body.slug ?? 'strict'}.app.linxiq.cn:20444`,
        url: `https://${body.slug ?? 'strict'}.app.linxiq.cn:20444/`,
        version: 1,
        target: body.target,
        paused: false,
        disabled: false,
      })
    }
    if (pathname === '/api/v1/services/device') {
      await new Promise(resolve => setTimeout(resolve, 40))
      return Response.json({ version: 1, hostSuffix: '.app.linxiq.cn:20444', items: [] })
    }
    if (pathname === '/api/v1/services/heartbeat') return Response.json({ status: 'ok' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  const services = createServices({
    home,
    server: () => 'https://dev.example',
    account: () => 'owner@example.test',
    token: async () => 'device-token',
    fetch,
    WebSocketImpl: ReconnectSocket,
    timing: { reconnectMin: 20, reconnectMax: 40, helloTimeout: 500 },
  })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })
  await services.publish({ name: '严格发布', url: 'http://127.0.0.1:18080', slug: 'strict-app' })
  const pushed = calls.find(([method, path]) => method === 'PUT' && path.startsWith('/api/v1/services/items/'))
  assert.ok(pushed)
  assert.deepEqual(Object.keys(pushed[2]).sort(), ['name', 'slug', 'target'])
  // Simulate ticket rejection (4001) on first WSS connection -> reconnect must call POST /api/v1/services/workbench-ticket,
  // NOT a second PUT /api/v1/services/publisher.
  for (let i = 0; i < 40 && sockets.length < 1; i++) await new Promise(r => setTimeout(r, 15))
  assert.equal(sockets.length, 1)
  sockets[0].close(4001)
  for (let i = 0; i < 60 && sockets.length < 2; i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(sockets.length >= 2, 'expected reconnect socket after 4001')
  assert.equal(calls.filter(([m, p]) => m === 'PUT' && p === '/api/v1/services/publisher').length, 1)
  assert.ok(ticketCalls >= 1, 'expected POST /api/v1/services/workbench-ticket on reconnect')
})
