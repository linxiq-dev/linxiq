import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { agentLinkProxy, createAgentLinks } from '../products/linxiq-computer/agent-links.js'
import { createAgentScopes } from '../products/linxiq-computer/agent-scopes.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { createPluginRunner, signPlugin } from '../products/linxiq-computer/plugins/runner.js'

// The controller of the SDK as it is, over connections made here (as in link-lost.test.mjs).
registerHooks({ resolve: (name, context, next) => name === '@local/linxiq-runtime'
  ? { url: `data:text/javascript,${encodeURIComponent('export class ClientModeRuntime {}; export class ClientServerApi {}; export class IdentityStore {}; export class ServerCredentialStore {}; export const loadNodeRtcFactory = 0; export const serverStorageDirectory = () => ""')}`, shortCircuit: true }
  : next(name, context) })
const { LinkController } = await import('../core/sdk/remote-controller/index.js')

const PC = 'dev-example-1', SERVER = 'https://remote.example'
const NOTES = `notes://${PC}/today`, OTHER = `notes://${PC}/other`
const UPDATED = 'notifications/resources/updated'
async function until(check, what, ms = 8_000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const value = await check(); if (value) return value; await delay(10) }
  throw new Error(`timed out: ${what}`)
}
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'lx-subs-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return root
}

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
/**
 * A real plugin: it keeps subscriptions, refuses `refused`, and reports a change when its tool `fire` is called. It takes
 * `gone` and `stuck` once: after it started again it refuses the first and never answers about the second.
 */
function plugin(root, id) {
  const dir = join(root, `package-${id}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ manifestVersion: 2, id, version: '1.0.0', title: id, runtime: 'node', entry: 'index.mjs',
    platforms: [`${process.platform}-${process.arch}`], resources: true, settings: true, tools: [{ name: `${id}_fire`, scope: 'read', effect: 'read' }], events: [] }))
  writeFileSync(join(dir, 'index.mjs'), `
import { createInterface } from 'node:readline'
import { existsSync, writeFileSync } from 'node:fs'
const before = process.env.LINXIQ_PLUGIN_HOME + '/started', again = existsSync(before)
writeFileSync(before, '')
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const subs = new Set()
let asked = 0
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {} } = JSON.parse(line)
  if (id === undefined) return
  const reply = result => send({ id, result })
  if (method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: { subscribe: true, listChanged: true } }, serverInfo: { name: '${id}', version: '1.0.0' } })
  if (method === 'tools/list') return reply({ tools: [{ name: '${id}_fire', description: 'fire', inputSchema: { type: 'object', properties: { uri: { type: 'string' }, list: { type: 'boolean' } } } }] })
  if (method === 'plugins/bind') return reply({ ok: true })
  if (method === 'resources/subscribe') {
    asked++
    if (/refused/.test(params.uri)) return setTimeout(() => send({ id, error: { code: -32000, message: 'no such note' } }), 50)
    if (again && /gone/.test(params.uri)) return send({ id, error: { code: -32000, message: 'no such note' } })
    if (again && /stuck/.test(params.uri)) return
    if (/slow/.test(params.uri)) return setTimeout(() => { subs.add(params.uri); reply({}) }, 500)
    subs.add(params.uri)
    return reply({})
  }
  if (method === 'resources/unsubscribe') { subs.delete(params.uri); return reply({}) }
  if (method === 'tools/call') {
    const { uri, list } = params.arguments
    if (subs.has(uri)) send({ method: '${UPDATED}', params: { uri } })
    if (list) send({ method: 'notifications/resources/list_changed' })
    return reply({ content: [{ type: 'text', text: JSON.stringify({ subs: [...subs], asked }) }] })
  }
  send({ id, error: { code: -32601, message: 'unknown' } })
})
`)
  signPlugin(dir, 'test', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
  return dir
}

/** A computer with linxiq: its plugin bridge, session and host, and the connections Agents have to it. */
async function computer(t, root, host = {}) {
  const pc = { paused: false, online: true, scopes: {}, status: 200, checks: 0, asked: [], opened: 0, tools: ['computer'], connections: new Map() }
  const scopes = createAgentScopes({ home: join(root, 'scopes'), server: () => SERVER, token: async () => 'x',
    fetch: async () => { pc.checks++; const status = pc.status; if (pc.once) { pc.status = 200; pc.once = false } return new Response(status === 200 ? JSON.stringify({ items: pc.scopes }) : 'busy', { status }) } })
  await scopes.refresh()
  const event = (name, data) => ({ event: name, data })
  const say = (connection, payload) => { for (const hear of [...connection.hears]) hear(JSON.parse(JSON.stringify(payload))) }
  pc.start = async () => {
    const session = userPluginSession({ home: join(root, 'pc'), create: options => createPluginHost({ ...options, builtinKeys: { test: publicKey }, ...host }),
      onNotify: notice => void bridge.handleResourceNotification(notice) })
    const bridge = pc.bridge = pluginBridge({ session, identity: () => [SERVER, 'me@example.com', PC], deviceId: () => PC,
      allowed: id => scopes.allows(id, 'plugins'), freshAllows: id => (scopes.freshVerdict ?? scopes.freshAllows).call(scopes, id, 'plugins'),
      isEnabled: () => !pc.paused, confirm: async () => ({ by: 'test' }),
      onToolsChanged: () => { for (const connection of pc.connections.values()) say(connection, event('link.tools', {})) },
      onSubscriptionsEnded: items => { for (const { connectionId, connector, uri } of items) say(pc.connections.get(connectionId), event('plugin.resource', { connector, method: 'linxiq/subscription-ended', uri })) },
      onResourceNotification: notice => {
        const data = { connector: `plugin:${notice.pluginId}`, method: notice.method, ...(notice.uri ? { uri: notice.uri } : {}) }
        for (const connection of notice.targets ? notice.targets.map(target => pc.connections.get(target.connectionId)).filter(Boolean) : pc.connections.values()) say(connection, event('plugin.resource', data))
      } })
    await bridge.pulse()
  }
  /** linxiq there ends (and its connections with it). */
  pc.stop = async () => { pc.online = false; for (const connection of [...pc.connections.values()]) await connection.client.close(); await pc.bridge.close() }
  pc.resume = async () => { pc.paused = false; await pc.bridge.pulse(); await until(async () => (await pc.owner('status')).plugins.every(item => !item.enabled || item.state === 'ready'), 'the plugins'); await pc.bridge.pulse() }
  pc.pause = async () => { pc.paused = true; await pc.bridge.pulse() }
  pc.owner = (action, params) => pc.bridge.owner({ action, params })
  pc.connect = async agent => {
    if (!pc.online) throw Object.assign(new Error('The selected Host is offline.'), { code: 'HOST_OFFLINE' })
    const connectionId = `c${++pc.opened}`, hears = new Set(), closes = new Set(), gone = new AbortController()
    const peer = { deviceId: agent, connectionId, signal: gone.signal }
    const client = { isClosed: false, getStats: () => ({ mode: 'LAN', bytesReceived: 0 }), onEvent: fn => { hears.add(fn); return () => hears.delete(fn) }, onClose: fn => { closes.add(fn) },
      close: async () => {
        if (client.isClosed) return
        client.isClosed = true
        gone.abort(); pc.connections.delete(connectionId)
        for (const fn of closes) fn()
        await pc.bridge.peerClosed(peer)
      },
      rpc: async (method, params) => {
        const lost = () => { if (client.isClosed) throw Object.assign(new Error('terminated because the remote transport closed'), { name: 'RemoteClientError', code: 'TRANSPORT_CLOSED' }) }
        lost()
        pc.asked.push(params?.message ? `${params.connector} ${params.message.method}` : method)
        let answer = {}
        if (method === 'harness.transport.describe') answer = { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: pc.tools }, ...await pc.bridge.describe(peer)] }
        else if (method === 'link.mcp' && params.connector === 'computer') answer = { message: { result: { tools: pc.tools.map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) } } }
        else if (method === 'link.mcp') {
          pc.bridge.unsubscribed?.(peer, params.connector, params.message)
          if (pc.paused) throw Object.assign(new Error('paused'), { code: 'PAUSED' })
          answer = { message: await pc.bridge.rpc(peer, params.connector, params.message) }
        }
        if (method === 'harness.transport.describe') await pc.described?.()
        lost()
        return JSON.parse(JSON.stringify(answer))
      } }
    pc.connections.set(connectionId, { client, hears })
    return { client }
  }
  /** Changes a note there, as its person would; the subscriptions its plugin has. */
  pc.fire = async (uri = 'notes:///today', more = {}) => JSON.parse((await pc.bridge.rpc({ deviceId: 'the-person' }, 'plugin:notes', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_fire', arguments: { uri, ...more } } })).result.content[0].text)
  await pc.start()
  for (const id of ['notes', 'extra']) await pc.owner('install', { sourceDir: plugin(root, id) })
  await pc.owner('enable', { id: 'notes' })
  await pc.resume()
  t.after(async () => { for (const connection of [...pc.connections.values()]) await connection.client.close(); await pc.bridge.close() })
  return pc
}

/** linxiq on the Agent's computer, which keeps its link (the SDK's controller), and windows of the Agent on it. */
function agentSide(t, root, pc, options = {}) {
  const base = join(root, 'here'), home = join(base, 'agents', 'codex'), made = []
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ controller: { server: SERVER, name: 'codex' } }))
  const device = { deviceId: PC, name: 'example-pc', platform: 'win32', get online() { return pc.online } }
  const links = createAgentLinks({ baseHome: base, retryMs: [20, 100], readSettings: file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }, serverRequest: async () => ({}),
    createLink: async ({ agent }) => {
      const link = Object.assign(Object.create(LinkController.prototype), { connections: new Map(), upgrades: new Map(), listed: async () => [device],
        runtime: { connection: { connect: () => pc.connect(agent) }, status: () => ({}), close: async () => {} } })
      made.push(link)
      return link
    }, ...options })
  t.after(() => links.close())
  let windows = 0
  const open = async () => {
    const sessionId = `window-${++windows}`, gone = new AbortController()
    const proxy = agentLinkProxy({ serverUrl: SERVER, sessionId, request: (params, signal) => links.handle({ agent: 'codex', home, ...params }, signal),
      watch: async (id, hear) => { await links.watch({ agent: 'codex', home, sessionId: id }, gone.signal, hear); return () => gone.abort() } })
    const input = new PassThrough(), output = new PassThrough()
    const client = mcpClient(input, output)
    const served = serveLocalMcp({ version: 'test', input, output, controller: { ...proxy, home: undefined, resources: (...args) => proxy.mcp(...args) } })
    t.after(() => { input.end(); return served })
    await client.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } })
    return { ...client, proxy, subscribe: uri => client.rpc('resources/subscribe', { uri }), leave: uri => client.rpc('resources/unsubscribe', { uri }) }
  }
  return { base, home, links, made, open, link: () => made.at(-1) }
}
function mcpClient(input, output) {
  const waiting = new Map(), notes = []
  let next = 0
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id === undefined) notes.push(message); else { waiting.get(message.id)?.(message); waiting.delete(message.id) }
  })
  const say = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const rpc = (method, params = {}) => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); say({ id, method, params }) })
  const updates = uri => notes.filter(note => note.method === UPDATED && (!uri || note.params.uri === uri)).length
  return { rpc, say, notes, updates, told: method => notes.filter(note => note.method === method).length, lastId: () => next }
}
async function setting(t, options, host) {
  const root = folder(t), pc = await computer(t, root, host), here = agentSide(t, root, pc, options)
  return { root, pc, here }
}
/** A change there reaches the window, exactly once. */
async function reaches(pc, window, uri = NOTES) {
  const before = window.updates(uri)
  await pc.fire(uri.replace(PC, ''))
  await until(() => window.updates(uri) > before, 'the update')
  await delay(60)
  assert.equal(window.updates(uri), before + 1, 'one update for one change')
}

test('a link that broke, or was replaced by a better one, carries the subscriptions again, and the Agent reads once more', async t => {
  const { pc, here } = await setting(t), one = await here.open(), two = await here.open()
  for (const window of [one, two]) assert.deepEqual((await window.subscribe(NOTES)).result, {})
  await one.subscribe(OTHER)
  await reaches(pc, one)
  const seen = () => [one.updates(NOTES), one.updates(OTHER), two.updates(NOTES), two.updates(OTHER)]
  let before = seen()
  const broken = [...pc.connections.values()]
  for (const { client } of broken) await client.close()
  await until(() => one.updates(NOTES) > before[0] && one.updates(OTHER) > before[1] && two.updates(NOTES) > before[2], 'told to read again')
  await delay(100)
  assert.deepEqual(seen(), [before[0] + 1, before[1] + 1, before[2] + 1, 0], 'each once, and only what it subscribed to')
  await reaches(pc, one); await reaches(pc, one, OTHER)

  // Off the relay: the old link stays open for a while, and says everything a second time.
  before = seen()
  assert.equal(here.link().upgrade(PC, await pc.connect('codex')), true)
  await until(() => one.updates(NOTES) > before[0] && two.updates(NOTES) > before[2], 'moved')
  assert.equal(pc.connections.size, 2)
  await reaches(pc, one); await reaches(pc, two)

  // Gone for a while.
  pc.online = false
  for (const { client } of [...pc.connections.values()]) await client.close()
  await delay(150)
  pc.online = true
  before = seen()
  await until(() => one.updates(NOTES) > before[0], 'back')
  await reaches(pc, one)
})

test('an Agent that subscribes again has the computer asked', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  const asked = () => pc.asked.filter(what => what === 'plugin:notes resources/subscribe').length
  assert.equal(asked(), 1)
  assert.deepEqual((await one.subscribe(NOTES)).result, {})
  assert.equal(asked(), 2)
  assert.deepEqual(await pc.fire('notes:///x'), { subs: ['notes:///today'], asked: 1 })
  await one.leave(NOTES)
  assert.deepEqual((await pc.fire('notes:///x')).subs, [])
})

test('plugins that stop and start on the computer keep what Agents subscribed to', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES); await one.subscribe(OTHER)
  const again = async (what, change) => {
    const before = one.updates()
    await change()
    await until(() => one.updates() >= before + 2, what)
    await delay(60)
    assert.deepEqual([one.updates(NOTES), one.updates(OTHER)], [before / 2 + 1, before / 2 + 1], what)
  }
  // Paused, or the person took the desktop.
  await again('after a pause', async () => { await pc.pause(); await pc.resume() })
  await again('after another plugin was enabled', () => pc.owner('enable', { id: 'extra' }))
  assert.deepEqual((await pc.fire('notes:///x')).subs, ['notes:///today', 'notes:///other'])
  // Given up while the plugins are away: not brought back.
  await pc.pause()
  await one.leave(OTHER)
  const before = one.updates(NOTES)
  await pc.resume()
  await until(() => one.updates(NOTES) > before, 'restored')
  assert.deepEqual((await pc.fire('notes:///x')).subs, ['notes:///today'])
  await reaches(pc, one)
})

test('linxiq on the computer starts again, and is paused when the Agent comes back to it', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  await pc.stop()
  pc.paused = true
  await pc.start()
  pc.online = true
  await until(() => pc.connections.size, 'the link')
  await delay(100)
  const before = one.updates()
  await pc.resume()
  await until(() => one.updates() > before, 'restored')
  await reaches(pc, one)
})

test('one answer the Server did not give takes no subscription away; one that says no does', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  const push = () => pc.bridge.handleResourceNotification({ pluginId: 'notes', method: UPDATED, uri: NOTES, targets: [{ peerId: 'codex', connectionId: [...pc.connections.keys()][0] }] })
  pc.status = 503; pc.once = true
  await push()
  assert.equal(one.updates(), 0, 'not sent unchecked')
  await pc.bridge.pulse()
  await until(() => one.updates(), 'the update held back, once the Server answers')
  await reaches(pc, one)
  // Restoring meets such an answer too.
  pc.status = 503; pc.once = true
  let before = one.updates()
  for (const { client } of [...pc.connections.values()]) await client.close()
  await until(() => one.updates() > before, 'restored')
  await reaches(pc, one)

  pc.scopes = { codex: ['files'] }
  before = one.updates()
  await push()
  await delay(80)
  assert.equal(one.updates(), before)
  assert.deepEqual((await pc.fire('notes:///x')).subs, [], 'given up in the plugin')
  assert.equal(here.links.subscriptionCount('codex'), 0, 'and here')
  // Given back: nothing comes back by itself; the Agent subscribes anew when it wants to.
  pc.scopes = {}
  for (const { client } of [...pc.connections.values()]) await client.close()
  await pc.fire(); await delay(150)
  assert.equal(one.updates(), before)
  assert.deepEqual((await one.subscribe(NOTES)).result, {})
  await reaches(pc, one)
  pc.scopes = { codex: ['files'] }
  assert.ok((await one.subscribe(NOTES)).error, 'asked again, it is refused')
  assert.equal(here.links.subscriptionCount('codex'), 0)
})

test('taken back while the link is away: what cannot be restored has ended, and is not asked for again and again', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  pc.scopes = { codex: [] }
  for (const { client } of [...pc.connections.values()]) await client.close()
  await until(() => here.links.subscriptionCount('codex') === 0, 'ended')
  pc.asked.length = 0
  await delay(300)
  assert.deepEqual(pc.asked, [])
  assert.equal(one.updates(), 0)
})

test('the Agent signed in again: its windows keep their subscriptions', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  await here.links.handle({ agent: 'codex', home: here.home, op: 'reset' })
  await until(() => one.updates(), 'restored')
  assert.equal(here.made.length, 2)
  await reaches(pc, one)
})

test('windows that subscribe at the same time have one answer, also when it is no', async t => {
  const { pc, here } = await setting(t), [one, two] = [await here.open(), await here.open()]
  const no = `notes://${PC}/refused`
  const answers = await Promise.all([one, two].map(window => window.subscribe(no)))
  assert.deepEqual(answers.map(answer => !!answer.error), [true, true])
  assert.equal(here.links.subscriptionCount('codex'), 0)
  // On the computer, for two Agents.
  const ask = (deviceId, uri) => pc.bridge.rpc({ deviceId, connectionId: deviceId }, 'plugin:notes', { jsonrpc: '2.0', id: 1, method: 'resources/subscribe', params: { uri } })
  assert.deepEqual((await Promise.all([ask('a', no), ask('b', no)])).map(reply => !!reply.error), [true, true])
  assert.deepEqual((await Promise.all([ask('a', NOTES), ask('b', NOTES)])).map(reply => reply.result), [{}, {}])
  assert.deepEqual((await pc.fire('notes:///x')).subs, ['notes:///today'])
})

test('what a computer says changed is heard without any subscription, and only that computer is asked again', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  const tools = async () => (await one.rpc('tools/list')).result.tools.map(tool => tool.name)
  assert.ok((await tools()).includes('link_notes_fire'))
  await pc.fire('notes:///x', { list: true })
  await until(() => one.told('notifications/resources/list_changed'), 'resources/list_changed')

  const devices = t.mock.method(here.link(), 'devices')
  assert.equal((await tools()).includes('link_extra_fire'), false)
  const before = one.told('notifications/tools/list_changed')
  await pc.owner('enable', { id: 'extra' })
  await until(() => one.told('notifications/tools/list_changed') > before, 'tools/list_changed')
  assert.ok((await tools()).includes('link_extra_fire'))
  assert.ok((await tools()).includes('link_computer'))
  await pc.owner('disable', { id: 'extra' })
  await until(async () => !(await tools()).includes('link_extra_fire'), 'gone again')
  assert.equal(devices.mock.callCount(), 0, 'no look at all the computers')
})

test('plugins that started again leave nothing behind that goes on asking, and one refusal does not hold back the others', async t => {
  const late = [], host = { makeRunner: options => {
    const runner = createPluginRunner(options), { subscribeResource, close } = runner
    let over = false
    return Object.assign(runner, { close: () => { over = true; return close() }, subscribeResource: (...args) => { if (over) late.push(args[0]); return subscribeResource(...args) } })
  } }
  const { pc, here } = await setting(t, undefined, host), one = await here.open(), gone = `notes://${PC}/gone`
  await one.subscribe(gone); await one.subscribe(NOTES)
  for (const action of ['enable', 'disable']) {
    const before = one.updates(NOTES)
    await pc.owner(action, { id: 'extra' })
    await until(() => one.updates(NOTES) > before, 'restored')
  }
  await delay(1_500)
  assert.deepEqual(late, [], 'a plugin process that is gone is not asked')
  assert.equal(one.updates(gone), 0)
  await reaches(pc, one)
})

test('a plugin that says its tools again is not subscribed again, and the Agent is not told to read', async t => {
  const runners = []
  const { pc, here } = await setting(t, undefined, { makeRunner: options => { const runner = createPluginRunner(options); if (options.manifest.id === 'notes') runners.push(runner); return runner } })
  const one = await here.open()
  await one.subscribe(NOTES)
  await runners.at(-1).refreshTools()
  await delay(80)
  assert.deepEqual(await pc.fire('notes:///x'), { subs: ['notes:///today'], asked: 1 })
  assert.equal(one.updates(), 0)
})

test('a resource whose plugin never answers about it any more does not keep that plugin from working', async t => {
  let started = 0
  const { pc, here } = await setting(t, undefined, { makeRunner: options => createPluginRunner({ ...options, requestTimeoutMs: 700, resourceTimeoutMs: 700, onStatus: status => { if (status.state === 'ready' && options.manifest.id === 'notes') started++; options.onStatus(status) } }) })
  const one = await here.open()
  await one.subscribe(`notes://${PC}/stuck`); await one.subscribe(NOTES)
  const first = started
  await pc.pause(); await pc.resume()
  // Asked once, it takes the plugin's process with it (a request it does not answer). The next one serves.
  await until(() => started >= first + 2, 'the plugin again')
  await delay(2_500)
  assert.equal(started, first + 2)
  await until(() => one.updates(NOTES), 'the other one restored')
  await reaches(pc, one)
})

test('what was asked together with a resource the plugin does not answer about is not put off for it', async t => {
  const { pc, here } = await setting(t, undefined, { makeRunner: options => createPluginRunner({ ...options, requestTimeoutMs: 700, resourceTimeoutMs: 700 }) })
  const one = await here.open()
  await pc.pause(); await pc.resume()
  const stuck = one.subscribe(`notes://${PC}/stuck`)
  await delay(350)
  const slow = one.subscribe(`notes://${PC}/slow`)
  assert.ok((await stuck).error); assert.ok((await slow).error)
  await until(async () => !(await one.subscribe(`notes://${PC}/slow`)).error, 'the other one')
  assert.ok((await one.subscribe(`notes://${PC}/stuck`)).error)
  assert.deepEqual((await pc.fire('notes:///x')).subs, ['notes:///slow'], 'its process was not ended again')
})

test('an Agent that gives a resource up right after asking for it, without waiting, does not keep it', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  const answers = await Promise.all([one.subscribe(NOTES), one.leave(NOTES), one.subscribe(OTHER), one.leave(OTHER), one.subscribe(OTHER)])
  assert.deepEqual(answers.map(answer => answer.result), [{}, {}, {}, {}, {}])
  assert.equal(here.links.subscriptionCount('codex'), 1)
  assert.deepEqual((await pc.fire('notes:///x')).subs, ['notes:///other'])
  await reaches(pc, one, OTHER)
})

test('a subscription given up is given up in the plugin too, also while nothing else is let through', async t => {
  const { pc, here } = await setting(t), one = await here.open(), subs = async () => (await pc.fire('notes:///x')).subs
  // The Server does not answer.
  await one.subscribe(NOTES)
  pc.status = 503
  await one.leave(NOTES)
  pc.status = 200
  await until(async () => !(await subs()).length, 'given up', 2_000)
  // Plugins are starting again for another one.
  await one.subscribe(NOTES)
  const enabling = pc.owner('enable', { id: 'extra' })
  await new Promise(resolve => setImmediate(resolve))
  await one.leave(NOTES)
  await enabling
  await delay(100)
  assert.deepEqual(await subs(), [])
})

test('a link that closes while plugins start takes its subscriptions with it', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  await pc.pause()
  pc.paused = false; pc.online = false
  const pulse = pc.bridge.pulse()
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  for (const { client } of [...pc.connections.values()]) await client.close()
  await pulse
  await pc.resume()
  await until(async () => !(await pc.fire('notes:///x')).subs.length, 'given up in the plugin', 3_000)
})

test('an update held back for a link that closed is not checked with the Server again and again', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  await one.subscribe(NOTES)
  pc.status = 503
  await pc.bridge.handleResourceNotification({ pluginId: 'notes', method: UPDATED, uri: NOTES, targets: [{ peerId: 'codex', connectionId: [...pc.connections.keys()][0] }] })
  pc.online = false
  for (const { client } of [...pc.connections.values()]) await client.close()
  await delay(50)
  pc.checks = 0
  for (let i = 0; i < 3; i++) { await pc.bridge.pulse(); await delay(20) }
  assert.equal(pc.checks, 0)
})

test('a computer that changes again while it is being asked is asked again, and a late answer does not count', async t => {
  const { pc, here } = await setting(t), one = await here.open()
  const offered = async () => (await one.rpc('tools/list')).result.tools.some(tool => tool.name === 'link_extra_fire')
  assert.equal(await offered(), false)
  let late, describes = 0
  const held = new Promise(resolve => { late = resolve })
  pc.described = () => ++describes === 1 ? held : undefined
  await pc.owner('disable', { id: 'notes' })
  await until(() => describes, 'asked')
  await pc.owner('enable', { id: 'extra' })
  try { await until(offered, 'the second change', 3_000) } finally { late() }
  await delay(200)
  assert.equal(await offered(), true)
})

test('an idle Agent asks for nothing, and its link closes after ten minutes', async t => {
  const root = folder(t), asked = []
  const device = { deviceId: PC, name: 'example-pc', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['computer'] }] } }
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_800_000_000_000 })
  const here = agentSide(t, root, { online: true }, { createLink: async () => ({ devices: async () => { asked.push('devices'); return [device] }, resolve: async () => device,
    tools: async () => { asked.push('tools'); return { tools: [{ name: 'computer', inputSchema: { type: 'object', properties: {} } }] } }, connect: async () => ({ client: {} }), call: async () => ({ content: [] }), drop() {}, close: async () => asked.push('closed') }) })
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }
  const one = await here.open()
  await one.rpc('tools/list')
  await settle()
  assert.equal(here.links.size, 1)
  asked.length = 0
  for (let second = 0; second < 3 * 60 * 60; second += 10) { t.mock.timers.tick(10_000); await settle() }
  assert.deepEqual(asked, ['closed'])
  assert.equal(here.links.size, 0)
  // Used again, it looks again.
  await one.rpc('tools/call', { name: 'link_devices', arguments: {} })
  assert.ok(asked.includes('devices'))
})

test('`linxiq mcp`: linxiq on this computer starts again, and the Agent\'s subscriptions with it', { skip: process.platform === 'win32' && 'unix socket paths' }, async t => {
  const { root, pc, here } = await setting(t), app = join(root, 'app', 'linxiq.mjs')
  execFileSync(process.execPath, ['products/linxiq-computer/build.mjs', '--out', app], { stdio: 'ignore' })
  // linxiq here, as its control pipe: the same home again after each start.
  const start = async () => {
    const own = agentSide(t, root, pc), sockets = new Set()
    const control = new OwnerControl({ home: own.base, version: 'test', settings: { server: SERVER }, writeSettings() {}, runtime: () => null, agentLink: own.links.handle, agentLinkWatch: own.links.watch })
    control.audit = () => {}
    await control.start()
    control.server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
    return { ...own, stop: async () => { const closed = new Promise(resolve => control.server.close(resolve)); for (const socket of sockets) socket.destroy(); await closed; own.links.close() } }
  }
  let running = await start()
  t.after(() => running.stop())
  const child = spawn(process.execPath, [app, 'mcp', '--as', 'codex'], { env: { ...process.env, LINXIQ_HOME: here.base, JEV_API_KEY: '' }, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const one = mcpClient(child.stdin, child.stdout)
  await one.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } })
  assert.deepEqual((await one.rpc('resources/subscribe', { uri: NOTES })).result, {})
  await reaches(pc, one)
  // Back after a moment, as after an update; twice.
  for (const away of [0, 1_500]) {
    await running.stop()
    const before = one.updates()
    await delay(away)
    running = await start()
    await until(() => one.updates() > before, 'restored', 15_000)
    await delay(100)
    assert.equal(one.updates(), before + 1, 'told once')
    await reaches(pc, one)
  }
  // A code of JSON-RPC comes through the pipe too.
  assert.equal((await one.rpc('resources/subscribe', { uri: 'notes://another-computer/x' })).error.code !== 0, true)
  child.stdin.end()
})
