import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { activityText } from '../products/linxiq-computer/activity-text.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { createPluginRunner, signPlugin } from '../products/linxiq-computer/plugins/runner.js'
import { createWrites } from '../products/linxiq-computer/plugins/writes.js'
import { createSessionLink, runSessionHost } from '../products/linxiq-computer/session-link.js'

const signing = generateKeyPairSync('ed25519')
const publicKey = signing.publicKey.export({ type: 'spki', format: 'pem' }), privateKey = signing.privateKey.export({ type: 'pkcs8', format: 'pem' })
const tools = [
  { name: 'notes_look', scope: 'look', effect: 'read' },
  { name: 'notes_send', scope: 'send', effect: 'write' },
  { name: 'notes_pay', scope: 'pay', effect: 'write', approval: 'each' },
]
// Each write it really does is a line in writes.txt; `task` says how it then goes on.
const program = `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const schema = { type: 'object', properties: { account_id: { type: 'string' }, resource_id: { type: 'string' } } }
const resources = ['notes:///acct/one', 'notes:///acct/one/pages/1', 'notes:///acct/two', 'notes:///accounts', 'notes:///acct/one/../two']
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: { subscribe: true } }, serverInfo: { name: 'notes', version: '1' } } })
  if (method === 'tools/list') return send({ id, result: { tools: ${JSON.stringify(tools.map(tool => tool.name))}.map(name => ({ name, inputSchema: schema })) } })
  if (method === 'plugins/bind') return send({ id, result: { ok: true } })
  if (method === 'plugins/resources') return send({ id, result: { accounts: [{ id: 'acct', label: 'A', status: 'online', resources: ['one', 'two'].map(id => ({ id, label: id, kind: 'book' })) }] } })
  if (method === 'resources/list') { if (process.env.LINXIQ_PLUGIN_HOME.includes('slow')) return; return send({ id, result: { resources: resources.map(uri => ({ uri, name: uri })) } }) }
  if (method === 'resources/read') return send({ id, result: { contents: [{ uri: params.uri, text: 'text of ' + params.uri }, { uri: 'notes:///acct/two', text: 'secret' }] } })
  if (method === 'resources/subscribe') { appendFileSync(join(process.env.LINXIQ_PLUGIN_HOME, 'subscribed.txt'), params.uri + '\\n'); return send({ id, result: {} }) }
  if (method !== 'tools/call') return send({ id, error: { code: -32601, message: 'no' } })
  const { task, ms = 0 } = params.arguments
  if (params.name !== 'notes_look') appendFileSync(join(process.env.LINXIQ_PLUGIN_HOME, 'writes.txt'), task + '\\n')
  if (task === 'crash') process.exit(3)
  if (task === 'change') send({ method: 'notifications/resources/updated', params: { uri: params.arguments.uri } })
  if (task === 'refused') return send({ id, error: { code: -32000, message: 'private detail' } })
  setTimeout(() => send({ id, result: { content: [{ type: 'text', text: task === 'empty' ? '' : 'done ' + task + ' ' + Math.random() }] } }), ms)
})
`
const one = { account_id: 'acct', resource_id: 'one' }

function fixture(t, { resources = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-writes-')), source = join(root, 'source'), directory = join(root, 'plugins')
  mkdirSync(source)
  writeFileSync(join(source, 'plugin.json'), JSON.stringify({ manifestVersion: 2, id: 'notes', version: '1.0.0', title: 'Notes', runtime: 'node', entry: 'main.mjs',
    platforms: [`${process.platform}-${process.arch}`], ...(resources && { resources: true }), tools, events: [] }))
  writeFileSync(join(source, 'main.mjs'), program)
  signPlugin(source, 'test', privateKey)
  const updates = []
  let host
  const start = async () => { host = createPluginHost({ directory, builtinKeys: { test: publicKey }, onResourceNotification: event => updates.push(event.uri) }); await host.start() }
  t.after(async () => { await host?.close(); rmSync(root, { recursive: true, force: true }) })
  const lines = name => {
    try {
      const at = join(directory, 'publishers'), [publisher] = readdirSync(at)
      return readFileSync(join(at, publisher, 'notes', 'data', name), 'utf8').trim().split('\n')
    } catch { return [] }
  }
  const wrote = () => lines('writes.txt')
  const call = async (requestId, args, { peer = 'agent', tool = 'send', approval } = {}) => {
    const reply = await host.rpc(peer, 'plugin:notes', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: `notes_${tool}`, arguments: args, _meta: { 'linxiq.com/requestId': requestId } } }, { approval })
    return reply.ask ? reply : { text: reply.result.content[0].text, isError: reply.result.isError === true }
  }
  return { root, source, directory, start, call, wrote, updates, placed: () => lines('subscribed.txt'), host: () => host,
    async restart() { await host.close(); await start() },
    async ready() {
      await start()
      await host.admin('install', { sourceDir: source })
      await host.admin('enable', { id: 'notes' })
      for (const peerId of ['agent', 'other']) await host.admitWriter({ pluginId: 'notes', peerId, scopes: ['send'] })
    },
    rpc: (method, params) => host.rpc('agent', 'plugin:notes', { jsonrpc: '2.0', id: 1, method, params }) }
}
async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) { if (await check()) return; await delay(10) }
  assert.fail('Never came')
}

test('a write asked for again with its request ID gets the first answer: at once, later, and after linxiq restarted', async t => {
  const f = fixture(t)
  await f.ready()
  const id = randomUUID(), args = { task: 'hello', ms: 50 }
  const [first, meanwhile] = await Promise.all([f.call(id, args), f.call(id, args)])
  assert.match(first.text, /^done hello/)
  assert.deepEqual(meanwhile, first)
  assert.deepEqual(await f.call(id, args), first)
  await f.restart()
  assert.deepEqual(await f.call(id, args), first)
  assert.deepEqual(f.wrote(), ['hello'])
  // Another request is another write, also with the same words; so is another Agent's with the same ID.
  assert.notDeepEqual(await f.call(randomUUID(), args), first)
  assert.notDeepEqual(await f.call(id, args, { peer: 'other' }), first)
  assert.deepEqual(f.wrote(), ['hello', 'hello', 'hello'])
  // An ID used again for something else does neither.
  const reused = await f.call(id, { task: 'changed' })
  assert.equal(reused.isError, true)
  assert.match(reused.text, /没有执行/)
  assert.equal(f.wrote().length, 3)
  // No arguments is no arguments, however it is written.
  const bare = randomUUID(), empty = await f.call(bare, null)
  assert.deepEqual(await f.call(bare, null), empty)
  assert.equal(f.wrote().length, 4)
  // A read is simply done again.
  assert.notDeepEqual(await f.call(id + 'r', args, { tool: 'look' }), await f.call(id + 'r', args, { tool: 'look' }))
})

test('a write whose plugin crashed is not known to have ended, and no repeat runs it again', async t => {
  const f = fixture(t)
  await f.ready()
  const id = randomUUID()
  assert.match((await f.call(id, { task: 'crash' })).text, /不知道有没有做成/)
  await until(() => f.host().description('agent').length)
  assert.match((await f.call(id, { task: 'crash' })).text, /不知道有没有做成/)
  await f.restart()
  assert.match((await f.call(id, { task: 'crash' })).text, /不知道有没有做成/)
  assert.deepEqual(f.wrote(), ['crash'])
  // One that the plugin itself said failed is answered so again, without its own words.
  const refused = randomUUID(), said = await f.call(refused, { task: 'refused' })
  assert.equal(said.isError, true)
  assert.doesNotMatch(said.text, /private/)
  assert.deepEqual(await f.call(refused, { task: 'refused' }), said)
  assert.deepEqual(f.wrote(), ['crash', 'refused'])
})

test('linxiq killed in the middle of a write: the next one does not do it again', async t => {
  const f = fixture(t)
  await f.ready()
  await f.host().close()
  const id = randomUUID(), args = { task: 'killed', ms: 60_000 }
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { createPluginHost } = await import(${JSON.stringify(new URL('../products/linxiq-computer/plugins/host.js', import.meta.url).href)})
    const host = createPluginHost({ directory: ${JSON.stringify(f.directory)}, builtinKeys: { test: ${JSON.stringify(publicKey)} } })
    await host.start()
    await host.rpc('agent', 'plugin:notes', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_send', arguments: ${JSON.stringify(args)}, _meta: { 'linxiq.com/requestId': ${JSON.stringify(id)} } } })
  `], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await until(() => f.wrote().length)
  child.kill('SIGKILL')
  await f.start()
  const told = await f.call(id, args)
  assert.equal(told.isError, true)
  assert.match(told.text, /不知道有没有做成/)
  assert.deepEqual(f.wrote(), ['killed'])
})

test('a write taken back under the Agent, by a pause or another setting, is never said to have been refused', async t => {
  const f = fixture(t), state = { enabled: true, allowed: true }
  const bridge = pluginBridge({ session: userPluginSession({ home: f.root, create: options => createPluginHost({ ...options, builtinKeys: { test: publicKey } }) }),
    identity: () => ['https://remote.example', 'me', 'pc'], allowed: () => state.allowed, freshAllows: async () => state.allowed, isEnabled: () => state.enabled, confirm: async () => ({ by: 'web' }) })
  t.after(() => bridge.close().catch(() => {}))
  const owner = (action, params) => bridge.owner({ action, params })
  await owner('install', { sourceDir: f.source })
  await owner('enable', { id: 'notes' })
  const [scope] = readdirSync(join(f.root, 'plugins')), [publisher] = readdirSync(join(f.root, 'plugins', scope, 'publishers'))
  const wrote = () => { try { return readFileSync(join(f.root, 'plugins', scope, 'publishers', publisher, 'notes', 'data', 'writes.txt'), 'utf8') } catch { return '' } }
  const call = (id, task, tool = 'send') => bridge.rpc({ deviceId: 'agent' }, 'plugin:notes', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: `notes_${tool}`, arguments: { task, ms: 400 }, _meta: { 'linxiq.com/requestId': id } } })
  const under = async (task, change) => {
    const id = randomUUID(), calling = call(id, task)
    await until(() => wrote().includes(task))
    await change()
    const { result } = await calling
    assert.equal(result.isError, true, task)
    assert.match(result.content[0].text, /已经交给插件/, task)
    assert.doesNotMatch(result.content[0].text, /done/)
    return id
  }
  await call(randomUUID(), 'first')
  const id = await under('route', () => owner('target', { id: 'mine', type: 'codex' }))
  await until(async () => (await bridge.describe({ deviceId: 'agent' })).length)
  await under('paused', async () => { state.enabled = false; await bridge.pulse() })
  // Nothing new runs while it is paused, and that is said as such.
  await assert.rejects(call(randomUUID(), 'later'), { code: 'PERMISSION_DENIED' })
  state.enabled = true
  await until(async () => (await bridge.describe({ deviceId: 'agent' })).length)
  await under('revoked', () => { state.allowed = false })
  await assert.rejects(call(id, 'route'), { code: 'PERMISSION_DENIED' })
  state.allowed = true
  // What was only read is refused as before.
  const looking = call(randomUUID(), 'look', 'look')
  await delay(100)
  state.allowed = false
  await assert.rejects(looking, { code: 'PERMISSION_DENIED' })
  assert.equal(wrote(), 'first\nroute\npaused\nrevoked\n')
})

test('what writes answered is gone after a day, also when nothing more is written, and a full record makes room', t => {
  const directory = mkdtempSync(join(tmpdir(), 'linxiq-kept-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const names = () => readdirSync(join(directory, 'writes')).sort()
  const aged = (name, hours) => { const at = new Date(Date.now() - hours * 3_600_000); utimesSync(join(directory, 'writes', `${name}.json`), at, at) }
  let later = 0
  const writes = createWrites({ directory, limit: 3, now: () => Date.now() + later })
  for (const name of ['a', 'b', 'c']) { writes.sent(name, 's'); writes.done(name, 's', { content: [] }) }
  assert.throws(() => writes.sent('d', 's'), { code: 'PLUGIN_BUSY' })
  // A repeat comes within minutes: rather than refuse every write for a day, those of more than an hour ago go.
  aged('a', 2)
  later = 61_000
  writes.sent('d', 's')
  assert.deepEqual(names(), ['b.json', 'c.json', 'd.json'])
  aged('b', 25)
  createWrites({ directory }).find('other')
  assert.deepEqual(names(), ['c.json', 'd.json'])
})

test('a write that cannot be remembered is not sent, and may be asked for again', async t => {
  const f = fixture(t)
  await f.ready()
  const id = randomUUID()
  writeFileSync(join(f.directory, 'writes'), 'in the way')
  for (const { text } of await Promise.all([f.call(id, { task: 'late' }), f.call(id, { task: 'late' })])) assert.match(text, /没有执行/)
  assert.deepEqual(f.wrote(), [])
  rmSync(join(f.directory, 'writes'))
  assert.match((await f.call(id, { task: 'late' })).text, /^done late/)
  assert.deepEqual(f.wrote(), ['late'])
})

test('a write the person is asked about every time is not asked about again once it ran', async t => {
  const f = fixture(t)
  await f.ready()
  const id = randomUUID(), pay = approval => f.call(id, { task: 'pay' }, { tool: 'pay', approval })
  const { ask } = await pay(), again = (await pay()).ask
  assert.equal(ask.once, false)
  const paid = await pay(ask.token)
  assert.match(paid.text, /^done pay/)
  // The person answered both questions, or the first answer was lost on the way.
  assert.deepEqual(await pay(again.token), paid)
  assert.deepEqual(await pay(), paid)
  assert.deepEqual(f.wrote(), ['pay'])
})

test('MCP resources are those of the content the person chose, and what a write there answered is kept back once it is not', async t => {
  const f = fixture(t, { resources: true })
  await f.ready()
  const bind = ids => f.host().admin('bind', { id: 'notes', resources: ids.map(resourceId => ({ accountId: 'acct', resourceId, receiveEvents: false })) })
  const listed = async () => (await f.rpc('resources/list', {})).result.resources.map(entry => entry.uri)
  assert.deepEqual(await listed(), [])
  assert.match((await f.rpc('resources/read', { uri: 'notes:///acct/one' })).error.message, /没有允许使用/)
  await bind(['one'])
  assert.deepEqual(await listed(), ['notes:///acct/one', 'notes:///acct/one/pages/1'])
  // Nothing of another one comes along in an answer either.
  assert.deepEqual((await f.rpc('resources/read', { uri: 'notes:///acct/one' })).result.contents.map(part => part.text), ['text of notes:///acct/one'])
  for (const uri of ['notes:///acct/two', 'notes:///accounts', 'notes:///acct/one/../two', 'notes:///acct/one/%2e%2e/two', 'notes:///acct', 'notes:///acct%2Fone', 'notes:///acct/one/x%2F..%2F..%2F..%2Ftwo']) {
    for (const method of ['resources/read', 'resources/subscribe']) assert.match((await f.rpc(method, { uri })).error?.message ?? 'allowed', /没有允许使用/, `${method} ${uri}`)
  }
  assert.deepEqual((await f.rpc('resources/subscribe', { uri: 'notes:///acct/one' })).result, {})
  const recorded = readFileSync(join(f.directory, 'activity.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line).action)
  assert.ok(recorded.includes('resource.read') && recorded.includes('resource.subscribed') && recorded.includes('resource.refused'))

  const id = randomUUID(), args = { ...one, task: 'noted' }
  assert.match((await f.call(id, args)).text, /^done noted/)
  await bind(['two'])
  assert.match((await f.call(id, args)).text, /答复现在不能给出/)
  assert.deepEqual(f.wrote(), ['noted'])
})

test('a subscription tells of what the person has chosen only, also after plugins started again, and goes on once it is chosen again', async t => {
  const f = fixture(t, { resources: true }), uri = 'notes:///acct/one', two = { account_id: 'acct', resource_id: 'two' }
  await f.ready()
  const bind = ids => f.host().admin('bind', { id: 'notes', resources: ids.map(resourceId => ({ accountId: 'acct', resourceId, receiveEvents: false })) })
  const change = () => f.call(randomUUID(), { ...two, task: 'change', uri }, { tool: 'look' })
  await bind(['one', 'two'])
  assert.deepEqual((await f.rpc('resources/subscribe', { uri })).result, {})
  await change()
  assert.deepEqual(f.updates, [uri])

  await bind(['two'])
  await change(); await change()
  f.host().tellNotices()
  assert.deepEqual(f.updates, [uri], 'not chosen: nothing is told')
  await bind(['one', 'two'])
  assert.deepEqual(f.updates, [uri, uri], 'chosen again: what was missed is told, once')

  await bind(['two'])
  await f.restart()
  const placed = f.placed().length
  await f.host().adoptSubscriptions([{ peer: 'agent', connectionId: '', connector: 'plugin:notes', uri }])
  await f.call(randomUUID(), { ...two, task: 'look' }, { tool: 'look' })
  assert.deepEqual([f.placed().length, f.updates.length], [placed, 2], 'the plugin is not asked for it either')
  await bind(['one', 'two'])
  await until(() => f.updates.length === 3)
  assert.equal(f.placed().length, placed + 1)
})

test('a configuration file cannot say who may write', async t => {
  const f = fixture(t), file = join(f.root, 'setup.json'), at = '2026-12-15T00:00:00.000Z'
  await f.ready()
  const status = async () => (await f.host().admin('status')).writers.map(writer => writer.peerId)
  writeFileSync(file, JSON.stringify({ enabled: ['notes'], writers: [{ pluginId: 'notes', peerId: 'intruder', scopes: ['send'], at }] }))
  await f.host().admin('configure', { file })
  assert.deepEqual(await status(), ['agent', 'other'])
  assert.ok((await f.call(randomUUID(), { task: 'x' }, { peer: 'intruder' })).ask)
  assert.deepEqual(f.wrote(), [])
})

test('a list that takes too long does not end a write in the same process; the process starts anew after it', async t => {
  const { root, source } = fixture(t), events = []
  const runner = createPluginRunner({ manifest: JSON.parse(readFileSync(join(source, 'plugin.json'), 'utf8')), entry: join(source, 'main.mjs'), home: join(root, 'slow'), verifyEntry: () => true,
    requestTimeoutMs: 150, resourceTimeoutMs: 150, restartBaseMs: 20, onStatus: ({ state, reason }) => events.push(reason ?? state) })
  t.after(() => runner.close())
  // The first start may take longer than a request here.
  for (let attempt = 0; !events.includes('ready') && attempt < 50; attempt++) await runner.start().catch(() => delay(50))
  events.length = 0
  const write = runner.call('notes_send', { task: 'long', ms: 600 }, { approved: true })
  await assert.rejects(runner.listResources(), { code: 'PLUGIN_TIMEOUT' })
  await assert.rejects(runner.call('notes_send', { task: 'next' }, { approved: true }), { code: 'PLUGIN_BUSY' })
  assert.match((await write).content[0].text, /^done long/)
  await until(() => events.includes('Plugin resources/list timed out') && events.includes('ready'))
  assert.equal(readFileSync(join(root, 'slow', 'writes.txt'), 'utf8'), 'long\n')
})

test('reading a plugin\'s resource, and having its changes told, is in the record and shows as activity; listing is not', async t => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-record-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const control = new OwnerControl({ home, version: '1', settings: { name: 'example-pc' }, writeSettings() {}, runtime: () => ({ hostStatus: () => ({ connectedClients: [{ deviceId: 'agent', name: 'Agent' }] }) }) })
  const ask = (method, params) => control.guard({ deviceId: 'agent' }, 'plugin:notes', { jsonrpc: '2.0', id: 1, method, params }, async () => ({ message: method === 'resources/subscribe' ? { error: {} } : { result: {} } }))
  await ask('resources/list', {})
  assert.equal(control.status().controllers[0].calls, 0)
  await ask('resources/read', { uri: 'notes:///acct/private-page' })
  const [shown] = control.status().controllers
  assert.deepEqual([shown.lastTool, shown.active, shown.calls], ['plugin:notes/resources.read', true, 1])
  await ask('resources/subscribe', { uri: 'notes:///acct/private-page' })
  const text = readFileSync(join(home, 'audit.jsonl'), 'utf8'), lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(({ connector, tool, ok }) => [connector, tool, ok]), [['plugin:notes', 'resources.read', true], ['plugin:notes', 'resources.subscribe', false]])
  assert.doesNotMatch(text, /private-page/)
  assert.equal(activityText({ action: 'tool:plugin:notes/resources.read' }), '使用插件的内容（read）')
  assert.equal(existsSync(join(home, 'audit.1.jsonl')), false)
})

test('an Agent\'s call of a plugin tool carries a request ID of its own, for every link that takes it on', async t => {
  const input = new PassThrough(), output = new PassThrough(), calls = []
  const computer = { deviceId: 'pc', name: 'example-pc', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'plugin:notes', name: 'notes', tools: ['notes_send'] }] } }
  const served = serveLocalMcp({ version: 'test', input, output, controller: { devices: async () => [computer], resolve: async () => computer,
    tools: async () => ({ tools: [{ name: 'notes_send', inputSchema: { type: 'object', properties: {} } }] }),
    call: async (deviceId, connector, name, args, options) => { calls.push(options.requestId); return { content: [{ type: 'text', text: 'done' }] } } } })
  t.after(() => { input.end(); return served })
  const lines = createInterface({ input: output })[Symbol.asyncIterator]()
  for (const [id, method, params] of [[1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } }], [2, 'tools/list', {}],
    [3, 'tools/call', { name: 'link_notes_send', arguments: { device: 'example-pc' } }], [4, 'tools/call', { name: 'link_notes_send', arguments: { device: 'example-pc' } }]]) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    let reply
    do reply = JSON.parse((await lines.next()).value); while (reply.id !== id)
    assert.equal(reply.error, undefined)
  }
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0], calls[1])
  for (const id of calls) assert.match(id, /^[0-9a-f]{32}$/)
})

test('the person\'s Windows session ends under a call: the Agent hears that it may have been done', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-session-'))
  const link = await createSessionLink({ linkFile: join(dir, 'link.json') })
  const { port, token } = JSON.parse(readFileSync(join(dir, 'link.json'), 'utf8'))
  const bridge = pluginBridge({ session: request => link.call('plugins', request), identity: () => ['https://remote.example', 'me', 'pc'],
    allowed: () => true, freshAllows: async () => true, isEnabled: () => true, confirm: async () => assert.fail() })
  t.after(async () => { await bridge.close().catch(() => {}); link.close(); rmSync(dir, { recursive: true, force: true }) })
  const call = () => bridge.rpc({ deviceId: 'agent' }, 'plugin:notes', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'notes_send', arguments: {} } })
  // Nobody there: nothing was sent.
  await assert.rejects(call(), { code: 'NO_SESSION' })
  let hosts = 0
  const signIn = async () => {
    const asked = Promise.withResolvers(), here = new Promise(resolve => { const off = link.onChange(host => { if (host) { off(); resolve(host) } }) })
    const ready = new Promise(resolve => void runSessionHost({ port, token, controlPipe: join(dir, `control-${++hosts}.sock`), onReady: resolve,
      handlers: { plugins: request => { if (request.kind !== 'rpc') return null; asked.resolve(); return new Promise(() => {}) } } }))
    const [host] = await Promise.all([here, ready])
    return { host, asked: asked.promise }
  }
  const unknown = reply => {
    assert.deepEqual([reply.id, reply.result.isError], [7, true])
    assert.match(reply.result.content[0].text, /不知道有没有做成/)
  }
  const first = await signIn(), calling = call()
  await first.asked
  first.host.socket.destroy()
  unknown(await calling)
  // They sign in again elsewhere: the new session takes the place of one whose call still runs.
  const second = await signIn(), running = call()
  await second.asked
  await signIn()
  unknown(await Promise.race([running, delay(2_000).then(() => assert.fail('No answer'))]))
})
