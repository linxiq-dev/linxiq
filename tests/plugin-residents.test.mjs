import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { COMPANY_PLUGIN_VERSION } from '../products/linxiq-computer/plugins/company-version.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { createDistribution } from '../products/linxiq-computer/plugins/catalog.js'
import { memoryOf, tasklistBytes, treeBytes } from '../products/linxiq-computer/plugins/memory.js'
import { createResidents, privateFolder } from '../products/linxiq-computer/plugins/residents.js'
import { createPluginStore, packPlugin, signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const pair = () => { const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }), spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) } }
const ours = pair(), stranger = pair()
const platform = `${process.platform}-${process.arch}`
const tools = [
  { name: 'office_wait', scope: 'look', effect: 'read', timeoutMs: 1_000 },
  { name: 'office_add', scope: 'add', effect: 'write' },
]
// Says in diary.txt when it starts and ends; `do` is what a call has it do.
const program = `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
const diary = text => appendFileSync(join(process.env.LINXIQ_PLUGIN_HOME, 'diary.txt'), text + '\\n')
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const waiting = new Map(), held = []
let next = 1, deaf = false
const ask = (method, params) => new Promise(resolve => { const id = 'own-' + next++; waiting.set(id, resolve); send({ id, method, params }) })
diary('start ' + process.pid)
const lines = createInterface({ input: process.stdin })
lines.on('close', () => { if (globalThis.stubborn) { setInterval(() => {}, 1000); return } setTimeout(() => { diary('end ' + process.pid); process.exit(0) }, 50) })
lines.on('line', async line => {
  const { id, method, params, result, error } = JSON.parse(line)
  if (!method) { waiting.get(id)?.(error ? { error } : result); return }
  if (deaf) return
  if (id === undefined) { diary(method + (params?.requestId !== undefined ? '' : ' ' + JSON.stringify(params ?? null))); return }
  const answer = value => send({ id, result: value })
  const say = value => answer({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  if (method === 'initialize') { diary('resident ' + JSON.stringify(params.capabilities.experimental?.['linxiq.com/resident'])); return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'office', version: '1' } }) }
  if (method === 'tools/list') return answer({ tools: ${JSON.stringify(tools.map(tool => tool.name))}.map(name => ({ name, inputSchema: { type: 'object' } })) })
  if (method === 'ping') return answer({})
  if (method === 'linxiq/wake') return answer({ woken: params.who })
  if (method !== 'tools/call') return send({ id, error: { code: -32601, message: 'no' } })
  const { do: task } = params.arguments
  if (task === 'forever') return
  if (task === 'crash') process.exit(5)
  if (task === 'deaf') { deaf = true; return say('not listening any more') }
  if (task === 'stubborn') globalThis.stubborn = true
  if (task === 'eat') { held.push(Buffer.alloc(220 * 1024 * 1024, 1)); return say(held.length) }
  if (task === 'ask') return say([await ask('linxiq/hello', { a: 1 }), await ask('linxiq/broken'), await ask('linxiq/unknown')])
  if (task === 'ask much') return say(await ask('linxiq/much'))
  if (task === 'give up') { const asked = ask('linxiq/slow'); setTimeout(() => send({ method: 'notifications/cancelled', params: { requestId: 'own-' + (next - 1) } }), 50); void asked; return say('gave up') }
  if (method === 'tools/call' && params.name === 'office_add') diary('add ' + task)
  say({ pid: process.pid, task })
})
`

function pack(root, { id = 'office', version = '1.0.0', signer = ours, keyId = 'linxiq-test', resident = { memoryMb: 200 }, source = program, list = tools, more } = {}) {
  const at = mkdtempSync(join(root, 'src-'))
  writeFileSync(join(at, 'plugin.json'), JSON.stringify({ manifestVersion: 2, id, version, title: 'Office', runtime: 'node', entry: 'main.mjs', platforms: [platform], ...(resident && { resident }), tools: list, events: [], ...more }))
  writeFileSync(join(at, 'main.mjs'), source)
  signPlugin(at, keyId, signer.key)
  return at
}

function setup(t, { runner, every = 20, catalog = [], folder } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-residents-')), home = join(root, 'home')
  mkdirSync(home)
  const state = { identity: ['https://remote.example', 'me', 'pc'], person: true, desktop: true, asked: 0, updates: [], told: 0, log: [], slowEnded: 0 }
  let residents, bridge, person
  const start = () => {
    residents = createResidents({ home, every, identity: () => state.identity, log: line => state.log.push(line), keys: [{ id: 'linxiq-test', spki: ours.spki }],
      distribution: { entries: catalog, folder, request: () => assert.fail() }, onNotify: event => void bridge.handleResourceNotification(event), runner: { restartBaseMs: 20, ...runner },
      methods: { hello: params => ({ got: params }), much: () => ({ text: 'x'.repeat(2 * 1024 * 1024) }), broken: () => { throw Object.assign(new Error('not now'), { code: 'LATER' }) },
        slow: (params, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => { state.slowEnded++; reject(signal.reason) })) } })
    person = userPluginSession({ home: join(root, 'person'), distribution: createDistribution({ entries: catalog, folder, request: () => assert.fail() }) })
    bridge = pluginBridge({ session: request => residents.session(request, theirs => state.person ? person(theirs) : Promise.reject(Object.assign(new Error('nobody'), { code: 'NO_SESSION' }))),
      residents: { has: residents.has, any: residents.any, enabled: () => true }, identity: () => state.identity, allowed: () => true, freshAllows: async () => true,
      isEnabled: () => state.desktop, onResourceNotification: event => state.updates.push(event), onToolsChanged: () => { state.told++ }, confirm: async () => { state.asked++; return { by: 'web' } } })
  }
  const end = async () => { await residents.close(); await bridge.close().catch(() => {}) }
  start()
  t.after(async () => { await end(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }) })
  const data = () => join(home, 'residents', createHash('sha256').update(JSON.stringify(['https://remote.example', 'me', 'pc'])).digest('hex').slice(0, 20), 'publishers', createHash('sha256').update(Buffer.from(ours.spki, 'base64')).digest('hex').slice(0, 20), 'office', 'data')
  const diary = () => { try { return readFileSync(join(data(), 'diary.txt'), 'utf8').trim().split('\n') } catch { return [] } }
  const owner = (action, params) => bridge.owner({ action, params })
  const call = async (task, { tool = 'wait', id } = {}) => {
    const reply = await bridge.rpc({ deviceId: 'agent' }, 'plugin:office', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `office_${tool}`, arguments: { do: task }, ...(id && { _meta: { 'linxiq.com/requestId': id } }) } })
    const { text } = reply.result.content[0]
    try { return JSON.parse(text) } catch { return text }
  }
  return { root, home, state, owner, call, diary, data, start, end, residents: () => residents, bridge: () => bridge,
    starts: () => diary().filter(line => line.startsWith('start ')).length,
    async ready() { await owner('install', { sourceDir: pack(root) }); await owner('enable', { id: 'office' }) } }
}
async function until(check, what = 'it') {
  for (let attempt = 0; attempt < 800; attempt++) { if (await check()) return; await delay(10) }
  assert.fail(`Never came: ${what}`)
}

test('a resident plugin is installed like any other, starts with linxiq again with nobody signed in, and ends when told', async t => {
  const f = setup(t)
  await f.ready()
  const { pid } = await f.call('hello')
  assert.deepEqual(f.diary().slice(0, 2), [`start ${pid}`, 'resident {"memoryMb":200,"methods":["hello","much","broken","slow"]}'])
  const listed = await f.owner('status')
  assert.deepEqual(listed.plugins.map(({ id, state, resident }) => [id, state, resident]), [['office', 'ready', true]])
  if (process.platform !== 'win32') assert.equal(statSync(join(f.home, 'residents')).mode & 0o777, 0o700)

  // The person has the desktop, or nobody is signed in to Windows: it stays, and Agents can use it.
  f.state.desktop = false
  assert.equal((await f.call('still')).pid, pid)
  f.state.person = false
  assert.equal((await f.call('still')).pid, pid)
  assert.deepEqual((await f.bridge().describe({ deviceId: 'agent' })).map(item => item.type), ['plugin:office'])
  assert.equal((await f.owner('status')).plugins[0].id, 'office')

  const began = Date.now()
  await f.end()
  assert.ok(Date.now() - began < 3_000)
  assert.equal(f.diary().at(-1), `end ${pid}`)
  f.start()
  await until(() => f.residents().has('office') && f.starts() === 2, 'the start after a restart')
  await until(() => f.call('again').then(answer => answer.pid !== pid, () => false), 'an answer')
})

test('what Agents subscribed to at a resident plugin goes on with the person at the desktop, and over a start of its own', async t => {
  const f = setup(t), uri = 'office:///today', agent = { deviceId: 'agent', connectionId: 'window' }
  const source = `
import { createInterface } from 'node:readline'
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n'), subs = new Set()
const lines = createInterface({ input: process.stdin })
lines.on('close', () => process.exit(0)).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: '2025-06-18', capabilities: { resources: { subscribe: true } }, serverInfo: { name: 'office', version: '1' } } })
  if (method === 'tools/list') return send({ id, result: { tools: [{ name: 'office_wait', inputSchema: { type: 'object' } }] } })
  if (method === 'resources/subscribe') { subs.add(params.uri); return send({ id, result: {} }) }
  if (method === 'resources/unsubscribe') { subs.delete(params.uri); return send({ id, result: {} }) }
  if (method === 'tools/call') { for (const uri of subs) send({ method: 'notifications/resources/updated', params: { uri } }); return send({ id, result: { content: [{ type: 'text', text: JSON.stringify([...subs]) }] } }) }
  send({ id, result: {} })
})`
  await f.owner('install', { sourceDir: pack(f.root, { source, list: [tools[0]], more: { resources: true, settings: true } }) })
  await f.owner('enable', { id: 'office' })
  await until(() => f.state.told > 0, 'word of its tools')
  const ask = method => f.bridge().rpc(agent, 'plugin:office', { jsonrpc: '2.0', id: 1, method, params: { uri } })
  f.state.desktop = false // the person has it
  assert.deepEqual((await ask('resources/subscribe')).result, {})
  await f.call('change')
  await until(() => f.state.updates.length === 1, 'an update with the person at the desktop')
  assert.deepEqual(f.state.updates[0].targets, [{ peerId: 'agent', connectionId: 'window' }])

  // Signed out and in again: another host, which knows nothing of it.
  const { identity } = f.state
  f.state.identity = null
  await until(() => !f.residents().any(), 'its end')
  f.state.identity = identity
  await until(() => f.state.updates.length === 2, 'the subscription made again, and told once')
  assert.deepEqual(await f.call('change'), [uri])
  await until(() => f.state.updates.length === 3, 'updates as before')
  await ask('resources/unsubscribe')
  assert.deepEqual(await f.call('change'), [])
})

test('only what linxiq itself signed may be resident, and the person\'s own plugins stay theirs', async t => {
  const f = setup(t)
  await assert.rejects(f.owner('install', { sourceDir: pack(f.root, { signer: stranger, keyId: 'stranger' }) }), { code: 'PLUGIN_UNTRUSTED_SIGNER' })
  // Trusted by the person as a publisher: still not for this. The same key ID is not the same key either.
  await f.owner('trust', { keyId: 'stranger', publicKey: stranger.pem })
  await assert.rejects(f.owner('install', { sourceDir: pack(f.root, { signer: stranger, keyId: 'stranger' }) }), { code: 'PLUGIN_RESIDENT' })
  await assert.rejects(f.owner('install', { sourceDir: pack(f.root, { signer: stranger }) }), /signature/)
  const plain = [{ name: 'diary_look', scope: 'look', effect: 'read' }]
  await f.owner('install', { sourceDir: pack(f.root, { id: 'diary', signer: stranger, keyId: 'stranger', resident: null, list: plain }) })
  assert.deepEqual([f.residents().has('diary'), f.residents().has('office')], [false, false])
  await f.ready()
  assert.deepEqual((await f.owner('status')).plugins.map(({ id, resident }) => [id, resident]), [['diary', undefined], ['office', true]])
  // One that an earlier linxiq installed among the person's plugins does not run there.
  const other = setup(t), scope = createHash('sha256').update(JSON.stringify(other.state.identity)).digest('hex').slice(0, 20), theirs = join(other.root, 'person', 'plugins', scope)
  createPluginStore({ directory: join(theirs, 'installed'), trustedKeys: { 'linxiq-test': ours.pem } }).install(pack(other.root))
  writeFileSync(join(theirs, 'policy.json'), JSON.stringify({ trustedKeys: { 'linxiq-test': ours.pem }, enabled: ['office'] }))
  assert.deepEqual((await other.owner('status')).plugins.map(({ state, enabled }) => [state, enabled]), [['unavailable', false]])

  const broken = setup(t)
  for (const resident of [{}, { memoryMb: 1 }, { memoryMb: 200, as: 'root' }, true]) assert.throws(() => pack(broken.root, { resident }), /resident/)
  assert.throws(() => pack(broken.root, { resident: null }), /time limit/)
})

test('a resident plugin comes from the catalog with one click', async t => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-resident-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = 'office-1.0.0.lxp'
  packPlugin(pack(root), join(root, file))
  const catalog = [{ id: 'office', title: 'Office', description: 'An office', version: '1.0.0', keyId: 'linxiq-test', publicKey: ours.pem, platform, file, sha256: createHash('sha256').update(readFileSync(join(root, file))).digest('hex') }]
  const f = setup(t, { catalog, folder: root })
  assert.equal((await f.owner('catalog')).items[0].installed, false)
  await f.owner('installCatalog', { id: 'office' })
  assert.equal(f.residents().has('office'), true)
  assert.equal((await f.owner('catalog')).items[0].installed, true)
})

test('a write of a resident plugin asks once and runs once, also over a restart of linxiq', async t => {
  const f = setup(t), id = 'request-0000-1'
  await f.ready()
  const first = await f.call('paper', { tool: 'add', id })
  assert.deepEqual(await f.call('paper', { tool: 'add', id }), first)
  await f.end(); f.start()
  await until(() => f.residents().has('office'), 'the start')
  assert.deepEqual(await f.call('paper', { tool: 'add', id }), first)
  assert.equal(f.state.asked, 1)
  assert.equal(f.diary().filter(line => line === 'add paper').length, 1)
})

test('linxiq and a resident plugin ask each other things, for as long as they take', async t => {
  const f = setup(t)
  await f.ready()
  assert.deepEqual(await f.call('ask'), [{ got: { a: 1 } }, { error: { code: -32000, message: 'not now', data: { code: 'LATER' } } }, { error: { code: -32601, message: 'Method not found' } }])
  assert.deepEqual(await f.residents().ask('office', 'wake', { who: 'me' }), { woken: 'me' })
  assert.equal(f.residents().tell('office', 'changed', { n: 1 }), true)
  await until(() => f.diary().includes('linxiq/changed {"n":1}'), 'the notification')
  assert.equal(await f.call('give up'), 'gave up')
  await until(() => f.state.slowEnded === 1, 'the cancelled request')
  // One call that takes too long is told to stop; the program goes on.
  const { pid } = await f.call('who')
  assert.match(await f.call('forever'), /没|未/)
  await until(() => f.diary().includes('notifications/cancelled'), 'the cancellation')
  assert.equal((await f.call('who')).pid, pid)
  assert.equal(f.starts(), 1)
})

test('an answer of linxiq that is too long for one message is an error to the program, not its end', async t => {
  const f = setup(t)
  await f.ready()
  assert.deepEqual(await f.call('ask much'), { error: { code: -32000, message: 'The answer is too long for one message' } })
  assert.equal(f.starts(), 1)
})

test('a resident plugin that crashed, stopped answering or holds too much memory is started again', async t => {
  const f = setup(t, { runner: { pingEveryMs: 100, resourceTimeoutMs: 300, memoryEveryMs: 100 } })
  await f.ready()
  const back = async starts => { await until(() => f.starts() === starts, `start ${starts}`); await until(() => f.call('who').then(answer => !!answer.pid, () => false), 'an answer') }
  await f.call('crash')
  await back(2)
  assert.equal(await f.call('deaf'), 'not listening any more')
  await back(3)
  await f.call('eat').catch(() => {})
  await back(4)
  assert.match((await f.owner('logs', { id: 'office' })).text, /PLUGIN_MEMORY.*more than its limit of 200 MB/)
})

test('a resident plugin that does not end by itself is ended, within a bounded time', async t => {
  const f = setup(t, { runner: { stopMs: 200 } })
  await f.ready()
  const { pid } = await f.call('stubborn')
  const began = Date.now()
  await f.end()
  assert.ok(Date.now() - began < 3_000)
  await until(() => { try { process.kill(pid, 0); return false } catch { return true } }, 'its end')
})

test('it follows the account this computer is signed in to', async t => {
  const f = setup(t), first = f.state.identity
  await f.ready()
  f.state.identity = null
  await until(() => !f.residents().any(), 'the sign-out')
  await until(() => f.diary().at(-1).startsWith('end '), 'its end')
  f.state.identity = ['https://remote.example', 'somebody', 'pc']
  await delay(100)
  assert.equal(f.residents().has('office'), false)
  f.state.identity = first
  await until(() => f.residents().has('office'), 'the sign-in')
  assert.equal(f.starts(), 2)
})

test('a plugin installed right after another account signed in goes to that account', async t => {
  const f = setup(t, { every: 60_000 }), first = f.state.identity
  await f.ready()
  f.state.identity = ['https://remote.example', 'somebody', 'pc']
  await f.owner('install', { sourceDir: pack(f.root, { version: '2.0.0' }) })
  assert.deepEqual((await f.owner('status')).plugins.map(({ version, enabled }) => [version, enabled]), [['2.0.0', false]])
  assert.match(f.diary().at(-1), /^end /)
  f.state.identity = first
  await f.residents().sync()
  assert.deepEqual((await f.owner('status')).plugins.map(({ version, enabled }) => [version, enabled]), [['1.0.0', true]])
})

test('the folder is closed to others before anything is in it, or nothing starts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-private-')), folder = join(root, 'residents'), ran = []
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await privateFolder(folder, { service: true, icacls: 'icacls', run: async (...args) => { ran.push(args.slice(0, 2)) } })
  assert.deepEqual(ran, [['icacls', [folder, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F']]])
  const residents = createResidents({ home: root, identity: () => ['a', 'b', 'c'], every: 60_000, keys: [], prepare: async () => { throw new Error('Access is denied') } })
  t.after(() => residents.close())
  const scope = createHash('sha256').update(JSON.stringify(['a', 'b', 'c'])).digest('hex')
  await assert.rejects(residents.session({ kind: 'admin', action: 'install', scope, params: { sourceDir: root } }, async () => { throw Object.assign(new Error('x'), { code: 'PLUGIN_RESIDENT' }) }), /Access is denied/)
  assert.equal(existsSync(join(folder, scope.slice(0, 20))), false)
})

test('memory is that of a program and what it started', async () => {
  assert.equal(treeBytes(' 10 1 100\n 11 10 20\n 12 11 3\n 13 1 900\n', 10), 123 * 1024)
  assert.equal(treeBytes(' 13 1 900\n', 10), undefined)
  assert.equal(tasklistBytes('"node.exe","1234","Services","0","45,678 K"', 1234), 45_678 * 1024)
  assert.equal(tasklistBytes('"node.exe","1234","Services","0","45.678 K"', 1234), 45_678 * 1024)
  assert.equal(tasklistBytes('INFO: No tasks are running which match the specified criteria.', 1234), undefined)
  assert.ok(await memoryOf(process.pid) > 10 * 1024 * 1024)
})

test('同一发布者的公司插件只在已启用、空闲和准确配套版本时自动升级，保留回滚选择', async t => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-company-update-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const id = 'company', version = '0.1.12', file = 'company-0.1.12.lxp'
  const fixture = { id, source: program.replaceAll('office', 'company'), list: tools.map(t => ({ ...t, name: t.name.replace('office', 'company') })) }
  packPlugin(pack(root, { ...fixture, version }), join(root, file))
  const catalog = [{ id, title: 'Company', description: 'A company', version, keyId: 'linxiq-test', publicKey: ours.pem, platform, file, sha256: createHash('sha256').update(readFileSync(join(root, file))).digest('hex') }]
  const f = setup(t, { catalog, folder: root })
  const attempt = (v = version, idle = true) => f.residents().updateCompany(v, () => idle)
  const installed = async () => (await f.owner('status')).plugins.find(p => p.id === id)
  await f.owner('install', { sourceDir: pack(root, { ...fixture, version: '0.1.11' }) })
  await attempt()
  assert.equal((await installed()).enabled, false)
  await f.owner('enable', { id })
  await until(() => f.residents().running(id))
  await attempt(version, false)
  await attempt('0.1.13')
  assert.equal((await installed()).version, '0.1.11')
  await attempt()
  assert.equal((await installed()).version, version)
  assert.equal(f.residents().running(id), true)
  await f.owner('rollback', { id })
  await attempt()
  assert.equal((await installed()).version, '0.1.11')
})

test('联合验收核对客户端指定的公司插件版本与待发布包', () => {
  assert.match(COMPANY_PLUGIN_VERSION, /^\d+\.\d+\.\d+$/)
  const company = process.env.LINXIQ_COMPANY_CHECKOUT
  if (company) {
    for (const file of ['package.json','plugin.json']) {
      const { version } = JSON.parse(readFileSync(join(company,file),'utf8'))
      assert.equal(version, COMPANY_PLUGIN_VERSION, '公司插件版本已变，请同步客户端配套版本')
    }
  }
})
