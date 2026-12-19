import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

function client(input, output) {
  const waiting = new Map(), notes = []
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id === undefined) { notes.push(message.method); return }
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  })
  let next = 1
  const request = (method, params) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return { request, notes }
}

test('the tools offer intent and goals only while Jev is on here, and tell the Agent when that changes', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const computer = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }] } }
  const controller = {
    devices: async () => [computer],
    tools: async () => ({ tools: [{ name: 'computer', description: 'Operate the desktop.',
      inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['click', 'list_windows'] }, args: { type: 'object', properties: {} } } } }] }),
    resolve: async () => computer, call: async () => ({}),
  }
  const state = { on: false }
  const jev = { status: () => state.refused ? { enabled: false, reason: 'check-failed', check: { ok: false, error: 'Jev API returned HTTP 451', failure: 'region' } } : ({ enabled: state.on, reason: state.on ? null : 'off' }), check: async () => jev.status(), store: () => ({ read: () => ({}) }) }
  const served = serveLocalMcp({ controller, version: 'test', jev, preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const { request, notes } = client(input, output)

  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cursor-vscode', version: '1' } })
  assert.doesNotMatch(init.result.instructions, /Codex/)
  const tool = async () => (await request('tools/list', {})).result.tools.find(item => item.name === 'link_computer')
  const off = await tool()
  assert.equal(off.inputSchema.properties.args.properties.intent, undefined)
  assert.deepEqual(off.inputSchema.properties.action.enum, ['click', 'list_windows'])
  assert.doesNotMatch(off.description, /Jev/)
  assert.match((await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text, /Jev 增强：未开启（用户关闭了它）/)

  state.refused = true
  assert.match((await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text, /决策服务拒绝了这个地区的请求（HTTP 451）：请用户换一个能访问海外的代理/)
  state.refused = false
  state.on = true
  const devices = await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })
  assert.match(devices.result.content[0].text, /Jev 增强：已开启/)
  assert.ok(notes.includes('notifications/tools/list_changed'))
  const on = await tool()
  assert.ok(on.inputSchema.properties.args.properties.intent)
  assert.ok(on.inputSchema.properties.action.enum.includes('find'))
})

test('`linxiq mcp` without --as gives the Agent a sign-in of its own, named after what it says it is', async t => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-mcp-launch-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // The runtime as it ships (the Remote SDK is bundled by build.mjs), with a server nobody answers at: a release build
  // names the real one, which would make a real sign-in request.
  const nowhere = { LINXIQ_DEFAULT_SERVER: 'http://127.0.0.1:9', LINXIQ_SERVER: '' }
  execFileSync(process.execPath, ['products/linxiq-computer/build.mjs', '--out', join(home, 'app', 'linxiq.mjs')], { stdio: 'ignore', env: { ...process.env, ...nowhere } })
  const child = spawn(process.execPath, [join(home, 'app', 'linxiq.mjs'), 'mcp'], { env: { ...process.env, ...nowhere, LINXIQ_HOME: join(home, 'data'), JEV_API_KEY: '' }, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const { request } = client(child.stdin, child.stdout)
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Test Agent', version: '1' } })
  assert.equal(init.result.serverInfo.name, 'linxiq')
  const devices = await request('tools/call', { name: 'link_devices', arguments: {} })
  assert.match(devices.result.content[0].text, /connect --as test-agent/)
  child.stdin.end()
})

test('link_services 的 device "here"：本机没有灵栖时把这台电脑加进账号、等它上线，再把发布交给它；没有电脑提供服务时也列出这个工具', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const sandbox = { deviceId: 'sandbox', name: 'htch-runtime', platform: 'linux', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.22', machineId: 'machine-here', connectors: [{ type: 'computer', tools: ['computer', 'services'] }] } }
  let listed = [], asked = 0
  const calls = []
  const controller = {
    devices: async () => listed,
    tools: async () => ({ tools: [{ name: 'services', description: 'Publish.', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }] }),
    resolve: async name => { throw new Error(`No device "${name}" in this account`) },
    call: async (deviceId, connector, name, args) => { calls.push({ deviceId, connector, name, args }); return { content: [{ type: 'text', text: 'published' }] } },
    // Added and started now; it connects a little later.
    here: async () => { asked++; setTimeout(() => { listed = [sandbox] }, 200); return { machineId: 'machine-here', started: true } },
  }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'muse', version: '1' } })
  const tool = (await request('tools/list', {})).result.tools.find(item => item.name === 'link_services')
  assert.ok(tool, 'listed though no computer offers it')
  assert.match(tool.inputSchema.properties.device.description, /"here": the computer you run on/)
  const reply = await request('tools/call', { name: 'link_services', arguments: { device: 'here', action: 'publish', name: '测速', url: 'http://127.0.0.1:8080' } })
  assert.equal(reply.result.isError, undefined, JSON.stringify(reply.result))
  assert.equal(asked, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].deviceId, 'sandbox')
  assert.equal(calls[0].name, 'services')
  // Other tools do not take "here".
  const other = await request('tools/call', { name: 'link_computer', arguments: { device: 'here', action: 'list_windows' } })
  assert.ok(other.result?.isError || other.error)
})

test('link_plugin_events drains queued events over plugin:events and supports auto_ack and manual ack', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const computer = { deviceId: 'pc-1', name: 'DESK-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }] } }
  const queue = [
    { deliveryId: '00000000-0000-4000-8000-000000000001', event: { pluginId: 'wechat', name: 'message.received', text: 'first' } },
    { deliveryId: '00000000-0000-4000-8000-000000000002', event: { pluginId: 'wechat', name: 'message.received', text: 'second' } },
  ]
  const acked = []
  const waits = []
  const controller = {
    devices: async () => [computer],
    tools: async () => ({ tools: [] }),
    resolve: async () => computer,
    call: async () => ({}),
    pluginEvents: async (deviceId, method, params) => {
      assert.equal(deviceId, 'pc-1')
      if (method === 'events/next') {
        waits.push(params.waitMs)
        return queue.shift() ?? { idle: true }
      }
      if (method === 'events/ack') {
        acked.push(params.deliveryId)
        return { accepted: true }
      }
      throw new Error(`unexpected ${method}`)
    },
  }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '1' } })
  const listed = (await request('tools/list', {})).result.tools.find(item => item.name === 'link_plugin_events')
  assert.ok(listed)

  const polled = await request('tools/call', { name: 'link_plugin_events', arguments: { device: 'DESK-PC', wait_ms: 5000, limit: 5 } })
  assert.equal(polled.result.isError, undefined)
  const payload = JSON.parse(polled.result.content[0].text)
  assert.equal(payload.idle, false)
  assert.equal(payload.count, 2)
  assert.deepEqual(payload.events.map(item => item.event.text), ['first', 'second'])
  assert.deepEqual(waits, [5000, 0, 0])
  // Written is not read: the computer hears of it with the Agent's next call.
  assert.deepEqual(acked, [])
  assert.deepEqual(payload.events.map(item => item.acked), [false, false])
  await request('tools/call', { name: 'link_devices', arguments: {} })
  assert.deepEqual(acked, ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'])

  queue.push({ deliveryId: '00000000-0000-4000-8000-000000000003', event: { pluginId: 'wechat', name: 'message.received', text: 'manual' } })
  const manual = JSON.parse((await request('tools/call', { name: 'link_plugin_events', arguments: { device: 'DESK-PC', wait_ms: 0, auto_ack: false } })).result.content[0].text)
  assert.equal(manual.count, 1)
  assert.equal(manual.events[0].acked, false)
  const confirm = JSON.parse((await request('tools/call', { name: 'link_plugin_events', arguments: { device: 'DESK-PC', action: 'ack', delivery_ids: ['00000000-0000-4000-8000-000000000003'] } })).result.content[0].text)
  assert.deepEqual(confirm.acknowledged, ['00000000-0000-4000-8000-000000000003'])
  assert.deepEqual(confirm.failed, [])
  assert.equal(acked.length, 3, 'each confirmed once')
})

test('events of an answer the Agent never got come again, and the computer hears only of those it got', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const computer = { deviceId: 'pc-1', name: 'DESK-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['computer'] }] } }
  const id = n => `00000000-0000-4000-8000-00000000000${n}`
  const queue = [], acked = [], leases = []
  let wake, broken = false
  const controller = { devices: async () => [computer], tools: async () => ({ tools: [] }), resolve: async () => computer, call: async () => ({}),
    pluginEvents: async (deviceId, method, params) => {
      if (broken) throw new Error('the link broke')
      if (method === 'events/ack') { acked.push(params.deliveryId); return { accepted: true } }
      leases.push(params.leaseMs)
      if (!queue.length && params.waitMs) await new Promise(resolve => { wake = resolve; setTimeout(resolve, params.waitMs).unref() })
      return queue.shift() ?? { idle: true }
    } }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  let calls = 0
  const say = (method, params) => { calls++; return request(method, params) }
  const cancel = requestId => input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'timed out' } }) + '\n')
  const comes = n => queue.push({ deliveryId: id(n), event: { text: `message ${n}` } })
  const poll = (more = {}) => say('tools/call', { name: 'link_plugin_events', arguments: { device: 'DESK-PC', wait_ms: 0, ...more } })
  const got = reply => JSON.parse(reply.result.content[0].text).events.map(item => item.event.text)
  await say('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } })

  // The Agent's app gave up on the call just as its answer was written.
  comes(1)
  assert.deepEqual(got(await poll()), ['message 1'])
  cancel(calls)
  comes(2)
  assert.deepEqual(got(await poll()), ['message 1', 'message 2'])
  assert.deepEqual(acked, [])
  assert.ok(leases.every(lease => lease >= 60_000), 'the computer waits for the next call')

  // It gave up while waiting: what the computer gives out after that is for the next call, not lost until its lease ends.
  const waiting = poll({ wait_ms: 5_000 })
  await until(() => wake)
  assert.deepEqual(acked, [id(1), id(2)])
  cancel(calls)
  assert.equal((await waiting).result.isError, true)
  comes(3); wake()
  assert.deepEqual(got(await poll({ wait_ms: 1_000 })), ['message 3'])

  // The confirmation did not get through: it is said again, and the event is not given to the Agent a second time.
  broken = true
  await say('tools/call', { name: 'link_devices', arguments: {} })
  broken = false
  comes(3); comes(4)
  assert.deepEqual(got(await poll()), ['message 4'])
  assert.ok(acked.includes(id(3)))

  // A link that breaks in the middle holds back nothing that came before.
  comes(5)
  const next = controller.pluginEvents
  let asks = 0
  controller.pluginEvents = async (...args) => { if (args[1] === 'events/next' && ++asks === 2) throw new Error('the link broke'); return next(...args) }
  assert.deepEqual(got(await poll()), ['message 5'])
})

/** Two computers with events for an Agent; `next` and `ack` answer for them. */
async function eventful(t, answers) {
  const input = new PassThrough(), output = new PassThrough()
  const computers = ['pc-1', 'pc-2'].map(deviceId => ({ deviceId, name: deviceId, platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['computer'] }] } }))
  const controller = { devices: async () => computers, tools: async () => ({ tools: [] }), resolve: async name => computers.find(computer => computer.name === name), call: async () => ({}),
    pluginEvents: async (deviceId, method, params) => { await new Promise(resolve => setImmediate(resolve)); return method === 'events/ack' ? answers.ack(deviceId, params) : answers.next(deviceId, params) } }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } })
  let calls = 1
  return { poll: async (device = 'pc-1', more = {}) => { calls++; const { result } = await request('tools/call', { name: 'link_plugin_events', arguments: { device, wait_ms: 0, ...more } }); return result.isError ? result : JSON.parse(result.content[0].text).events.map(item => item.event.text) },
    cancel: () => input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: calls } }) + '\n') }
}
const within = (promise, ms = 2_000) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no answer')), ms))])

test('a computer that gives out the same event for ever is not asked for ever', async t => {
  let over = false
  t.after(() => { over = true })
  const { poll } = await eventful(t, { next: () => over ? { idle: true } : { deliveryId: 'same', event: { text: 'same' } }, ack: () => ({ accepted: false }) })
  assert.deepEqual(await within(poll()), ['same'])
  assert.deepEqual(await within(poll()), [])
})

test('events of one computer do not wait for another that does not take its confirmation', async t => {
  const queue = { 'pc-1': ['a'], 'pc-2': ['b'] }
  let answer
  t.after(() => answer?.({ accepted: true }))
  const { poll } = await eventful(t, { next: deviceId => { const text = queue[deviceId].shift(); return text ? { deliveryId: text, event: { text } } : { idle: true } }, ack: () => new Promise(resolve => { answer = resolve }) })
  assert.deepEqual(await poll('pc-1'), ['a'])
  assert.deepEqual(await within(poll('pc-2')), ['b'])
})

test('an event kept here for longer than the computer waits is left to the computer: another window may have had it since', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const queue = ['old']
  const { poll, cancel } = await eventful(t, { next: () => { const text = queue.shift(); return text ? { deliveryId: text, event: { text } } : { idle: true } }, ack: () => ({ accepted: true }) })
  assert.deepEqual(await poll(), ['old'])
  cancel()
  t.mock.timers.setTime(Date.now() + 10 * 60_000)
  assert.deepEqual(await poll(), [])
  // Given out again by the computer, it is taken as any other.
  queue.push('old')
  assert.deepEqual(await poll(), ['old'])
})

test('link_agent agents lists organization-shared online computers as unavailable instead of omitting them', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const own = { deviceId: 'pc-1', name: 'DESK-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.23', machineId: 'here-id', capabilities: ['link.agents.v1'], connectors: [{ type: 'computer', tools: ['computer'] }] } }
  const shared = { deviceId: 'pc-2', name: 'SHARED-PC', platform: 'win32', online: true, organizationShare: { organizationId: 'org-1' },
    describe: { product: 'linxiq', appVersion: '0.10.23', connectors: [{ type: 'computer', tools: ['computer', 'command', 'files'] }] } }
  const controller = {
    devices: async () => [own, shared],
    tools: async () => ({ tools: [] }),
    resolve: async name => [own, shared].find(d => d.name === name),
    call: async () => ({}),
    agents: async () => ({ agents: [{ id: 'codex', name: 'Codex' }], limit: 'edit' }),
    agentsElsewhere: async () => { throw new Error('should not be called for org-shared computer') },
  }
  const served = serveLocalMcp({ controller, masterId: 'here-id', version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '1' } })
  const reply = await request('tools/call', { name: 'link_agent', arguments: { action: 'agents' } })
  assert.equal(reply.result.isError, undefined)
  assert.match(reply.result.content[0].text, /- DESK-PC \(this computer\): codex \(Codex\); access up to "edit"/)
  assert.match(reply.result.content[0].text, /- SHARED-PC: not available \(organization-shared computer \(owner account only\)\)/)
})

async function until(check) {
  for (let i = 0; i < 500; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
  throw new Error('timed out')
}
