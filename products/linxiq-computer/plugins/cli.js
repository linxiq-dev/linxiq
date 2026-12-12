import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { AGENT_NAME } from '../agent-names.js'
import { startPluginConsole } from './console.js'
import { isPluginEventSourceDeviceId, listenForPluginEvents } from './listen.js'
import { signPlugin } from './runner.js'

const UI_IDLE_MS = 5 * 60_000
const UI_LIMIT_MS = 30 * 60_000
const LISTENER_STATE = 'plugin-listeners-v1'
const ID_ACTIONS = new Set(['enable', 'disable', 'remove', 'rollback', 'approve', 'reject', 'unroute', 'untarget', 'installCatalog', 'resources'])
const JSON_ACTIONS = new Set(['grant', 'revoke', 'route', 'target', 'bind'])
const STR = { type: 'string' }
const USAGE = `linxiq plugin status
linxiq plugin catalog | peers | installCatalog <ID> | resources <ID> | bind <JSON文件>
linxiq plugin configure <配置.json> | install <签名包目录>
linxiq plugin enable|disable|remove|rollback <插件ID>
linxiq plugin approve|reject <审批ID> | unroute <规则ID>
linxiq plugin grant|revoke|route|target <参数.json>
linxiq plugin untarget <主控端ID>
linxiq plugin keygen <新目录>
linxiq plugin sign <包目录> --key-id <签名密钥ID> --key <私钥.pem>
linxiq plugin ui [--open]
linxiq plugin identity --as <主控名称>
linxiq plugin listen <源设备ID> --config <配置.json> --as <主控名称>`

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

function consoleUrl(address) {
  const url = typeof address === 'string' ? URL.parse(address) : null
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search ||
      url.username || url.password || !/^#[A-Za-z0-9_-]{43}$/.test(url.hash)) throw new Error('插件控制台地址无效')
  return url.href
}

async function openConsole(address) {
  let program = 'xdg-open', args = [address]
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    if (!root || !isAbsolute(root)) throw new Error('找不到 Windows 系统浏览器启动程序')
    program = join(root, 'System32', 'rundll32.exe')
    args = ['url.dll,FileProtocolHandler', address]
  } else if (process.platform === 'darwin') program = '/usr/bin/open'
  const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true })
  await once(child, 'spawn')
  child.unref()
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

async function runConsole({ invoke, output, signal, startConsole, openUrl, shouldOpen, consoleIdleMs, consoleLimitMs }) {
  if (signal.aborted) return
  let service, idle, limit, done = false, finish
  const stopped = new Promise(resolve => { finish = resolve })
  const stop = () => { done = true; finish() }
  const active = () => {
    clearTimeout(idle)
    if (!done) idle = setTimeout(stop, consoleIdleMs)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    service = await startConsole({ async invoke(action, params) {
      if (done) throw new Error('插件控制台会话已结束')
      active()
      try { return await invoke(action, params) } finally { active() }
    } })
    if (done) return
    const url = consoleUrl(service.url)
    active()
    limit = setTimeout(stop, consoleLimitMs)
    output(url)
    if (shouldOpen && !done) await openUrl(url)
    await stopped
  } finally {
    stop()
    clearTimeout(idle)
    clearTimeout(limit)
    signal.removeEventListener('abort', stop)
    await service?.close()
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
  args = [], home, agentName, controllerServer, withController, invoke, output = console.log, log = console.error, signal,
  listen = listenForPluginEvents, startConsole = startPluginConsole, openUrl = openConsole, consoleIdleMs = UI_IDLE_MS, consoleLimitMs = UI_LIMIT_MS,
} = {}) {
  const [action, ...values] = args
  if (!action || action === 'help' || action === '--help' || action === '-h') { output(USAGE); return }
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
    const { flags } = parameters(values, 0, { open: { type: 'boolean' } })
    return interruptible(stop => runConsole({
      invoke: invokeLocal, output, signal: stop, startConsole, openUrl, shouldOpen: flags.open, consoleIdleMs, consoleLimitMs,
    }), signal)
  }

  let params
  if (['status','catalog','peers'].includes(action)) { parameters(values, 0); params = {} }
  else if (action === 'configure') params = { file: resolve(parameters(values, 1).value) }
  else if (action === 'install') params = { sourceDir: resolve(parameters(values, 1).value) }
  else if (ID_ACTIONS.has(action)) params = { id: parameters(values, 1).value }
  else if (JSON_ACTIONS.has(action)) params = readJson(parameters(values, 1).value)
  else throw usageError()
  output(JSON.stringify(await invokeLocal(action, params), null, 2))
}
