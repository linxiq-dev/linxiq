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

function account(definition = FLOW) {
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
      if (params.action === 'get') return { device: 'TOWER-PC', doc: { flows: { f1aaaaaa: { id: 'f1aaaaaa', version: 2, updatedAt: 100, by: 'TOWER-PC', flow: definition }, gone0000: { id: 'gone0000', deleted: true } },
        sites: { 'example.com': { host: 'example.com', notes: ['登录要扫码'], pace: 'human' } }, proposals: {} } }
      if (params.action === 'remember') return { site: { host: params.host, notes: params.note ? [params.note] : [], ...(params.pace ? { pace: params.pace } : {}) } }
      if (params.action === 'guide') return { success: true, flow: definition.name, version: 2, total: 0, completed: 0, guide: definition.guide }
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
  assert.deepEqual(sent.input.flowRef, { id: 'f1aaaaaa', version: 2, updatedAt: 100 })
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

test('a matching flow is suggested once for the current browser task', async t => {
  const { controller } = account()
  controller.call = async () => ({ content: [{ type: 'text', text: '{"success":true,"page":{"url":"https://example.com/query"}}' }] })
  const request = serve(t, controller, { masterId: 'machine-home' })
  const call = args => request('tools/call', { name: 'link_browser', arguments: { device: 'TOWER-PC/Edge', session: 'route', ...args } })
  const text = reply => reply.result.content.map(item => item.text).join('\n')
  assert.match(text(await call({ action: 'open', url: 'https://example.com/query', task: '请查车票' })), /有现成做法.*查车票/)
  assert.doesNotMatch(text(await call({ action: 'reload' })), /有现成做法/)
})

test('MCP session import makes a draft without running or proposing it', async t => {
  const { controller, calls } = account()
  let browserCalls = 0
  controller.call = async () => { browserCalls++; throw new Error('unexpected browser operation') }
  const request = serve(t, controller, { masterId: 'machine-home' })
  const reply = await request('tools/call', { name: 'link_flows', arguments: {
    action: 'import', name: '导入演示', code: 'await page.goto("https://example.test/"); await page.locator("#search").click();',
  } })
  const draft = JSON.parse(reply.result.content[0].text)
  assert.equal(draft.flow.steps[1].engine, 'playwright')
  assert.match(draft.next, /propose/)
  assert.equal(browserCalls, 0)
  assert.equal(calls.flows.filter(call => call.params.action === 'propose').length, 0)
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
  const text = (await request('tools/call', { name: 'link_flows', arguments: { action: 'draft', device: 'TOWER-PC/Edge', session: 'job', name: '查车票', guide: '先登录再查询。' } })).result.content[0].text
  const draft = JSON.parse(text.slice(0, text.indexOf('\n\n')))
  assert.equal(draft.name, '查车票')
  assert.equal(draft.guide, '先登录再查询。')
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

test('read returns the full guide, and guide-only run does not call a browser', async t => {
  const manual = { ...FLOW, guide: '先用浏览器登录。\n看到回执时结束。', steps: [] }
  const { controller, calls } = account(manual)
  const request = serve(t, controller, { masterId: 'machine-home' })
  const call = async args => (await request('tools/call', { name: 'link_flows', arguments: args })).result
  const read = (await call({ action: 'read', id: '查车票' })).content[0].text
  assert.match(read, /version 2/)
  assert.equal(JSON.parse(read.slice(read.indexOf('\n'))).guide, manual.guide)
  const result = JSON.parse((await call({ action: 'run', id: '查车票' })).content[0].text)
  assert.deepEqual(result, { success: true, flow: '查车票', version: 2, total: 0, completed: 0, guide: manual.guide })
  assert.equal(calls.call.length, 0)
  assert.deepEqual(calls.flows.at(-1).params, { action: 'guide', id: 'f1aaaaaa' })
  await call({ action: 'propose', flow: { ...manual, guide: undefined }, guide: manual.guide })
  assert.equal(calls.flows.at(-1).params.change.flow.guide, manual.guide)
})

test('export returns the expected Playwright and Markdown text through link_flows', async t => {
  const definition = { ...FLOW, guide: '先登录。\n看到回执就完成。', steps: [FLOW.steps[0], FLOW.steps[1],
    { action: 'click', target: { role: 'button', name: '查询', nth: 2, exact: true }, irreversible: true, expect: { text: '回执', url: '/done', gone: '处理中' } },
    { action: 'person', note: '请扫码' },
    { action: 'click', target: { text: '付款' }, irreversible: 'payment' }] }
  const { controller, calls } = account(definition)
  const request = serve(t, controller, { masterId: 'machine-home' })
  const call = async format => (await request('tools/call', { name: 'link_flows', arguments: { action: 'export', name: '查车票', format } })).result
  const script = (await call('playwright')).content[0].text
  for (const expected of [
    'export async function run(page: Page, params: Params)',
    '.fill(String(params.from),',
    'if (params.allowIrreversible !== true) throw new Error',
    'page.getByRole("button" as Parameters<Page["getByRole"]>[0], { name: "查询", exact: true }).nth(1).click(',
    '.toBeVisible({ timeout: 5000 })',
    '.toHaveURL(url => url.href.includes("/done"), { timeout: 5000 })',
    '.toBeHidden({ timeout: 5000 })',
    'await page.pause()',
    'throw new Error("需要本人确认并执行本次付款")',
  ]) assert.ok(script.includes(expected), expected)
  assert.doesNotMatch(script, /getByText\("付款"\).*click/)
  const markdown = (await call('skill')).content[0].text
  assert.equal(markdown, [
    '# 查车票', '', '先登录。\n看到回执就完成。', '', '适用网站：example.com', '',
    '1. 打开 https://example.com/', '2. 在「出发地」里填 {{from}}',
    '3. 点「查询」（button）第 2 个（不可逆，回放前先问你）。做完应看到：出现「回执」、网址包含「/done」、消失「处理中」',
    '4. 请扫码（由你来做）', '5. 点「付款」（付款，每次都问）', '',
  ].join('\n'))
  assert.equal((await call('unknown')).isError, true)
  assert.equal(calls.call.length, 0)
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
