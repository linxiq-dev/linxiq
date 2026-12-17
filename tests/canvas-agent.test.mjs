import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { LINK_CANVAS } from '../products/linxiq-computer/canvas.js'
import { isThere, nearestFirst } from '../products/linxiq-computer/presence.js'

const tool = (name, inputSchema = { type: 'object' }) => ({ name, description: name, inputSchema })
function account(...computers) {
  const calls = []
  const controller = {
    devices: async () => computers.map(({ name, tools = ['computer', 'canvas', 'note'] }) => ({ deviceId: `id-${name}`, name, platform: 'darwin', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools }] } })),
    tools: async id => ({ tools: (computers.find(one => `id-${one.name}` === id).tools ?? ['computer', 'canvas', 'note']).map(name => name === 'canvas' ? { name, ...LINK_CANVAS } : tool(name)) }),
    resolve: async name => { const one = computers.find(one => one.name === name); if (!one) throw new Error(`no ${name}`); return { deviceId: `id-${name}`, name } },
    canvas: async (id, { op }) => { assert.equal(op, 'here'); const one = computers.find(one => `id-${one.name}` === id); if (one.slow) return new Promise(() => {}); return { idle: one.idle, locked: one.locked === true } },
    call: async (id, connector, name, args) => { calls.push([id.slice(3), name, args]); return { content: [{ type: 'text', text: JSON.stringify(Object.keys(args).length ? { id: args.id ?? 'new', ...(args.close ? { closed: true } : args.text || args.card ? { shown: true } : { waiting: true }) } : { onScreen: [] }) }] } },
  }
  return { controller, calls }
}
function agent(t, controller, preview) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); waiting.get(message.id)?.(message.result ?? message.error); waiting.delete(message.id) })
  const served = serveLocalMcp({ controller, version: 'test', preview, input, output })
  t.after(async () => { input.end(); await served; output.end() })
  let next = 1
  const request = (method, params = {}) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  return { work: async (args, name = 'link_computer') => (await request('tools/call', { name, arguments: args })).content.map(one => one.text), list: async () => (await request('tools/list')).tools, async draw(args) { const reply = await request('tools/call', { name: 'link_canvas', arguments: args }); const text = reply.content[0].text; return reply.isError ? { error: text } : JSON.parse(text) } }
}

test('one tool to draw with, its computer left out: it goes where the person is', async t => {
  const { controller, calls } = account({ name: 'Tower', idle: 900_000 }, { name: 'Mac', idle: 2_000 }, { name: 'Laptop', idle: 5, locked: true })
  const { list, draw } = agent(t, controller)
  const tools = await list(), canvas = tools.find(one => one.name === 'link_canvas')
  assert.equal(tools.some(one => ['link_note', 'show_card'].includes(one.name)), false)
  assert.equal(canvas.inputSchema.required, undefined); assert.ok(canvas.inputSchema.properties.device && canvas.inputSchema.properties.free)
  const { list: _, ...shown } = await draw({ id: 'done', text: '好了。' })
  assert.deepEqual(shown, { id: 'done', device: 'Mac', shown: true })
  // What is asked of it later goes where it is.
  await draw({ id: 'done', wait: 0 }); await draw({ id: 'done', close: true })
  assert.deepEqual(calls.map(([name, , args]) => [name, args.id, args.close ?? false]), [['Mac', 'done', false], ['Mac', 'done', false], ['Mac', 'done', true]])
  assert.equal((await draw({ device: 'Tower', text: '在那边' })).device, 'Tower')
  assert.match((await draw({ draw: '圈 “标题” x' })).error, /device is required/)
  assert.match((await draw({ device: 'Tower', draw: '圈 “标题” x' })).device, /Tower/)
  assert.deepEqual(Object.keys(await draw({})), ['Mac', 'Tower', 'Laptop'])
})

test('the same matter moves with the person and is on one computer; one that does not answer is not waited for', async t => {
  const tower = { name: 'Tower', idle: 900_000 }, mac = { name: 'Mac', idle: 2_000 }
  const { controller, calls } = account(tower, mac, { name: 'Old', slow: true })
  const { draw } = agent(t, controller)
  await draw({ id: 'a', text: '一' })
  Object.assign(tower, { idle: 1 }); Object.assign(mac, { idle: 600_000 })
  assert.equal((await draw({ id: 'a', text: '二' })).device, 'Tower')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(calls.at(-1).slice(0, 1).concat(calls.at(-1)[2].close), ['Mac', true])
})

test('what was drawn before this conversation is looked for on each computer; an answer found on the way is not asked for twice', async t => {
  const { controller, calls } = account({ name: 'Mac', idle: 1 }, { name: 'Tower', idle: 900_000 })
  controller.call = async (id, connector, name, args) => { calls.push([id.slice(3), args]); return { content: [{ type: 'text', text: JSON.stringify(id === 'id-Tower' ? { id: args.id, ...(args.close ? { closed: true } : { answer: args.id === 'done' ? { button: '好' } : { waiting: true } }) } : { id: args.id, unknown: true }) }] } }
  const { draw } = agent(t, controller)
  const found = await draw({ id: 'done', wait: 5 })
  assert.deepEqual([found.device, found.answer], ['Tower', { button: '好' }]); assert.equal(calls.length, 2)
  assert.equal((await draw({ id: 'old', close: true })).closed, true); assert.deepEqual(calls.at(-1), ['Tower', { id: 'old', close: true }])
})

test('a computer with an older linxiq gets what it can show', async t => {
  const { controller, calls } = account({ name: 'Old', idle: 1, tools: ['computer', 'note'] })
  const { draw } = agent(t, controller)
  await draw({ text: '好了。', buttons: ['行'] })
  await draw({ device: 'Old', text: '看这里', draw: ['圈 “标题” 大一号'] })
  assert.deepEqual(calls.map(([, name]) => name), ['note', 'note'])
  assert.deepEqual(calls[1][2].point, { name: '标题', shape: 'circle', label: '大一号' })
  assert.match((await draw({ device: 'Old', free: '<p>x</p>' })).error, /older linxiq.*free/)
  // Updated meanwhile: looked at again before it is told that it is old.
  const updated = { name: 'New', idle: 1, tools: ['computer', 'note'] }, later = account(updated, { name: 'Server', idle: 1e12, tools: ['computer', 'services'] }), other = agent(t, later.controller)
  await other.draw({ device: 'New', text: '好了。' }); updated.tools = ['computer', 'canvas', 'note']
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 })
  assert.equal((await other.draw({ device: 'New', free: '<p>x</p>' })).error, undefined); assert.equal(later.calls.at(-1)[1], 'canvas')
  assert.match((await other.draw({ device: 'Server', text: '一' })).error, /cannot show this/)
})

test('what is said goes to the discussion where the person is; a computer without a desktop shows nothing', async t => {
  const tower = { name: 'Tower', idle: 900_000 }, { controller, calls } = account(tower, { name: 'Mac', idle: 1 }, { name: 'Server', idle: 1e12 })
  const devices = controller.devices; controller.devices = async () => (await devices()).map(one => one.name === 'Server' ? { ...one, describe: { ...one.describe, desktop: false } } : one)
  controller.call = async (id, connector, name, args) => { calls.push([id.slice(3), args]); return { content: [{ type: 'text', text: JSON.stringify(id === 'id-Tower' ? { onScreen: [], answers: [] } : args.say || args.id === 'discussion' ? { id: 'discussion', shown: true } : {}) }] } }
  const { draw, work } = agent(t, controller)
  assert.deepEqual(await draw({ say: '在看了。' }), { id: 'discussion', device: 'Mac', shown: true })
  await draw({ id: 'discussion', wait: 1 }); assert.deepEqual(calls.at(-1), ['Mac', { id: 'discussion', wait: 1 }])
  assert.match((await work({ device: 'Tower', say: 'x' }, 'link_canvas'))[0], /older linxiq without discussions/)
  assert.match((await draw({ device: 'Server', text: '一' })).error, /no desktop/)
  assert.deepEqual(Object.keys(await draw({})), ['Mac', 'Tower'])
})

test('what the person said where an Agent drew comes with its work on another computer', async t => {
  const { controller } = account({ name: 'Mac', idle: 1 }, { name: 'Tower', idle: 900_000 }), asked = [], here = controller.canvas
  let news = '用户在讨论里对你说：“换暖色”'
  controller.canvas = async (id, params) => { if (params.op !== 'news') return here(id, params); asked.push([id, typeof params.session]); const said = news; news = undefined; return { news: said } }
  const { draw, work } = agent(t, controller)
  assert.equal((await work({ device: 'Tower', action: 'list_windows' })).length, 1); assert.deepEqual(asked, [])
  await draw({ id: 'a', text: '一' })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_000 })
  assert.match((await work({ device: 'Tower', action: 'list_windows' })).at(-1), /Mac: .*换暖色/); assert.deepEqual(asked, [['id-Mac', 'string']])
  // That computer's own replies bring it along; and it is not asked again and again.
  await work({ device: 'Mac', action: 'list_windows' }); await work({ device: 'Tower', action: 'list_windows' }); assert.equal(asked.length, 1)
})

test('a computer one helps: the person there is asked once, when it is wanted; what is said goes through linxiq here', async t => {
  const { controller, calls } = account({ name: 'Mac', idle: 1 }), devices = controller.devices, asked = [], joined = []
  const may = new Set(), answers = [{ waiting: true }, { refused: true }, { granted: true }, { granted: true }], grant = { grantId: 'g1', permissions: { mode: 'control', files: true, commands: false, agents: false } }
  controller.devices = async () => [...await devices(), { deviceId: 'id-Lin', name: 'Lin', platform: 'win32', online: true, assistGrant: grant, describe: { product: 'linxiq', appVersion: '1.0.0', platform: 'win32', desktop: true, connectors: may.size ? [{ type: 'computer', tools: [...may] }] : [] } }]
  const tools = controller.tools; controller.tools = async id => id === 'id-Lin' ? { tools: [...may].map(name => name === 'canvas' ? { name, ...LINK_CANVAS } : tool(name)) } : tools(id)
  const resolve = controller.resolve; controller.resolve = async name => name === 'Lin' || name === 'id-Lin' ? { deviceId: 'id-Lin', name: 'Lin', platform: 'win32', online: true } : resolve(name)
  controller.assistAsk = async (id, { add, agent }) => { asked.push([id, add, agent]); const answer = answers.shift(); if (answer.granted) for (const name of add === 'agents' ? ['computer', 'canvas', 'files'] : ['command']) may.add(name); return answer }
  controller.assistJoined = async params => { joined.push(params.grantId); return { discussion: true } }
  controller.here = async () => ({ machineId: 'm-mac' }); const listed = controller.devices; controller.devices = async () => (await listed()).map(one => one.name === 'Mac' ? { ...one, describe: { ...one.describe, machineId: 'm-mac' } } : one)
  const { draw, work } = agent(t, controller)
  assert.match((await work({ device: 'Lin', action: 'list_windows' }))[0], /asked on their screen.*has not answered yet/); assert.equal(calls.length, 0)
  assert.match((await work({ device: 'Lin', action: 'list_windows' }))[0], /did not allow you to work there.*do not ask again/)
  await draw({ device: 'Lin', id: 'light', text: '灯是什么颜色？' }); assert.deepEqual(calls.at(-1).slice(0, 2), ['Lin', 'canvas'])
  await work({ device: 'Lin', command: 'dir' }, 'link_command'); assert.deepEqual(calls.at(-1).slice(0, 2), ['Lin', 'command'])
  assert.deepEqual(asked, [['id-Lin', 'agents', 'Agent'], ['id-Lin', 'agents', 'Agent'], ['id-Lin', 'agents', 'Agent'], ['id-Lin', 'commands', 'Agent']])
  // It is nobody's own screen: what is for the user does not go there by itself.
  assert.equal((await draw({ text: '好了。' })).device, 'Mac')
  controller.call = async (id, connector, name, args) => { calls.push([id.slice(3), name, args]); return { content: [{ type: 'text', text: JSON.stringify({ id: 'discussion', shown: true }) }] } }
  assert.deepEqual(await draw({ device: 'Lin', say: '灯绿了吗？' }), { device: 'Lin', id: 'discussion', shown: true }); assert.deepEqual(calls.at(-1), ['Mac', 'canvas', { say: '灯绿了吗？', with: 'id-Lin' }])
  controller.assistJoined = async () => null; assert.match((await work({ device: 'Lin', say: 'x' }, 'link_canvas'))[0], /no discussion with Lin.*card/)
})

test('where the person is', () => {
  const seen = [{ name: 'a', idle: 5, locked: true }, { name: 'b', idle: 60_000, locked: false }, { name: 'c', idle: 1_000, locked: false }]
  assert.deepEqual(nearestFirst(seen).map(one => one.name), ['c', 'b', 'a'])
  assert.deepEqual([isThere({ idle: 1, locked: false }), isThere({ idle: 1, locked: true }), isThere({ idle: 1e9, locked: false }), isThere(undefined)], [true, false, false, false])
})

test('收起画板时预览还开着，会告诉 Agent；link_preview close 结束它，并如实说那台电脑确认了没有', async t => {
  const { controller } = account({ name: 'Mac', idle: 1 })
  let open = true, result = { ended: true, sure: true }
  const ended = [], preview = { open: async () => ({ url: 'http://127.0.0.1:1/x/' }), shows: id => open && id === 'id-Mac', end: async device => { ended.push(device.deviceId); open = false; return result }, begin: () => undefined, close() {} }
  controller.resolve = async name => ({ deviceId: `id-${name}`, name, platform: 'darwin', online: true })
  const { work, list, draw } = agent(t, controller, preview)
  assert.ok((await list()).find(one => one.name === 'link_preview').inputSchema.properties.close)
  await draw({ id: 'step', text: '点这里' })
  assert.equal((await draw({ id: 'step', text: '再点这里' })).preview, undefined, 'only where something is taken down')
  assert.match((await draw({ id: 'step', close: true })).preview, /still open.*link_preview \{ device, close: true \}/)
  assert.match((await work({ device: 'Mac', close: true }, 'link_preview'))[0], /预览已结束/)
  assert.deepEqual(ended, ['id-Mac'])
  assert.equal((await draw({ id: 'step', close: true })).preview, undefined)
  result = { ended: true, sure: false }
  assert.match((await work({ device: 'Mac', close: true }, 'link_preview'))[0], /没有确认.*不要告诉用户已经断开/)
  result = { ended: true, sure: true, kept: true }
  assert.match((await work({ device: 'Mac', close: true }, 'link_preview'))[0], /接手控制.*留给用户/)
})
