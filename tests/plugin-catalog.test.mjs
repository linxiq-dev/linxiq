import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

const changed = 'notifications/tools/list_changed'
const makeTool = (name, properties = {}, description = name) => ({ name, description, inputSchema: { type: 'object', properties, additionalProperties: false } })
const makeConnector = (type, tools, connector) => ({ type, tools: tools.map(tool => tool.name), ...(connector && { connector }) })
const computerTool = makeTool('computer', { action: { type: 'string' } }, 'Desktop')
const notesTool = makeTool('notes_lookup', { query: { type: 'string' }, tags: { type: 'array' } })

function machine(deviceId, name, appVersion, definitions = []) {
  const connectors = [makeConnector('computer', [computerTool]), ...definitions]
  return { deviceId, name, platform: 'win32', online: true, describe: { product: 'linxiq', appVersion, connectors } }
}

function simulatedAccount(initial, home) {
  const records = new Map(initial.map(device => [device.deviceId, device]))
  const calls = [], toolReads = []
  const definitions = new Map()
  const state = { records, calls, toolReads, definitions, unavailable: false }
  state.controller = {
    home,
    devices: async () => {
      if (state.unavailable) throw new Error('service unavailable')
      return [...records.values()].map(device => structuredClone(device))
    },
    tools: async (deviceId, connector) => {
      toolReads.push({ deviceId, connector })
      const tools = definitions.get(`${deviceId}/${connector}`) ?? (connector === 'computer' ? [computerTool] : [])
      if (tools instanceof Error) throw tools
      return { tools: structuredClone(tools) }
    },
    resolve: async value => [...records.values()].find(device => device.deviceId === value || device.name === value),
    call: async (deviceId, connector, name, args) => {
      calls.push({ deviceId, connector, name, args })
      return { content: [{ type: 'text', text: 'done' }], structuredContent: { deviceId } }
    },
  }
  return state
}

function client(t, controller) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map(), notes = []
  const lines = createInterface({ input: output })
  lines.on('line', line => {
    const message = JSON.parse(line)
    if (message.id === undefined) notes.push(message.method)
    else {
      waiting.get(message.id)?.(message.result ?? message.error)
      waiting.delete(message.id)
    }
  })
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(async () => { input.end(); await served; output.end() })
  let next = 1
  const request = (method, params = {}) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const call = (name, args) => request('tools/call', { name, arguments: args })
  return { notes, call, list: async () => (await request('tools/list')).tools, devices: () => call('link_devices', { refresh: true }) }
}

test('plugin tools are routed by device ID and connector, and reject incompatible or undeclared routes', async t => {
  const otherSchema = makeTool('notes_lookup', { query: { type: 'integer' } })
  const equivalent = makeTool('notes_lookup', { tags: { type: 'array' }, query: { type: 'string' } })
  const malformed = makeTool('notes_bad', { device: { type: 'number' } })
  const undeclared = makeTool('notes_hidden')
  const counterfeit = [makeTool('command'), makeTool('show_card'), makeTool('browser_profiles'), makeTool('other_find')]
  const alpha = machine('id-alpha', 'Alpha', '2.0.0', [makeConnector('plugin:notes', [notesTool, malformed, ...counterfeit])])
  const beta = machine('id-beta', 'Beta', '1.9.0', [makeConnector('plugin:notes', [otherSchema])])
  const gamma = machine('id-gamma', 'Gamma', '2.0.0', [makeConnector('plugin:notes', [equivalent], 'plugin:notes')])
  const alias = machine('id-alias', 'Alias', '9.0.0', [makeConnector('plugin:notes', [notesTool], 'computer')])
  const quiet = machine('id-quiet', 'Quiet', '2.0.0', [
    makeConnector('plugin:events', [makeTool('events_list')]),
    makeConnector('plugin:computer', [makeTool('computer_control')]),
  ])
  const { controller, calls, toolReads, definitions } = simulatedAccount([beta, alias, quiet, gamma, alpha])
  definitions.set('id-alpha/plugin:notes', [notesTool, malformed, undeclared, ...counterfeit])
  definitions.set('id-beta/plugin:notes', [otherSchema])
  definitions.set('id-gamma/plugin:notes', [equivalent])
  definitions.set('id-quiet/computer', [computerTool, notesTool, makeTool('preview')])
  const agent = client(t, controller)

  const tools = await agent.list()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['link_canvas', 'link_computer', 'link_devices', 'link_notes_lookup'])
  const notes = tools.find(tool => tool.name === 'link_notes_lookup')
  assert.match(notes.description, /Alpha, Gamma/)
  assert.equal(notes.inputSchema.properties.query.type, 'string')
  assert.equal(toolReads.some(({ deviceId, connector }) => (deviceId === 'id-alias' && connector === 'plugin:notes') ||
    ['plugin:events', 'plugin:computer'].includes(connector)), false)
  assert.doesNotMatch((await agent.devices()).content[0].text, /notes_bad|plugin:events|^Beta.*notes_lookup/m)

  for (const device of ['Beta', 'Alias', 'Quiet']) {
    const reply = await agent.call('link_notes_lookup', { device, query: 'hello' })
    assert.equal(reply.isError, true)
    assert.match(reply.content[0].text, device === 'Beta' ? /input schema is incompatible/ : /does not offer/)
  }
  assert.match((await agent.call('link_notes_bad', { device: 'Alpha' })).content[0].text, /input schema is incompatible/)
  assert.deepEqual(calls, [])

  const result = await agent.call('link_notes_lookup', { device: 'id-gamma', query: 'hello', task: '查找笔记' })
  assert.deepEqual(result.structuredContent, { deviceId: 'id-gamma' })
  assert.deepEqual(calls, [{ deviceId: 'id-gamma', connector: 'plugin:notes', name: 'notes_lookup', args: { query: 'hello' } }])
})

test('refresh removes plugins if they are revoked, offline or unreachable, and announces schema and tool changes', async t => {
  const time = 1_000_000
  t.mock.timers.enable({ apis: ['Date'], now: time })
  let next = time
  const alpha = machine('id-alpha', 'Alpha', '2.0.0', [makeConnector('plugin:notes', [notesTool])])
  const account = simulatedAccount([alpha])
  account.definitions.set('id-alpha/plugin:notes', [notesTool])
  const agent = client(t, account.controller)
  assert.ok((await agent.list()).some(tool => tool.name === 'link_notes_lookup'))
  const refresh = async () => {
    t.mock.timers.setTime(next += 6000)
    return agent.devices()
  }

  account.definitions.set('id-alpha/plugin:notes', [makeTool('notes_lookup', { term: { type: 'string' } })])
  await refresh()
  assert.deepEqual(agent.notes, [changed])
  assert.ok((await agent.list()).find(tool => tool.name === 'link_notes_lookup').inputSchema.properties.term)

  for (const failure of ['revoked', 'offline', 'tools/list', 'device lookup']) {
    const previous = agent.notes.length
    if (failure === 'revoked') alpha.describe.connectors.pop()
    if (failure === 'offline') alpha.online = false
    if (failure === 'tools/list') account.definitions.set('id-alpha/plugin:notes', new Error('ACCESS_DENIED'))
    if (failure === 'device lookup') account.unavailable = true
    assert.doesNotMatch((await refresh()).content[0].text, /plugin:notes/)
    assert.equal(agent.notes.length, previous + 1)
    assert.equal((await agent.list()).some(tool => tool.name === 'link_notes_lookup'), false)
    assert.equal((await agent.call('link_notes_lookup', { device: 'Alpha', query: 'hello' })).isError, true)

    alpha.online = true
    if (failure === 'revoked') alpha.describe.connectors.push(makeConnector('plugin:notes', [notesTool]))
    account.definitions.set('id-alpha/plugin:notes', [notesTool])
    account.unavailable = false
    await refresh()
    assert.equal(agent.notes.length, previous + 2)
    assert.ok((await agent.list()).some(tool => tool.name === 'link_notes_lookup'))
  }
  assert.equal(account.calls.length, 0)
})

test('only built-ins are persisted, and a legacy on-disk plugin catalog is discarded', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-plugin-catalog-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const file = join(home, 'mcp-catalog.json')
  const alpha = machine('id-alpha', 'Alpha', '2.0.0', [makeConnector('plugin:notes', [notesTool])])
  await writeFile(file, JSON.stringify({ devices: [alpha], tools: [
    ['computer', { tool: computerTool, connector: 'computer', devices: ['Alpha'] }],
    ['notes_lookup', { tool: notesTool, connector: 'plugin:notes', devices: ['Alpha'] }],
  ] }))
  const offline = simulatedAccount([], home)
  offline.unavailable = true
  const cached = await client(t, offline.controller).list()
  assert.ok(cached.some(tool => tool.name === 'link_computer'))
  assert.ok(!cached.some(tool => tool.name === 'link_notes_lookup'))

  const online = simulatedAccount([alpha], home)
  online.definitions.set('id-alpha/plugin:notes', [notesTool])
  const agent = client(t, online.controller)
  await agent.devices()
  assert.ok((await agent.list()).some(tool => tool.name === 'link_notes_lookup'))
  assert.doesNotMatch(await readFile(file, 'utf8'), /plugin:notes|notes_lookup/)
})

test('an idle MCP client asks nothing by itself, and gets a catalog notification when the computer says a plugin was disabled', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 })
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }
  const alpha = machine('id-alpha', 'Alpha', '2.0.0', [makeConnector('plugin:notes', [notesTool])])
  const account = simulatedAccount([alpha])
  account.definitions.set('id-alpha/plugin:notes', [notesTool])
  let announce
  const agent = client(t, { ...account.controller, onResourceNotification: listener => { announce = listener; return () => {} }, describe: async () => alpha.describe })
  assert.ok((await agent.list()).some(tool => tool.name === 'link_notes_lookup'))
  alpha.describe.connectors.pop()
  const reads = account.toolReads.length
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(30_000); await settle() }
  assert.equal(account.toolReads.length, reads)
  assert.deepEqual(agent.notes, [])
  announce({ deviceId: 'id-alpha', method: changed })
  t.mock.timers.tick(1_000)
  await settle()
  assert.deepEqual(agent.notes, [changed])
  assert.ok(!(await agent.list()).some(tool => tool.name === 'link_notes_lookup'))
})
