import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createDestinations } from '../products/linxiq-computer/plugins/destinations.js'

const scope = { pluginId: 'local-plugin', name: 'message.created', accountId: 'account', chatId: 'chat' }
const rule = (id, targetId, allowed = {}) => ({ id, targetId, ...scope, includeText: false, ...allowed })
const event = (eventId, extra = {}) => ({ eventId, ...scope, timestamp: new Date().toISOString(), text: 'private words', ...extra })

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-destinations-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function reservePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) }
}

async function freePort() {
  const ticket = await reservePort()
  await ticket.close()
  return ticket.port
}

async function waitFor(predicate) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return
    await delay(10)
  }
  assert.fail('Destination did not complete in time')
}

test('routes precise matches, keeps the peer transport isolated, and only instantiates referenced destinations', async t => {
  const directory = await tempDirectory(t)
  const constructed = []
  const delivered = []
  const stopped = []
  const instance = await createDestinations({
    directory,
    targets: [
      { id: 'used', type: 'codex' }, { id: 'unused', type: 'codex' }, { id: 'unused-work', type: 'mcp-events' },
    ],
    rules: [
      rule('only-match', 'used', { contains: 'words', senderId: 'human' }),
      rule('peer-match', 'peer:device-one', { includeText: true }),
    ],
    env: {},
    createController({ target }) {
      constructed.push(target.id)
      return {
        deliver(value, { signal }) { delivered.push({ value, signal }) },
        close() { stopped.push(target.id) },
      }
    },
  })
  try {
    assert.deepEqual(constructed, ['used'])
    assert.equal((await instance.publish(event('e1', { senderId: 'human' }))).queued, 2)
    assert.equal(await instance.poll('device-two'), null)
    await waitFor(() => delivered.length === 1)
    assert.deepEqual(Object.keys(delivered[0].value).sort(), ['accountId', 'chatId', 'eventId', 'name', 'pluginId', 'timestamp'])
    assert.equal(delivered[0].signal.aborted, false)
    const delivery = await instance.poll('device-one')
    assert.equal(delivery.event.text, 'private words')
    assert.equal(await instance.ack('device-two', delivery.deliveryId), false)
    assert.equal(await instance.ack('device-one', delivery.deliveryId), true)
    assert.equal((await instance.publish(event('e2', { senderId: 'nonmatch' }), { fromPeer: true })).queued, 0)
    assert.equal((await instance.publish(event('e3', { senderId: 'human' }), { fromPeer: true })).queued, 1)
    await waitFor(() => delivered.length === 2)
    assert.equal(await instance.poll('device-one'), null)
  } finally {
    await instance.close()
  }
  assert.deepEqual(stopped, ['used'])
})

test('changed destination identity revokes the old queued delivery and keeps new events routable', async t => {
  const directory = await tempDirectory(t)
  const fired = []
  const directories = []
  const rules = [rule('configured-rule', 'target')]
  async function start(instruction) {
    return createDestinations({
      directory, targets: [{ id: 'target', type: 'codex', instruction }], rules,
      createController(options) {
        directories.push(options.directory)
        return {
          deliver(value) { fired.push([instruction, value.eventId]) },
          close() {},
        }
      },
    })
  }
  let instance = await start('old destination')
  try {
    assert.equal((await instance.publish(event('old-msg'))).queued, 1)
    await instance.close()
    instance = await start('new destination')
    assert.equal((await instance.status()).pending, 0)
    assert.equal((await instance.status()).revoked, 1)
    assert.equal((await instance.publish(event('new-msg'))).queued, 1)
    await waitFor(() => fired.length === 1)
    assert.deepEqual(fired, [['new destination', 'new-msg']])
    assert.notEqual(directories[0], directories[1])
  } finally {
    await instance.close()
  }
})

test('ordinary shutdown preserves a queued peer delivery when its host generation closes', async t => {
  const directory = await tempDirectory(t)
  const rules = [rule('peer-rule', 'peer:destination')]
  let active = true
  const first = await createDestinations({ directory, rules, enabled: () => active })
  assert.equal((await first.publish(event('still-authorized'))).queued, 1)
  active = false
  await first.close()
  const restarted = await createDestinations({ directory, rules })
  try {
    const delivery = await restarted.poll('destination')
    assert.equal(delivery.event.eventId, 'still-authorized')
    assert.equal(await restarted.ack('destination', delivery.deliveryId), true)
  } finally {
    await restarted.close()
  }
})

test('MCP target runs on a distinct authorized loopback and tears down subscriptions when disabled', async t => {
  const directory = await tempDirectory(t)
  const port = await freePort()
  const token = randomBytes(32).toString('base64url')
  const secret = 'whsec_' + randomBytes(32).toString('base64')
  const url = 'https://work.example.test/callback'
  const target = { id: 'work', type: 'mcp-events', port, tokenEnv: 'LINXIQ_WORK_TOKEN' }
  const targets = [target]
  const rules = [rule('work-rule', 'work', { contains: 'approved', includeText: true })]
  let enabled = true
  const delivered = []
  const options = {
    directory, targets, rules, enabled: () => enabled, env: { LINXIQ_WORK_TOKEN: token },
    mcpOptions: {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      async transport({ body, verify }) {
        const payload = JSON.parse(body)
        if (verify) return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
        delivered.push(payload)
        return { status: 204 }
      },
    },
  }
  const post = (method, params, bearer = token, path = '/mcp') => fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  let instance = await createDestinations(options)
  try {
    assert.equal((await post('events/list', undefined, 'fake')).status, 401)
    assert.equal((await post('events/list', undefined, token, '/other')).status, 404)
    const discover = await (await post('events/list')).json()
    assert.equal(discover.result.events.length, 1)
    const body = {
      name: scope.name,
      arguments: { plugin_id: scope.pluginId, account_id: scope.accountId, chat_id: scope.chatId },
      delivery: { mode: 'webhook', url, secret },
    }
    const subscription = await (await post('events/subscribe', body)).json()
    assert.ok(subscription.result.id)
    assert.equal((await instance.publish(event('not-matching'))).queued, 0)
    assert.equal((await instance.publish(event('matching', { text: 'approved words', senderId: 'private-sender' }))).queued, 1)
    await waitFor(() => delivered.length === 1)
    assert.equal(delivered[0].data.text, 'approved words')
    assert.ok(!Object.hasOwn(delivered[0].data, 'senderId'))
    enabled = false
    assert.equal((await post('events/list')).status, 503)
    await instance.close()
    instance = await createDestinations(options)
    assert.equal((await instance.publish(event('disabled'))).reason, 'disabled')
    await assert.rejects(post('events/list'))
    assert.deepEqual(await readdir(join(directory, 'plugin-destinations-v1')), [])
    await instance.close()
    enabled = true
    instance = await createDestinations(options)
    await instance.publish(event('after-disable', { text: 'approved' }))
    await waitFor(async () => (await instance.status()).pending === 0)
    await delay(30)
    assert.equal(delivered.length, 1)
  } finally {
    await instance.close()
  }
})

test('bad configuration or a listener collision fails closed and releases any opened listener', async t => {
  const directory = await tempDirectory(t)
  const wrongTarget = () => createDestinations({ directory, targets: [{ id: 'wrong', type: 'unknown' }] })
  await assert.rejects(wrongTarget, /Invalid or duplicate plugin destination/)
  await assert.rejects(createDestinations({ directory, rules: [rule('bad', 'missing')] }), /unknown destination/)
  await assert.rejects(createDestinations({
    directory, rules: [rule('duplicate', 'peer:a'), rule('duplicate', 'peer:b')],
  }), /Invalid or duplicate plugin routing rule/)
  const free = await freePort()
  const occupied = await reservePort()
  try {
    await assert.rejects(createDestinations({
      directory,
      targets: [
        { id: 'one', type: 'mcp-events', port: free, tokenEnv: 'ONE' },
        { id: 'two', type: 'mcp-events', port: occupied.port, tokenEnv: 'TWO' },
      ],
      rules: [rule('first', 'one'), rule('second', 'two')],
      env: { ONE: randomBytes(32).toString('base64url'), TWO: randomBytes(32).toString('base64url') },
    }), { code: 'EADDRINUSE' })
    await assert.rejects(fetch('http://127.0.0.1:' + free + '/mcp'))
  } finally {
    await occupied.close()
  }
})

test('a failed new listener must preserve the previously approved MCP profile and backlog', async t => {
  const directory = await tempDirectory(t)
  const prior = join(directory,'plugin-destinations-v1','a'.repeat(64))
  await mkdir(prior, {recursive:true})
  const queue = join(prior,'mcp-event-state.json')
  await writeFile(queue,'fixture')
  const occupied = await reservePort()
  try {
    await assert.rejects(createDestinations({directory,
      env:{LINXIQ_WORK_TOKEN:randomBytes(32).toString('base64url')},
      targets:[{id:'work',type:'mcp-events',tokenEnv:'LINXIQ_WORK_TOKEN',port:occupied.port}],
      rules:[rule('work-rule','work')],
    }), {code:'EADDRINUSE'})
    assert.equal(await readFile(queue,'utf8'),'fixture')
  } finally { await occupied.close() }
})
