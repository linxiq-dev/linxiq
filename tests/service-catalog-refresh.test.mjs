import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { createServiceCatalogCache } from '../products/linxiq-computer/service-catalog-cache.js'
import { createLinkServicesCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'

const row = (slug, name = slug, deviceId = 'here') => ({ id: 'id-' + slug, slug, name, host: slug + '.svc.test', deviceId, status: 'active' })
const deferred = () => Promise.withResolvers()

function world(t) {
  const state = { account: 'one', items: [row('old')], n: 0, calls: [], gates: [], deny: false }
  const access = createServiceAccess({ home: '.', account: () => state.account, server: () => 'https://control.test',
    token: async () => 'fixture-' + state.account,
    fetch: async (url, opts) => {
      url = new URL(url)
      assert.equal(opts.headers.authorization, 'Bearer fixture-' + state.account)
      if (url.host === 'control.test') {
        assert.equal(url.pathname, '/api/v1/services')
        state.n++
        if (state.deny) return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
        // Like a server that has already captured the response, even if account/invalidation changes before reply.
        const result = Response.json({ items: state.items })
        const gate = state.gates.shift()
        if (gate) { gate.signal = opts.signal; gate.started.resolve(); await gate.done.promise }
        return result
      }
      state.calls.push({ host: url.host, method: opts.method, body: opts.body })
      return Response.json({ host: url.host })
    } })
  t.after(() => access.close())
  const core = createLinkServicesCoreTool({ serviceAccess: () => access, isLocalDevice: d => d === 'here',
    servicesV1: () => { throw Error('must not issue secondary unbounded list') } })
  const call = (selector, opts, signal) => core.call({ action: 'call', ...selector, ...opts }, { signal })
  const hold = () => { const gate = { started: deferred(), done: deferred() }; state.gates.push(gate); return gate }
  return { state, access, call, hold }
}

test('newly published service resolves before the old TTL; misses refresh metadata only and POST exactly once', async t => {
  const { state, call } = world(t)
  await call({ slug: 'old' })
  assert.equal(state.n, 1)
  state.items = [row('new')]
  const { content } = await call({ slug: 'new' }, { method: 'POST', body: 'one' })
  assert.equal(JSON.parse(content[0].text).status, 200)
  assert.deepEqual(state.calls.filter(x => x.method === 'POST'), [{ host: 'new.svc.test', method: 'POST', body: 'one' }])
  assert.equal(state.n, 2)
  await call({ target: 'https://new.svc.test/results' }); await call({ serviceId: 'id-new' }); await call({ name: 'new' })
  assert.equal(state.n, 2)
  await assert.rejects(call({ slug: 'old' }, { method: 'POST' }), { code: 'SERVICE_TARGET_UNKNOWN' })
  assert.equal(state.n, 3)
  assert.equal(state.calls.filter(x => x.method === 'POST').length, 1)
})

test('cold unknown makes just one fresh lookup, including typed MCP name, without dispatch', async t => {
  const { state, call } = world(t)
  await assert.rejects(call({ name: 'absent' }), { code: 'SERVICE_TARGET_UNKNOWN' })
  assert.equal(state.n, 1)
  assert.equal(state.calls.length, 0)
})

test('concurrent cached misses share one authenticated read; cancelling a waiter spares its siblings', async t => {
  const { state, call, hold } = world(t)
  await call({ slug: 'old' })
  state.items = [row('new')]
  const gate = hold(), ac = new AbortController()
  const cancelled = call({ slug: 'new' }, {}, ac.signal)
  const reads = Array.from({ length: 12 }, () => call({ slug: 'new' }))
  await gate.started.promise
  ac.abort(new Error('cancel only me'))
  await assert.rejects(cancelled, /cancel only me/)
  assert.equal(gate.signal.aborted, false)
  gate.done.resolve()
  await Promise.all(reads)
  assert.equal(state.n, 2)
  assert.equal(state.calls.filter(x => x.host === 'new.svc.test').length, 12)
})

test('last waiter deadline aborts refresh, discards late results and never issues the POST', async t => {
  const { state, call, hold } = world(t)
  await call({ slug: 'old' })
  state.items = [row('late')]
  const gate = hold()
  const result = call({ slug: 'late' }, { timeoutMs: 1000, method: 'POST' })
  // Keep an active timer in this standalone fixture; production has a running request/socket.
  const keepalive = setTimeout(() => gate.done.resolve(), 4000)
  try {
    await gate.started.promise
    await assert.rejects(result, { code: 'SERVICE_CALL_TIMEOUT' })
    assert.equal(gate.signal.aborted, true)
    state.items = [row('current')]
    await call({ slug: 'current' })
    gate.done.resolve()
    await tick()
    await assert.rejects(call({ slug: 'late' }), { code: 'SERVICE_TARGET_UNKNOWN' })
    assert.equal(state.calls.some(x => x.method === 'POST'), false)
    assert.equal(state.n, 4)
  } finally { clearTimeout(keepalive); gate.done.resolve() }
})

test('invalidation and account changes fence pending snapshots with no stale dispatch', async t => {
  const { state, access, call, hold } = world(t)
  for (const change of [() => access.invalidate(), () => { state.account = 'two' }]) {
    access.invalidate()
    state.items = [row('prior')]
    const gate = hold(), old = call({ serviceId: 'id-prior' }, { method: 'POST' })
    await gate.started.promise
    const rejected = assert.rejects(old, { code: 'SERVICE_DIRECTORY_CHANGED' })
    change()
    state.items = [row('after')]
    await call({ slug: 'after' })
    gate.done.resolve()
    await rejected
    await assert.rejects(call({ slug: 'prior' }), { code: 'SERVICE_TARGET_UNKNOWN' })
  }
  assert.equal(state.calls.some(x => x.method === 'POST'), false)
})

test('directory denial on fresh lookup is terminal and discards the previously valid snapshot', async t => {
  const { state, call } = world(t)
  await call({ slug: 'old' }); state.deny = true
  for (const slug of ['other', 'old']) await assert.rejects(call({ slug }, { method: 'POST' }), { code: 'FORBIDDEN' })
  assert.equal(state.n, 3)
  assert.equal(state.calls.length, 1)
})

test('ambiguous labels do not silently choose an arbitrary service; explicit local device preference survives', async t => {
  const { state, call } = world(t)
  state.items = [row('remote', 'same', 'remote-device'), row('local', 'same', 'here')]
  await assert.rejects(call({ name: 'same' }), { code: 'SERVICE_TARGET_AMBIGUOUS' })
  await assert.rejects(call({ target: 'same' }), { code: 'SERVICE_TARGET_AMBIGUOUS' })
  await call({ name: 'same', device: 'here' })
  assert.deepEqual(state.calls.map(x => x.host), ['local.svc.test'])
})

test('cache has hard monotonic expiry, no idle poll and no forced reload of positive hits', async () => {
  let clock = 0, n = 0
  const cache = createServiceCatalogCache({ scope: () => 'scope', ttlMs: 60_000,
    now: () => clock, load: async () => [++n] })
  assert.equal(await cache.find(items => items[0]), 1)
  clock = 59_999
  assert.equal(await cache.find(items => items[0]), 1)
  clock++
  assert.equal(n, 1)
  assert.equal(await cache.find(items => items[0]), 2)
  assert.equal(n, 2)
})

test('two successive published hosts: 13 calls to the second process actual HTTP through MCP without a stale miss', async t => {
  let current = 'first', listReads = 0, posts = 0, calls = 0
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer local-test-token') { res.writeHead(403); res.end(); return }
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/v1/services') {
      listReads++
      res.end(JSON.stringify({ items: [row(current)] }))
    } else {
      calls++
      if (req.method === 'POST') {
        posts++
        let data = ''
        for await (const chunk of req) data += chunk
        res.end(JSON.stringify({ data }))
      } else res.end('{}')
    }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  const access = createServiceAccess({ home: '.', server: () => origin, account: () => 'test-user', token: async () => 'local-test-token',
    fetch: (input, init) => {
      const addr = new URL(input)
      assert.ok(addr.origin === origin || addr.hostname === current + '.svc.test')
      return fetch(origin + addr.pathname + addr.search, init)
    } })
  t.after(() => access.close())
  const core = createLinkServicesCoreTool({ serviceAccess: () => access })
  const run = args => core.call({ action: 'call', ...args }, {})
  await run({ target: 'https://first.svc.test/start' }); current = 'second'
  for (let i = 0; i < 13; i++) {
    const result = await run({ ...(i % 2 ? { target: 'https://second.svc.test/results' } : { slug: 'second' }),
      ...(i === 6 ? { method: 'POST', body: 'only-once' } : {}) })
    const response = JSON.parse(result.content[0].text)
    assert.equal(response.status, 200)
    if (i === 6) assert.equal(JSON.parse(response.body).data, 'only-once')
  }
  assert.equal(listReads, 2); assert.equal(calls, 14); assert.equal(posts, 1)
})

test('account or server change while public bearer is pending cannot dispatch a stale side effect', async t => {
  for (const change of ['account', 'server', 'same account sign-out/in']) {
    const gated = deferred(), tokenEntered = deferred()
    let account = 'A', server = 'https://control-a.test', reads = 0, posts = 0, block = true
    const access = createServiceAccess({ home: '.', account: () => account, server: () => server,
      token: async () => {
        if (reads > 0 && block) { tokenEntered.resolve(); await gated.promise }
        return 'fixture-' + account
      },
      fetch: async (url, opts) => {
        if (new URL(url).pathname === '/api/v1/services') { reads++; return Response.json({ items: [row('shared')] }) }
        if (opts.method === 'POST') posts++
        return Response.json({})
      } })
    t.after(() => access.close())
    await access.catalogForCall()
    const core = createLinkServicesCoreTool({ serviceAccess: () => access })
    const pending = core.call({ action: 'call', slug: 'shared', method: 'POST' }, {})
    await tokenEntered.promise
    if (change === 'account') account = 'B'
    else if (change === 'server') server = 'https://control-b.test'
    else { account = 'B'; access.invalidate(); account = 'A' }
    const rejected = assert.rejects(pending, { code: 'SERVICE_DIRECTORY_CHANGED' })
    block = false; gated.resolve()
    await rejected
    assert.equal(posts, 0, change)
    // Explicit new caller can operate under current authority; the original write is not replayed.
    await access.call({ target: 'shared', method: 'POST' })
    assert.equal(posts, 1, change)
  }
})

test('identity change while direct stream opens destroys the unused stream and does not fallback to HTTPS', async t => {
  const { PassThrough } = await import('node:stream')
  const entered = deferred(), gate = deferred(), stream = new PassThrough()
  let account = 'A', requests = 0
  const access = createServiceAccess({ home: '.', account: () => account, server: () => 'https://control.test', token: async () => 'fixture-' + account,
    direct: { async connectStream() { entered.resolve(); return gate.promise } },
    fetch: async (url, opts) => {
      if (new URL(url).pathname === '/api/v1/services') return Response.json({ items: [row('shared')] })
      requests++; return Response.json({})
    } })
  t.after(() => access.close())
  await access.catalogForCall()
  const core = createLinkServicesCoreTool({ serviceAccess: () => access })
  const pending = core.call({ action: 'call', name: 'shared', method: 'POST', body: 'fixture' }, {})
  await entered.promise
  account = 'B'
  const rejected = assert.rejects(pending, { code: 'SERVICE_DIRECTORY_CHANGED' })
  gate.resolve({ stream, transport: 'lan-tcp' })
  await rejected
  assert.equal(stream.destroyed, true); assert.equal(requests, 0)
})

test('typed selector result cannot cross a directory generation before serviceAccess.call starts', async t => {
  const { state, access } = world(t)
  await access.catalogForCall()
  const original = access.findForCall
  access.findForCall = async (...args) => {
    const found = await original(...args)
    // The same label/host could remain valid when the new account signs in.
    state.account = 'other'
    return found
  }
  const core = createLinkServicesCoreTool({ serviceAccess: () => access })
  await assert.rejects(core.call({ action: 'call', slug: 'old', method: 'POST' }, {}), { code: 'SERVICE_DIRECTORY_CHANGED' })
  assert.equal(state.calls.length, 0)
})

test('identity change after business dispatch does not retry or report the already executed POST as unsent', async t => {
  let account = 'A', requests = 0
  const access = createServiceAccess({ home: '.', account: () => account, server: () => 'https://control.test', token: async () => 'fixture-' + account,
    fetch: async (url, opts) => {
      if (new URL(url).pathname === '/api/v1/services') return Response.json({ items: [row('shared')] })
      assert.equal(opts.headers.authorization, 'Bearer fixture-A')
      requests++
      account = 'B'
      return Response.json({ applied: true })
    } })
  t.after(() => access.close())
  const response = await access.call({ target: 'shared', method: 'POST' })
  assert.deepEqual(JSON.parse(response.body), { applied: true })
  assert.equal(requests, 1)
})
