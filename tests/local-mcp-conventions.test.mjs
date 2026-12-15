import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { linuxGpus, macGpus, systemLine, windowsGpus, windowsName } from '../products/linxiq-computer/system-info.js'

function serve(t, controller, options = {}) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output, ...options })
  t.after(() => { input.end(); return served })
  return request
}

const BRIEF = { text: '- 通用：付款、发布、删除前先问我\n- 任务：小红书依依号 → TOWER-PC/Agent·小红书', more: 2, count: 6, pending: 1,
  purposes: { 'computer:TOWER-PC': ['主力机：短视频、小红书、Unity'], 'browser:TOWER-PC/Edge': ['已登录 X：查 X 用它'] } }

function account() {
  const calls = { conventions: [], here: [] }
  const home = { deviceId: 'home-id', name: 'TOWER-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', machineId: 'machine-home', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }],
      system: { os: 'Windows 11 Pro', memoryGB: 32, gpus: ['NVIDIA GeForce RTX 3060 Laptop GPU'], cpu: '12th Gen Intel(R) Core(TM) i7-12700H' },
      browsers: [{ id: 'edge-default', connector: 'browser:edge-default', brand: 'edge', profile: 'Default', name: 'Edge', tools: ['browser'] }], conventions: BRIEF } }
  const mac = { deviceId: 'mac-id', name: 'MacBook', platform: 'darwin', online: true,
    describe: { product: 'linxiq', machineId: 'machine-mac', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }],
      system: { os: 'macOS 26.5.2', memoryGB: 16, gpus: ['Apple M1 Pro'], cpu: 'Apple M1 Pro' }, conventions: { ...BRIEF, text: '- 通用：旧的一份', count: 1, purposes: {} } } }
  const controller = {
    devices: async () => [home, mac],
    tools: async (deviceId, connector) => ({ tools: [{ name: connector.startsWith('browser:') ? 'browser' : 'computer', description: 'x', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => [home, mac].find(device => device.name === name || device.deviceId === name),
    call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    conventions: async (deviceId, params) => {
      calls.conventions.push({ deviceId, params })
      if (params.action === 'get') return { device: 'TOWER-PC', doc: { entries: { a1: { id: 'a1', scope: 'general', text: '付款、发布、删除前先问我' }, a2: { id: 'a2', scope: 'task', text: '旧的', deleted: true } },
        proposals: { p1: { id: 'p1', by: 'Codex', change: { kind: 'add', scope: 'task', text: '渲染 → 26 主机' } } } } }
      return { outcome: 'pending', proposal: { id: 'p2' } }
    },
  }
  return { controller, calls, home, mac }
}

test('link_devices tells what each computer is, what it and its browsers are for, and the conventions', async t => {
  const { controller } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.match(init.result.instructions, /账号记事本/)
  const text = (await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text
  assert.match(text, /^TOWER-PC \(win32, online\): computer\[computer\]\n  system: Windows 11 Pro · 32 GB · NVIDIA GeForce RTX 3060 Laptop GPU · 12th Gen Intel\(R\) Core\(TM\) i7-12700H\n  用途：主力机：短视频、小红书、Unity$/m)
  assert.match(text, /^TOWER-PC\/Edge \(browser, online\): browser\[browser\]\n  用途：已登录 X：查 X 用它$/m)
  assert.match(text, /^  system: macOS 26\.5\.2 · 16 GB · Apple M1 Pro$/m)
  assert.match(text, /账号记事本 \(the account notebook, from TOWER-PC;[^\n]*\n- 通用：付款、发布、删除前先问我\n- 任务：小红书依依号 → TOWER-PC\/Agent·小红书\n\(2 more: link_conventions read\)\n1 proposal\(s\) wait/)
})

test("the conventions come from the Agent's own computer, else from the one that has the most", async t => {
  const { controller } = account()
  const request = serve(t, controller, { masterId: 'machine-mac' })
  assert.match((await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text, /from MacBook;[^\n]*\n- 通用：旧的一份/)
  const other = serve(t, account().controller, { masterId: 'not-a-computer' })
  assert.match((await other('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text, /from TOWER-PC;/)
})

test('link_conventions reads them all and proposes a change: to the linxiq here first, else to a computer online', async t => {
  const { controller, calls } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } })
  const read = (await request('tools/call', { name: 'link_conventions', arguments: { action: 'read' } })).result.content[0].text
  assert.match(read, /^账号记事本 from TOWER-PC \(1\):\n- \[a1\] general: 付款、发布、删除前先问我\nWaiting for the person:\n- \(add\) task: 渲染 → 26 主机 — Codex$/)
  // No linxiq here: the proposal goes to the computer the conventions come from, and waits for the person.
  let reply = (await request('tools/call', { name: 'link_conventions', arguments: { action: 'propose', scope: 'task', text: 'X 的查询 → TOWER-PC/Edge', reason: '用户说的' } })).result
  assert.match(reply.content[0].text, /^Proposed; the person is asked on their account \(an email brings them to the web's 权限 page\)/)
  assert.deepEqual(calls.conventions.at(-1), { deviceId: 'home-id', params: { action: 'propose', change: { kind: 'add', scope: 'task', text: 'X 的查询 → TOWER-PC/Edge' }, reason: '用户说的', by: 'Codex' } })
  // The linxiq here takes it (and asks the person on the account at once); one already allowed is in effect.
  controller.proposeHere = async asked => { calls.here.push(asked); return { outcome: 'approved', entry: { scope: 'general', text: '发消息前也先问我' } } }
  reply = (await request('tools/call', { name: 'link_conventions', arguments: { action: 'propose', id: 'a1', text: '发消息前也先问我' } })).result
  assert.match(reply.content[0].text, /^The person approved it; the entry is in effect: general: 发消息前也先问我/)
  assert.deepEqual(calls.here[0].change, { kind: 'edit', id: 'a1', text: '发消息前也先问我' })
  reply = (await request('tools/call', { name: 'link_conventions', arguments: { action: 'propose', id: 'a1', remove: true } })).result
  assert.deepEqual(calls.here[1].change, { kind: 'remove', id: 'a1' })
})

test('what a computer is, read from each system\'s own tools', () => {
  assert.deepEqual(windowsGpus('[{"Name":"NVIDIA GeForce RTX 3060 Laptop GPU"},{"Name":"Intel(R) UHD Graphics"},{"Name":"Microsoft Basic Render Driver"},{"Name":"Parsec Virtual Display Adapter"}]'), ['NVIDIA GeForce RTX 3060 Laptop GPU', 'Intel(R) UHD Graphics'])
  assert.deepEqual(windowsGpus('{"Name":"Microsoft Remote Display Adapter"}'), [])
  assert.deepEqual(macGpus(JSON.stringify({ SPDisplaysDataType: [{ _name: 'Apple M1 Pro', sppci_model: 'Apple M1 Pro' }] })), ['Apple M1 Pro'])
  assert.deepEqual(linuxGpus('00:02.0 VGA compatible controller: Intel Corporation UHD Graphics 620\n01:00.0 3D controller [0302]: NVIDIA Corporation GA102 [GeForce RTX 3090]\n00:1f.3 Audio device: Intel'), ['Intel Corporation UHD Graphics 620', 'NVIDIA Corporation GA102 [GeForce RTX 3090]'])
  assert.equal(windowsName('10.0.26100', 'Windows 10 Pro'), 'Windows 11 Pro')
  assert.equal(windowsName('10.0.19045', 'Windows 10 Home'), 'Windows 10 Home')
  assert.equal(windowsName('10.0.20348', 'Windows Server 2022 Standard'), 'Windows Server 2022 Standard')
  assert.equal(systemLine({ os: 'macOS 26.5.2', memoryGB: 16, gpus: ['Apple M1 Pro'], cpu: 'Apple M1 Pro' }), 'macOS 26.5.2 · 16 GB · Apple M1 Pro')
  assert.equal(systemLine(undefined), '')
})
