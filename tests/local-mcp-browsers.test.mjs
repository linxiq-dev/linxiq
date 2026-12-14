import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

/** linxiq mcp over a fake controller; `request(method, params)` answers. */
function serve(t, controller) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  return request
}

const BROWSER_TOOL = { name: 'browser', description: 'Operate this browser', inputSchema: { type: 'object', properties: { session: { type: 'string' }, action: { type: 'string' } } } }

/** HOME (a computer) with its Edge running, an Agent browser 小红书 that is not, and calls recorded. */
function account({ running = true } = {}) {
  const calls = [], opened = [], profiles = []
  const computer = { deviceId: 'home-id', name: 'HOME', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }],
      browsers: running ? [{ id: 'edge-default', connector: 'browser:edge-default', brand: 'edge', profile: 'Default', name: 'Edge', version: '0.8.6', tools: ['browser'] }] : [],
      browsersClosed: [{ id: 'edge-agent-3f9a2c', brand: 'edge', profile: 'agent-3f9a2c', profileName: '小红书', name: 'Agent·小红书', agent: true }] } }
  const controller = {
    devices: async () => [computer],
    tools: async (deviceId, connector) => {
      if (connector === 'computer') return { tools: [{ name: 'computer', description: 'The desktop', inputSchema: { type: 'object', properties: {} } }] }
      if (connector === 'browser:edge-default') return { tools: [BROWSER_TOOL] }
      throw new Error(`No browser ${connector.slice(8)} is connected to this computer now`)
    },
    resolve: async name => { if (name === 'HOME' || name === 'home-id') return computer; throw new Error(`No device "${name}"`) },
    call: async (deviceId, connector, name, args) => { calls.push({ deviceId, connector, name, args }); return { content: [{ type: 'text', text: '{"success":true}' }] } },
    browserOpen: async (deviceId, browser) => { opened.push({ deviceId, browser, before: calls.length }); return { opened: true, connected: true } },
    browserProfiles: async (deviceId, params) => {
      profiles.push({ deviceId, params })
      return params.action === 'create'
        ? { created: { id: 'agent-77b1e0', name: params.name, brand: 'edge', browser: 'edge-agent-77b1e0', title: `Agent·${params.name}`, running: false } }
        : { browsers: [{ id: 'agent-3f9a2c', name: '小红书', brand: 'edge', browser: 'edge-agent-3f9a2c', title: 'Agent·小红书', running: false }] }
    },
  }
  return { controller, calls, opened, profiles }
}

test('link_devices lists the Agent browser that is not running, and link_browser offers it', async t => {
  const { controller } = account()
  const request = serve(t, controller)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const listed = await request('tools/call', { name: 'link_devices', arguments: {} })
  const text = listed.result.content[0].text
  assert.match(text, /^HOME\/Edge \(browser, online\): browser\[browser\]$/m)
  assert.match(text, /^HOME\/Agent·小红书 \(browser, Agent browser: sign-ins of its own, not running: the first call starts it\): browser\[browser\]$/m)
  const tools = (await request('tools/list', {})).result.tools
  assert.match(tools.find(tool => tool.name === 'link_browser').description, /HOME\/Edge, HOME\/Agent·小红书/)
  assert.ok(tools.some(tool => tool.name === 'link_browser_profiles'))
})

test('calling a browser that is not running starts it first, by its title or by its own name', async t => {
  const { controller, calls, opened } = account()
  const request = serve(t, controller)
  for (const device of ['HOME/Agent·小红书', 'HOME/小红书']) {
    const reply = await request('tools/call', { name: 'link_browser', arguments: { device, session: 'xhs', action: 'open', url: 'https://www.xiaohongshu.com' } })
    assert.equal(reply.result.isError, undefined, JSON.stringify(reply))
  }
  assert.deepEqual(opened.map(item => [item.deviceId, item.browser, item.before]), [['home-id', 'edge-agent-3f9a2c', 0], ['home-id', 'edge-agent-3f9a2c', 1]])
  assert.deepEqual(calls.map(call => [call.connector, call.name, call.args.session]), [['browser:edge-agent-3f9a2c', 'browser', 'xhs'], ['browser:edge-agent-3f9a2c', 'browser', 'xhs']])
})

test('a browser that closed since the list is started again once, and a start that does not connect says so', async t => {
  const { controller, calls, opened } = account()
  let gone = true
  const call = controller.call
  controller.call = async (...args) => {
    if (gone) { gone = false; throw Object.assign(new Error('No browser edge-default is connected to this computer now (open it, or install the linxiq extension in it from the tray)'), { code: 'BROWSER_NOT_CONNECTED' }) }
    return call(...args)
  }
  const request = serve(t, controller)
  const reply = await request('tools/call', { name: 'link_browser', arguments: { device: 'HOME/Edge', session: 's', action: 'snapshot' } })
  assert.equal(reply.result.isError, undefined)
  assert.deepEqual(opened.map(item => item.browser), ['edge-default'])
  assert.equal(calls.length, 1)
  controller.browserOpen = async () => ({ opened: true, connected: false })
  const late = await request('tools/call', { name: 'link_browser', arguments: { device: 'HOME/Agent·小红书', session: 's', action: 'snapshot' } })
  assert.equal(late.result.isError, true)
  assert.match(late.result.content[0].text, /did not connect in time/)
})

test('with only Agent browsers, none running, link_browser is still offered (a short description until one runs)', async t => {
  const { controller, calls } = account({ running: false })
  const request = serve(t, controller)
  await request('tools/call', { name: 'link_devices', arguments: {} })
  const tool = (await request('tools/list', {})).result.tools.find(item => item.name === 'link_browser')
  assert.match(tool.description, /HOME\/Agent·小红书/)
  assert.deepEqual(tool.inputSchema.required, ['device', 'session', 'action'])
  await request('tools/call', { name: 'link_browser', arguments: { device: 'HOME/Agent·小红书', session: 's', action: 'open', url: 'https://example.com' } })
  assert.equal(calls[0].connector, 'browser:edge-agent-3f9a2c')
})

test('link_browser_profiles lists and creates Agent browsers on a computer; a browser is not a computer', async t => {
  const { controller, profiles } = account()
  const request = serve(t, controller)
  const listed = await request('tools/call', { name: 'link_browser_profiles', arguments: { device: 'HOME', action: 'list' } })
  assert.match(listed.result.content[0].text, /HOME\/Agent·小红书 \(edge, not running: link_browser starts it\)/)
  const created = await request('tools/call', { name: 'link_browser_profiles', arguments: { device: 'HOME', action: 'create', name: '小红书号2' } })
  assert.match(created.result.content[0].text, /Created HOME\/Agent·小红书号2 .*device "HOME\/Agent·小红书号2".*handoff/)
  assert.deepEqual(profiles.map(item => item.params), [{ action: 'list' }, { action: 'create', name: '小红书号2' }])
  const wrong = await request('tools/call', { name: 'link_browser_profiles', arguments: { device: 'HOME/Edge', action: 'list' } })
  assert.equal(wrong.result.isError, true)
  const removing = await request('tools/call', { name: 'link_browser_profiles', arguments: { device: 'HOME', action: 'remove', name: '小红书' } })
  assert.equal(removing.result.isError, true)
})

test('Agent flow startup is deferred on both catalog and direct resolution and never retried as a normal open', async t => {
  const { controller, calls, opened } = account()
  const computer = (await controller.devices())[0]
  computer.name = 'DESK-PC'
  const request = serve(t, controller)
  const args = { device: 'DESK-PC/Agent·小红书', session: 'flow-fixture', action: 'flow',
    flow: { name: '查车票', sites: ['example.test'], steps: [{ action: 'open', url: 'https://example.test/' }] } }
  const flow = extra => request('tools/call', { name: 'link_browser', arguments: { ...args, ...extra } })
  assert.equal((await flow({ runner: 'playwright' })).result.isError, undefined)
  assert.equal(calls.at(-1).args.runner, 'playwright')
  assert.equal(opened.length, 0)
  const browser = { id: 'edge-agent-aabbcd', connector: 'browser:edge-agent-aabbcd', agent: true, name: 'Agent·工作' }
  controller.resolveBrowser = async () => ({ computer, browser, closed: true })
  assert.equal((await flow({ device: 'DESK-PC/Agent·工作' })).result.isError, undefined)
  assert.equal(opened.length, 0)
  controller.call = async () => { throw Object.assign(new Error('浏览器没有连接'), { code: 'BROWSER_NOT_CONNECTED' }) }
  assert.equal((await flow({ runner: 'playwright' })).result.isError, true)
  assert.equal(opened.length, 0)
  await flow({ runner: 'extension' })
  assert.equal(opened.length, 2)
})
