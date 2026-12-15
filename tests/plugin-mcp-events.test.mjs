import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createMcpEvents } from '../products/linxiq-computer/plugins/mcp-events.js'

const token = randomBytes(32).toString('base64url')
const secret = 'whsec_' + randomBytes(32).toString('base64')
const nextSecret = 'whsec_' + randomBytes(32).toString('base64')
const url = 'https://work-callback.example.test/events/private-callback'
const redacted = { pluginId: 'event-source', name: 'message.created', accountId: 'test-account', chatId: 'chat-redacted', includeText: false }
const allowed = { ...redacted, chatId: 'chat-allowed', includeText: true }
const rules = [redacted, allowed]

function parameters(rule = redacted, extra = {}) {
  const { pluginId, name, accountId, chatId } = rule
  return {
    name,
    arguments: { plugin_id: pluginId, account_id: accountId, chat_id: chatId },
    delivery: { mode: 'webhook', url, secret },
    cursor: null,
    ...extra,
  }
}

function event(eventId, rule = redacted) {
  return { ...rule, eventId, timestamp: '2026-12-12T00:00:00.100Z', text: 'private-body-文', senderId: 'private-sender' }
}

function signature(request, key) {
  const { headers, body } = request
  return 'v1,' + createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
    .update(headers['webhook-id'] + '.' + headers['webhook-timestamp'] + '.').update(body).digest('base64')
}

function fakeCallback(handler = () => ({ status: 204 })) {
  const sent = []
  return {
    sent,
    deliveries: () => sent.filter(entry => !entry.verify),
    transport(request) {
      const payload = JSON.parse(request.body)
      sent.push({ ...request, payload })
      assert.equal(request.hostname, 'work-callback.example.test')
      assert.equal(request.addresses[0].address, '93.184.216.34')
      assert.equal(request.headers['content-length'], String(request.body.length))
      assert.ok(request.headers['webhook-signature'].split(' ').some(raw => [secret, nextSecret].some(key => raw === signature(request, key))))
      assert.ok(request.headers['x-mcp-subscription-id'].startsWith('sub_'))
      if (request.verify) {
        assert.equal(payload.type, 'verification')
        assert.ok(request.headers['webhook-id'].startsWith('msg_verification_'))
        return Promise.resolve({ status: 200, body: JSON.stringify({ challenge: payload.challenge }) })
      }
      assert.equal(payload.eventId, request.headers['webhook-id'])
      return Promise.resolve(handler(request, payload))
    },
  }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-event-test-'))
  const instances = new Set()
  t.after(async () => {
    await Promise.all([...instances].map(instance => instance.stop()))
    await rm(directory, { recursive: true, force: true })
  })
  return {
    directory,
    async start(options = {}) {
      const service = createMcpEvents({
        directory, token, rules, retryBaseMs: 20,
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        ...options,
      })
      const server = createServer(service.handle)
      await new Promise(done => server.listen(0, '127.0.0.1', done))
      const endpoint = 'http://127.0.0.1:' + server.address().port
      let requestId = 0
      const instance = {
        ...service,
        request(body, overrides = {}) {
          return fetch(endpoint + (overrides.path ?? '/mcp'), {
            method: overrides.method ?? 'POST',
            headers: {
              authorization: 'Bearer ' + (options.token ?? token),
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              ...overrides.headers,
            },
            body,
          })
        },
        async rpc(method, params) {
          const response = await instance.request(JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }))
          assert.equal(response.status, 200)
          const reply = await response.json()
          assert.equal(reply.jsonrpc, '2.0')
          return reply
        },
        async stop() {
          instances.delete(instance)
          service.close()
          await new Promise(done => {
            server.close(done)
            server.closeAllConnections()
          })
        },
      }
      instances.add(instance)
      return instance
    },
  }
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 2500
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail(message)
}

test('authenticates the stateless MCP endpoint and discovers only approved scopes', async t => {
  const fixtureData = await fixture(t)
  const callback = fakeCallback()
  const instance = await fixtureData.start({ transport: callback.transport })
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.equal((await instance.request(ping, { headers: { authorization: '' } })).status, 401)
  assert.equal((await instance.request(ping, { headers: { authorization: 'Bearer invalid' } })).status, 401)
  assert.equal((await instance.request(ping, { headers: { origin: 'https://other.example.test' } })).status, 403)
  assert.equal((await instance.request(undefined, { method: 'GET' })).status, 405)
  assert.equal((await instance.request(ping, { path: '/other' })).status, 404)
  assert.equal((await instance.request(ping, { headers: { accept: 'text/event-stream, text/plain' } })).status, 406)
  assert.equal((await instance.request(ping, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await instance.request('!', {})).status, 400)
  assert.equal((await instance.request(' '.repeat(32 * 1024 + 1), {})).status, 413)
  const init = await instance.rpc('initialize', { protocolVersion: '2025-03-26' })
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.deepEqual(init.result.capabilities, { tools: {}, events: {} })
  const initialized = await instance.request(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
  assert.equal(initialized.status, 202)
  assert.deepEqual((await instance.rpc('tools/list')).result, { tools: [] })
  const discover = (await instance.rpc('events/list')).result.events
  assert.equal(discover.length, 1)
  assert.equal(discover[0].name, redacted.name)
  assert.deepEqual(discover[0].delivery, ['webhook'])
  assert.deepEqual(discover[0].inputSchema.properties.chat_id.enum, ['chat-allowed', 'chat-redacted'])
  const denied = await instance.rpc('events/subscribe', parameters({ ...redacted, accountId: 'other-account' }))
  assert.equal(denied.error.code, -32024)
  const malformed = await instance.rpc('events/subscribe', parameters(redacted, { arguments: { chat_id: redacted.chatId } }))
  assert.equal(malformed.error.code, -32602)
  const invalidKey = await instance.rpc('events/subscribe', parameters(redacted, { delivery: { mode: 'webhook', url, secret: 'whsec_bad' } }))
  assert.equal(invalidKey.error.code, -32602)
  assert.equal(callback.sent.length, 0)
})

test('verifies a callback, refreshes a canonical identity, and minimizes delivered data', async t => {
  const fixtureData = await fixture(t)
  const callback = fakeCallback()
  const instance = await fixtureData.start({ transport: callback.transport })
  const first = await instance.rpc('events/subscribe', parameters())
  assert.match(first.result.id, /^sub_[A-Za-z0-9_-]+$/)
  assert.equal(first.result.cursor, null)
  assert.equal(first.result.truncated, false)
  assert.ok(Date.parse(first.result.refreshBefore) > Date.now())
  assert.equal(callback.sent.length, 1)
  assert.equal(callback.sent[0].headers['x-mcp-subscription-id'], first.result.id)
  const reordered = parameters(redacted, {
    arguments: { chat_id: redacted.chatId, account_id: redacted.accountId, plugin_id: redacted.pluginId },
    delivery: { mode: 'webhook', url, secret: nextSecret },
  })
  assert.equal((await instance.rpc('events/subscribe', reordered)).result.id, first.result.id)
  const full = await instance.rpc('events/subscribe', parameters(allowed))
  assert.notEqual(full.result.id, first.result.id)
  assert.equal(callback.sent.length, 1, 'verification is shared for the authenticated principal and URL')
  await instance.publish(event('msg_redacted'))
  await instance.publish(event('msg_redacted'))
  await instance.publish(event('msg_full', allowed))
  await instance.publish(event('msg_unapproved', { ...allowed, accountId: 'other-account' }))
  await waitFor(() => callback.deliveries().length === 2, 'expected two deliveries')
  const redactedRequest = callback.deliveries().find(entry => entry.payload.eventId === 'msg_redacted')
  const data = parameters().arguments
  assert.deepEqual(redactedRequest.payload, {
    eventId: 'msg_redacted', name: redacted.name, timestamp: '2026-12-12T00:00:00.100Z', data, cursor: null,
  })
  assert.deepEqual(redactedRequest.headers['webhook-signature'].split(' '), [
    signature(redactedRequest, nextSecret), signature(redactedRequest, secret),
  ])
  const fullRequest = callback.deliveries().find(entry => entry.payload.eventId === 'msg_full')
  assert.deepEqual(fullRequest.payload.data, { ...parameters(allowed).arguments, text: 'private-body-文' })
  const stored = await readFile(join(fixtureData.directory, 'mcp-event-state.json'), 'utf8')
  for (const hidden of [token, secret, nextSecret, url, 'private-body', 'private-sender', redacted.accountId]) {
    assert.ok(!stored.includes(hidden))
  }
  const unsubscribe = { ...parameters(), delivery: { mode: 'webhook', url } }
  assert.deepEqual((await instance.rpc('events/unsubscribe', unsubscribe)).result, {})
  assert.deepEqual((await instance.rpc('events/unsubscribe', unsubscribe)).result, {})
  await instance.publish(event('msg_unsubscribed'))
  await delay(50)
  assert.equal(callback.deliveries().length, 2)
})

test('retries transient failures through restart with the same event ID and durable de-duplication', async t => {
  const fixtureData = await fixture(t)
  const firstCallback = fakeCallback(() => ({ status: 503, retryAfter: '1' }))
  let instance = await fixtureData.start({ transport: firstCallback.transport })
  assert.ok((await instance.rpc('events/subscribe', parameters())).result)
  await instance.publish(event('msg_restarted'))
  await waitFor(() => firstCallback.deliveries().length === 1, 'first delivery after publish')
  await instance.stop()
  const afterRestart = fakeCallback()
  instance = await fixtureData.start({ transport: afterRestart.transport })
  await instance.publish(event('msg_restarted'))
  await waitFor(() => afterRestart.deliveries().length === 1, 'outbox resumed after restart')
  assert.equal(afterRestart.sent.length, 1, 'persistent verified subscription can resume immediately')
  assert.equal(afterRestart.deliveries()[0].payload.eventId, firstCallback.deliveries()[0].payload.eventId)
  await instance.stop()
  const afterAck = fakeCallback()
  instance = await fixtureData.start({ transport: afterAck.transport })
  await instance.publish(event('msg_restarted'))
  await delay(80)
  assert.equal(afterAck.sent.length, 0)
})

test('400-class terminal delivery failures, expiry, permission revocation, and token rotation', async t => {
  const fixtureData = await fixture(t)
  const callback = fakeCallback((_request, payload) => ({ status: payload.eventId === 'msg_too_large' ? 413 : 410 }))
  let instance = await fixtureData.start({ transport: callback.transport })
  assert.ok((await instance.rpc('events/subscribe', parameters())).result)
  await instance.publish(event('msg_too_large'))
  await waitFor(() => callback.deliveries().length === 1, '413 response')
  await instance.publish(event('msg_gone'))
  await waitFor(() => callback.deliveries().length === 2, '410 response')
  await instance.publish(event('msg_after_gone'))
  await delay(50)
  assert.deepEqual(callback.deliveries().map(entry => entry.payload.eventId), ['msg_too_large', 'msg_gone'])
  const finite = await instance.rpc('events/subscribe', parameters(redacted, { ttlMs: 30 }))
  assert.ok(finite.result)
  await delay(60)
  await instance.publish(event('msg_expired'))
  assert.ok((await instance.rpc('events/subscribe', parameters(allowed, { ttlMs: null }))).result.refreshBefore)
  await instance.publish(event('msg_needs_redacting', allowed))
  instance.close()
  await instance.stop()
  const reconfigured = fakeCallback()
  instance = await fixtureData.start({
    rules: [{ ...allowed, includeText: false }], transport: reconfigured.transport,
  })
  await waitFor(() => reconfigured.deliveries().length === 1, 'queued event after narrowing text permission')
  assert.equal(reconfigured.deliveries()[0].payload.eventId, 'msg_needs_redacting')
  assert.ok(!Object.hasOwn(reconfigured.deliveries()[0].payload.data, 'text'))
  await instance.stop()
  const afterRotation = fakeCallback()
  instance = await fixtureData.start({ token: randomBytes(32).toString('base64url'), transport: afterRotation.transport })
  await instance.publish(event('msg_rotated', allowed))
  await delay(50)
  assert.equal(afterRotation.sent.length, 0)
  assert.equal(callback.deliveries().length, 2)
})

test('rejects unsafe addresses, redirects and bad challenges, and rechecks DNS before delivery', async t => {
  const fixtureData = await fixture(t)
  const callback = fakeCallback()
  const lookups = []
  let instance = await fixtureData.start({
    resolve: async hostname => {
      lookups.push(hostname)
      if (hostname.startsWith('mixed.')) {
        return [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]
      }
      return [{ address: '::ffff:127.0.0.1', family: 6 }]
    },
    transport: callback.transport,
  })
  for (const badUrl of ['http://work-callback.example.test', 'https://user:pw@work-callback.example.test', url + '#no']) {
    const answer = await instance.rpc('events/subscribe', parameters(redacted, { delivery: { mode: 'webhook', url: badUrl, secret } }))
    assert.equal(answer.error.code, -32602)
  }
  for (const badUrl of ['https://127.0.0.1', 'https://2130706433', 'https://[::1]', 'https://[::ffff:192.168.0.1]',
    'https://100.64.1.1', 'https://[2002:7f00:1::1]', 'https://mixed.example.test', 'https://v6.example.test']) {
    const answer = await instance.rpc('events/subscribe', parameters(redacted, { delivery: { mode: 'webhook', url: badUrl, secret } }))
    assert.deepEqual(answer.error, { code: -32015, message: 'CallbackEndpointError', data: { reason: 'challenge_failed' } })
  }
  assert.equal(callback.sent.length, 0)
  assert.deepEqual(lookups, ['mixed.example.test', 'v6.example.test'])
  await instance.stop()
  let received = 0
  instance = await fixtureData.start({
    transport: async request => {
      received++
      assert.equal(request.verify, true)
      return { status: received === 1 ? 302 : 200, body: '{"challenge":"wrong","debug":"private-remote-body"}' }
    },
  })
  for (let i = 0; i < 2; i++) {
    const answer = await instance.rpc('events/subscribe', parameters())
    assert.equal(answer.error.code, -32015)
    assert.equal(answer.error.data.reason, 'challenge_failed')
    assert.ok(!JSON.stringify(answer).includes('private-remote-body'))
  }
  assert.equal(received, 2)
  await instance.stop()
  let attempt = 0
  instance = await fixtureData.start({
    resolve: async () => [{ address: ++attempt === 1 ? '93.184.216.34' : '169.254.169.254', family: 4 }],
    transport: callback.transport,
  })
  assert.ok((await instance.rpc('events/subscribe', parameters())).result)
  await instance.publish(event('msg_rebound'))
  await waitFor(() => attempt === 2, 'DNS was checked again before delivery')
  assert.equal(callback.sent.length, 1)
  assert.equal(callback.deliveries().length, 0)
})

test('revocation during verification prevents activation and aborts a queued webhook', async t => {
  const fixtureData = await fixture(t)
  let handshake
  let delivering
  let abandoned
  const instance = await fixtureData.start({
    transport: request => new Promise(resolve => {
      if (request.verify) {
        handshake = () => resolve({ status: 200, body: JSON.stringify({ challenge: JSON.parse(request.body).challenge }) })
      } else {
        delivering = true
        request.signal.addEventListener('abort', () => {
          abandoned = true
          resolve({ status: 204 })
        }, { once: true })
      }
    }),
  })
  const inFlight = instance.rpc('events/subscribe', parameters())
  await waitFor(() => handshake, 'verification started')
  const unsubscribe = { ...parameters(), delivery: { mode: 'webhook', url } }
  assert.deepEqual((await instance.rpc('events/unsubscribe', unsubscribe)).result, {})
  handshake()
  assert.equal((await inFlight).error.code, -32024)
  assert.ok((await instance.rpc('events/subscribe', parameters())).result)
  await instance.publish(event('msg_inflight'))
  await waitFor(() => delivering, 'delivery started')
  assert.deepEqual((await instance.rpc('events/unsubscribe', unsubscribe)).result, {})
  await waitFor(() => abandoned, 'in-flight delivery cancelled on unsubscribe')
})
