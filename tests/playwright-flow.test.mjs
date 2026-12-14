import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseFlowRunner, connectFlowTab } from '../products/linxiq-computer/playwright-flow.js'

test('normal Agent flows choose Playwright but sensitive operations do not', () => {
  const steps = [{ action: 'open', url: 'https://example.test/' }], profile = { id: 'agent-aabbcd' }
  assert.equal(chooseFlowRunner({ profile, steps }), 'playwright')
  assert.equal(chooseFlowRunner({ profile, steps, requested: 'extension' }), 'extension')
  assert.equal(chooseFlowRunner({ profile, steps, privateProfile: true }), 'extension')
  assert.equal(chooseFlowRunner({ steps }), 'extension')
  assert.throws(() => chooseFlowRunner({ steps, requested: 'playwright' }), /需要使用扩展/)
  for (const step of [{ action: 'person' }, { action: 'fill', text: { secret: '示例账号', field: 'username' } }, { irreversible: 'payment' }]) {
    assert.equal(chooseFlowRunner({ profile, steps: [...steps, step] }), 'extension')
  }
})

test('the built-in runner refuses any off-computer CDP endpoint before connecting', async () => {
  await assert.rejects(connectFlowTab('ws://192.0.2.12/devtools/browser/a', 'fixture-tab'), /只连接本机/)
  await assert.rejects(connectFlowTab('https://localhost/', 'fixture-tab'), /只连接本机/)
})
