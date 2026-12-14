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

test('a browser call naming no pace takes the one the site memory wants, by the site its session is on', async t => {
  const { controller, calls } = account()
  controller.call = async (deviceId, connector, tool, input) => {
    calls.call.push({ input })
    return { content: [{ type: 'text', text: JSON.stringify({ success: true, page: { url: input.url ?? 'https://www.example.com/list' } }) }] }
  }
  const request = serve(t, controller, { masterId: 'machine-home' })
  await request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 's', action: 'open', url: 'https://www.example.com/' } })
  assert.equal(calls.call.at(-1).input.pace, 'human')
  await request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 's', action: 'click', ref: '@e1' } })
  assert.equal(calls.call.at(-1).input.pace, 'human')
  await request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 's', action: 'click', ref: '@e1', pace: 'fast' } })
  assert.equal(calls.call.at(-1).input.pace, 'fast')
  await request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 'other', action: 'open', url: 'https://other.org/' } })
  assert.equal(calls.call.at(-1).input.pace, undefined)
})

test('draft writes a flow from what the session did: refs become role and label, secrets stay out', async t => {
  const { controller } = account()
  const snapshot = '- textbox "出发地" [ref=e2]\n- textbox "密码" [ref=e4]\n- button "查询" [ref=e3]'
  controller.call = async (deviceId, connector, tool, input) => ({ content: [{ type: 'text', text: JSON.stringify(
    input.action === 'find' ? { success: true, found: [{ ref: '@e9', role: 'text', name: '共 3 趟' }] }
      : { success: true, page: { url: input.url ?? 'https://www.example.com/search' }, ...(input.action === 'open' ? { snapshot } : {}) }) }] })
  const request = serve(t, controller, { masterId: 'machine-home' })
  const browse = args => request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 'job', ...args } })
  await browse({ action: 'open', url: 'https://www.example.com/search' })
  await browse({ action: 'fill', ref: '@e2', text: '北京' })
  await browse({ action: 'fill', ref: '@e4', text: 'not-for-flows' })
  await browse({ action: 'click', ref: '@e3' })
  await browse({ action: 'find', query: '共' })
  await browse({ action: 'text', ref: '@e9' })
  const text = (await request('tools/call', { name: 'link_flows', arguments: { action: 'draft', device: 'TOWER-PC/Edge', session: 'job', name: '查车票' } })).result.content[0].text
  const draft = JSON.parse(text.slice(0, text.indexOf('\n\n')))
  assert.equal(draft.name, '查车票')
  assert.deepEqual(draft.sites, ['example.com'])
  assert.deepEqual(draft.steps, [
    { action: 'open', url: 'https://www.example.com/search' },
    { action: 'fill', target: { role: 'textbox', name: '出发地' }, text: '北京' },
    { action: 'click', target: { role: 'button', name: '查询' } },
    { action: 'text', target: { name: '共 3 趟' } },
  ])
  assert.doesNotMatch(text, /not-for-flows/)
  assert.match(text, /1 step\(s\) could not be written/)
  const nothing = (await request('tools/call', { name: 'link_flows', arguments: { action: 'draft', device: 'TOWER-PC/Edge', session: 'none' } })).result
  assert.equal(nothing.isError, true)
})

test('draft takes targets, form fields (not the secret ones) and the refs an answer of changes named', async t => {
  const { controller } = account()
  controller.call = async (deviceId, connector, tool, input) => ({ content: [{ type: 'text', text: JSON.stringify(
    input.action === 'click' && input.target ? { success: true, page: { url: 'https://www.example.com/a' }, changes: { added: ['- menuitem "导出" [ref=e7]'] } }
      : { success: true, page: { url: input.url ?? 'https://www.example.com/a' }, ...(input.action === 'open' ? { snapshot: '- button "更多" [ref=e1]' } : {}) }) }] })
  const request = serve(t, controller, { masterId: 'machine-home' })
  const browse = args => request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 'job', ...args } })
  await browse({ action: 'open', url: 'https://www.example.com/a' })
  await browse({ action: 'steps', steps: [{ action: 'form', fields: { 邮箱: '{{email}}', 密码: 'not-for-flows', 同意条款: true } }] })
  await browse({ action: 'click', target: { role: 'button', name: '更多', extra: 1 } })
  await browse({ action: 'click', ref: '@e7' })
  const text = (await request('tools/call', { name: 'link_flows', arguments: { action: 'draft', device: 'TOWER-PC/Edge', session: 'job', name: '导出' } })).result.content[0].text
  const draft = JSON.parse(text.slice(0, text.indexOf('\n\n')))
  assert.deepEqual(draft.steps, [
    { action: 'open', url: 'https://www.example.com/a' },
    { action: 'form', fields: { 邮箱: '{{email}}', 同意条款: true } },
    { action: 'click', target: { role: 'button', name: '更多' } },
    { action: 'click', target: { role: 'menuitem', name: '导出' } },
  ])
  assert.doesNotMatch(text, /not-for-flows/)
})
