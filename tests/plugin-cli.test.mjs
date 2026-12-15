import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import { runPluginCli } from '../products/linxiq-computer/plugins/cli.js'
import { createPluginStore } from '../products/linxiq-computer/plugins/runner.js'

const source = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const agent = 'd72712bc-08f7-4545-804c-c8a7e66abbae'
const serverUrl = 'https://remote.example/'
const deviceStatus = { deviceId: agent, serverUrl, signedIn: true }

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'linxiq-plugin-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('生成 Ed25519 PEM，在单独目录签名并校验，现有文件不会被覆盖', async t => {
  const root = await temporary(t)
  const keyDirectory = join(root, 'keys')
  const pluginDirectory = join(root, 'signed-package')
  const output = []
  const cli = (...args) => runPluginCli({ args, output: message => output.push(message) })
  await cli('keygen', keyDirectory)
  const { privateKeyFile, publicKeyFile } = JSON.parse(output[0])
  const privateKey = await readFile(privateKeyFile, 'utf8')
  const publicKey = await readFile(publicKeyFile, 'utf8')
  assert.equal(createPrivateKey(privateKey).asymmetricKeyType, 'ed25519')
  assert.equal(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }), publicKey)
  assert.ok(!output[0].includes('BEGIN PRIVATE KEY'))
  if (process.platform !== 'win32') assert.equal((await stat(privateKeyFile)).mode & 0o777, 0o600)
  await assert.rejects(cli('keygen', keyDirectory), { code: 'EEXIST' })
  assert.equal(await readFile(privateKeyFile, 'utf8'), privateKey)
  await mkdir(pluginDirectory)
  await writeFile(join(pluginDirectory, 'plugin.json'), JSON.stringify({
    manifestVersion: 1, id: 'sample', version: '1.0.0', entry: 'server.mjs', tools: [], events: ['message.received'],
  }))
  await writeFile(join(pluginDirectory, 'server.mjs'), 'process.stdin.resume()\n')
  const keyInside = join(pluginDirectory, 'danger.pem')
  await writeFile(keyInside, privateKey)
  await assert.rejects(cli('sign', pluginDirectory, '--key', keyInside, '--key-id', 'release'), /目录之外/)
  await rm(keyInside)
  await cli('sign', relative(process.cwd(), pluginDirectory), '--key-id', 'release', '--key', privateKeyFile)
  assert.deepEqual(JSON.parse(output[1]), { id: 'sample', version: '1.0.0' })
  const store = createPluginStore({ directory: join(root, 'store'), trustedKeys: { release: publicKey } })
  assert.equal(store.inspect(pluginDirectory).id, 'sample')
})

test('管理命令接入本机控制调用，配置和安装只传绝对路径', async t => {
  const root = await temporary(t)
  const calls = []
  const output = []
  const cli = (...args) => runPluginCli({ args, output: message => output.push(message), async invoke(action, params) {
    calls.push([action, params]); return { ok: true }
  } })
  const settings = join(root, 'settings.json')
  const params = { pluginId: 'sample', chatId: 'sample-chat', accountId: 'account-1' }
  const route = join(root, 'route.json')
  await writeFile(settings, 'malformed-contents-should-stay-on-disk')
  await writeFile(route, `\uFEFF${JSON.stringify(params)}`)
  await cli('configure', relative(process.cwd(), settings))
  await cli('install', relative(process.cwd(), root))
  await cli('status')
  const byId = ['enable', 'disable', 'remove', 'rollback', 'installCatalog', 'unroute']
  for (const action of byId) await cli(action, 'record-id')
  for (const action of ['route', 'bind']) await cli(action, route)
  await cli('revoke', 'sample', '--agent', 'agent-id')
  await writeFile(join(root, 'publisher.pem'), 'PUBLIC KEY')
  await cli('trust', 'team', '--key', join(root, 'publisher.pem'))
  assert.deepEqual(calls, [
    ['configure', { file: settings }], ['install', { sourceDir: root }], ['status', {}],
    ...byId.map(action => [action, { id: 'record-id' }]),
    ...['route', 'bind'].map(action => [action, params]), ['revoke', { pluginId: 'sample', peerId: 'agent-id' }],
    ['trust', { keyId: 'team', publicKey: 'PUBLIC KEY' }],
  ])
  assert.ok(output.every(message => JSON.parse(message).ok))
  await assert.rejects(cli('revoke', 'sample'), /参数无效/)
  await assert.rejects(cli('trust', 'team'), /参数无效/)
  await assert.rejects(cli('route', settings), error => !error.message.includes('malformed-contents') && /JSON/.test(error.message))
  await assert.rejects(cli('status', '--as', 'codex'), /参数无效/)
  await assert.rejects(runPluginCli({ args: ['status'], agentName: 'codex', invoke: () => assert.fail('管理命令错误打开') }), /本机所有者/)
  await assert.rejects(runPluginCli({ args: ['status'], invoke: async () => null }), /本机灵栖插件服务/)
})

test('identity 仅显示显式 Agent 的设备 ID，listen 验证稳定源并隔离队列目录', async t => {
  const home = await temporary(t)
  const file = join(home, 'listen.json')
  const config = { targets: [], rules: [] }
  await writeFile(file, `\uFEFF${JSON.stringify(config)}`)
  const output = []
  const received = []
  let connections = 0
  const controller = new AbortController()
  const options = {
    home, agentName: 'codex', output: value => output.push(value), signal: controller.signal,
    withController: async run => { connections++; return run({ status: () => deviceStatus }) },
    listen: async options => received.push(options),
  }
  await runPluginCli({ ...options, args: ['identity', '--as', 'codex'] })
  await assert.rejects(runPluginCli({ ...options, args: ['identity'] }), /--as/)
  await assert.rejects(runPluginCli({ ...options, args: ['listen', 'laptop', '--config', file, '--as', 'codex'] }), /稳定设备 ID/)
  await assert.rejects(runPluginCli({ ...options, args: ['listen', source, '--config', file, '--as', 'another'] }), /--as/)
  await runPluginCli({ ...options, args: ['listen', source, '--config', file, '--as', 'codex'] })
  assert.equal(connections, 2)
  assert.deepEqual(output, [agent])
  assert.equal(received.length, 1)
  assert.equal(received[0].sourceDeviceId, source)
  assert.deepEqual(received[0].config, config)
  const digest = createHash('sha256').update(JSON.stringify([new URL(serverUrl).origin, agent, source])).digest('hex')
  assert.equal(received[0].directory, resolve(home, 'plugin-listeners-v1', digest))
  controller.abort()
  assert.equal(received[0].signal.aborted, true)
})

test('同一个 Agent 在连接前拒绝第二个监听进程，意外退出后可以立即重启', { timeout: 5000 }, async t => {
  const home = await temporary(t)
  const file = join(home, 'listen.json')
  await writeFile(file, JSON.stringify({ targets: [], rules: [] }))
  const sourceUrl = new URL('../products/linxiq-computer/plugins/cli.js', import.meta.url).href
  const script = `
    import { runPluginCli } from ${JSON.stringify(sourceUrl)}
    await runPluginCli({ args: ['listen', ${JSON.stringify(source)}, '--config', process.argv[2], '--as', 'codex'],
      home: process.argv[1], agentName: 'codex', controllerServer: ${JSON.stringify(serverUrl)},
      withController: run => run({status: () => (${JSON.stringify(deviceStatus)})}),
      listen: () => { console.log('READY'); return new Promise(resolve => setInterval(resolve, 60_000)) },
    })
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, home, file], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = new Promise(resolve => child.once('exit', resolve))
  let diagnostic = ''
  child.stderr.on('data', bytes => { diagnostic += bytes })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => reject(new Error(`监听测试进程提前退出 ${code}: ${diagnostic}`)))
    child.stdout.on('data', bytes => { if (bytes.toString().includes('READY')) resolve() })
  })

  let opened = 0
  const options = {
    args: ['listen', agent, '--config', file, '--as', 'codex'], home, agentName: 'codex', controllerServer: serverUrl,
    withController: run => { opened++; return run({ status: () => deviceStatus }) }, listen: () => {},
  }
  await assert.rejects(runPluginCli(options), /已在监听/)
  assert.equal(opened, 0)
  child.kill('SIGKILL')
  await exited
  await runPluginCli(options)
  assert.equal(opened, 1)
})

test('plugin ui 及旧的 --open 复用同一个原生窗口入口', async () => {
  let requests = 0
  const options = {
    openPlugins: async () => ({ opened: ++requests === 1 }),
    invoke: () => assert.fail('打开窗口时不应调用插件管理命令'),
    output: () => assert.fail('打开窗口时不应输出会话地址'),
  }
  await runPluginCli({ ...options, args: ['ui'] })
  await runPluginCli({ ...options, args: ['ui', '--open'] })
  assert.equal(requests, 2)
  await assert.rejects(runPluginCli({ ...options, args: ['ui', 'other-page'] }), /参数无效/)
  await assert.rejects(runPluginCli({ ...options, args: ['ui', '--open', '--open'] }), /参数无效/)
  await assert.rejects(runPluginCli({ ...options, args: ['ui'], agentName: 'codex' }), /本机所有者/)
  assert.equal(requests, 2)
})

test('plugin ui 在没有可用图形桌面时给出明确提示', async () => {
  for (const openPlugins of [undefined, async () => null, async () => { throw new Error('NO_SESSION') }]) {
    await assert.rejects(runPluginCli({
      args: ['ui'], openPlugins, output: () => assert.fail('失败时不应输出会话地址'),
    }), /无法打开灵栖插件中心.*图形桌面/)
  }
})

test('plugin logs 打印日志文件位置和最近的内容', async () => {
  const output = []
  const run = text => runPluginCli({ args: ['logs', 'sample'], output: message => output.push(message),
    invoke: async (action, params) => { assert.deepEqual([action, params], ['logs', { id: 'sample' }]); return { text, file: '/home/alex/sample.log' } } })
  await run('first line')
  await run('')
  assert.equal(output[0], '/home/alex/sample.log\nfirst line')
  assert.match(output[1], /还没有记录/)
})
