import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createEventRouter } from '../products/linxiq-computer/plugins/event-router.js'
import { isPluginEventSourceDeviceId, listenForPluginEvents } from '../products/linxiq-computer/plugins/listen.js'

const sourceDeviceId = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const firstDelivery = 'd72712bc-08f7-4545-804c-c8a7e66abbae'
const secondDelivery = '03297071-a764-4eb0-baef-57a07cbb887c'
const thirdDelivery = 'f08feb99-f93b-4f33-acb7-05d201008ac1'
const privateText = '正文不应出现在日志'
const rule = { pluginId: 'wechat', name: 'message.received', accountId: 'alice', chatId: 'approved-chat', includeText: true }
const config = {
  targets: [], rules: [{ ...rule, id: 'local', targetId: 'local:agent' }, { ...rule, id: 'peer', targetId: 'peer:another' }],
}
const event = (eventId = 'message-one') => ({
  eventId, pluginId: rule.pluginId, name: rule.name, accountId: rule.accountId, chatId: rule.chatId,
  timestamp: new Date().toISOString(), text: privateText,
})

test('监听仅接收 Remote 协议中的稳定设备 ID，坏地址在建立目标前拒绝', async () => {
  assert.equal(isPluginEventSourceDeviceId(sourceDeviceId), true)
  assert.equal(isPluginEventSourceDeviceId(firstDelivery), true)
  const bad = ['Laptop', 'peer:' + firstDelivery, '../' + sourceDeviceId, ` ${sourceDeviceId}`, `${sourceDeviceId}\n`, 'cccccccc-cccc-cccc-cccc-cccccccccccc']
  for (const device of bad) {
    assert.equal(isPluginEventSourceDeviceId(device), false)
    await assert.rejects(listenForPluginEvents({ sourceDeviceId: device, createDestinations: () => assert.fail('创建了目标') }), /stable device ID/)
  }
})

test('先持久接纳再确认，确认断线后对同一交付重试并由目标去重', { timeout: 3000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-plugin-listen-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const controller = new AbortController()
  t.after(() => controller.abort())
  const incoming = event()
  const requests = []
  const statesOnAck = []
  const outcomes = []
  const deliveries = []
  const logs = []
  let pulls = 0

  await listenForPluginEvents({
    sourceDeviceId, directory, config, signal: controller.signal, log: line => logs.push(line),
    async createDestinations(options) {
      const router = createEventRouter({ ...options, recheckMs: 5, deliver: (...args) => deliveries.push(args) })
      return {
        async publish(value, parameters) {
          const outcome = await router.publish(value, parameters)
          outcomes.push(outcome)
          return outcome
        },
        close: () => router.close(),
      }
    },
    link: { async mcp(device, connector, method, params, options) {
      requests.push({ device, connector, method, params, signal: options.signal })
      if (method === 'events/next') {
        if (++pulls <= 2) return { deliveryId: firstDelivery, event: incoming }
        controller.abort()
        return { idle: true }
      }
      const state = JSON.parse(await readFile(join(directory, 'plugin-events.json'), 'utf8'))
      statesOnAck.push(state)
      if (statesOnAck.length === 1) throw new Error(`connection lost: ${privateText}`)
      return { accepted: true }
    } },
  })

  assert.deepEqual(outcomes, [{ accepted: true, queued: 1 }, { accepted: true, reason: 'duplicate', queued: 0 }])
  assert.deepEqual(statesOnAck.map(state => state.receipts.length), [1, 1])
  assert.deepEqual(requests.map(({ method, params }) => [method, params]), [
    ['events/next', { waitMs: 20_000 }], ['events/ack', { deliveryId: firstDelivery }],
    ['events/next', { waitMs: 20_000 }], ['events/ack', { deliveryId: firstDelivery }], ['events/next', { waitMs: 20_000 }],
  ])
  assert.ok(requests.every(({ device, connector, signal }) => device === sourceDeviceId && connector === 'plugin:events' && signal === controller.signal))
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0][0], 'local:agent')
  assert.equal(logs.length, 1)
  assert.ok(!logs[0].includes(privateText))
})

test('过载保留源交付，无本机规则或事件过期时确认并继续拉取', { timeout: 3000 }, async t => {
  const controller = new AbortController()
  t.after(() => controller.abort())
  const pulled = [firstDelivery, firstDelivery, secondDelivery, thirdDelivery]
  const outcomes = [
    { accepted: false, reason: 'full' }, { accepted: true, queued: 1 },
    { accepted: true, reason: 'unmatched', queued: 0 }, { accepted: false, reason: 'expired' },
  ]
  const acknowledgments = []
  const received = []
  const closed = []
  await listenForPluginEvents({
    sourceDeviceId, directory: 'ignored-in-test', config, signal: controller.signal,
    createDestinations: async () => ({
      async publish(value, options) { received.push([value.eventId, options]); return outcomes.shift() },
      async close() { closed.push(true) },
    }),
    link: { async mcp(_device, _connector, method, params) {
      if (method === 'events/ack') { acknowledgments.push(params.deliveryId); return { accepted: true } }
      const deliveryId = pulled.shift()
      if (deliveryId) return { deliveryId, event: event(deliveryId) }
      controller.abort()
      return { idle: true }
    } },
  })
  assert.deepEqual(received, [firstDelivery, firstDelivery, secondDelivery, thirdDelivery].map(id => [id, { fromPeer: true }]))
  assert.deepEqual(acknowledgments, [firstDelivery, secondDelivery, thirdDelivery])
  assert.deepEqual(closed, [true])
})

test('中止会停止等待中的连接并关闭本机目标，畸形交付不进入路由或确认', { timeout: 3000 }, async () => {
  const controller = new AbortController()
  const calls = []
  let connectStarted
  const started = new Promise(resolve => { connectStarted = resolve })
  const run = listenForPluginEvents({
    sourceDeviceId, directory: 'ignored-in-test', config, signal: controller.signal,
    createDestinations: async () => ({ publish: () => calls.push('publish'), close: () => calls.push('close') }),
    link: { mcp(_device, _connector, method) {
      calls.push(method)
      if (calls.length === 1) return { deliveryId: 'invalid id', event: event() }
      connectStarted()
      return new Promise(() => {})
    } },
  })
  await started
  controller.abort()
  await run
  assert.deepEqual(calls, ['events/next', 'events/next', 'close'])
})
