import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { build } from 'esbuild'
import { pairHostInBrowser } from '../products/linxiq-computer/account-window.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const workspace = {
  '@local/remote-crypto': 'core/sdk/remote-crypto/src/index.ts',
  '@local/remote-protocol': 'core/sdk/remote-protocol/src/index.ts',
  '@local/remote-webrtc': 'core/sdk/remote-webrtc/src/index.ts',
  '@local/remote-client-core': 'core/sdk/remote-client-core/src/index.ts',
}

/** The runtime's Server API from source (TypeScript), as products/linxiq-computer/build.mjs bundles it. */
async function runtime(dir) {
  const outfile = join(dir, 'runtime.mjs')
  await build({
    absWorkingDir: root, bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile, logLevel: 'silent',
    stdin: { resolveDir: root, loader: 'ts', contents: `
      export { ClientServerApi, ServerApiError } from './core/runtime/src/server-api.ts'
      export { IdentityStore } from './core/runtime/src/identity-store.ts'
      export { ServerCredentialStore } from './core/runtime/src/server-credentials.ts'` },
    banner: { js: "import{createRequire as __createRequire}from'node:module';const require=__createRequire(import.meta.url);" },
    plugins: [{ name: 'workspace', setup(builder) {
      builder.onResolve({ filter: /^@local\/remote-(?:crypto|protocol|webrtc|client-core)$/ }, args => ({ path: join(root, workspace[args.path]) }))
    } }],
  })
  return import(pathToFileURL(outfile).href)
}

/** A Server with only the sign-in in a browser: `decide(id)` says how a poll ends. */
async function fakeServer(t, decide) {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, source: req.headers['x-remote-connection-source'], body: body ? JSON.parse(body) : undefined })
      const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (req.method === 'POST' && req.url === '/api/v1/auth/device-login') {
        return reply(200, { requestId: '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f', code: '001234', pollToken: 'poll-token-for-tests', verificationUrl: 'https://linxiq.example/app/authorize?code=001234', expiresAt: Date.now() + 600_000, interval: 1,
          ...(body && JSON.parse(body).email ? { emailSent: true } : {}) })
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v1/auth/device-login/')) {
        const [status, value] = decide(seen.filter(item => item.method === 'GET' && item.url.startsWith('/api/v1/auth/device-login/')).length)
        return reply(status, value)
      }
      reply(404, { error: { code: 'METHOD_NOT_FOUND', message: 'METHOD_NOT_FOUND', retryable: false } })
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, seen }
}

test('sign-in in a browser: the Server API asks with this identity, waits while pending, and keeps the tokens once allowed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-browser-sign-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ClientServerApi, IdentityStore, ServerCredentialStore } = await runtime(dir)
  const tokens = { accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessTokenExpiresAt: Date.now() + 3600_000, refreshTokenExpiresAt: Date.now() + 86400_000 }
  const { url, seen } = await fakeServer(t, polls => polls < 2 ? [200, { status: 'pending', expiresAt: Date.now() + 600_000 }] : [200, { status: 'approved', account: 'me@example.test', tokens, expiresAt: Date.now() + 600_000 }])
  const identity = await new IdentityStore({ directory: join(dir, 'client') }).loadOrCreate('MacBook-auth-test')
  const api = new ClientServerApi(url, new ServerCredentialStore(join(dir, 'client')), fetch, true)
  api.connectionSource = 'linxiq-agent'
  const request = await api.beginBrowserSignIn(identity)
  assert.deepEqual({ ...request, expiresAt: 0 }, { requestId: '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f', code: '001234', pollToken: 'poll-token-for-tests', verificationUrl: 'https://linxiq.example/app/authorize?code=001234', expiresAt: 0, interval: 1 })
  // A Server without OAuth device sign-in (its metadata not found): its own route, as before.
  assert.equal(seen[0].url, '/.well-known/oauth-authorization-server')
  const asked = seen.find(item => item.method === 'POST')
  assert.equal(asked.source, 'linxiq-agent')
  assert.deepEqual({ ...asked.body.device, clientVersion: 'x', platform: 'x' }, { deviceId: identity.deviceId, name: 'MacBook-auth-test', role: 'client', platform: 'x', identityKey: identity.publicKey, clientVersion: 'x' })
  const result = await api.completeBrowserSignIn(identity, request)
  assert.deepEqual(result, { method: 'account', account: 'me@example.test' })
  const polls = seen.filter(item => item.method === 'GET' && item.url.startsWith('/api/v1/auth/device-login/'))
  assert.equal(polls.length, 2)
  assert.ok(polls.every(item => item.auth === 'Bearer poll-token-for-tests' && item.url.endsWith('?wait=25000')))
  const saved = JSON.parse(readFileSync(join(dir, 'client', 'server-credentials.json'), 'utf8'))
  assert.equal(JSON.stringify(saved).includes(tokens.accessToken), true)
  assert.deepEqual(api.currentAuthorization(), { method: 'account', account: 'me@example.test' })
})

test('sign-in in a browser with the account\'s email: it goes with the request, and the answer says it was mailed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-browser-sign-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ClientServerApi, IdentityStore, ServerCredentialStore } = await runtime(dir)
  const { url, seen } = await fakeServer(t, () => [200, { status: 'pending', expiresAt: Date.now() + 600_000 }])
  const identity = await new IdentityStore({ directory: join(dir, 'client') }).loadOrCreate('muse-agent')
  const api = new ClientServerApi(url, new ServerCredentialStore(join(dir, 'client')), fetch, true)
  const request = await api.beginBrowserSignIn(identity, undefined, { email: 'me@example.test' })
  assert.equal(request.emailed, true)
  assert.equal(seen.find(item => item.method === 'POST').body.email, 'me@example.test')
  const plain = await api.beginBrowserSignIn(identity)
  assert.equal(plain.emailed, undefined)
})

test('sign-in in a browser: refused, expired, a device the account could not add, and a Server without it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-browser-sign-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ClientServerApi, IdentityStore, ServerCredentialStore } = await runtime(dir)
  const identity = await new IdentityStore({ directory: join(dir, 'client') }).loadOrCreate('pc-agent')
  const ends = [
    [[200, { status: 'rejected' }], 'DEVICE_LOGIN_REJECTED'],
    [[200, { status: 'expired' }], 'DEVICE_LOGIN_EXPIRED'],
    [[404, { error: { code: 'DEVICE_LOGIN_NOT_FOUND', message: 'x', retryable: false } }], 'DEVICE_LOGIN_EXPIRED'],
    [[200, { status: 'failed', error: 'PEER_IDENTITY_MISMATCH' }], 'PEER_IDENTITY_MISMATCH'],
    [[200, { status: 'consumed' }], 'DEVICE_LOGIN_CONSUMED'],
  ]
  for (const [reply, code] of ends) {
    const { url } = await fakeServer(t, () => reply)
    const api = new ClientServerApi(url, new ServerCredentialStore(join(dir, 'client')), fetch, true)
    const request = await api.beginBrowserSignIn(identity)
    await assert.rejects(api.completeBrowserSignIn(identity, request), { code })
  }
  const old = createServer((req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'METHOD_NOT_FOUND', message: 'x', retryable: false } })) })
  old.listen(0, '127.0.0.1'); await once(old, 'listening'); t.after(() => old.close())
  const api = new ClientServerApi(`http://127.0.0.1:${old.address().port}`, new ServerCredentialStore(join(dir, 'client')), fetch, true)
  await assert.rejects(api.beginBrowserSignIn(identity), { code: 'METHOD_NOT_FOUND' })
})

test('设备登记只在批准后返回凭据：环回服务模拟正式协议，不发信', { timeout: 15_000 }, async t => {
  const account = 'owner@example.test', requestId = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f'
  const pollToken = 'fixture-poll-token', pollPath = `/api/v1/auth/device-login/${requestId}`
  const tokens = { accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43), accessTokenExpiresAt: Date.now() + 3600_000, refreshTokenExpiresAt: Date.now() + 86400_000 }

  for (const [name, oauth, outcome, rotate] of [
    ['兼容接口：待批准不返回凭据，批准后才返回', false, 'approved', false],
    ['OAuth：撤销旧身份后用新身份重新登记', true, 'approved', true],
    ['兼容接口：拒绝后不返回凭据', false, 'rejected', false],
    ['OAuth：取消轮询并通知服务端，不返回凭据', true, 'cancelled', false],
    ['OAuth：过期不返回凭据', true, 'expired', false],
  ]) await t.test(name, async t => {
    const devices = [], polls = [], cancelled = []
    const pending = Promise.withResolvers()
    let url
    let allowed = false
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const form = new URLSearchParams(raw)
      const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (req.url === '/.well-known/oauth-authorization-server' && oauth) {
        return send(200, { device_authorization_endpoint: `${url}/oauth/device_authorization`, token_endpoint: `${url}/oauth/token` })
      }
      if (req.method === 'POST' && req.url === (oauth ? '/oauth/device_authorization' : '/api/v1/auth/device-login')) {
        devices.push(oauth ? { client_id: form.get('client_id'), device: JSON.parse(form.get('device')), login_hint: form.get('login_hint') } : JSON.parse(raw))
        if (rotate && devices.length === 1) return send(400, { error: 'access_denied', error_description: 'DEVICE_REVOKED' })
        const link = `${url}/app/authorize?code=001234`
        return send(200, oauth ? { user_code: '001234', device_code: `${requestId}.${pollToken}`, verification_uri_complete: link, expires_in: 60, interval: 1 }
          : { requestId, pollToken, code: '001234', verificationUrl: link, expiresAt: Date.now() + 60_000, interval: 1 })
      }
      if (req.method === 'DELETE' && req.url === pollPath) {
        cancelled.push(req.headers.authorization)
        return send(200, { status: 'cancelled' })
      }
      if (req.url === (oauth ? '/oauth/token' : `${pollPath}?wait=25000`)) {
        polls.push(oauth ? form.get('device_code') : req.headers.authorization)
        if (!allowed) {
          send(oauth ? 400 : 200, oauth ? { error: 'authorization_pending' } : { status: 'pending' })
          pending.resolve()
          return
        }
        if (outcome === 'expired') return send(400, { error: 'expired_token' })
        return send(200, outcome === 'approved' ? { ...(oauth ? {} : { status: 'approved' }), account, tokens } : { status: 'rejected' })
      }
      send(404, { error: { code: 'METHOD_NOT_FOUND' } })
    })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    url = `http://127.0.0.1:${server.address().port}`
    const controller = new AbortController(), shown = []
    const old = { deviceId: 'old-host', identityKey: 'old-key', role: 'host', name: '配对测试' }
    const fresh = { ...old, deviceId: 'new-host', identityKey: 'new-key' }
    let returned
    const result = pairHostInBrowser({
      endpoint: new URL(url), device: rotate ? old : fresh, signal: controller.signal,
      renewDevice: async () => { assert.ok(rotate); return fresh },
      announce: info => shown.push(info),
    }).then(reply => returned = reply)
    t.after(() => controller.abort())
    await Promise.race([pending.promise, result.then(() => assert.fail('未等待真正批准'))])
    assert.equal(returned, undefined)
    assert.equal(shown.length, 1)
    assert.equal(shown[0].code, '001234')
    assert.equal(shown[0].verificationUrl, `${url}/app/authorize?code=001234`)
    assert.deepEqual(devices.map(record => record.device), rotate ? [old, fresh] : [fresh])
    const current = devices.at(-1)
    assert.deepEqual(Object.keys(current).sort(), oauth ? ['client_id', 'device', 'login_hint'] : ['device', 'hostJoin', 'v'])
    if (oauth) { assert.equal(current.client_id, 'linxiq'); assert.equal(current.login_hint, null) }
    else assert.equal(current.hostJoin, true)
    assert.equal(current.device.role, 'host')
    assert.equal(current.device.name, '配对测试')
    assert.ok(polls.every(token => token === (oauth ? `${requestId}.${pollToken}` : `Bearer ${pollToken}`)))

    if (outcome === 'cancelled') {
      const reason = new Error('已取消配对')
      controller.abort(reason)
      await assert.rejects(result, error => error === reason || error.cause === reason)
      assert.deepEqual(cancelled, [`Bearer ${pollToken}`])
    } else {
      allowed = true
      if (outcome === 'approved') assert.deepEqual(await result, { account, tokens })
      else await assert.rejects(result, { code: outcome === 'expired' ? 'DEVICE_LOGIN_EXPIRED' : 'DEVICE_LOGIN_REJECTED' })
    }
    if (outcome !== 'approved') assert.equal(returned, undefined)
  })
})

test('an Agent signed in nowhere gets the sign-in link when it calls a tool, not when it starts', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const notSignedIn = () => Promise.reject(Object.assign(new Error('This Agent is not signed in to linxiq yet.'), { code: 'AGENT_NOT_SIGNED_IN' }))
  let asked = 0
  const controller = {
    devices: notSignedIn, tools: notSignedIn, resolve: notSignedIn, call: notSignedIn,
    signInHelp: async ({ email } = {}) => { asked++; return email ? `A link to allow it was emailed to ${email}` : 'Give the person this link: https://linxiq.example/app/authorize?code=001234' },
  }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cursor', version: '1' } })
  await request('tools/list', {})
  assert.equal(asked, 0, 'starting the Agent does not ask for a sign-in')
  const listed = await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })
  assert.equal(listed.result.isError, true)
  assert.match(listed.result.content[0].text, /app\/authorize\?code=001234/)
  assert.equal(asked, 1)
  // With the person's email, the link goes to their mailbox.
  const mailed = await request('tools/call', { name: 'link_devices', arguments: { email: 'owner@example.test' } })
  assert.match(mailed.result.content[0].text, /emailed to owner@example\.test/)
})
