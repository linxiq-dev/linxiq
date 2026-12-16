import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { holdSubscriptions, keepSubscriptions, TOOLS_CHANGED, UPDATED } from '../products/linxiq-computer/resource-watch.js'

const fail = code => Object.assign(new Error(code), { code })
function setting({ ready } = {}) {
  const asked = [], told = [], meets = new Map()
  const held = holdSubscriptions({ retryMs: [5, 20], ready, onEvent: event => told.push(event.uri), unsubscribe: async (...args) => { asked.push(`-${args[2]}`) },
    subscribe: async (deviceId, connector, uri) => { asked.push(uri); const met = meets.get(uri)?.shift(); if (met) throw met } })
  return { held, asked, told, meets }
}

test('lost with linxiq here, subscriptions are made again once it is back: one that ended, one given up and one slow computer aside', async () => {
  let back = false
  const { held, asked, told, meets } = setting({ ready: async () => back })
  for (const [device, uri] of [['off', 'a'], ['pc', 'b'], ['pc', 'c'], ['pc', 'd']]) await held.subscribe(device, 'plugin:x', uri)
  asked.length = 0
  meets.set('a', [fail('HOST_OFFLINE'), fail('HOST_OFFLINE')]); meets.set('c', [fail('PERMISSION_DENIED')])
  held.lost()
  await held.unsubscribe('pc', 'plugin:x', 'd')
  await delay(40)
  assert.deepEqual(asked, ['-d'], 'nothing is tried while linxiq here is away')
  back = true
  await delay(150)
  assert.deepEqual(told, ['b', 'a'])
  assert.deepEqual(asked, ['-d', 'a', 'b', 'c', 'a', 'a'])
  // The one that ended is not made again with the next loss.
  asked.length = 0
  held.lost()
  await delay(60)
  assert.deepEqual(asked.sort(), ['a', 'b'])
  held.close()
})

test('told to read again once, when the computer said so already or the stream broke a second time meanwhile', async () => {
  const told = []
  let answer
  const held = holdSubscriptions({ retryMs: [5, 20], onEvent: event => told.push(event.uri), unsubscribe: async () => {}, subscribe: () => new Promise(resolve => { answer = resolve }) })
  const first = held.subscribe('pc', 'plugin:x', 'a'); answer(); await first
  held.lost(); await delay(5)
  held.event({ method: UPDATED, uri: 'a' })
  answer(); await delay(10)
  assert.deepEqual(told, ['a'])
  held.lost(); await delay(5)
  const before = answer
  held.lost(); before(); await delay(30)
  assert.deepEqual(told, ['a'], 'the answer was about the stream that is gone')
  answer(); await delay(10)
  assert.deepEqual(told, ['a', 'a'])
  held.close()
})

test('given up while it is still being subscribed, it is not made again later', async () => {
  const asked = []
  let answer
  const held = holdSubscriptions({ retryMs: [5, 20], onEvent: () => {}, unsubscribe: async () => {}, subscribe: (device, connector, uri) => { asked.push(uri); return new Promise(resolve => { answer = resolve }) } })
  const first = held.subscribe('pc', 'plugin:x', 'a')
  await held.unsubscribe('pc', 'plugin:x', 'a')
  answer(); await first
  held.lost(); await delay(40)
  assert.deepEqual(asked, ['a'])
  held.close()
})

test('linxiq here starting again is waited for each time, whatever another computer still keeps waiting', async () => {
  const since = []
  const { held, meets } = setting({ ready: async at => { since.push(at); return true } })
  await held.subscribe('off', 'plugin:x', 'a')
  meets.set('a', Array.from({ length: 1000 }, () => fail('HOST_OFFLINE')))
  held.lost(); await delay(40)
  const again = Date.now()
  held.lost(); await delay(40)
  assert.ok(since.at(-1) >= again, 'counted from this time, not from the first')
  held.close()
})

test('a computer that does not answer keeps only its own subscriptions waiting', async () => {
  const told = []
  let silent = false
  const held = holdSubscriptions({ retryMs: [5, 20], onEvent: event => told.push(event.uri), unsubscribe: async () => {},
    subscribe: async device => { if (silent && device === 'silent') await new Promise(() => {}) } })
  await held.subscribe('silent', 'plugin:x', 'a'); await held.subscribe('pc', 'plugin:y', 'b')
  silent = true
  held.lost(); await delay(40)
  assert.deepEqual(told, ['b'])
  held.close()
})

/** A link controller whose connections and answers the test makes. */
function links({ refuse = () => undefined } = {}) {
  const asked = [], told = []
  const link = { now: undefined, keep() {}, drop() {}, connect: async () => link.now,
    async mcp(deviceId, connector, method, { uri }) { const { client } = await this.connect(deviceId); asked.push([client.name, method.split('/')[1], uri]); const error = refuse(client, method, uri); if (error) throw error; return {} } }
  const make = name => {
    const hears = [], closes = []
    const client = { name, isClosed: false, onEvent: fn => hears.push(fn), onClose: fn => closes.push(fn), say: payload => hears.forEach(fn => fn(payload)), close: async () => { client.isClosed = true; closes.forEach(fn => fn()) } }
    return { client }
  }
  const kept = keepSubscriptions({ open: async () => link, retryMs: [5, 20], onEvent: event => told.push(event.method) })
  kept.follow(link)
  return { link, kept, make, asked, told }
}

test('a link that was opened late and closed at once does not silence the one in use', async () => {
  const { link, kept, make, told } = links(), used = link.now = make('used'), late = make('late')
  link.keep('pc', Promise.resolve(used)); await delay(1)
  link.keep('pc', Promise.resolve(late)); await delay(1)
  await late.client.close(); await delay(1)
  used.client.say({ event: 'link.tools', data: {} })
  assert.deepEqual(told, [TOOLS_CHANGED])
  kept.close()
})

test('given up while the computer refuses to confirm it: the computer is told', async () => {
  let no
  const { link, kept, make, asked } = links({ refuse: (client, method) => method === 'resources/subscribe' ? no : undefined })
  link.now = make('one')
  await kept.subscribe('window', 'pc', 'plugin:x', 'a')
  no = Object.assign(new Error('busy'), { code: -32000 })
  const again = kept.subscribe('window', 'pc', 'plugin:x', 'a').catch(error => error.code)
  await kept.unsubscribe('window', 'pc', 'plugin:x', 'a')
  assert.equal(await again, -32000)
  await delay(10)
  assert.deepEqual(asked.at(-1), ['one', 'unsubscribe', 'a'])
  assert.equal(kept.size, 0)
  kept.close()
})

test('a computer whose person sent this Agent away is not asked once for every subscription', async () => {
  let no
  const { link, kept, make, asked } = links({ refuse: () => no })
  const first = link.now = make('one')
  for (let i = 0; i < 100; i++) await kept.subscribe('window', 'pc', 'plugin:x', `n${i}`)
  no = fail('DISCONNECTED_BY_OWNER')
  asked.length = 0
  link.now = make('two')
  await first.client.close()
  await delay(3)
  assert.ok(asked.length > 0 && asked.length <= 8, `${asked.length} requests`)
  assert.equal(kept.size, 100)
  kept.close()
})
