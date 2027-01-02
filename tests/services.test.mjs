import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkAssertion, createGateway, edgePublicKey } from '../products/linxiq-computer/service-gateway.js'
import { createServices, serviceAddress, serviceTarget } from '../products/linxiq-computer/services.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const RAW = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
const HOST = 'opengame.app.linxiq.com'
const DEV_TOKEN = 'lxq_dev_' + 't'.repeat(43)
const PUBLISHER_URL = 'wss://publisher.app.linxiq.com/_linxiq/publisher'

/** A 1.0 LinxiqAssertionClaims token as control plane `signAssertion` writes it (v:1, 30s TTL). */
function assertion(claims = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000)
  const body = Buffer.from(JSON.stringify({
    v: 1, sub: 'user-1', svc: 'svc-1', host: HOST, via: 'session', iat: now, exp: now + 30, ...claims,
  })).toString('base64url')
  return `${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`
}

/** Stub WebSocket that completes hello -> ready in memory and records hello tickets. */
class StubPublisherSocket {
  static OPEN = 1
  static CLOSED = 3
  static hellos = []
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
      StubPublisherSocket.hellos.push({ url: this.url, msg })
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

/**
 * A faithful in-memory 1.0 control plane for /api/v1/site and /api/v1/services with strict body validation
 * (createServiceSchema / patchServiceSchema are .strict(): extra fields would get a 400 in production).
 */
function makeApiMock({ serverOrigin = 'https://dev.example', onCall: onReq } = {}) {
  const db = new Map(), calls = []
  const seq = { n: 0 }
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input)), { pathname } = url, method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push([method, pathname, body])
    assert.ok(String(init.headers?.authorization ?? '').startsWith('Bearer lxq_dev_'))
    if (onReq) onReq(method, pathname, body, init)
    if (method === 'GET' && pathname === '/api/v1/site') {
      return Response.json({
        serviceHostSuffix: '.app.linxiq.com',
        publisherHost: 'publisher.app.linxiq.com',
        pluginLeasePublicKey: RAW,
      })
    }
    if (method === 'GET' && pathname === '/api/v1/services') {
      return Response.json({ items: [...db.values()] })
    }
    if (method === 'POST' && pathname === '/api/v1/services') {
      const allowed = ['deviceId', 'slug', 'name', 'localPort', 'entry']
      const extra = Object.keys(body).filter(k => !allowed.includes(k))
      if (extra.length) return Response.json({ error: { code: 'INVALID_REQUEST', message: `unrecognized keys: ${extra.join(',')}` } }, { status: 400 })
      for (const reqKey of ['deviceId', 'slug', 'name', 'localPort']) if (body[reqKey] === undefined) return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400 })
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(body.slug)) return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400 })
      if ([...db.values()].some(s => s.slug === body.slug)) return Response.json({ error: { code: 'SERVICE_SLUG_TAKEN' } }, { status: 409 })
      const id = `019b0000-0000-7000-8000-${String(++seq.n).padStart(12, '0')}`
      const entry = body.entry ?? '/'
      const dto = {
        id, userId: 'owner-user', deviceId: body.deviceId, slug: body.slug, host: `${body.slug}.app.linxiq.com`,
        name: body.name, localPort: body.localPort, entry, version: 1, status: 'active', hasShareToken: false,
      }
      db.set(id, dto)
      return Response.json({ service: dto }, { status: 201 })
    }
    const byId = /^\/api\/v1\/services\/([^/]+)$/.exec(pathname)
    if (byId) {
      const existing = db.get(decodeURIComponent(byId[1]))
      if (method === 'PATCH') {
        if (!existing) return Response.json({ error: { code: 'SERVICE_NOT_FOUND' } }, { status: 404 })
        const allowed = ['name', 'localPort', 'entry', 'status']
        const extra = Object.keys(body).filter(k => !allowed.includes(k))
        if (extra.length) return Response.json({ error: { code: 'INVALID_REQUEST', message: `unrecognized keys: ${extra.join(',')}` } }, { status: 400 })
        if (body.status !== undefined && !['active', 'paused'].includes(body.status)) return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400 })
        const next = { ...existing, ...body, version: existing.version + 1 }
        db.set(existing.id, next)
        return Response.json({ service: next })
      }
      if (method === 'DELETE') {
        if (!existing) return Response.json({ error: { code: 'SERVICE_NOT_FOUND' } }, { status: 404 })
        db.delete(existing.id)
        return Response.json({ ok: true })
      }
    }
    throw new Error(`unexpected ${method} ${pathname} on ${serverOrigin}`)
  }
  return { fetch, db, calls }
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

test('1.0 签名断言（{v:1,sub,svc,host,via,iat,exp}）：伪造、过期、错主机、非1协议版本、已暂停拒绝；service.version 递增不误杀', () => {
  const key = edgePublicKey(RAW)
  const route = id => id === 'svc-1' ? { id, target: new URL('http://127.0.0.1:1'), host: HOST, version: 5, active: true } : undefined
  assert.ok(checkAssertion(assertion(), key, route).service, 'v:1 assertion valid even when service.version is 5')
  assert.equal(checkAssertion(assertion({ host: HOST.toUpperCase() }), key, route).claims.u, 'user-1')
  assert.equal(checkAssertion(assertion({ v: 2 }), key, route).refused, 'bad assertion')
  assert.equal(checkAssertion(assertion({ host: 'other.linxiq.test' }), key, route).refused, 'wrong host')
  assert.equal(checkAssertion(assertion({ exp: Math.floor(Date.now() / 1000) - 60 }), key, route).refused, 'expired')
  assert.equal(checkAssertion(assertion({ iat: Math.floor(Date.now() / 1000) + 120 }), key, route).refused, 'expired')
  assert.equal(checkAssertion(assertion({ svc: 'svc-2' }), key, route).refused, 'unknown service')
  assert.equal(checkAssertion(assertion({}, generateKeyPairSync('ed25519').privateKey), key, route).refused, 'bad signature')
  assert.equal(checkAssertion('', key, route).refused, 'no assertion')
  assert.equal(checkAssertion(assertion(), key, id => ({ ...route(id), active: false })).refused, 'paused')
})

test('网关：1.0 断言只转给登记目标，改写 Host/Origin/跳转；keepUsers 与 revoke 关闭已打开的连接；暂停后拒绝新请求', async t => {
  const seen = []
  const app = createServer((req, res) => {
    seen.push(req.headers)
    if (req.url === '/go') { res.writeHead(302, { location: `http://127.0.0.1:${app.address().port}/there` }); res.end(); return }
    res.end('app:' + req.url)
  })
  app.on('upgrade', (req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'); socket.on('data', data => socket.write(data)) })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  let version = 1, active = true
  const gateway = createGateway({ edgeKey: () => RAW, ports: [0],
    route: id => id === 'svc-1' ? { id, target: new URL(`http://127.0.0.1:${app.address().port}`), host: HOST, version, active } : undefined })
  const port = await gateway.listen()
  t.after(() => { gateway.close(); app.closeAllConnections(); app.close() })

  const refused = await get(port, '/hello')
  assert.equal(refused.status, 403); assert.equal(refused.headers['linxiq-refused'], undefined)
  const gone = await get(port, '/hello', { 'linxiq-assertion': assertion({ svc: 'svc-gone' }) })
  assert.equal(gone.status, 403); assert.equal(gone.headers['linxiq-refused'], 'unknown service')
  const ok = await get(port, '/hello?x=1', { 'linxiq-assertion': assertion(), origin: `https://${HOST}`, referer: `https://${HOST}/page`, 'x-forwarded-for': '192.0.2.9' })
  assert.equal(ok.status, 200); assert.equal(ok.body, 'app:/hello?x=1')
  const forwarded = seen.at(-1)
  assert.equal(forwarded.host, `127.0.0.1:${app.address().port}`)
  assert.equal(forwarded.origin, `http://127.0.0.1:${app.address().port}`)
  assert.equal(forwarded.referer, `http://127.0.0.1:${app.address().port}/page`)
  assert.equal(forwarded['x-forwarded-for'], '192.0.2.9')
  assert.equal(forwarded['linxiq-assertion'], undefined)
  const moved = await get(port, '/go', { 'linxiq-assertion': assertion() })
  assert.equal(moved.headers.location, `https://${HOST}/there`)

  async function openSocket(userId) {
    const socket = connect(port, '127.0.0.1')
    t.after(() => socket.destroy())
    await once(socket, 'connect')
    socket.write(`GET /ws HTTP/1.1\r\nHost: ${HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nLinxiq-Assertion: ${assertion({ sub: userId })}\r\n\r\n`)
    assert.match(String((await once(socket, 'data'))[0]), /^HTTP\/1\.1 101/)
    return socket
  }
  const socket = await openSocket('user-1')
  const removed = await openSocket('user-2')
  const removedClosed = once(removed, 'close')
  gateway.keepUsers('svc-1', ['user-1'])
  await removedClosed
  socket.write('ping')
  assert.equal(String((await once(socket, 'data'))[0]), 'ping')

  const socketClosed = once(socket, 'close')
  version = 2
  gateway.revoke('svc-1', 2)
  await socketClosed
  active = false
  const paused = await get(port, '/hello', { 'linxiq-assertion': assertion() })
  assert.equal(paused.status, 403)
  assert.equal(paused.headers['linxiq-refused'], 'paused')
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

  const req = request({ host: '127.0.0.1', port, path: '/events', headers: { 'linxiq-assertion': assertion() } })
  req.on('error', () => {}); req.end()
  t.after(() => req.destroy())
  const [res] = await once(req, 'response')
  assert.equal(res.statusCode, 200); assert.equal(res.headers['content-type'], 'text/event-stream')
  for (const piece of ['data: 1\n\n', 'data: 2\n\n']) {
    const got = once(res, 'data')
    stream.write(piece)
    assert.equal(String((await got)[0]), piece)
  }
  const empty = await get(port, '/empty', { 'linxiq-assertion': assertion() })
  assert.equal(empty.status, 204); assert.equal(empty.body, '')
})

test('1.0 发布：GET /api/v1/site 拿 publisher 配置，POST /api/v1/services 严格字段，publisher hello.ticket 用 DeviceToken 且不落盘', async t => {
  StubPublisherSocket.hellos = []
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-'))
  const { fetch, db, calls } = makeApiMock()
  const services = createServices({ home, deviceId: () => 'dev-mac-1', server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => DEV_TOKEN, fetch, WebSocketImpl: StubPublisherSocket, timing: { sync: 60_000 } })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })

  const published = await services.publish({ name: 'OpenGame', url: 'http://127.0.0.1:3000', slug: 'xiaoshuo' })
  assert.equal(published.url, 'https://xiaoshuo.app.linxiq.com/')
  assert.equal(published.slug, 'xiaoshuo')
  assert.equal(published.directPaths, undefined)
  assert.equal(published.key, 'opengame')
  assert.ok(published.id)
  assert.ok(db.size === 1)
  const posts = calls.filter(([m, p]) => m === 'POST' && p === '/api/v1/services')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0][2], { deviceId: 'dev-mac-1', slug: 'xiaoshuo', name: 'OpenGame', localPort: 3000, entry: '/' })
  assert.equal(calls.filter(([m]) => m === 'PUT').length, 0)
  assert.ok(!calls.some(([, p]) => p.includes('publisher') || p.includes('workbench-ticket') || p.includes('heartbeat')))

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(services.list().reach, 'workbench')
  assert.equal(services.list().channel.connected, true)
  assert.equal(services.list().hostSuffix, '.app.linxiq.com')
  assert.equal(StubPublisherSocket.hellos[0].msg.ticket, DEV_TOKEN, 'hello.ticket is the DeviceToken Go AuthDevice expects')
  assert.equal(StubPublisherSocket.hellos[0].url, PUBLISHER_URL)

  const dir = join(home, 'services'), [list] = readdirSync(dir).filter(name => name.endsWith('.json'))
  assert.ok(!readFileSync(join(dir, list), 'utf8').includes(DEV_TOKEN), 'DeviceToken never saved on disk')

  assert.deepEqual(await services.remove('OpenGame'), { removed: 'OpenGame' })
  assert.equal(services.list().items.length, 0)
  assert.equal(db.size, 0)
  assert.ok(calls.some(([method, path]) => method === 'DELETE' && path === `/api/v1/services/${published.id}`))
  assert.ok(existsSync(join(dir, list)))
})

test('托盘「服务」页：发布、移除、打开工作台；没有工作台时提示不可用', async () => {
  const { createServicesPage } = await import('../products/linxiq-computer/services-window.js')
  const items = [], opened = [], states = []
  let workbench = 'https://dev.example/app/services'
  const page = createServicesPage({
    list: () => ({ items: items.map(item => ({ ...item, status: 'online' })) }),
    publish: async ({ name, url }) => { if (!url.includes('127.0.0.1')) throw new Error('只能发布这台电脑或局域网里的地址'); const item = { key: name.toLowerCase(), name, target: url, url: `https://${name.toLowerCase()}.app.linxiq.com/` }; items.push(item); return item },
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
  view.handle({ type: 'open', url: 'https://opengame.app.linxiq.com/' })
  view.handle({ type: 'open', url: 'file:///etc/passwd' })
  assert.deepEqual(opened, ['https://opengame.app.linxiq.com/'])
  await view.handle({ type: 'remove', key: 'opengame' })
  assert.equal(states.at(-1).items.length, 0)
  assert.match(states.at(-1).notice, /已移除「OpenGame」/)
  workbench = undefined
  view.refresh()
  assert.equal(states.at(-1).available, false)
})

test('托盘「服务」页的「打开」：服务走 openLink，要不到就打开原地址；工作台照常打开', async () => {
  const { createServicesPage } = await import('../products/linxiq-computer/services-window.js')
  const opened = [], asked = []
  let answer = 'https://opengame.app.linxiq.com/app?tab=2'
  const page = createServicesPage({
    list: () => ({ items: [] }), publish: async () => ({}), remove: async () => ({}),
    workbench: () => 'https://dev.example/app/services', open: url => opened.push(url),
    openLink: async url => { asked.push(url); if (answer instanceof Error) throw answer; return answer },
  })
  const view = page.open(() => {})
  await view.handle({ type: 'open', url: 'https://opengame.app.linxiq.com/' })
  assert.deepEqual(asked, ['https://opengame.app.linxiq.com/'])
  assert.equal(opened.at(-1), answer)
  answer = new Error('SERVICE_PAUSED')
  await view.handle({ type: 'open', url: 'https://opengame.app.linxiq.com/' })
  assert.equal(opened.at(-1), 'https://opengame.app.linxiq.com/')
  answer = undefined
  await view.handle({ type: 'open', url: 'https://opengame.app.linxiq.com/' })
  assert.equal(opened.at(-1), 'https://opengame.app.linxiq.com/')
  await view.handle({ type: 'open', url: 'https://dev.example/app/services' })
  assert.equal(opened.at(-1), 'https://dev.example/app/services')
  assert.equal(asked.length, 3, 'the workbench page needs no link')
})

test('服务模块的「打开」链接（1.0）：直接给服务的 https 地址，由 Go 边缘 303 跳 /app/service-enter 完成登录，不打旧 /workbench/open', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-open-'))
  const { fetch, calls } = makeApiMock()
  const services = createServices({ home: dir, server: () => 'https://dev.example', account: () => 'me@example.test', token: async () => DEV_TOKEN, fetch })
  t.after(async () => { services.close(); await rm(dir, { recursive: true, force: true }) })
  assert.equal(await services.openLink(`https://${HOST}/`), `https://${HOST}/`)
  assert.equal(await services.openLink(`https://${HOST}/app?tab=2#top`), `https://${HOST}/app?tab=2#top`)
  assert.equal(await services.openLink('http://insecure.example/'), undefined)
  assert.equal(await services.openLink('javascript:alert(1)'), undefined)
  assert.equal(await services.openLink(42), undefined)
  assert.equal(calls.length, 0)
})

test('Agent 的服务工具：发布本机应用、支持 localPort、暂停恢复移除严格走 1.0 REST，10 个上限，局域网地址不给 Agent 发', async t => {
  const { createServicesTool, agentName } = await import('../products/linxiq-computer/services-tool.js')
  const StubExtra = class extends StubPublisherSocket {}
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-tool-'))
  const { fetch, db, calls } = makeApiMock()
  let baseListCalls = 0, directoryChanges = 0
  const baseFetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname
    if (pathname === '/api/v1/services' && (init?.method ?? 'GET') === 'GET') {
      baseListCalls += 1
      if (extraHosts) return Response.json({ items: [...db.values(), ...extraHosts] })
    }
    return fetch(input, init)
  }
  let extraHosts = null
  const services = createServices({ home, deviceId: () => 'dev-mac-1', server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => DEV_TOKEN, fetch: baseFetch, onDirectoryChanged: () => directoryChanges++, WebSocketImpl: StubExtra, timing: { sync: 60_000 } })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })
  const tool = createServicesTool({ services: () => services })
  const run = (args, caller = { name: 'MacBook-claude-code', assistant: 'Claude Code' }) => tool({ args, options: { caller } }).then(result => JSON.parse(result.text))

  assert.equal(agentName({ name: 'MacBook-codex' }), 'MacBook-codex')
  const published = await run({ action: 'publish', name: 'web', url: 'http://127.0.0.1:3000', slug: 'myweb' })
  assert.equal(directoryChanges, 1)
  assert.deepEqual(published.by, { kind: 'agent', name: 'Claude Code' })
  assert.equal(published.url, 'https://myweb.app.linxiq.com/')
  const createCall = calls.find(([method, path]) => method === 'POST' && path === '/api/v1/services')
  assert.equal(createCall[2].by, undefined, 'by is local-only metadata, never sent to strict 1.0 schema')
  assert.equal(createCall[2].target, undefined)
  await assert.rejects(run({ action: 'publish', name: 'badstdio', command: 'npx -y foo' }), /stdio|url/)
  await assert.rejects(run({ action: 'publish', name: 'router', url: 'http://192.168.1.1' }), /本机|127\.0\.0\.1|localhost/)
  assert.equal(directoryChanges, 1, 'failed publications must not flush a working directory')
  assert.equal((await run({ action: 'pause', name: 'web' })).status, 'paused')
  assert.equal((await run({ action: 'resume', key: 'web' })).status, 'online')
  assert.equal(directoryChanges, 3)
  assert.equal(services.list().items[0].status, 'online')
  await assert.rejects(run({ action: 'pause' }), /key 或 name/)
  await assert.rejects(run({ action: 'share', name: 'web' }), /action/)
  for (let i = 1; i < 10; i++) await run({ action: 'publish', name: `app${i}`, url: `http://127.0.0.1:${3000 + i}` })
  await assert.rejects(run({ action: 'publish', name: 'app10', url: 'http://127.0.0.1:3010' }), error => error.code === 'SERVICE_DEVICE_LIMIT_REACHED')
  const webId = [...db.values()].find(s => s.slug === 'myweb').id
  assert.deepEqual(await run({ action: 'remove', name: 'web' }), { removed: 'web' })
  assert.equal(directoryChanges, 13, 'only committed publish / pause / resume / remove invalidate')
  assert.ok(calls.some(([m, p]) => m === 'DELETE' && p === `/api/v1/services/${webId}`))
  await assert.rejects(createServicesTool({ services: () => undefined })({ args: { action: 'list' } }), /没有登录/)

  // agentOpenLink checks GET /api/v1/services (cached 60 s) and returns the canonical https URL.
  extraHosts = [{ id: 'f1', name: '朋友看板', host: 'friend.app.linxiq.com', slug: 'friend', localPort: 3000, entry: '/', status: 'active', deviceId: 'other-dev' }]
  await new Promise(r => setTimeout(r, 20)) // let any in-flight sync settle
  const beforeLists = baseListCalls
  assert.equal(await services.agentOpenLink('https://friend.app.linxiq.com/page'), 'https://friend.app.linxiq.com/page')
  assert.equal(await services.agentOpenLink('https://example.com/'), undefined)
  assert.equal(await services.agentOpenLink('http://friend.app.linxiq.com/'), undefined)
  assert.equal(baseListCalls, beforeLists + 1, 'normal links do not force a directory read')
  extraHosts = [{ ...extraHosts[0], host: 'second.app.linxiq.com' }]
  assert.equal(await services.agentOpenLink('https://second.app.linxiq.com/'), 'https://second.app.linxiq.com/')
  assert.equal(baseListCalls, beforeLists + 2, 'newly published service domain refreshed before TTL')
  assert.equal(await services.agentOpenLink('https://second.app.linxiq.com/'), 'https://second.app.linxiq.com/')
  assert.equal(baseListCalls, beforeLists + 2)
})

test('服务自己的 Authorization：存在这台电脑上，列表只说“有”；本地网关替每个访客补上；不发到服务器；给空值就去掉', async t => {
  const seen = []
  const app = createServer((req, res) => { if (req.headers['x-forwarded-host']) seen.push(req.headers.authorization); res.end('ok') })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  const home = await mkdtemp(join(tmpdir(), 'linxiq-services-auth-'))
  const { fetch, calls } = makeApiMock()
  const services = createServices({ home, deviceId: () => 'dev-mac-1', server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => DEV_TOKEN, fetch, WebSocketImpl: StubPublisherSocket, timing: { sync: 60_000 } })
  t.after(async () => { services.close(); app.closeAllConnections(); app.close(); await rm(home, { recursive: true, force: true }) })
  const published = await services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, slug: 'myapi', authorization: 'Bearer sk-app-own' })
  assert.equal(published.authorization, true)
  assert.ok(!JSON.stringify(services.list()).includes('sk-app-own'))
  assert.ok(!calls.map(c => JSON.stringify(c[2] ?? '')).join('').includes('sk-app-own'), 'never sent to the Server')
  await assert.rejects(services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, authorization: 'a\nb' }), /一行/)
  const dir = join(home, 'services'), [list] = readdirSync(dir).filter(name => name.endsWith('.json'))
  assert.ok(readFileSync(join(dir, list), 'utf8').includes('sk-app-own'), 'kept in this computer\'s own list (owner-only)')

  const port = services.list().gatewayPort
  assert.ok(port > 0)
  const visit = headers => get(port, '/v1/items', { 'linxiq-assertion': assertion({ svc: published.id, host: `${'myapi'}.app.linxiq.com` }), ...headers })
  seen.length = 0
  assert.equal((await visit({})).body, 'ok')
  assert.equal((await visit({ authorization: 'Bearer something-else' })).status, 200)
  assert.deepEqual(seen, ['Bearer sk-app-own', 'Bearer sk-app-own'])
  await services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, slug: 'myapi' })
  assert.equal(services.list().items[0].authorization, true)
  await services.publish({ name: 'api', url: `http://127.0.0.1:${app.address().port}`, slug: 'myapi', authorization: '' })
  assert.equal(services.list().items[0].authorization, undefined)
  await visit({})
  assert.equal(seen.at(-1), undefined)
})

test('服务掉线和恢复各说一次：连着两次没回答才算；没说成就接着说；重启灵栖不重说，也不漏说', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-service-turn-')), turns = []
  let stored = null
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url)), method = init.method ?? 'GET'
    if (method === 'GET' && pathname === '/api/v1/site') return Response.json({ serviceHostSuffix: '.app.linxiq.com', publisherHost: 'publisher.app.linxiq.com', pluginLeasePublicKey: RAW })
    if (method === 'POST' && pathname === '/api/v1/services') {
      const body = JSON.parse(init.body)
      stored = { id: 'svc-web', userId: 'u1', deviceId: body.deviceId, slug: body.slug, host: `${body.slug}.app.linxiq.com`, name: body.name, localPort: body.localPort, entry: '/', version: 1, status: 'active' }
      return Response.json({ service: stored }, { status: 201 })
    }
    if (method === 'GET' && pathname === '/api/v1/services') return Response.json({ items: stored ? [stored] : [] })
    const m = /^\/api\/v1\/services\/svc-web$/.exec(pathname)
    if (m && method === 'PATCH') { stored = { ...stored, ...JSON.parse(init.body), version: stored.version + 1 }; return Response.json({ service: stored }) }
    if (m && method === 'DELETE') { stored = null; return Response.json({ ok: true }) }
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  let app, fails = 1, away = false, cut = false
  const up = async port => { app = createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1'); await once(app, 'listening'); return app.address().port }, down = () => new Promise(resolve => { app.close(resolve); app.closeAllConnections() })
  const begin = () => createServices({ home, deviceId: () => 'dev-mac-1', server: () => 'https://dev.example', account: () => 'owner@example.test', token: async () => DEV_TOKEN, fetch, WebSocketImpl: StubPublisherSocket, timing: { beat: 40, sync: 60_000 },
    onTurn: async (turn, note) => { turns.push(turn); if (cut) { note.asking(['one', 'two']); note.heard('one'); return new Promise(() => {}) } if (fails-- > 0) throw new Error('not now'); return { told: ['one'], ...(away ? { missed: new Error('two is away') } : {}) } } })
  const until = async (what, find) => { for (let i = 0; i < 300; i++) { if (find()) return; await new Promise(resolve => setTimeout(resolve, 20)) } assert.fail(what) }
  let services = begin()
  t.after(async () => { services.close(); app?.closeAllConnections?.(); app?.close(); await rm(home, { recursive: true, force: true }) })
  const port = await up(0); await services.publish({ name: 'web', url: `http://127.0.0.1:${port}` }); assert.deepEqual(services.published(), [{ id: 'svc-web', name: 'web' }])
  await new Promise(resolve => setTimeout(resolve, 150)); assert.deepEqual(turns, [], 'all the time there')
  await down(); await until('掉线说了', () => turns.length === 2)
  assert.deepEqual(turns.map(({ id, name, state, since }) => [id, name, state, since]), Array(2).fill(['svc-web', 'web', 'down', turns[0].since]), 'the same turn, once more'); assert.match(turns[0].error, /连接被拒绝/)
  await new Promise(resolve => setTimeout(resolve, 200)); assert.equal(turns.length, 2)
  services.close(); services = begin(); services.start(); await new Promise(resolve => setTimeout(resolve, 300)); assert.equal(turns.length, 2, 'told before the restart')
  await up(port); await until('恢复说了', () => turns.length === 3); assert.deepEqual([turns[2].state, turns[2].since], ['up', turns[0].since])
  await new Promise(resolve => setTimeout(resolve, 200)); assert.equal(turns.length, 3); assert.deepEqual(turns.map(turn => turn.told), [[], [], ['one']])
  away = true; await down(); await until('掉线说了一半', () => turns.length >= 6); const { since } = turns[4]; assert.ok(since > turns[0].since)
  services.close(); services = begin(); services.start(); await until('重启后还是同一次', () => turns.at(-1).since === since && turns.length >= 8); assert.deepEqual(turns.at(-1).told.slice(0, 1), ['one'])
  const before = turns.length; await up(port); await until('恢复说了', () => turns.at(-1).state === 'up'); assert.ok(turns.length > before); assert.deepEqual([turns.at(-1).since, turns.at(-1).told[0]], [since, 'one'])
  away = false; const last = turns.length; await until('都听到恢复了', () => turns.length > last || !services.list); await new Promise(resolve => setTimeout(resolve, 100))
  cut = true; await down(); await until('正在说', () => turns.at(-1).state === 'down'); services.close(); cut = false; await up(port); services = begin(); services.start()
  await until('恢复了', () => turns.at(-1).state === 'up'); assert.deepEqual([turns.at(-1).told, turns.at(-1).asked], [['one'], ['two']])
})

test('publisher 重连与暂停同步：4001 后重新用最新 DeviceToken 握 hello，不再打旧换票接口；服务器暂停/删除会同步并断开本地网关', async t => {
  StubPublisherSocket.hellos = []
  const home = await mkdtemp(join(tmpdir(), 'linxiq-workbench-reconnect-'))
  const tokens = ['lxq_dev_' + 'a'.repeat(43), 'lxq_dev_' + 'b'.repeat(43)]
  let tokenIndex = 0
  const { fetch, db, calls } = makeApiMock()
  class ReconnectSocket extends StubPublisherSocket {
    constructor(url) { super(url); ReconnectSocket.sockets.push(this) }
  }
  ReconnectSocket.sockets = []
  const services = createServices({
    home, deviceId: () => 'dev-mac-1', server: () => 'https://dev.example', account: () => 'owner@example.test',
    token: async () => tokens[Math.min(tokenIndex, tokens.length - 1)], fetch, WebSocketImpl: ReconnectSocket,
    timing: { retryMs: [20, 40], sync: 80 },
  })
  t.after(async () => { services.close(); await rm(home, { recursive: true, force: true }) })
  const published = await services.publish({ name: '严格发布', url: 'http://127.0.0.1:18080', slug: 'strict-app' })
  const post = calls.find(([method, path]) => method === 'POST' && path === '/api/v1/services')
  assert.deepEqual(Object.keys(post[2]).sort(), ['deviceId', 'entry', 'localPort', 'name', 'slug'])
  assert.ok(db.get(published.id))
  for (let i = 0; i < 40 && ReconnectSocket.sockets.length < 1; i++) await new Promise(r => setTimeout(r, 15))
  assert.equal(ReconnectSocket.sockets.length, 1)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(StubPublisherSocket.hellos[0].msg.ticket, tokens[0])
  // Rotate DeviceToken, then simulate Go AuthDevice rejecting the old token with close code 4001.
  tokenIndex = 1
  ReconnectSocket.sockets[0].close(4001, 'AUTH_INVALID')
  for (let i = 0; i < 60 && StubPublisherSocket.hellos.length < 2; i++) await new Promise(r => setTimeout(r, 15))
  assert.ok(StubPublisherSocket.hellos.length >= 2, 'expected reconnect hello after 4001')
  assert.equal(StubPublisherSocket.hellos.at(-1).msg.ticket, tokens[1], 'reconnect uses freshly read DeviceToken')
  assert.ok(!calls.some(([, p]) => p.includes('workbench-ticket') || p.endsWith('/publisher')))

  // Remote pause -> next sync revokes and marks paused locally; remote delete -> removed locally.
  db.set(published.id, { ...db.get(published.id), status: 'paused', version: db.get(published.id).version + 1 })
  for (let i = 0; i < 40 && services.list().items[0]?.status !== 'paused'; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(services.list().items[0].status, 'paused')
  assert.equal(await services.openLink(`https://strict-app.app.linxiq.com/`), 'https://strict-app.app.linxiq.com/')
  db.delete(published.id)
  for (let i = 0; i < 40 && services.list().items.length > 0; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(services.list().items.length, 0)
})
