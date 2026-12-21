import { createHash, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { AGENT_NAME } from '../agent-names.js'
import { isPluginEventSourceDeviceId, listenForPluginEvents } from './listen.js'
import { MAX_WAIT, validWait, waitForPluginEvent } from './wait.js'
import { signPlugin } from './runner.js'

const LISTENER_STATE = 'plugin-listeners-v1'
const ID_ACTIONS = new Set(['enable', 'disable', 'remove', 'rollback', 'unroute', 'untarget', 'installCatalog', 'resources'])
const JSON_ACTIONS = new Set(['route', 'target', 'bind'])
const STR = { type: 'string' }
const USAGE = `linxiq plugin status
linxiq plugin catalog | peers | installCatalog <ID> | resources <ID> | bind <JSON文件>
linxiq plugin configure <配置.json> | install <签名包目录>
linxiq plugin trust <签名密钥ID> --key <发布者公钥.pem>
linxiq plugin enable|disable|remove|rollback|logs <插件ID>
linxiq plugin revoke <插件ID> --agent <Agent 的设备ID>
linxiq plugin route|target <参数.json> | unroute <规则ID> | untarget <主控端ID>
linxiq plugin keygen <新目录>
linxiq plugin sign <包目录> --key-id <签名密钥ID> --key <私钥.pem>
linxiq plugin ui
linxiq plugin identity --as <主控名称>
linxiq plugin listen <源设备ID> --config <配置.json> --as <主控名称>
linxiq plugin wait --device <电脑名或设备ID> --plugin <插件ID> --as <主控名称> [--event <事件名>] [--once] [--timeout-ms <毫秒>]
  在已有 Agent 连接上等待一条获准的事件，输出一行 JSON 后签收并退出。默认等待 24 小时，超时返回 idle。
  示例  linxiq plugin wait --as codex --device HOME-PC --plugin wechat --event message.received --once`

function usageError() {
  return new Error(`插件命令参数无效。\n${USAGE}`)
}

function parameters(args, count, options = {}) {
  let parsed
  try { parsed = parseArgs({ args, options, strict: true, allowPositionals: true, tokens: true }) }
  catch { throw usageError() }
  const provided = parsed.tokens.filter(token => token.kind === 'option')
  if (parsed.positionals.length !== count || new Set(provided.map(token => token.name)).size !== provided.length ||
      parsed.positionals.some(value => !value || value.includes('\0'))) throw usageError()
  return { value: parsed.positionals[0], flags: parsed.values }
}

function readJson(file) {
  let result
  try { result = JSON.parse(readFileSync(resolve(file), 'utf8').replace(/^\uFEFF/, '')) }
  catch { throw new Error('无法读取插件 JSON 文件') }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('插件 JSON 必须是一个对象')
  return result
}

function writeSigningKeys(directory) {
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const target = resolve(directory)
  mkdirSync(target, { mode: 0o700 })
  const privateKeyFile = join(target, 'private.pem')
  const publicKeyFile = join(target, 'public.pem')
  writeFileSync(privateKeyFile, keys.privateKey, { flag: 'wx', mode: 0o600 })
  writeFileSync(publicKeyFile, keys.publicKey, { flag: 'wx', mode: 0o644 })
  return { privateKeyFile, publicKeyFile }
}

async function interruptible(execute, outerSignal) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  const signal = outerSignal ? AbortSignal.any([controller.signal, outerSignal]) : controller.signal
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try { return await execute(signal) }
  finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

function remoteOrigin(address) {
  const server = typeof address === 'string' ? URL.parse(address) : null
  if (!server || !['http:', 'https:'].includes(server.protocol) || server.username || server.password || server.pathname !== '/' || server.search || server.hash) {
    throw new Error('主控没有有效的 Remote 服务器地址')
  }
  return server.origin
}

function listenerStorage(home, identity) {
  const namespace = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return join(resolve(home), LISTENER_STATE, namespace)
}

function listenerBusy() {
  return new Error('这个 Agent 主控已在监听此 Remote 的插件事件')
}

async function lockListener(home, expectedOrigin) {
  mkdirSync(resolve(home), { recursive: true, mode: 0o700 })
  const physicalHome = realpathSync(resolve(home))
  if (process.platform === 'win32') {
    const name = createHash('sha256').update(JSON.stringify([physicalHome.toLowerCase(), expectedOrigin])).digest('hex')
    const lock = createServer(socket => socket.destroy())
    const ready = once(lock, 'listening')
    lock.listen({ path: `\\\\.\\pipe\\linxiq-plugin-listener-${name}`, exclusive: true })
    try { await ready }
    catch (error) {
      if (error.code === 'EADDRINUSE') throw listenerBusy()
      throw error
    }
    return () => new Promise(resolve => lock.close(resolve))
  }

  const { DatabaseSync } = await import('node:sqlite')
  mkdirSync(join(physicalHome, LISTENER_STATE), { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(`${listenerStorage(physicalHome, [expectedOrigin])}.lock.sqlite`)
  try {
    lock.exec('BEGIN IMMEDIATE')
    return () => lock.close()
  } catch (error) {
    lock.close()
    if ([5, 6].includes(error.errcode & 0xff)) throw listenerBusy()
    throw error
  }
}

export async function runPluginCli({
  args = [], home, agentName, controllerServer, withController, invoke, openPlugins, output = console.log, log = console.error, signal,
  listen = listenForPluginEvents, requestShared,
} = {}) {
  const [action, ...values] = args
  if (!action || action === 'help' || action === '--help' || action === '-h') { output(USAGE); return }
  if (action === 'wait') {
    if (values.length === 1 && ['--help','-h'].includes(values[0])) { output(USAGE); return }
    const { flags } = parameters(values, 0, { as: STR, device: STR, plugin: STR, event: STR, once: { type: 'boolean' }, 'timeout-ms': STR })
    if (!AGENT_NAME.test(agentName ?? '') || flags.as !== undefined && flags.as !== agentName)
      throw new Error('请用 --as 指定正在运行的 Agent 主控身份')
    const timeout = flags['timeout-ms'] ?? String(MAX_WAIT)
    const options = { device: flags.device?.trim(), plugin: flags.plugin, name: flags.event, timeoutMs: Number(timeout) }
    if (!/^\d+$/.test(timeout) || !validWait(options)) throw usageError()
    if (!controllerServer) throw new Error('此 Agent 还没有登录，请先在对应 MCP 会话中调用 link_devices')
    const print = output !== console.log ? output : line => new Promise((resolve, reject) => {
      const failed = error => reject(error)
      process.stdout.once('error', failed)
      process.stdout.write(line + '\n', error => {
        if (error) return reject(error)
        process.stdout.off('error', failed)
        resolve()
      })
    })
    return interruptible(stop => waitForPluginEvent({ home, server: remoteOrigin(controllerServer),
      requestShared, options, signal: stop, output: print }), signal)
  }
  const agentCommand = action === 'identity' || action === 'listen'
  if (agentCommand) {
    const listening = action === 'listen'
    const { value: sourceDeviceId, flags } = parameters(values, Number(listening), listening ? { as: STR, config: STR } : { as: STR })
    if (!flags.as || !AGENT_NAME.test(flags.as) || flags.as !== agentName) throw new Error('请使用 --as <名称> 选择独立的 Agent 主控身份')
    if (listening && !isPluginEventSourceDeviceId(sourceDeviceId)) throw new Error('源设备必须使用完整的稳定设备 ID')
    if (listening && !flags.config) throw usageError()
    const config = listening ? readJson(flags.config) : undefined
    if (listening && (!Array.isArray(config.targets) || !Array.isArray(config.rules))) throw new Error('监听配置必须包含 targets 和 rules 数组')
    const expectedOrigin = listening && controllerServer !== undefined ? remoteOrigin(controllerServer) : undefined
    return interruptible(async stop => {
      if (stop.aborted) return
      const release = listening ? await lockListener(home, expectedOrigin) : undefined
      try {
        if (stop.aborted) return
        return await withController(async link => {
          if (stop.aborted) return
          const status = await link.status()
          if (!isPluginEventSourceDeviceId(status?.deviceId)) throw new Error('主控没有可用的稳定设备 ID')
          if (!listening) { output(status.deviceId); return }
          if (status.signedIn === false) throw new Error('请先登录所选的 Agent 主控身份')
          const origin = remoteOrigin(status.serverUrl)
          if (expectedOrigin !== undefined && expectedOrigin !== origin) throw new Error('Agent 的 Remote 设置已变更，请重新启动监听')
          const directory = listenerStorage(home, [origin, status.deviceId, sourceDeviceId])
          await listen({ link, sourceDeviceId, directory, config, signal: stop, log })
        })
      } finally { await release?.() }
    }, signal)
  }

  if (agentName !== undefined) throw new Error('插件管理命令需要本机所有者身份')
  if (action === 'sign') {
    const { value, flags } = parameters(values, 1, { 'key-id': STR, key: STR })
    if (!flags['key-id'] || !flags.key) throw usageError()
    const directory = resolve(value)
    const keyFile = realpathSync(resolve(flags.key))
    const fromPackage = relative(realpathSync(directory), keyFile)
    if (!isAbsolute(fromPackage) && fromPackage !== '..' && !fromPackage.startsWith(`..${sep}`)) {
      throw new Error('签名私钥必须保存在插件包目录之外')
    }
    const manifest = signPlugin(directory, flags['key-id'], readFileSync(keyFile))
    output(JSON.stringify({ id: manifest.id, version: manifest.version }))
    return
  }
  if (action === 'keygen') {
    const { value } = parameters(values, 1)
    output(JSON.stringify(writeSigningKeys(value), null, 2))
    return
  }

  const invokeLocal = async (name, params) => {
    const result = await invoke(name, params)
    if (result == null) throw new Error('无法连接正在运行的本机灵栖插件服务')
    return result
  }
  if (action === 'ui') {
    parameters(values, 0, { open: { type: 'boolean' } })
    if (signal?.aborted) return
    try {
      if (openPlugins && await openPlugins() !== null) return
    } catch { /* The local window program may be unavailable in this session. */ }
    throw new Error('无法打开灵栖插件中心。请在已登录的图形桌面启动灵栖后重试。')
  }

  let params
  if (['status','catalog','peers'].includes(action)) { parameters(values, 0); params = {} }
  else if (action === 'configure') params = { file: resolve(parameters(values, 1).value) }
  else if (action === 'install') params = { sourceDir: resolve(parameters(values, 1).value) }
  else if (action === 'logs') {
    const { text, file } = await invokeLocal('logs', { id: parameters(values, 1).value })
    output(`${file}\n${text || '（还没有记录）'}`)
    return
  }
  else if (action === 'trust') {
    const { value, flags } = parameters(values, 1, { key: STR })
    if (!flags.key) throw usageError()
    params = { keyId: value, publicKey: readFileSync(resolve(flags.key), 'utf8') }
  }
  else if (action === 'revoke') {
    const { value, flags } = parameters(values, 1, { agent: STR })
    if (!flags.agent) throw usageError()
    params = { pluginId: value, peerId: flags.agent }
  }
  else if (ID_ACTIONS.has(action)) params = { id: parameters(values, 1).value }
  else if (JSON_ACTIONS.has(action)) params = readJson(parameters(values, 1).value)
  else throw usageError()
  output(JSON.stringify(await invokeLocal(action, params), null, 2))
}
