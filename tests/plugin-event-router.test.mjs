import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { pluginBridge } from '../products/linxiq-computer/plugins/bridge.js'
import { createEventRouter } from '../products/linxiq-computer/plugins/event-router.js'

function event(overrides = {}) {
  return {
    eventId: 'message-1', pluginId: 'wechat', name: 'message.received', accountId: 'account-1', chatId: 'allowed-chat',
    timestamp: new Date().toISOString(), text: 'internal question', senderId: 'approved-sender', ...overrides,
  }
}

function rule(ruleId, targetId, overrides = {}) {
  return { id: ruleId, targetId, pluginId: 'wechat', name: 'message.received', accountId: 'account-1', chatId: 'allowed-chat', includeText: false, ...overrides }
}

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-plugin-events-'))
  const file = join(directory, 'plugin-events.json')
  const routers = []
  t.after(async () => {
    for (const router of routers) await router.close()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    directory, file,
    async disk() { return JSON.parse(await readFile(file, 'utf8')) },
    make(options) {
      const router = createEventRouter({ directory, recheckMs: 5, ...options })
      routers.push(router)
      return router
    },
  }
}

async function until(check, message) {
  for (let attempts = 0; attempts < 200; ++attempts) {
    const result = await check()
    if (result) return result
    await sleep(5)
  }
  assert.fail(message)
}

test('按插件、事件、账号、会话与过滤条件精确路由，只发送已批准的字段', async t => {
  const { make, disk } = await workspace(t)
  const router = make({ rules: [
    rule('meta', 'peer:metadata', { contains: 'question', senderId: 'approved-sender' }),
    rule('full', 'peer:full', { includeText: true }),
    rule('ineligible', 'peer:wrong-sender', { includeText: true, senderId: 'another-sender' }),
    rule('wrong-keyword', 'peer:wrong-keyword', { contains: 'QUESTION' }),
    rule('cross-account', 'peer:another-account', { accountId: 'account-2' }),
    rule('other-event', 'peer:documents', { pluginId: 'documents', name: 'document.updated' }),
  ] })
  const source = event({ credential: 'cookie', rawEvent: { password: 'password' }, attachmentPath: 'private.png' })
  assert.deepEqual(await router.publish(source), { accepted: true, queued: 2 })
  const full = await router.poll('full')
  const metadata = await router.poll('metadata')
  const { text, senderId, credential, rawEvent, attachmentPath, ...identifiers } = source
  assert.deepEqual(full.event, { ...identifiers, text, senderId })
  assert.deepEqual(metadata.event, identifiers)
  assert.notEqual(full.deliveryId, metadata.deliveryId)
  for (const peer of ['wrong-sender', 'wrong-keyword', 'another-account', 'not-an-agent']) assert.equal(await router.poll(peer), null)
  const serialized = JSON.stringify(await disk())
  for (const secret of [credential, rawEvent.password, attachmentPath]) assert.ok(!serialized.includes(secret))

  for (const overrides of [{ pluginId: 'other-plugin' }, { name: 'message.edited' }, { accountId: 'account-3' }, { chatId: 'forbidden-chat' }]) {
    assert.deepEqual(await router.publish(event(overrides)), { accepted: true, reason: 'unmatched', queued: 0 })
  }
  assert.deepEqual(await router.publish(event({ pluginId: 'documents', name: 'document.updated' })), { accepted: true, queued: 1 })
  assert.equal((await router.poll('documents')).event.name, 'document.updated')
})

test('验证标识和时间，拒绝回显、过期和未来事件；持久隔离去重并拒绝二次对等转发', async t => {
  const { make } = await workspace(t)
  let rules = [rule('peer', 'peer:agent')]
  const first = make({ rules: () => rules })
  const source = event()
  for (const overrides of [
    { fromMe: true }, { direction: 'outbound' }, { isBot: true }, { text: '好'.repeat(6000) }, { name: '*' },
    { eventId: 'contains space' }, { timestamp: '2026-02-30T12:00:00Z' },
  ]) assert.deepEqual(await first.publish(event(overrides)), { accepted: false, reason: 'invalid' })
  for (const offset of [-2 * 60 * 60_000, 2 * 60_000]) {
    assert.deepEqual(await first.publish(event({ timestamp: new Date(Date.now() + offset).toISOString() })), { accepted: false, reason: 'expired' })
  }
  assert.deepEqual(await first.publish(source), { accepted: true, queued: 1 })
  const unrelated = { ...source, chatId: 'new-chat' }
  assert.equal((await first.publish(unrelated)).reason, 'unmatched')
  await first.close()

  rules.push(rule('now-installed', 'peer:agent', { chatId: 'new-chat' }), rule('local', 'local:agent'))
  const deliveries = []
  const router = make({ rules: () => rules, deliver: (...args) => deliveries.push(args) })
  assert.equal((await router.publish({ ...source, timestamp: new Date().toISOString(), text: 'changed text' })).reason, 'duplicate')
  assert.equal((await router.publish(unrelated)).reason, 'duplicate')
  const relayed = event({ eventId: 'remote-message-2' })
  assert.deepEqual(await router.publish(relayed, { fromPeer: true }), { accepted: true, queued: 1 })
  assert.equal((await router.publish(relayed, { fromPeer: true })).reason, 'duplicate')
  await until(() => deliveries.length === 1, '没有本机投递')
  assert.equal(deliveries[0][0], 'local:agent')
  const onlyPeerDelivery = await router.poll('agent')
  assert.equal(onlyPeerDelivery.event.eventId, source.eventId)
  assert.equal(await router.poll('agent'), null)
})

test('轮询正好在租约到期那一刻醒来，也会把事件再给一次，不提前说没有', async t => {
  const { make } = await workspace(t)
  const router = make({ rules: [rule('a', 'peer:agent-a')], peerLeaseMs: 200 })
  // The time goes on by a millisecond whenever it is read, so that the lease runs out between two looks at it.
  let clock = Date.now()
  t.mock.method(Date, 'now', () => ++clock)
  await router.publish(event({ timestamp: new Date(clock).toISOString() }))
  const first = await router.poll('agent-a')
  assert.ok(first)
  for (let before = 1; before <= 12; before++) {
    clock += 200 - before
    assert.deepEqual(await router.poll('agent-a', { waitMs: 1000 }), first, `looked at ${before} ms before`)
  }
})

test('对等轮询按鉴权身份隔离，支持等待与取消，租约和确认跨重启持久', async t => {
  const { make, disk } = await workspace(t)
  const rules = [rule('a', 'peer:agent-a'), rule('b', 'peer:agent-b', { accountId: 'account-2' })]
  const router = make({ rules, peerLeaseMs: 200 })
  const controller = new AbortController()
  const cancelled = router.poll('agent-b', { waitMs: 5000, signal: controller.signal })
  controller.abort()
  assert.equal(await cancelled, null)
  const waiting = router.poll('agent-a', { waitMs: 1000 })
  assert.equal((await router.publish(event())).queued, 1)
  const delivery = await waiting
  assert.ok(delivery.deliveryId)
  assert.equal(await router.poll('agent-b'), null)
  assert.equal(await router.ack('agent-b', delivery.deliveryId), false)
  assert.equal(await router.poll('agent-a'), null)
  await router.close()

  const restored = make({ rules, peerLeaseMs: 200 })
  const repeated = await restored.poll('agent-a', { waitMs: 1000 })
  assert.deepEqual(repeated, delivery)
  assert.equal(await restored.ack('agent-a', delivery.deliveryId), true)
  assert.equal(await restored.ack('agent-a', delivery.deliveryId), true)
  assert.equal(await restored.ack('agent-b', delivery.deliveryId), false)
  assert.equal(await restored.poll('agent-a'), null)
  assert.equal((await restored.status()).delivered, 1)
  assert.equal((await disk()).pending.length, 0)
})

test('领取时可以要更长的租约：Agent 两次调用之间确认得晚，也不会被重复投递', async t => {
  const { make } = await workspace(t)
  const router = make({ rules: [rule('1', 'peer:one')], peerLeaseMs: 20 })
  await router.publish(event())
  const first = await router.poll('one', { leaseMs: 60_000 })
  assert.ok(first)
  assert.equal(await router.poll('one', { waitMs: 80, leaseMs: 60_000 }), null)
  assert.equal(await router.ack('one', first.deliveryId), true)
})

test('本机明确的可重试失败用同一投递 ID，未知结果持久记录，慢规则不阻塞其余规则', async t => {
  const { make, disk } = await workspace(t)
  const calls = new Map()
  const rules = [
    rule('slow', 'local:slow', { includeText: true }), rule('retry', 'local:retry'), rule('unknown', 'local:unknown', { includeText: true }),
  ]
  let stopped = false
  const router = make({
    rules, retryBaseMs: 5, deliveryTimeoutMs: 5000,
    async deliver(targetId, incoming, deliveryId, { signal }) {
      if (!calls.has(targetId)) calls.set(targetId, [])
      calls.get(targetId).push(deliveryId)
      if (targetId === 'local:slow') await new Promise(resolve => signal.addEventListener('abort', () => { stopped = true; resolve() }, { once: true }))
      if (targetId === 'local:retry' && calls.get(targetId).length === 1) throw Object.assign(new Error('not accepted'), { retryable: true })
      if (targetId === 'local:unknown') throw new Error(`untrusted error with ${incoming.text}`)
      if (targetId === 'local:retry') assert.equal(incoming.text, undefined)
    },
  })
  assert.deepEqual(await router.publish(event()), { accepted: true, queued: 3 })
  await until(async () => {
    const status = await router.status()
    return status.delivered === 1 && status.unknown === 1
  }, '可重试与未知状态没有按预期结算')
  assert.equal(calls.get('local:retry').length, 2)
  assert.equal(new Set(calls.get('local:retry')).size, 1)
  assert.equal(calls.get('local:unknown').length, 1)
  assert.equal(stopped, false)
  await router.close()
  assert.equal(stopped, true)
  const saved = await disk()
  assert.equal(saved.pending.length, 0)
  assert.equal(saved.audit.filter(entry => entry.outcome === 'unknown').length, 2)
  assert.ok(!JSON.stringify(saved).includes('internal question'))
  assert.ok(!JSON.stringify(saved).includes('untrusted error'))

  const restored = make({ rules, deliver: () => assert.fail('不能自动重投未知结果') })
  assert.deepEqual(await restored.publish(event()), { accepted: true, reason: 'duplicate', queued: 0 })
  assert.equal((await restored.status()).unknown, 2)
})

test('进程在本机投递期间中断后，有不确定结果的任务不会自动重投', async t => {
  const { directory, make, disk } = await workspace(t)
  const source = new URL('../products/linxiq-computer/plugins/event-router.js', import.meta.url).href
  const rules = [rule('crash', 'local:crash', { includeText: true })]
  const childCode = `
    import { createEventRouter } from ${JSON.stringify(source)}
    const timeout = setTimeout(() => process.exit(2), 3000)
    const router = createEventRouter({ directory: process.argv[1], rules: ${JSON.stringify(rules)}, deliver() {
      clearTimeout(timeout)
      process.exit(27)
    } })
    const source = ${JSON.stringify(event())}
    const accepted = await router.publish(source)
    if (!accepted.accepted) process.exit(3)
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, directory], { windowsHide: true, stdio: 'ignore' })
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  assert.equal(exit, 27)
  assert.equal((await disk()).pending[0].phase, 'sending')
  let replayed = false
  const router = make({ rules, deliver() { replayed = true } })
  assert.equal((await router.status()).unknown, 1)
  assert.equal((await router.status()).pending, 0)
  await sleep(20)
  assert.equal(replayed, false)
  assert.ok(!JSON.stringify(await disk()).includes('internal question'))
})

test('过载背压保持提交完整，撤权或禁用会清理内容且不会执行旧队列', async t => {
  const { make, disk } = await workspace(t)
  let enabled = true
  let granted = true
  let rules = [rule('a', 'peer:agent-a', { includeText: true }), rule('b', 'peer:agent-b')]
  const options = { rules: () => rules, enabled: () => enabled, isTargetAuthorized: () => granted, maxPending: 1, maxReceipts: 2 }
  const first = make(options)
  const source = event()
  assert.deepEqual(await first.publish(source), { accepted: false, reason: 'full' })
  assert.equal((await first.status()).receipts, 0)

  rules.pop()
  assert.equal((await first.publish(source)).queued, 1)
  assert.equal((await first.status()).receipts, 1)
  assert.equal((await first.publish(event({ eventId: 'message-2' }))).reason, 'full')
  const pending = (await disk()).pending[0]
  assert.equal(await first.ack('agent-a', pending.deliveryId), false)
  await first.close()

  granted = false
  const restored = make(options)
  assert.equal(await restored.poll('agent-a'), null)
  assert.equal((await restored.status()).revoked, 1)
  assert.ok(!JSON.stringify(await disk()).includes(source.text))
  granted = true
  assert.equal((await restored.publish(source)).reason, 'duplicate')
  assert.equal((await restored.publish(event({ eventId: 'message-2' }))).queued, 1)
  enabled = false
  assert.equal((await restored.publish(event({ eventId: 'message-3' }))).reason, 'disabled')
  assert.equal((await restored.status()).revoked, 2)
  enabled = true
  assert.equal(await restored.poll('agent-a'), null)
  assert.equal((await restored.publish(event({ eventId: 'message-3' }))).reason, 'full')
})

test('变更规则立即作废旧负载；破损的状态文件保留现场并拒绝接纳', async t => {
  const { make, file, disk } = await workspace(t)
  const rules = [rule('same-id', 'peer:agent', { includeText: true })]
  const first = make({ rules })
  assert.equal((await first.publish(event())).queued, 1)
  rules[0].includeText = false
  assert.equal(await first.poll('agent'), null)
  assert.ok(!JSON.stringify(await disk()).includes('internal question'))
  await first.close()

  const broken = '{ invalid state with sensitive text'
  await writeFile(file, broken)
  const restored = make({ rules })
  assert.deepEqual(await restored.status(), { enabled: false, storageError: true })
  assert.deepEqual(await restored.publish(event()), { accepted: false, reason: 'storage' })
  assert.equal(await restored.poll('agent'), null)
  assert.equal(await readFile(file, 'utf8'), broken)
})

test('撤销本机目标会中止进行中的投递，待处理的对等事件到期后移除', async t => {
  const { make, disk } = await workspace(t)
  const rules = [rule('slow', 'local:slow', { includeText: true }), rule('peer', 'peer:agent', { includeText: true })]
  let granted = true
  let started = false
  let aborted = false
  const router = make({
    rules, maxEventAgeMs: 400,
    isTargetAuthorized: targetId => targetId !== 'local:slow' || granted,
    deliver(_targetId, _event, _id, { signal }) {
      started = true
      return new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
    },
  })
  assert.equal((await router.publish(event())).queued, 2)
  await until(() => started, '本机目标未收到投递')
  granted = false
  await until(() => aborted, '已撤权的本机投递未收到取消信号')
  assert.equal((await router.status()).unknown, 1)
  await until(async () => (await router.status()).expired === 1, '对等投递未到期')
  assert.equal(await router.poll('agent'), null)
  assert.ok(!JSON.stringify(await disk()).includes('internal question'))
})

test('默认路由（fallback）与按会话自定义路由、屏蔽（drop）优先级正确', async t => {
  const { make } = await workspace(t)
  const rules = [
    rule('default-all', 'peer:agent-default', { chatId: '*', includeText: true, fallback: true }),
    rule('vip-chat', 'peer:agent-vip', { chatId: 'chat:vip', includeText: true }),
    rule('muted-chat', 'drop', { chatId: 'chat:muted', includeText: false }),
  ]
  const router = make({ rules })

  // 1. 普通会话命中默认路由
  const normal = await router.publish(event({ eventId: 'e-normal', chatId: 'chat:normal', text: 'hello normal' }))
  assert.deepEqual(normal, { accepted: true, queued: 1 })
  const normalDelivery = await router.poll('agent-default')
  assert.equal(normalDelivery?.event?.chatId, 'chat:normal')
  assert.equal(await router.poll('agent-vip'), null)

  // 2. 指定会话命中自定义路由，不重复投递给默认路由
  const vip = await router.publish(event({ eventId: 'e-vip', chatId: 'chat:vip', text: 'hello vip' }))
  assert.deepEqual(vip, { accepted: true, queued: 1 })
  const vipDelivery = await router.poll('agent-vip')
  assert.equal(vipDelivery?.event?.chatId, 'chat:vip')
  assert.equal(await router.poll('agent-default'), null)

  // 3. 显式屏蔽会话（drop）压制默认路由，不向任何目标投递
  const muted = await router.publish(event({ eventId: 'e-muted', chatId: 'chat:muted', text: 'noise' }))
  assert.deepEqual(muted, { accepted: true, reason: 'dropped', queued: 0 })
  assert.equal(await router.poll('agent-default'), null)
  assert.equal(await router.poll('agent-vip'), null)
})

test('给 AI 公司的事件：灵栖自己来取，没说收好就再给，也过得了重启；说永远不收就不再给；别的接收方不受影响', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const { make, disk } = await workspace(t), company = '0a1b2c3d-0000-4000-8000-000000000001', handed = []
  const options = { rules: [rule('c', `company:${company}`, { includeText: true }), rule('l', 'local')], deliver: async (...given) => { handed.push(given) }, peerLeaseMs: 40 }
  const router = make(options)
  assert.deepEqual(await router.publish(event()), { accepted: true, queued: 2 })
  const first = await router.companyNext()
  assert.deepEqual([first.company, first.event.text, first.event.senderId], [company, 'internal question', 'approved-sender'])
  assert.equal(await router.companyNext(), null, 'lent for a while'); assert.equal(router.companyDue(), false)
  assert.equal(await router.poll(company), null, 'no Agent gets it'); assert.equal(await router.ack(company, first.deliveryId), false)
  await until(() => handed.length, 'the other receiver'); t.mock.timers.tick(50); assert.equal(router.companyDue(), true); await router.close()

  const after = make(options), again = await after.companyNext()
  assert.equal(again.deliveryId, first.deliveryId); assert.equal(handed.length, 1)
  assert.equal(await after.companySettled(again.deliveryId, true), true); assert.equal(await after.companySettled(again.deliveryId, true), false)
  await after.publish(event({ eventId: 'message-2' })); await after.companySettled((await after.companyNext()).deliveryId, false)
  const { delivered, failed, pending } = await after.status(); await until(async () => (await after.status()).delivered === 3, 'all settled')
  assert.equal(failed, 1); assert.ok(delivered >= 2 && pending <= 1); assert.ok(!JSON.stringify(await disk()).includes('internal question'))
})

test('写错的公司编号不算目标', async t => {
  const { make } = await workspace(t), router = make({ rules: [rule('c', 'company:nonsense')], deliver: async () => assert.fail('nobody') })
  assert.equal((await router.publish(event())).reason, 'unmatched')
})

test('一家公司送不到，不耽误另一家的：它剩下的等下一轮', async t => {
  const { make } = await workspace(t), [away, there] = [1, 2].map(n => `0a1b2c3d-0000-4000-8000-00000000000${n}`), asked = []
  const router = make({ rules: [rule('a', `company:${away}`), rule('b', `company:${there}`, { chatId: 'other' })], peerLeaseMs: 20 })
  const session = async ({ kind, act, params }) => kind === 'companyEvents' ? act === 'next' ? router.companyNext(params.except) : router.companySettled(params.deliveryId, params.taken) : {}
  // Each try at the one that is away lasts longer than an event is lent for: what was lent first is due again by then.
  const bridge = pluginBridge({ session, identity: () => ['test'], allowed: () => true, freshAllows: async () => true, isEnabled: () => true,
    companies: { list: async () => [], async take({ company }) { asked.push(company); if (asked.length > 20) throw Object.assign(new Error('given up'), { never: true }); if (company === away) { await sleep(40); throw new Error('no answer') } } } })
  t.after(() => bridge.close())
  for (const eventId of ['1', '2', '3']) await router.publish(event({ eventId }))
  await router.publish(event({ eventId: '4', chatId: 'other' }))
  await bridge.handleResourceNotification({ method: 'linxiq/company-event' })
  assert.deepEqual(asked, [away, there]); assert.equal((await router.status()).pending, 3)
})
