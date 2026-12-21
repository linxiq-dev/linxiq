// One request over an already signed-in controller. Never sign in, reconnect the
// controller identity or open another MCP session on behalf of a background job.
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { askPipe, pipePath, servePipe } from '../agent-runtime/pipe.js'
import { isPluginId } from './policy.js'

export const MAX_WAIT = 86_400_000
export const noController = () => Object.assign(new Error('没有可复用的 Agent 连接。请先在同一身份的 MCP 会话中调用 link_devices，再启动等待。'), { code: 'NO_ACTIVE_AGENT' })
const eventName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const delivery = /^[a-f0-9-]{36}$/

export function validWait({ device, plugin, name, timeoutMs }) {
  return typeof device === 'string' && device.trim() && device.length <= 256 && !/[\p{Cc}]/u.test(device)
    && isPluginId(plugin) && (name === undefined || typeof name === 'string' && eventName.test(name))
    && Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_WAIT
}

/** Use the active controller's resolver (including its checks for ambiguous computer names).
 * No retries: the remote queue owns the lease if a connection breaks during delivery. */
export async function pluginWaitRequest(link, options, signal) {
  signal?.throwIfAborted()
  if (link.status()?.signedIn === false) throw noController()
  if (!options || !validWait(options)) throw new Error('事件等待参数无效')
  const { device, plugin, name, timeoutMs, deliveryId } = options
  if (deliveryId !== undefined && !delivery.test(deliveryId)) throw new Error('事件回执无效')
  const target = await link.resolve(device)
  if (target.assistGrant || target.organizationShare || target.harnessVersion) throw new Error('只能等待账号内获准的电脑插件事件')
  signal?.throwIfAborted()
  const { client } = await link.connect(target.deviceId)
  signal?.throwIfAborted()
  const id = randomUUID()
  const request = (method, params, requestId, stop, ms) => client.rpc('link.mcp', {
    connector: 'plugin:events', message: { jsonrpc: '2.0', method, id: requestId, params },
  }, stop, { timeoutMs: ms })
  if (deliveryId !== undefined) {
    const reply = await request('events/ack', { deliveryId }, id, signal, 15_000)
    if (reply?.message?.result?.accepted !== true) throw new Error('事件已输出，来源电脑未确认签收，之后可能重投')
    return { accepted: true }
  }
  const cancel = () => {
    try { void request('events/cancel', { requestId: id }, randomUUID(), undefined, 5000).catch(() => {}) }
    catch { /* a closed peer also ends the remote wait */ }
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const reply = await request('events/wait', { plugin, name, timeoutMs }, id, signal, timeoutMs + 30_000)
    signal?.throwIfAborted()
    const result = reply?.message?.result
    if (result?.idle) return { device: target.name, idle: true, reason: 'timeout' }
    if (result?.refused) throw new Error('该电脑没有向此 Agent 投递所选事件的有效路由，请核对插件、接收范围和权限')
    if (result?.busy) throw new Error('来源电脑的事件等待数已达上限')
    if (result?.cancelled) throw new Error('设备连接、插件或权限已变化，等待已停止')
    if (!delivery.test(result?.deliveryId) || result?.event?.pluginId !== plugin || name && result.event.name !== name)
      throw new Error('来源电脑没有返回匹配的插件事件，请检查两端版本与路由')
    return { device: target.name, deviceId: target.deviceId, deliveryId: result.deliveryId, event: result.event }
  } finally { signal?.removeEventListener('abort', cancel) }
}

// Windows service installations and standalone MCP processes keep the controller
// in the user's process, not the system service. Advertise only a wait/ack pipe
// inside this Agent's private home. Each active process owns its own descriptor.
const folder = home => join(home, 'event-waits')
// Leave room for the long macOS TMPDIR even when the socket has to live there.
const endpoint = (dir, key) => pipePath(dir, 'ev-' + key.slice(0, 8))
export async function servePluginWait(home, link) {
  const dir = folder(home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const key = randomUUID(), token = randomBytes(32).toString('base64url')
  const file = join(dir, key + '.json'), path = endpoint(dir, key)
  const stop = new AbortController()
  const server = await servePipe(path, (method, data, closed) => {
    if (method !== 'pluginWait' || data.token !== token || stop.signal.aborted) throw noController()
    return pluginWaitRequest(link, data.request, AbortSignal.any([stop.signal, closed]))
  })
  const close = () => {
    stop.abort()
    server.close()
    try { rmSync(file, { force: true }) } catch { /* stale descriptors are ignored */ }
  }
  try {
    writeFileAtomic(file, JSON.stringify({ token, pid: process.pid, server: link.status()?.serverUrl }), 0o600)
    server.unref()
    return close
  } catch (error) { close(); throw error }
}

export function standaloneWait(home, server) {
  const dir = folder(home)
  let names
  try { names = readdirSync(dir) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (!record.token || !Number.isSafeInteger(record.pid) || record.pid <= 1 || new URL(record.server).origin !== new URL(server).origin) continue
      try { process.kill(record.pid, 0) } catch (error) { if (error.code !== 'EPERM') continue }
      const path = endpoint(dir, name)
      return (request, signal) => askPipe(path, 'pluginWait', { token: record.token, request }, signal)
    } catch { /* descriptor of a process that has already exited */ }
  }
}

export async function waitForPluginEvent({ home, server, requestShared, options, signal, output }) {
  const ask = standaloneWait(home, server) ?? requestShared
  if (!ask) throw noController()
  try {
    const result = await ask(options, signal)
    signal.throwIfAborted()
    if (!result?.idle && !result?.deliveryId) throw noController()
    await output(JSON.stringify(result))
    // Losing stdout or being interrupted leaves the lease for redelivery.
    signal.throwIfAborted()
    if (!result.idle) await ask({ ...options, device: result.deviceId, deliveryId: result.deliveryId }, signal)
  } catch (error) {
    if (signal.aborted) return
    if (['KEEPER_GONE', 'LINXIQ_HERE_GONE', 'NOT_PASSED_ON'].includes(error?.code)) throw noController()
    throw error
  }
}
