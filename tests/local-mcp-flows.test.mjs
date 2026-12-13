import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

function serve(t, controller, options = {}) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output, ...options })
  t.after(() => { input.end(); return served })
  return request
}

const FLOW = { name: '查车票', sites: ['example.com'], params: [{ name: 'from', description: '出发地' }],
  steps: [{ action: 'open', url: 'https://example.com/' }, { action: 'fill', target: { name: '出发地' }, text: '{{from}}' }, { action: 'click', target: { name: '查询' } }] }

function account() {
  const calls = { flows: [], call: [] }
  const home = { deviceId: 'home-id', name: 'TOWER-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', machineId: 'machine-home', appVersion: '0.10.23', connectors: [{ type: 'computer', tools: ['computer'] }],
      browsers: [{ id: 'edge-default', connector: 'browser:edge-default', brand: 'edge', profile: 'Default', name: 'Edge', tools: ['browser'] }],
      flows: { count: 1, flows: [{ id: 'f1aaaaaa', name: '查车票', sites: ['example.com'] }], sites: 1, pending: 0 } } }
  const controller = {
    devices: async () => [home],
    tools: async (deviceId, connector) => ({ tools: [{ name: connector.startsWith('browser:') ? 'browser' : 'computer', description: 'x', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => [home].find(device => device.name === name || device.deviceId === name),
    call: async (deviceId, connector, tool, input) => { calls.call.push({ deviceId, connector, tool, input }); return { content: [{ type: 'text', text: '{"success":true}' }] } },
    flows: async (deviceId, params) => {
      calls.flows.push({ deviceId, params })
      if (params.action === 'get') return { device: 'TOWER-PC', doc: { flows: { f1aaaaaa: { id: 'f1aaaaaa', version: 2, by: 'TOWER-PC', flow: FLOW }, gone0000: { id: 'gone0000', deleted: true } },
        sites: { 'example.com': { host: 'example.com', notes: ['登录要扫码'], pace: 'human' } }, proposals: {} } }
      if (params.action === 'remember') return { site: { host: params.host, notes: params.note ? [params.note] : [], ...(params.pace ? { pace: params.pace } : {}) } }
      return { outcome: 'pending', proposal: { id: 'p1' } }
    },
  }
  return { controller, calls }
}

test('link_devices names the flows of the 做法库; list gives them with the site memory', async t => {
  const { controller } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  const devices = (await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text
  assert.match(devices, /做法库 \(the account's flows, 1; link_flows list, then run[^\n]*\): 查车票 \(example\.com\)/)
  const list = (await request('tools/call', { name: 'link_flows', arguments: { action: 'list' } })).result.content[0].text
  assert.match(list, /- \[f1aaaaaa\] 查车票 \(example\.com\) params: from \(出发地\)/)
  assert.match(list, /- example\.com \[pace human\]: 登录要扫码/)
  assert.doesNotMatch(list, /gone0000/)
})

test('run gives the browser the flow, its params and the pace the site memory wants', async t => {
  const { controller, calls } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  await request('tools/call', { name: 'link_flows', arguments: { action: 'run', id: '查车票', device: 'TOWER-PC/Edge', params: { from: '北京' } } })
  const sent = calls.call.at(-1)
  assert.equal(sent.connector, 'browser:edge-default')
  assert.equal(sent.input.action, 'flow')
  assert.deepEqual(sent.input.flow, FLOW)
  assert.deepEqual(sent.input.params, { from: '北京' })
  assert.equal(sent.input.pace, 'human')
  assert.equal(sent.input.session, 'flow')
  await request('tools/call', { name: 'link_flows', arguments: { action: 'run', id: 'f1aaaaaa', device: 'TOWER-PC/Edge', params: { from: 'x' }, pace: 'fast' } })
  assert.equal(calls.call.at(-1).input.pace, 'fast')
  const missing = (await request('tools/call', { name: 'link_flows', arguments: { action: 'run', id: '没有这个', device: 'TOWER-PC/Edge' } })).result
  assert.equal(missing.isError, true)
})

test('propose and remember go to the computer that keeps the library', async t => {
  const { controller, calls } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  const proposed = (await request('tools/call', { name: 'link_flows', arguments: { action: 'propose', flow: FLOW, reason: '每周都查' } })).result.content[0].text
  assert.match(proposed, /权限/)
  assert.deepEqual(calls.flows.at(-1).params.change, { kind: 'add', flow: FLOW })
  await request('tools/call', { name: 'link_flows', arguments: { action: 'propose', id: 'f1aaaaaa', remove: true } })
  assert.deepEqual(calls.flows.at(-1).params.change, { kind: 'remove', id: 'f1aaaaaa' })
  await request('tools/call', { name: 'link_flows', arguments: { action: 'remember', host: 'example.com', pace: 'none' } })
  assert.equal(calls.flows.at(-1).params.pace, null)
})
