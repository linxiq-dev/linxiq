import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createPluginRunner, createPluginStore, packPlugin, signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const trustedKeys = { fake: publicKey.export({ type: 'spki', format: 'pem' }) }
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const platform = `${process.platform}-${process.arch}`
const tools = [
  { name: 'fixture_prepare', scope: 'message.send', effect: 'read', prepares: 'fixture_send' },
  { name: 'fixture_send', scope: 'message.send', effect: 'write', approval: 'draft' },
]
const manifest = { manifestVersion: 2, id: 'fixture', version: '1.0.0', runtime: 'node', platforms: [platform],
  entry: 'bin/server.mjs', title: '假插件', resources: true, tools, events: ['message.received'] }
const firstBinding = { accountId: 'fake-account', resourceId: 'first', receiveEvents: true }
const secondBinding = { accountId: 'fake-account', resourceId: 'second', receiveEvents: true }

const fixtureNode = `
import { createInterface } from 'node:readline'
const envelope = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n'
const send = value => process.stdout.write(envelope(value))
let bindings = []
let eventSequence = 0
const item = resourceId => ({ eventId: 'fixture-' + (++eventSequence), name: 'message.received', accountId: 'fake-account',
  resourceId, timestamp: '2026-12-12T12:00:00Z' })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } })
  if (method === 'tools/list') send({ id, result: { tools: ['fixture_prepare', 'fixture_send'].map(name => ({ name, inputSchema: { type: 'object' } })) } })
  if (method === 'plugins/resources') send({ id, result: { accounts: [{ id: 'fake-account', label: '仅测试', resources: [{ id: 'first', label: '测试会话' }] }] } })
  if (method === 'plugins/bind') {
    if (params.resources.some(item => item.resourceId === 'refused')) { send({ id, result: { accepted: false } }); continue }
    bindings = params.resources
    const resource = bindings.find(item => item.receiveEvents)
    if (resource) process.stdout.write([
      envelope({ method: 'plugins/emit', id: 'too-early-' + id, params: item('before-ack') }),
      envelope({ id, result: { accepted: true, count: bindings.length } }),
      envelope({ method: 'plugins/emit', id: 'emitted-' + id, params: item(resource.resourceId) }),
      envelope({ method: 'plugins/emit', id: 'bad-pair-' + id, params: { ...item('mismatch'), chatId: 'other' } }),
    ].join(''))
    else send({ id, result: { accepted: true, count: bindings.length } })
  }
  if (method === 'tools/call') {
    if (params.arguments.crash) process.exit(9)
    send({ id, result: { content: [{ type: 'text', text: 'fake result' }], structuredContent: { bindings, meta: params._meta } } })
  }
}
`

const fixtureExe = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Web.Script.Serialization;
class Fixture {
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
  static object Tool(string name) { return new { name = name, inputSchema = new { type = "object" } }; }
  static void Send(object id, object result) { Console.WriteLine(Json.Serialize(new { jsonrpc = "2.0", id = id, result = result })); }
  static void Main() {
    Console.InputEncoding = new UTF8Encoding(false);
    Console.OutputEncoding = new UTF8Encoding(false);
    string line;
    while ((line = Console.ReadLine()) != null) {
      var message = Json.Deserialize<Dictionary<string,object>>(line);
      object id, method;
      if (!message.TryGetValue("id", out id) || !message.TryGetValue("method", out method)) continue;
      switch ((string)method) {
        case "initialize":
          Send(id, new { protocolVersion = "2025-06-18", capabilities = new { tools = new object() },
            serverInfo = new { name = "fake-native", version = "1" } }); break;
        case "tools/list":
          Send(id, new { tools = new[] { Tool("fixture_prepare"), Tool("fixture_send") } }); break;
        case "plugins/resources":
          Send(id, new { accounts = new[] { new { id = "fake-account" } } }); break;
        case "plugins/bind":
          Send(id, new { accepted = true }); break;
        case "tools/call":
          var parameters = (Dictionary<string,object>)message["params"];
          Send(id, new { content = new[] { new { type = "text", text = "fake native result" } },
            structuredContent = new { processPath = Process.GetCurrentProcess().MainModule.FileName,
              cwd = Environment.CurrentDirectory, home = Environment.GetEnvironmentVariable("LINXIQ_PLUGIN_HOME"),
              secret = Environment.GetEnvironmentVariable("LINXIQ_NATIVE_TEST_PARENT_ONLY"), meta = parameters["_meta"] } }); break;
      }
    }
  }
}
`

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'linxiq native fixture '))
  const runners = []
  t.after(async () => {
    await Promise.all(runners.map(runner => runner.close()))
    rmSync(root, { recursive: true, force: true })
  })
  const store = createPluginStore({ directory: join(root, 'store'), trustedKeys })
  const run = (options, id = 'fixture') => {
    const plugin = store.resolve(id)
    const runner = createPluginRunner({ ...plugin, home: join(root, 'data'), restartBaseMs: 30, restartMaxMs: 80,
      requestTimeoutMs: 10_000, verifyEntry: () => store.resolve(id)?.entry === plugin.entry, ...options })
    runners.push(runner)
    return runner
  }
  return { root, store, run }
}

function makePackage(root, value = manifest, source = fixtureNode) {
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify(value))
  if (source !== null) writeFileSync(join(root, value.entry), source)
  return root
}

function archive(header, suffix = '') {
  const magic = Buffer.from('LINXIQ-LXP1\n', 'ascii')
  const body = Buffer.from(JSON.stringify({ formatVersion: 1, files: header }))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(body.length)
  return Buffer.concat([magic, size, body, Buffer.from(suffix)])
}

test('offline LXP round-trips both manifest versions and preserves V2 signature metadata', t => {
  const { root, store } = temporary(t)
  const legacy = { ...manifest, manifestVersion: 1, version: '0.9.0' }
  const one = makePackage(join(root, 'v1'), legacy)
  const two = makePackage(join(root, 'v2'))
  assert.throws(() => packPlugin(two, join(root, 'unsigned.lxp')), /signature/)
  signPlugin(one, 'fake', privatePem)
  signPlugin(two, 'fake', privatePem)
  const initial = join(root, 'initial.lxp')
  const update = join(root, 'output', 'fixture.lxp')
  assert.throws(() => packPlugin(two, join(two, 'nested', 'bad.lxp')), /outside/)
  assert.equal(existsSync(join(two, 'nested')), false)
  assert.deepEqual(packPlugin(one, initial), legacy)
  assert.deepEqual(packPlugin(two, update), manifest)
  assert.throws(() => packPlugin(two, update), { code: 'EEXIST' })
  assert.equal(readFileSync(update).subarray(0, 12).toString(), 'LINXIQ-LXP1\n')
  assert.equal(store.install(initial).version, '0.9.0')
  assert.deepEqual(store.inspect(update), manifest)
  assert.equal(store.install(update, { expectedId: 'fixture' }).version, '1.0.0')
  assert.deepEqual(store.resolve('fixture').manifest.tools, tools)
  assert.equal(store.rollback('fixture').version, '0.9.0')
  assert.equal(store.install(two).version, '1.0.0')
  writeFileSync(join(two, manifest.entry), '// changed after signing')
  assert.throws(() => packPlugin(two, join(root, 'stale.lxp')), /signature does not match/)
})

test('LXP rejects malformed trees, framing, unknown release keys and tampered bytes before installation', t => {
  const { root, store } = temporary(t)
  const directory = makePackage(join(root, 'fixture'))
  signPlugin(directory, 'fake', privatePem)
  const good = join(root, 'good.lxp')
  packPlugin(directory, good)
  const tampered = readFileSync(good)
  tampered[tampered.indexOf(Buffer.from("'fake result'")) + 1] ^= 1
  const bad = join(root, 'bad.lxp')
  const corrupt = [
    [tampered, /signature/], [readFileSync(good).subarray(0, -1), /Truncated/],
    [Buffer.concat([readFileSync(good), Buffer.from('trailing')]), /Unexpected data/],
    [archive([{ path: '../escape', size: 0 }]), /invalid/i],
    [archive([{ path: 'Dir/a', size: 0 }, { path: 'dir/b', size: 0 }]), /conflicting/],
    [archive([{ path: 'dir', size: 0 }, { path: 'dir/file', size: 0 }]), /conflicting/],
    [archive([{ path: 'bin/NUL.mjs', size: 0 }]), /invalid/i],
    [archive([{ path: 'bin/too-large', size: 129 * 1024 * 1024 }]), /size limit/],
  ]
  for (const [bytes, message] of corrupt) {
    writeFileSync(bad, bytes)
    assert.throws(() => store.install(bad), message)
  }
  const stranger = createPluginStore({ directory: join(root, 'unknown-key'), trustedKeys: {} })
  assert.throws(() => stranger.inspect(good), /Untrusted/)
  assert.deepEqual(store.list(), [])
  assert.ok(!existsSync(join(root, 'escape')))
})

test('incompatible platforms and unsigned V2 launch paths fail closed', t => {
  const { root, store } = temporary(t)
  const otherPlatform = platform === 'win32-x64' ? 'linux-x64' : 'win32-x64'
  const directory = makePackage(join(root, 'foreign'), { ...manifest, platforms: [otherPlatform] })
  signPlugin(directory, 'fake', privatePem)
  const packed = join(root, 'foreign.lxp')
  packPlugin(directory, packed)
  assert.throws(() => store.inspect(packed), { code: 'PLUGIN_PLATFORM_UNSUPPORTED' })
  assert.throws(() => store.install(directory), { code: 'PLUGIN_PLATFORM_UNSUPPORTED' })
  assert.throws(() => createPluginRunner({ manifest, entry: join(root, manifest.entry), home: join(root, 'data') }), { code: 'PLUGIN_INTEGRITY' })
  // A program of its own names the systems it was built for: an .exe is Windows, anything else is not.
  const programs = [['bin/app', ['darwin-arm64', 'linux-x64'], true], ['bin/app.exe', ['win32-x64'], true], ['bin/app', ['win32-x64'], false],
    ['bin/app.exe', ['darwin-arm64'], false], ['bin/app.mjs', ['linux-x64'], false]]
  for (const [index, [entry, platforms, ok]] of programs.entries()) {
    const program = makePackage(join(root, `program-${index}`), { ...manifest, runtime: 'native', entry, platforms }, 'program')
    if (ok) signPlugin(program, 'fake', privatePem)
    else assert.throws(() => signPlugin(program, 'fake', privatePem), /runtime or entry|platform/)
  }
  const invalid = makePackage(join(root, 'invalid'), { ...manifest, tools: [{ ...tools[0], approval: 'draft' }, tools[1]] })
  assert.throws(() => signPlugin(invalid, 'fake', privatePem), /approval metadata/)
})

test('stdio resource capabilities stay local and approved bindings survive a plugin restart', async t => {
  const { root, store, run } = temporary(t)
  const source = makePackage(join(root, 'package'), { ...manifest, runtime: 'mcp' })
  signPlugin(source, 'fake', privatePem)
  store.install(source)
  const received = []
  const runner = run({ bindings: [firstBinding], onEvent: event => received.push(event) })
  const advertised = await runner.start()
  assert.equal(advertised[0].prepares, 'fixture_send')
  assert.equal(advertised[1].approval, 'draft')
  assert.equal((await runner.resources()).accounts[0].resources[0].id, 'first')
  await assert.rejects(runner.call('plugins/bind', {}), { code: 'PLUGIN_TOOL_UNAVAILABLE' })
  await assert.rejects(runner.call('fixture_send', {}), { code: 'PLUGIN_APPROVAL_REQUIRED' })
  assert.deepEqual((await runner.call('fixture_prepare')).structuredContent.bindings, [firstBinding])
  assert.ok(received.every(event => event.chatId === 'first' && !Object.hasOwn(event, 'resourceId')))
  assert.ok(received.length > 0)
  await assert.rejects(runner.bind([firstBinding, firstBinding]), { code: 'PLUGIN_INVALID_ARGUMENTS' })
  assert.equal((await runner.bind([secondBinding])).count, 1)
  await assert.rejects(runner.bind([{ ...secondBinding, resourceId: 'refused' }]), { code: 'PLUGIN_RESOURCE_BIND' })
  await assert.rejects(runner.call('fixture_prepare', { crash: true }), { code: 'PLUGIN_UNAVAILABLE' })
  await runner.start()
  const result = await runner.call('fixture_send', {}, { approved: true, caller: 'fake-controller' })
  assert.deepEqual(result.structuredContent.bindings, [secondBinding])
  assert.equal(result.structuredContent.meta['linxiq.com/approved'], true)
  assert.equal(received.at(-1).chatId, 'second')
})

test('a plugin receives the wake flag only on an explicit resource request', async t => {
  const { root, store, run } = temporary(t)
  const source = makePackage(join(root, 'package'), { ...manifest, id:'desk-app', tools:[] }, `
    import { createInterface } from 'node:readline'
    for await (const line of createInterface({ input:process.stdin })) {
      const { id, method, params } = JSON.parse(line)
      const result = method === 'initialize' ? { protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'} }
        : method === 'tools/list' ? { tools:[] }
        : method === 'plugins/bind' ? { accepted:true }
        : method === 'plugins/resources' ? { accounts:[], received:params } : undefined
      if (result) console.log(JSON.stringify({ jsonrpc:'2.0', id, result }))
    }
  `)
  signPlugin(source, 'fake', privatePem)
  store.install(source)
  const runner = run({}, 'desk-app')
  await assert.rejects(runner.resources({ wake:'true' }), { code:'PLUGIN_INVALID_ARGUMENTS' })
  assert.deepEqual((await runner.resources()).received, {})
  assert.deepEqual((await runner.resources({ wake:true })).received, { wake:true })
  assert.deepEqual((await runner.resources({ wake:false })).received, {})
  await assert.rejects(runner.call('plugins/resources', { wake:true }), { code:'PLUGIN_TOOL_UNAVAILABLE' })
})

test('resource discovery can take longer than the stdio initialization timeout', async t => {
  const { root, store, run } = temporary(t)
  const slow = fixtureNode.replace("  if (method === 'plugins/resources') send(", `  if (method === 'plugins/resources') {
    await new Promise(resolve => setTimeout(resolve, 1_500))
  }
  if (method === 'plugins/resources') send(`)
  const source = makePackage(join(root, 'package'), manifest, slow)
  signPlugin(source, 'fake', privatePem)
  store.install(source)
  const states = []
  const runner = run({ requestTimeoutMs: 1_250, onStatus: value => states.push(value.state) })
  assert.equal((await runner.resources()).accounts[0].id, 'fake-account')
  assert.deepEqual(states, ['starting', 'ready'])
})

test('plugin settings reads and changes have the resource discovery budget', async t => {
  const { root, store, run } = temporary(t)
  const slow = fixtureNode.replace("  if (method === 'plugins/resources') send(", `  if (method === 'plugins/settings.get' || method === 'plugins/settings.set') {
    await new Promise(resolve => setTimeout(resolve, 1_500))
    send({ id, result: { title:'Settings', method } })
  }
  if (method === 'plugins/resources') send(`)
  const source = makePackage(join(root, 'package'), { ...manifest, settings: true }, slow)
  signPlugin(source, 'fake', privatePem)
  store.install(source)
  const states = []
  const runner = run({ requestTimeoutMs: 1_250, onStatus: value => states.push(value.state) })
  assert.equal((await runner.settingsGet()).method, 'plugins/settings.get')
  assert.equal((await runner.settingsSet({ action: 'refresh' })).method, 'plugins/settings.set')
  assert.deepEqual(states, ['starting', 'ready'])
})

const compiler = process.platform === 'win32' && join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
test('Windows launches the exact signed native executable without a shell or inherited secrets', {
  skip: !compiler || !existsSync(compiler) || !['x64', 'ia32'].includes(process.arch),
}, async t => {
  const { root, store, run } = temporary(t)
  const value = { ...manifest, runtime: 'native', entry: 'bin/fixture.exe' }
  const source = makePackage(join(root, 'package'), value, null)
  const code = join(root, 'test-fixture.cs')
  writeFileSync(code, fixtureExe)
  const compiled = spawnSync(compiler, ['/nologo', '/target:exe', `/platform:${process.arch === 'ia32' ? 'x86' : 'x64'}`,
    '/r:System.Web.Extensions.dll', `/out:${join(source, value.entry)}`, code], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout || String(compiled.error))
  signPlugin(source, 'fake', privatePem)
  const output = join(root, 'native.lxp')
  packPlugin(source, output)
  store.install(output)
  process.env.LINXIQ_NATIVE_TEST_PARENT_ONLY = 'fake-parent-only-value'
  t.after(() => { delete process.env.LINXIQ_NATIVE_TEST_PARENT_ONLY })
  const runner = run({})
  await runner.start()
  assert.equal((await runner.resources()).accounts[0].id, 'fake-account')
  const result = await runner.call('fixture_send', {}, { approved: true })
  assert.equal(result.structuredContent.processPath.toLowerCase(), store.resolve('fixture').entry.toLowerCase())
  assert.equal(result.structuredContent.cwd.toLowerCase(), dirname(store.resolve('fixture').entry).toLowerCase())
  assert.equal(result.structuredContent.home.toLowerCase(), join(root, 'data').toLowerCase())
  assert.equal(result.structuredContent.secret, null)
})
