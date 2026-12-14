import assert from 'node:assert/strict'
import test from 'node:test'
import { checkFlow } from '../products/linxiq-browser/src/flow.js'
import { runControl } from '../products/linxiq-browser/src/flow-controls.js'
import { exportFlow } from '../products/linxiq-computer/flow-export.js'

const base = { name: '检查列表', sites: ['example.test'] }
const candidate = { role: 'button', name: '下一页' }
const step = { action: 'repeatUntil', target: candidate }
const make = extra => ({ ...base, steps: [{ action: 'open', url: 'https://example.test/' }, extra] })

test('controls reject unlimited loops, payment, and unnamed extraction fields', () => {
  assert.equal(checkFlow(make(step)).steps[1].maxIterations, 10)
  assert.throws(() => checkFlow(make({ ...step, maxIterations: 21 })), /上限/)
  assert.throws(() => checkFlow(make({ ...step, target: { name: '付款' } })), /付款/)
  assert.throws(() => checkFlow(make({ action: 'extract', selector: 'li', fields: {} })), /行选择器/)
  assert.match(exportFlow(make(step), 'playwright'), /attempt < 10/)
  assert.match(exportFlow(make({ action: 'extract', selector: 'li', fields: { title: '' } }), 'playwright'), /reads.push\(JSON.stringify\(rows\)\)/)
})

test('control stops on no target and never clicks beyond the limit', async () => {
  let clicks = 0
  const options = { ready: async () => clicks < 4 ? 'next' : undefined, click: async () => { clicks++ } }
  assert.deepEqual(await runControl({ ...step, maxIterations: 2 }, options), { clicks: 2, limitReached: true })
  assert.deepEqual(await runControl({ ...step, maxIterations: 4 }, options), { clicks: 2, limitReached: false })
  assert.deepEqual(await runControl({ action: 'ifExists' }, options), { clicks: 0 })
})
