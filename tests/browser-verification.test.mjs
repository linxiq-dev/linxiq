import test from 'node:test'
import assert from 'node:assert/strict'
import { createBrowserVerification } from '../products/linxiq-computer/browser-verification.js'

const id = '00112233-4455-6677-8899-aabbccddeeff'
const invite = { kind: 'handoff', body: '请填写测试码', data: { id, screen: 'browser:task', needsCode: true, url: 'https://example.test/', expiresAt: 1000 } }

test('the verification broker forwards a single answer without retaining it in metadata', async () => {
  const views = [], connections = []
  let complete
  const wait = new Promise(resolve => { complete = resolve })
  const broker = createBrowserVerification({ now: () => 10, show: info => views.push(info),
    call: async (browser, { id: received, session, value }) => { connections.push({ browser, received, session, valid: value === 'fixture-only' }); await wait } })
  broker.event('chrome-agent-aabbcc', invite)
  const first = broker.answer(id, 'fixture-only')
  await assert.rejects(broker.answer(id, 'fixture-only'), /已结束或正在处理/)
  assert.deepEqual(connections, [{ browser: 'chrome-agent-aabbcc', received: id, session: 'task', valid: true }])
  assert.ok(views.every(info => !Object.hasOwn(info ?? {}, 'value')))
  complete()
  assert.deepEqual(await first, { accepted: true })
  assert.equal(views.at(-1), null)
})

test('a popup completing the same extension request closes the other surfaces without a value', () => {
  const broker = createBrowserVerification({ now: () => 10, call: async () => assert.fail('nothing to fill') })
  broker.event('chrome-agent-aabbcc', invite)
  broker.event('chrome-other', { kind: 'handoff.completed', data: { id } })
  assert.equal(broker.status(id).id, id)
  broker.event('chrome-agent-aabbcc', { kind: 'handoff.completed', data: { id } })
  assert.equal(broker.status(id), null)
})
