import test from 'node:test'
import assert from 'node:assert/strict'
import { mixedSteps } from '../products/linxiq-computer/browser-desktop.js'

const reply = (value, isError = false) => ({ message: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError } : {}) } } })
const call = steps => ({ jsonrpc: '2.0', id: 'm1', method: 'tools/call', params: { name: 'browser', arguments: { session: 'job', action: 'steps', steps, conversation: { id: 'c1' } }, _meta: { x: 1, 'linxiq.com/requestId': 'request-id-r9' } } })

test('steps with a desktop step: the page parts to the browser, the window part to the desktop, one answer in order', async () => {
  const sent = []
  const relay = async (connector, message) => {
    sent.push({ connector, args: message.params.arguments, name: message.params.name, meta: message.params._meta })
    const args = message.params.arguments
    if (connector === 'computer') return reply({ device: 'DESK-PC', ok: true, tool: 'run_steps', text: 'Ran 1 step; the dialog closed.' })
    if (args.action === 'window') return reply({ success: true, window: { title: '测试页' }, desktop: { device: 'DESK-PC', pid: 41, window_id: 7, title: '测试页 - Edge' } })
    return reply({ success: true, completed: args.steps.length, total: args.steps.length, steps: args.steps.map((step, i) => ({ step: i + 1, action: step.action, ok: true })),
      page: { url: 'http://127.0.0.1/x', title: '测试页' }, ...(args.observe === false ? {} : { changes: 'Nothing on the page changed.' }) })
  }
  const answer = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: call([{ action: 'open', url: 'http://127.0.0.1/x' }, { action: 'click', target: { name: '打印' } },
    { action: 'desktop', desktop: [{ tool: 'click', args: { role: 'button', name: '取消' } }] }, { action: 'wait', waitFor: { text: '好' } }]), relay })).message.result.content[0].text)
  assert.equal(answer.success, true)
  assert.deepEqual(answer.steps.map(item => [item.step, item.action, item.ok]), [[1, 'open', true], [2, 'click', true], [3, 'desktop', true], [4, 'wait', true]])
  assert.equal(answer.changes, 'Nothing on the page changed.')
  assert.equal(answer.reads.find(read => read.action === 'desktop').result, 'Ran 1 step; the dialog closed.')
  // The first browser part does not look at the page; the last one does. The desktop step acts on the session's window.
  assert.equal(sent[0].args.observe, false)
  assert.equal(sent[1].args.action, 'window')
  // Each part has a request id of its own: a browser answers one it has seen with that answer again.
  assert.equal(new Set(sent.map(item => item.meta['linxiq.com/requestId'])).size, sent.length)
  // In the shape the desktop tool takes (connectors.js: letters, digits, _ and -, 8–64).
  assert.ok(sent.every(item => /^[A-Za-z0-9_-]{8,64}$/.test(item.meta['linxiq.com/requestId'])))
  assert.deepEqual(sent[2], { connector: 'computer', name: 'computer', meta: { x: 1, 'linxiq.com/requestId': 'request-id-r9-p3' }, args: { conversation: { id: 'c1' }, action: 'run_steps', args: { pid: 41, window_id: 7, steps: [{ tool: 'click', args: { role: 'button', name: '取消' } }], observe: {} } } })
  assert.equal(sent[3].args.observe, undefined)
})

test('a desktop step that fails stops the steps after it; one without a window or tools is refused', async () => {
  const relay = async (connector, message) => {
    const args = message.params.arguments
    if (connector === 'computer') return reply({ ok: false, error: 'No button named 取消' }, true)
    if (args.action === 'window') return reply({ success: true, desktop: { device: 'DESK-PC', pid: 41, window_id: 7 } })
    return reply({ success: true, steps: args.steps.map((step, i) => ({ step: i + 1, action: step.action, ok: true })) })
  }
  const failed = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: call([{ action: 'desktop', desktop: [{ tool: 'click', args: { role: 'button', name: '取消' } }] }, { action: 'click', target: { name: '下一步' } }]), relay })).message.result.content[0].text)
  assert.equal(failed.success, false)
  assert.match(failed.error, /^Step 1 \(desktop\) failed: No button named 取消/)
  assert.equal(failed.steps.length, 1)
  const empty = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: call([{ action: 'desktop', desktop: [] }]), relay })).message.result.content[0].text)
  assert.match(empty.error, /takes desktop: 1–20/)
  const nowhere = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: call([{ action: 'desktop', desktop: [{ tool: 'press_key', args: { key: 'Escape' } }] }]),
    relay: async () => reply({ success: true, desktop: { device: 'DESK-PC', why: 'x', note: 'The browser window was not found' } }) })).message.result.content[0].text)
  assert.match(nowhere.error, /browser window of this session was not found/)
})

test('a dialog in a window of its own (an alert on a Mac): the steps go to that window', async () => {
  const sent = []
  const relay = async (connector, message) => {
    const args = message.params.arguments
    sent.push({ connector, action: args.action, window: args.args?.window_id })
    if (connector === 'computer' && args.action === 'list_windows') return reply({ ok: true, text: 'Found 2 window(s).', data: { windows: [
      { app_name: 'Microsoft Edge', pid: 41, window_id: 9, title: '127.0.0.1:18434 says' }, { app_name: 'Microsoft Edge', pid: 41, window_id: 7, title: '延迟弹窗' }] } })
    if (connector === 'computer' && args.args.window_id === 7) return reply({ error: 'could not be kept in front', errorCode: 'foreground_unavailable', steps: [] }, true)
    if (connector === 'computer') return reply({ ok: true, text: 'Ran 1 step.' })
    if (args.action === 'window') return reply({ success: true, desktop: { device: 'DESK-PC', pid: 41, window_id: 7, title: '延迟弹窗' } })
    return reply({ success: true, steps: [] })
  }
  const answer = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: call([{ action: 'desktop', desktop: [{ tool: 'click', args: { role: 'button', name: 'OK' } }] }]), relay })).message.result.content[0].text)
  assert.equal(answer.success, true)
  assert.deepEqual(answer.reads[0].window.dialog, { window_id: 9, title: '127.0.0.1:18434 says' })
  assert.deepEqual(sent.filter(item => item.connector === 'computer').map(item => [item.action, item.window]), [['run_steps', 7], ['list_windows', undefined], ['run_steps', 9]])
})

test('a desktop refusal in words (not JSON) comes back as it is', async () => {
  const relay = async (connector, message) => {
    const args = message.params.arguments
    if (connector === 'computer') return { message: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'The owner paused remote control' }], isError: true } } }
    if (args.action === 'window') return reply({ success: true, desktop: { pid: 41, window_id: 7 } })
    return reply({ success: true, steps: [] })
  }
  const answer = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: call([{ action: 'desktop', desktop: [{ tool: 'press_key', args: { key: 'escape' } }] }]), relay })).message.result.content[0].text)
  assert.match(answer.error, /The owner paused remote control/)
})

test('a button that pays is not pressed through the desktop: that is a click of the page, where the person is asked', async () => {
  const sent = []
  const steps = name => call([{ action: 'desktop', desktop: [{ tool: 'click', args: { role: 'button', name } }] }])
  const relay = async (connector, message) => { sent.push(connector); return message.params.arguments.action === 'window' ? reply({ success: true, desktop: { device: 'DESK-PC', pid: 41, window_id: 7 } }) : reply({ ok: true, text: 'ok' }) }
  for (const name of ['确认付款', '立即支付', '提交订单', 'Pay now', 'Place your order']) {
    const refused = JSON.parse((await mixedSteps({ connector: 'browser:edge', message: steps(name), relay })).message.result.content[0].text)
    assert.match(refused.error, /click with reason/, name)
  }
  assert.deepEqual(sent, [])
  assert.equal(JSON.parse((await mixedSteps({ connector: 'browser:edge', message: steps('取消支付'), relay })).message.result.content[0].text).success, true)
})
