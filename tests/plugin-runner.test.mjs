import { generateKeyPairSync } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPluginRunner, createPluginStore, signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const signing = generateKeyPairSync('ed25519')
const trustedKeys = { first: signing.publicKey.export({ type: 'spki', format: 'pem' }) }
const privateKey = signing.privateKey.export({ type: 'pkcs8', format: 'pem' })
const tools = [
  { name: 'fake_read', scope: 'history.read', effect: 'read' },
  { name: 'fake_write', scope: 'message.send', effect: 'write' },
  { name: 'fake_omitted', scope: 'message.send', effect: 'write' },
]
const manifest = { manifestVersion: 1, id: 'fake', version: '1.0.0', entry: 'server.mjs', tools, events: ['message.received'] }

const server = `
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const home = process.env.LINXIQ_PLUGIN_HOME
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const event = { eventId: 'evt-1', name: 'message.received', accountId: 'a', chatId: 'c', timestamp: '2026-12-12T10:22:33.000Z', text: 'fixture' }
const ack = new Map()
let parentId
const inputSchema = { type: 'object', properties: {} }
const content = value => ({ content: [{ type: 'text', text: 'ok' }], structuredContent: value })
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  const { id, method, params } = message
  if (!method && parentId) {
    ack.set(id, message.result ?? message.error)
    if (ack.size === 3) send({ id: parentId, result: content(Object.fromEntries(ack)) })
  }
  if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } })
  if (method === 'tools/list') send({ id, result: { tools: (params.cursor ? ['fake_write'] : ['fake_read']).map(name => ({ name, inputSchema, description: name })), ...(!params.cursor && { nextCursor: 'second' }) } })
  if (method === 'notifications/cancelled') writeFileSync(join(home, 'cancelled'), String(params.requestId))
  if (method !== 'tools/call') continue
  const task = params.arguments.task
  if (task === 'hang') {
    writeFileSync(join(home, 'waiting'), String(id))
    continue
  }
  if (task === 'crash') {
    appendFileSync(join(home, 'writes'), 'attempt\\n')
    process.exit(7)
  }
  if (task === 'large') {
    process.stdout.write('x'.repeat(5000))
    continue
  }
  if (task === 'emit') {
    parentId = id
    send({ id: 'accepted', method: 'plugins/emit', params: event })
    send({ id: 'rejected', method: 'plugins/emit', params: { ...event, eventId: 'reject' } })
    send({ id: 'invalid', method: 'plugins/emit', params: { ...event, name: 'unlisted' } })
    continue
  }
  send({ id, result: content({ meta: params._meta, config: JSON.parse(readFileSync(process.env.LINXIQ_PLUGIN_CONFIG, 'utf8')),
    hostSecret: process.env.LINXIQ_FAKE_TEST_SECRET ?? null, cwd: process.cwd() }) })
}
`

function temporarily(t) {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-plugin-'))
  const disposal = []
  t.after(async () => {
    await Promise.all(disposal.map(close => close()))
    rmSync(root, { recursive: true, force: true })
  })
  return { root, disposal }
}

function packageAt(dir, version, { entry = 'server.mjs', source = server } = {}) {
  mkdirSync(dir)
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ ...manifest, version, entry }))
  writeFileSync(join(dir, 'server.mjs'), source)
  return dir
}

function harness(t, options = {}, source = server) {
  const { root, disposal } = temporarily(t)
  const dir = packageAt(join(root, 'source'), '1.0.0', { source })
  signPlugin(dir, 'first', privateKey)
  const store = createPluginStore({ directory: join(root, 'installed'), trustedKeys })
  store.install(dir)
  const plugin = store.resolve('fake')
  const home = join(root, 'home'), configFile = join(root, 'config.json')
  writeFileSync(configFile, '{"fake":true}')
  const runner = createPluginRunner({
    ...plugin, home, configFile, verifyEntry: () => store.resolve('fake')?.entry === plugin.entry,
    restartBaseMs: 30, restartMaxMs: 60, requestTimeoutMs: 10_000, ...options,
  })
  disposal.push(runner.close)
  return { ...runner, home, store, entry: plugin.entry }
}

async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (check()) return
    await delay(20)
  }
  assert.fail('Expected fixture condition was never reached')
}

test('only signed package snapshots activate and versions can roll back and be removed', t => {
  const { root } = temporarily(t)
  const one = packageAt(join(root, 'one'), '1.0.0')
  const two = packageAt(join(root, 'two'), '2.0.0')
  const directory = join(root, 'store')
  const store = createPluginStore({ directory, trustedKeys })
  assert.throws(() => store.install(one), /no signature/)
  signPlugin(one, 'other', privateKey)
  assert.throws(() => store.install(one), /Untrusted/)
  signPlugin(one, 'first', privateKey)
  assert.equal(store.inspect(one).id, 'fake')
  assert.throws(() => store.install(one, { expectedId: 'other' }), /does not match/)
  assert.equal(store.resolve('fake'), null)
  assert.equal(store.install(one).version, '1.0.0')
  const entry = store.resolve('fake').entry
  assert.ok(isAbsolute(entry))
  writeFileSync(join(one, 'server.mjs'), '// modified source')
  assert.throws(() => store.install(one), /signature/)
  assert.equal(readFileSync(entry, 'utf8'), server)
  signPlugin(two, 'first', privateKey)
  assert.equal(store.install(two).version, '2.0.0')
  assert.equal(store.install(two).version, '2.0.0')
  assert.equal(store.rollback('fake').version, '1.0.0')
  assert.equal(createPluginStore({ directory, trustedKeys }).list()[0].version, '1.0.0')
  writeFileSync(entry, '// modified installed bytes')
  assert.throws(() => store.resolve('fake'), /signature/)
  assert.equal(store.rollback('fake').version, '2.0.0')
  assert.equal(store.remove('fake'), true)
  assert.equal(store.resolve('fake'), null)
  assert.deepEqual(store.list(), [])
  assert.equal(store.remove('fake'), false)
})

test('package traversal, linked files and unsigned extra files are rejected', t => {
  const { root } = temporarily(t)
  const traversal = packageAt(join(root, 'traversal'), '1.0.0', { entry: '../server.mjs' })
  assert.throws(() => signPlugin(traversal, 'first', privateKey), /version or entry/)
  const pkg = packageAt(join(root, 'linked'), '1.0.0')
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'real.mjs'), '// outside')
  symlinkSync(outside, join(pkg, 'junction'), 'junction')
  assert.throws(() => signPlugin(pkg, 'first', privateKey), /Invalid plugin file/)
  rmSync(join(pkg, 'junction'))
  linkSync(join(outside, 'real.mjs'), join(pkg, 'hardlink.mjs'))
  assert.throws(() => signPlugin(pkg, 'first', privateKey), /Invalid plugin file/)
  rmSync(join(pkg, 'hardlink.mjs'))
  signPlugin(pkg, 'first', privateKey)
  writeFileSync(join(pkg, 'unlisted.mjs'), '// changed inventory')
  const store = createPluginStore({ directory: join(root, 'store'), trustedKeys })
  assert.throws(() => store.install(pkg), /signature/)
})

test('a retired signing key does not block other installed plugins or expose the old manifest', t => {
  const { root } = temporarily(t)
  const older = generateKeyPairSync('ed25519')
  const directory = join(root, 'store')
  const old = packageAt(join(root, 'preview'), '1.0.0')
  const current = packageAt(join(root, 'current'), '1.0.0')
  writeFileSync(join(current, 'plugin.json'), JSON.stringify({ ...manifest, id: 'current' }))
  signPlugin(old, 'retired', older.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  signPlugin(current, 'first', privateKey)
  const legacy = createPluginStore({ directory, trustedKeys: { ...trustedKeys, retired: older.publicKey.export({ type: 'spki', format: 'pem' }) } })
  legacy.install(old)
  legacy.install(current)
  const store = createPluginStore({ directory, trustedKeys })
  const blocked = []
  assert.deepEqual(store.list({ onUnavailable: (...args) => blocked.push(args) }).map(item => item.id), ['current'])
  assert.deepEqual(blocked, [['fake', { code: 'PLUGIN_UNTRUSTED_SIGNER' }]])
  assert.throws(() => store.resolve('fake'), { code: 'PLUGIN_UNTRUSTED_SIGNER' })
  assert.throws(() => store.install(old), { code: 'PLUGIN_UNTRUSTED_SIGNER' })
  assert.equal(store.canRollback('fake'), false)
  assert.equal(store.remove('fake'), true)
  assert.equal(store.resolve('current').manifest.id, 'current')
})

test('MCP tools respect the signed manifest, approval, metadata and private child environment', async t => {
  process.env.LINXIQ_FAKE_TEST_SECRET = 'host-only-fixture'
  t.after(() => { delete process.env.LINXIQ_FAKE_TEST_SECRET })
  const runner = harness(t)
  const registered = await runner.start()
  assert.deepEqual(registered.map(({ name, scope, effect }) => ({ name, scope, effect })), tools.slice(0, 2))
  assert.deepEqual(registered[0].inputSchema, { type: 'object', properties: {} })
  await assert.rejects(runner.call('fake_write', {}), { code: 'PLUGIN_APPROVAL_REQUIRED' })
  await assert.rejects(runner.call('fake_write', {}, { approved: 'yes' }), { code: 'PLUGIN_APPROVAL_REQUIRED' })
  await assert.rejects(runner.call('fake_omitted', {}, { approved: true }), { code: 'PLUGIN_TOOL_UNAVAILABLE' })
  await assert.rejects(runner.call('unknown', {}), { code: 'PLUGIN_TOOL_UNAVAILABLE' })
  const { structuredContent } = await runner.call('fake_write', {}, { approved: true, caller: 'controller-1', requestId: 'req-1' })
  assert.deepEqual(structuredContent, {
    meta: { 'linxiq.com/caller': 'controller-1', 'linxiq.com/approved': true, 'linxiq.com/requestId': 'req-1' },
    // The child's working folder as the system names it (a Mac's /var is /private/var).
    config: { fake: true }, hostSecret: null, cwd: realpathSync(runner.home),
  })
})

test('plugin emits await the event handler and do not reveal internal errors to the child', async t => {
  const seen = []
  const runner = harness(t, { onEvent: async event => {
    await delay(15)
    seen.push(event)
    if (event.eventId === 'reject') throw new Error('private failure details')
  } })
  const { structuredContent } = await runner.call('fake_read', { task: 'emit' })
  assert.deepEqual(structuredContent, {
    accepted: { accepted: true }, rejected: { code: -32000, message: 'Plugin event was rejected' },
    invalid: { code: -32602, message: 'Plugin event is unavailable or invalid' },
  })
  assert.equal(seen.length, 2)
  assert.ok(seen.every(event => event.name === 'message.received' && event.text === 'fixture'))
})

test('caller cancellation is forwarded and a crashed write is not replayed after restart', async t => {
  const states = []
  const runner = harness(t, { onStatus: ({ state }) => states.push(state) })
  const controller = new AbortController()
  const waiting = runner.call('fake_read', { task: 'hang' }, { signal: controller.signal })
  await until(() => existsSync(join(runner.home, 'waiting')))
  controller.abort(new Error('private cancellation detail'))
  await assert.rejects(waiting, { code: 'PLUGIN_CANCELLED' })
  await until(() => existsSync(join(runner.home, 'cancelled')))
  assert.equal(readFileSync(join(runner.home, 'cancelled'), 'utf8'), readFileSync(join(runner.home, 'waiting'), 'utf8'))
  await assert.rejects(runner.call('fake_write', { task: 'crash' }, { approved: true }), { code: 'PLUGIN_UNAVAILABLE' })
  await until(() => states.filter(state => state === 'ready').length === 2)
  await runner.call('fake_read')
  assert.equal(readFileSync(join(runner.home, 'writes'), 'utf8'), 'attempt\n')
  assert.ok(states.includes('backoff'))
})

test('a write stopped halfway has an unknown result, and a read that takes too long has timed out', async t => {
  const runner = harness(t)
  const stop = new AbortController()
  const aborted = assert.rejects(runner.call('fake_write', { task:'hang' }, { approved:true, signal:stop.signal }), { code:'PLUGIN_WRITE_UNKNOWN' })
  await until(() => existsSync(join(runner.home, 'waiting')))
  stop.abort()
  await aborted
  const read = harness(t, { callTimeoutMs: 150 })
  await assert.rejects(read.call('fake_read', { task:'hang' }), { code:'PLUGIN_TIMEOUT' })
  await assert.rejects(read.call('fake_write', {}), { code:'PLUGIN_APPROVAL_REQUIRED' })
})

test('oversized stdout and timeouts close the child and recheck package integrity before restart', async t => {
  const states = []
  const timeoutFixture = harness(t, { callTimeoutMs: 150 })
  await assert.rejects(timeoutFixture.call('fake_read', { task: 'hang' }), { code: 'PLUGIN_TIMEOUT' })
  await timeoutFixture.close()
  const runner = harness(t, { maxLineBytes: 1024, onStatus: status => states.push(status) })
  await assert.rejects(runner.call('fake_read', { task: 'large' }), { code: 'PLUGIN_MESSAGE_LIMIT' })
  writeFileSync(runner.entry, '// unauthorized installed change')
  await assert.rejects(runner.start(), { code: 'PLUGIN_INTEGRITY' })
  assert.ok(states.some(status => status.reason?.includes('size limit')))
  await runner.close()
  await assert.rejects(runner.start(), { code: 'PLUGIN_CLOSED' })
})

test('tool list cannot advertise an unsigned name even when the process signature is valid', async t => {
  const runner = harness(t, {}, server.replace("['fake_read']", "['unsigned_tool']"))
  await assert.rejects(runner.start(), { code: 'PLUGIN_PROTOCOL' })
})

test('a child that times out before initialize is replaced and subsequently becomes ready', async t => {
  const states = []
  const source = server.replace('appendFileSync, readFileSync', 'appendFileSync, existsSync, readFileSync').replace(
    "  if (method === 'initialize') send(", `  if (method === 'initialize') {
    const log = join(home, 'boot-attempts')
    const first = !existsSync(log)
    appendFileSync(log, process.pid + '\\n')
    if (first) continue
  }
  if (method === 'initialize') send(`,
  )
  const runner = harness(t, { requestTimeoutMs: 1_200, onStatus: value => states.push(value) }, source)
  await assert.rejects(runner.start(), { code: 'PLUGIN_TIMEOUT' })
  await until(() => states.at(-1)?.state === 'ready')
  const attempts = readFileSync(join(runner.home, 'boot-attempts'), 'utf8').trim().split('\n').map(Number)
  assert.equal(attempts.length, 2)
  assert.throws(() => process.kill(attempts[0], 0), { code: 'ESRCH' })
  assert.ok(states.some(payload => payload.state === 'backoff' && payload.reason.includes('initialize timed out')))
  assert.equal((await runner.call('fake_read')).isError, undefined)
})

test('revoking an in-flight write stops its child, records an unknown result and never replays it', async t => {
  const source = server.replace("  if (task === 'hang') {", `  if (task === 'pending-write') {
    appendFileSync(join(home, 'write-attempts'), process.pid + '\\n')
    setTimeout(() => writeFileSync(join(home, 'late-effect'), 'unexpected'), 5_000)
    continue
  }
  if (task === 'hang') {`)
  const states = []
  const runner = harness(t, { onStatus: value => states.push(value.state) }, source)
  const stop = new AbortController()
  const request = runner.call('fake_write', { task: 'pending-write' }, { signal: stop.signal, approved: true })
  // appendFileSync creates the file before writing the line. An empty read parses as PID 0
  // and process.kill(0, 0) tests the process group, not the child we revoked.
  const attempts = join(runner.home, 'write-attempts')
  await until(() => existsSync(attempts) && /^[1-9]\d*\n$/.test(readFileSync(attempts, 'utf8')))
  const pid = Number(readFileSync(attempts, 'utf8').trim())
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  stop.abort()
  await assert.rejects(request, { code: 'PLUGIN_WRITE_UNKNOWN' })
  await until(() => states.filter(state => state === 'ready').length === 2)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(existsSync(join(runner.home, 'late-effect')), false)
  assert.equal(readFileSync(join(runner.home, 'write-attempts'), 'utf8').trim(), String(pid))
  assert.equal((await runner.call('fake_read')).isError, undefined)
})
