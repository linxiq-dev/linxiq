import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { holdSubscriptions, UPDATED } from '../products/linxiq-computer/resource-watch.js'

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
