/**
 * The shared services on this computer (Linxiq 1.0 §11): HTTP/WS services of this computer published at
 * `https://<slug><serviceHostSuffix>/` behind the Go data plane. MCP stdio publish and browser WebRTC direct are removed.
 *
 *   the list    <home>/services/<account>.json: key, name, target, localPort, slug, id, host and local-only options
 *   the gateway service-gateway.js on 127.0.0.1: forwards a request only with a signed 1.0 Ed25519 assertion
 *   the channel service-workbench-channel.js: outbound WSS to `wss://<publisherHost>/_linxiq/publisher`, where
 *               `hello.ticket` is this computer's DeviceToken (`lxq_dev_…`, verified by data plane AuthDevice)
 *   the Server  GET /api/v1/site (publisherHost, serviceHostSuffix, pluginLeasePublicKey); REST /api/v1/services;
 *               a light poll of GET /api/v1/services every 15 s (paused/removed services close open streams here too)
 *
 * A local `authorization` header for the upstream app is kept only on this computer and never sent to the Server.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { createServiceCatalogCache } from './service-catalog-cache.js'
import { createGateway } from './service-gateway.js'
import { createBrowserDirectBridge } from './service-browser-direct.js'
import { normalizeDirectMode, normalizeDirectPaths } from './service-direct-resource.js'
import { createWorkbenchChannel, WORKBENCH_PUBLISHER_HOST, WORKBENCH_PUBLISHER_PATH } from './service-workbench-channel.js'

const BEAT_MS = 30_000
const SYNC_MS = 15_000
/** Services one computer publishes locally (1.0 plan quota is enforced by the Server). */
const MAX_SERVICES = 10
/** How long the account's service hostnames are kept for the Agents' browser (agentOpenLink). */
const HOSTS_TTL_MS = 60_000
/** Ports of linxiq itself on this computer (the browser extensions' loopback, the gateway): never a published target. */
const OWN_PORTS = new Set([47821, 47822, 47823, 47831, 47832, 47833])
const LOCAL_HOST = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/i
const SERVICE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const RESERVED_SLUGS = new Set([
  'www', 'turn', 'app', 'api', 'admin', 'login', 'signin', 'signup', 'account', 'accounts', 'auth', 'linxiq',
  'mail', 'smtp', 'imap', 'pop', 'mx', 'ns', 'ns1', 'ns2', 'cdn', 'static', 'assets', 'download', 'downloads',
  'update', 'updates', 'status', 'help', 'support', 'docs', 'blog', 'pay', 'billing', 'secure', 'verify',
  'colab', 'wsl-test', 'hub', 'dev', 'test', 'staging', 'd', 'publisher', 'ws',
])
const MESSAGES = {
  METHOD_NOT_FOUND: '这个灵栖服务器还没有开通共享服务',
  SERVICE_UNSUPPORTED: '只有登录了灵栖账号的电脑能发布服务',
  SERVICE_LIMIT_REACHED: '已达到套餐允许的服务数量上限',
  SERVICE_LIMIT_EXCEEDED: '已达到套餐允许的服务数量上限',
  SERVICE_DEVICE_LIMIT_REACHED: '这台电脑在本机最多登记 10 个服务，先移除不用的再发布',
  SERVICE_NOT_FOUND: '没有这个服务',
  DEVICE_NOT_FOUND: '这台电脑的设备记录未找到，请重新登录灵栖',
  SERVICE_LOCAL_TARGET_REQUIRED: '这里只能发布本机回环地址上的服务',
  SERVICE_TARGET_NOT_ALLOWED: '灵栖不允许发布这个转发目标',
  SERVICE_SLUG_TAKEN: '这个域名前缀已被占用或已永久退役，请换一个',
  SERVICE_SLUG_RESERVED: '这个域名前缀是系统保留字，请换一个',
  SERVICE_SLUG_INVALID: '域名前缀只能使用小写字母、数字和短横线（1-63 位）',
  SERVICE_PAUSED: '这个服务已暂停',
  SERVICE_PAUSED_BY_PLAN: '这个服务因套餐限制已暂停',
  PRO_PLAN_REQUIRED: '外部分享链接需要 Pro 套餐',
  INVALID_REQUEST: '发布参数不符合服务器要求',
  RATE_LIMITED: '操作太频繁，请稍后再试',
}
const fail = (message, code) => Object.assign(new Error(message), { code })

export function normalizeServiceSlug(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = String(raw).trim().toLowerCase()
  if (!SERVICE_SLUG.test(value) || RESERVED_SLUGS.has(value)) throw fail(MESSAGES.SERVICE_SLUG_INVALID, 'INVALID_ARGUMENT')
  return value
}

/** The address a service is forwarded to: http(s)://host:port of this computer or its local network. */
export function serviceTarget(text, options) { return serviceAddress(text, options).target }

/**
 * What a person or an Agent gives for a service, http://localhost:3000/app?tab=1#top: where the gateway forwards
 * (target, http(s)://host:port) and the page opening it lands on (entry, /app?tab=1#top; none for its root).
 */
export function serviceAddress(text, { localOnly = false } = {}) {
  let url
  try { url = new URL(String(text ?? '').trim().replace(/^(?!https?:\/\/)/i, 'http://')) } catch { throw fail('地址格式不对，例如 http://127.0.0.1:3000', 'INVALID_ARGUMENT') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('只能发布 http 或 https 地址', 'INVALID_ARGUMENT')
  if (!LOCAL_HOST.test(url.hostname)) throw fail('只能发布这台电脑（127.0.0.1、localhost）或局域网里的地址', 'INVALID_ARGUMENT')
  if (localOnly && !/^(?:127\.|localhost$|\[::1\]$)/i.test(url.hostname)) {
    throw fail('这里只能发布这台电脑自己的地址（127.0.0.1、localhost）；局域网里其他设备的地址，请本人在灵栖的「服务」里发布并确认。', 'SERVICE_LOCAL_TARGET_REQUIRED')
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (OWN_PORTS.has(port) && /^(?:127\.|localhost|\[::1\])/.test(url.hostname)) throw fail('这是灵栖自己用的端口，不能发布', 'INVALID_ARGUMENT')
  const entry = url.pathname + url.search + url.hash
  if (entry.length > 512 || /^\/_linxiq(?:\/|$)/i.test(url.pathname)) throw fail('这个页面地址太长，或者用了灵栖保留的路径', 'INVALID_ARGUMENT')
  if (!entry.startsWith('/') || entry.startsWith('//') || /[\s\\\x00-\x1f\x7f]/.test(entry)) throw fail('入口路径格式不对（需以 / 开头且不含空白或反斜杠）', 'INVALID_ARGUMENT')
  return { target: `${url.protocol}//${url.host}`, ...(entry !== '/' ? { entry } : {}) }
}

/** A local list key (kept for CLI / tray compatibility; the Server knows a service by its uuid `id`). */
function keyFor(name, taken) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'svc'
  for (let i = 1; ; i++) { const key = i === 1 ? base : `${base}-${i}`; if (!taken.has(key)) return key }
}

/** A subdomain slug valid for 1.0 (<=63 chars, not reserved); generated slugs carry a random tail to avoid retired-slug clashes. */
function slugCandidate(label, explicit) {
  if (explicit) return explicit
  const ascii = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  const prefix = ascii && !RESERVED_SLUGS.has(ascii) ? ascii : 'svc'
  const value = `${prefix}-${randomBytes(2).toString('hex')}`
  return value.length <= 63 && SERVICE_SLUG.test(value) ? value : `svc-${randomBytes(3).toString('hex')}`
}

function portOf(target) {
  const url = new URL(target)
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80))
}

function dtoUrl(dto) {
  if (!dto?.host) return undefined
  const entry = typeof dto.entry === 'string' && dto.entry ? dto.entry : '/'
  return `https://${dto.host}${entry}`
}

export function createServices({ home, direct, server, account, token, deviceId: deviceIdOf, log = () => {}, fetch: request = globalThis.fetch,
  WebSocketImpl, timing = {}, onDirectoryChanged = () => {},
  /** Each visitor's request let in: the service's name and who called (the assertion), for the activity. */
  onCall = () => {},
  /** A service went down (two looks in a row) or is back: { id, name, target?, state, since, at, error?, told, asked }. */
  onTurn = async () => ({ told: [] }),
  /** Why there is no Server to ask now (not signed in, signed out there, still connecting), in the person's words. */
  notReady = () => '这台电脑还没有登录灵栖账号' }) {
  let items = [], publisher, loadedFrom, remote = new Map(), polling = false, beat, syncTimer, closed = false, starting, publishing = false
  /** Server-known services missing from one sync so far (a single missed snapshot never deletes local state). */
  const missingSince = new Map()
  const accountHosts = createServiceCatalogCache({
    scope: () => files().list, ttlMs: HOSTS_TTL_MS,
    async load(signal, checkIdentity) {
      const list = await call('GET', '/api/v1/services', undefined, { signal, checkIdentity })
      return new Set((list.items ?? []).flatMap(item => {
        if (item.status !== undefined && item.status !== 'active') return []
        if (item.host) return [String(item.host).toLowerCase()]
        try { return [new URL(item.url).host.toLowerCase()] } catch { return [] }
      }))
    },
  })
  function directoryChanged() { accountHosts.invalidate(); onDirectoryChanged() }
  const health = new Map()
  /** Services that did not answer just now, by key: how often in a row, since when. And those whose turn is being told, or could not be. */
  const silent = new Map(), telling = new Set(), untold = new Set()
  const times = { beat: BEAT_MS, sync: SYNC_MS, ...timing }
  let channel, browserDirect
  const currentDeviceId = () => {
    try { return deviceIdOf?.() || undefined } catch { return undefined }
  }
  const gateway = createGateway({
    edgeKey: () => publisher?.assertionPublicKey ?? publisher?.edgeKey,
    route: id => {
      for (const item of items) {
        const found = remote.get(item.key)
        if (!found || (found.id !== id && item.id !== id)) continue
        return { id: found.id ?? id, name: item.name, ...(item.authorization ? { authorization: item.authorization } : {}), target: new URL(item.target), host: found.host, version: found.version,
          directMode: found.directMode ?? 'auto_sw', directPaths: found.directPaths ?? [],
          active: found.status === 'active' && (found.localPort === undefined || item.localPort === undefined || found.localPort === item.localPort) }
      }
      if (!remote.size && items.some(item => item.id === id)) void syncFromServer()
      return undefined
    },
    log,
    onCall: (service, claims) => onCall(service.name, claims),
  })
  browserDirect = createBrowserDirectBridge({
    gateway,
    iceServers: () => publisher?.stunServers ?? [],
    log,
  })

  const files = () => {
    const scope = createHash('sha256').update(JSON.stringify([server() ?? '', account() ?? ''])).digest('hex').slice(0, 24)
    const dir = join(home, 'services')
    return { dir, list: join(dir, `${scope}.json`), legacyTunnel: join(dir, `${scope}.tunnel`) }
  }
  /** The list of this account (another account signed in here has its own). */
  function load() {
    const { list } = files()
    if (loadedFrom === list) return
    loadedFrom = list; remote = new Map(); missingSince.clear()
    try {
      const saved = JSON.parse(readFileSync(list, 'utf8'))
      items = Array.isArray(saved.items) ? saved.items.filter(item => typeof item?.key === 'string' && typeof item.target === 'string' && !item.command) : []
      publisher = saved.publisher
    } catch { items = []; publisher = undefined }
  }
  function save() {
    const { dir, list } = files()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(list, JSON.stringify({ items, ...(publisher ? { publisher } : {}) }, null, 2) + '\n', 0o600)
  }

  async function call(method, path, body, { wait, signal, checkIdentity } = {}) {
    const base = server()
    if (!base) throw fail(notReady(), 'SERVICE_UNSUPPORTED')
    const access = await token()
    checkIdentity?.()
    let response
    try {
      response = await request(new URL(path, base), {
        method, headers: { authorization: `Bearer ${access}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal && { redirect: 'error' }), signal: AbortSignal.any([AbortSignal.timeout(wait ?? 30_000), ...(signal ? [signal] : [])]),
      })
    } catch (error) { throw fail(`连不上灵栖服务器（${error.cause?.code ?? error.name}）`, 'UNAVAILABLE') }
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = data?.error?.code ?? (response.status === 404 ? 'SERVICE_NOT_FOUND' : `HTTP_${response.status}`)
      throw Object.assign(fail(MESSAGES[code] ?? `灵栖服务器拒绝了请求（${data?.error?.message ? `${data.error.message} ` : ''}${code}）`, code), { httpStatus: response.status })
    }
    return data
  }

  /** Reads publisher coordinates & the Ed25519 assertion public key from 1.0 GET /api/v1/site. No ticket is minted or stored. */
  async function refreshSite() {
    const answer = await call('GET', '/api/v1/site')
    let publisherHost = answer.publisherHost || publisher?.publisherHost
    if (!publisherHost) {
      const host = (() => { try { return new URL(server()).hostname.toLowerCase() } catch { return '' } })()
      publisherHost = host.startsWith('dev.') ? 'publisher.dev-app.linxiq.com' : WORKBENCH_PUBLISHER_HOST
    }
    const hostSuffix = answer.serviceHostSuffix || answer.hostSuffix || publisher?.hostSuffix
    const assertionPublicKey = answer.pluginLeasePublicKey || answer.assertionPublicKey || publisher?.assertionPublicKey
    const stunServers = Array.isArray(answer.stunServers) ? answer.stunServers.filter(u => typeof u === 'string' && /^stuns?:/i.test(u)) : (publisher?.stunServers ?? [])
    const nextPub = {
      publisherHost,
      publisherUrl: answer.publisherUrl || `wss://${publisherHost}${WORKBENCH_PUBLISHER_PATH}`,
      ...(hostSuffix ? { hostSuffix } : {}),
      ...(assertionPublicKey ? { assertionPublicKey } : {}),
      ...(stunServers.length ? { stunServers } : {}),
    }
    if (JSON.stringify(nextPub) !== JSON.stringify(publisher)) { publisher = nextPub; save() }
    return publisher
  }

  function seedRemoteFromDisk() {
    for (const item of items) {
      if (!item.id || !item.host || remote.has(item.key)) continue
      remote.set(item.key, {
        id: item.id,
        key: item.key,
        slug: item.slug,
        host: item.host,
        localPort: item.localPort,
        url: item.url,
        version: item.version ?? 1,
        directMode: 'auto_sw',
        directPaths: [],
        status: item.paused ? 'paused' : 'active',
        paused: Boolean(item.paused),
        disabled: false,
      })
    }
  }

  /** Local gateway, initial route sync, then the outbound publisher WSS channel authenticated by the DeviceToken. */
  function ensure() {
    return starting ??= (async () => {
      await gateway.listen()
      if (!publisher?.publisherUrl || !publisher?.assertionPublicKey) await refreshSite()
      else await refreshSite().catch(error => log(`services: site refresh: ${error.message}`))
      if (items.length) {
        await syncFromServer({ wait: 5_000 })
        if (!remote.size) seedRemoteFromDisk()
      }
      openChannel()
      startLoops()
    })().finally(() => { starting = undefined })
  }

  function openChannel() {
    if (channel || !publisher?.publisherUrl) return
    channel = createWorkbenchChannel({
      url: () => publisher?.publisherUrl,
      gatewayPort: () => gateway.port,
      direct: () => browserDirect,
      ...(WebSocketImpl ? { WebSocketImpl } : {}),
      log,
      timing,
      // Go data plane verifies hello.ticket via AuthDevice(DeviceToken): always hand it the current DeviceToken.
      ticket: async () => ({ ticket: await token(), url: publisher?.publisherUrl }),
    })
    channel.start()
  }
  function closeChannel() {
    channel?.stop(); channel = undefined
  }

  function toRemote(dto, key) {
    return {
      id: dto.id,
      key,
      slug: dto.slug,
      host: dto.host,
      localPort: dto.localPort,
      url: dtoUrl(dto),
      version: dto.version,
      directMode: normalizeDirectMode(dto.directMode),
      directPaths: normalizeDirectPaths(dto.directPaths),
      status: dto.status ?? 'active',
      paused: dto.status === 'paused',
      disabled: dto.status === 'paused_by_plan' || (dto.status !== undefined && dto.status !== 'active' && dto.status !== 'paused'),
    }
  }

  function applyRemote(dtos) {
    const beforeJson = JSON.stringify(items)
    const next = new Map()
    const usedKeys = new Set(items.map(item => item.key))
    const me = currentDeviceId()
    const mine = (dtos ?? []).filter(dto => dto?.id && (me ? dto.deviceId === me || items.some(it => it.id === dto.id) : items.some(it => it.id === dto.id)))
    for (const dto of mine) {
      const existing = items.find(it => it.id === dto.id) ?? items.find(it => dto.slug && it.slug === dto.slug)
      const key = existing?.key ?? keyFor(dto.name || dto.slug || 'svc', usedKeys)
      usedKeys.add(key)
      next.set(key, toRemote(dto, key))
      if (!existing) {
        // Published on the web console for this device (or restored): know its local port so this gateway can serve it.
        items.push({ key, name: dto.name ?? dto.slug ?? key, target: `http://127.0.0.1:${dto.localPort}`, localPort: dto.localPort, id: dto.id, slug: dto.slug, host: dto.host, url: dtoUrl(dto), at: Date.now() })
      } else {
        if (existing.localPort !== dto.localPort) {
          // Upstream port changed on the Server: follow it when we forwarded to loopback already.
          try { if (new URL(existing.target).hostname === '127.0.0.1' || new URL(existing.target).hostname === 'localhost') existing.target = `http://127.0.0.1:${dto.localPort}` } catch { /* keep */ }
          existing.localPort = dto.localPort
        }
        existing.host = dto.host
        existing.slug = dto.slug
        existing.url = dtoUrl(dto)
        existing.version = dto.version
        existing.paused = dto.status !== 'active'
      }
    }
    for (const [key, before] of remote) {
      const after = next.get(key)
      // Paused, removed, or version changed (config edited): connections let in before end now.
      if (!after || after.status !== 'active') {
        if (before.id) { gateway.revoke(before.id, Infinity); browserDirect.revoke(before.id, Infinity) }
      } else if (after.version !== before.version) {
        gateway.revoke(before.id, after.version)
        browserDirect.revoke(before.id, after.version)
      }
    }
    remote = next
    // Removed on the Server: gone here too after two consecutive syncs confirm it (a single snapshot never deletes it).
    // (`publish` only records item.id after the Server's POST/PATCH response, so a later GET /api/v1/services is ordered after it.)
    for (const key of next.keys()) missingSince.delete(key)
    const kept = []
    for (const item of items) {
      if (!item.id || next.has(item.key)) { kept.push(item); continue }
      const misses = (missingSince.get(item.key) ?? 0) + 1
      if (misses < 2) { missingSince.set(item.key, misses); kept.push(item); continue }
      log(`services: ${item.name} was removed on the Server`)
      gateway.revoke(item.id, Infinity)
      browserDirect.revoke(item.id, Infinity)
      remote.delete(item.key)
      missingSince.delete(item.key)
    }
    items = kept
    if (JSON.stringify(items) !== beforeJson) save()
  }

  async function syncFromServer({ wait } = {}) {
    if (polling || closed) return
    polling = true
    try {
      const accountFile = loadedFrom
      const list = await call('GET', '/api/v1/services', undefined, wait ? { wait } : undefined)
      if (accountFile === files().list) applyRemote(list?.items ?? [])
    } catch (error) {
      if (!closed) log(`services: sync: ${error.message}`)
    } finally { polling = false }
  }

  function check(item) {
    return new Promise(resolve => {
      const url = new URL(item.target)
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest
      const req = send(url, { method: 'GET', timeout: 5_000, ...(url.protocol === 'https:' ? { rejectUnauthorized: false } : {}) }, res => { res.destroy(); resolve({ ok: true }) })
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '没有响应' }) })
      req.on('error', error => resolve({ ok: false, error: error.code === 'ECONNREFUSED' ? '连接被拒绝（应用没启动？）' : (error.code ?? error.message).slice(0, 100) }))
      req.end()
    })
  }
  async function heartbeat() {
    if (!items.length) return
    const results = await Promise.all(items.map(async item => [item.key, await check(item)]))
    for (const [key, result] of results) health.set(key, result)
    for (const item of items) void turn(item, results.find(([key]) => key === item.key)?.[1])
  }
  /**
   * One look may come while an app starts again; after the second it is down. Kept with the service, so that a restart of
   * linxiq tells it neither twice nor not at all: `down` { since, told, asked?, all?, over? }, who has heard of it, who may
   * have, whether that is everybody, when it was over. Who has heard that it is down hears that it is back, also while others cannot be reached.
   */
  async function turn(item, result) {
    if (!result || !item.id || remote.get(item.key)?.paused) return
    const before = silent.get(item.key), quiet = { times: (before?.times ?? 0) + 1, at: before?.at ?? Date.now() }
    if (result.ok) silent.delete(item.key); else silent.set(item.key, quiet)
    if (telling.has(item.key) || (result.ok ? !item.down : quiet.times < 2 || item.down?.all && !item.down.over)) return
    const { list } = files(), here = () => items.includes(item) && files().list === list
    telling.add(item.key)
    try {
      // Before it is told: after a restart it is still the same turn.
      if (result.ok ? !item.down.over : !item.down || item.down.over) { item.down = result.ok ? { ...item.down, over: Date.now() } : { since: quiet.at, told: [] }; save() }
      const { down } = item, kept = change => { if (here()) { Object.assign(down, change); save() } }, without = (all, gone) => (all ?? []).filter(id => !gone.includes(id))
      const { told, asked = [], missed } = await onTurn({ id: item.id, name: item.name, state: result.ok ? 'up' : 'down', since: down.since, at: down.over ?? down.since, told: down.told, asked: down.asked ?? [], ...(item.command ? {} : { target: item.target }), ...(result.ok ? {} : { error: result.error }) },
        // Back: who has heard that is done with. Down: who is being told may have heard it from now on.
        result.ok ? { heard: id => kept({ told: without(down.told, [id]), asked: without(down.asked, [id]) }) }
          : { asking: all => kept({ asked: [...new Set([...down.asked ?? [], ...all])] }), heard: id => kept({ told: [...new Set([...down.told, id])], asked: without(down.asked, [id]) }) })
      if (!here()) return
      if (!result.ok) Object.assign(down, { told: [...new Set([...down.told, ...told])], asked, ...(missed ? {} : { all: true }) })
      else if (missed) Object.assign(down, { told: without(down.told, told), asked: without(down.asked, told) })
      else delete item.down
      save()
      if (missed) throw missed
      untold.delete(item.key)
    } catch (error) {
      if (!untold.has(item.key)) log(`services: ${item.name}: ${error.message}`)
      untold.add(item.key)
    } finally { telling.delete(item.key) }
  }
  function startLoops() {
    if (syncTimer) return
    syncTimer = setInterval(() => void syncFromServer(), times.sync); syncTimer.unref?.()
    if (beat) return
    beat = setInterval(() => void heartbeat(), times.beat); beat.unref?.(); void heartbeat()
  }
  function stopAll() {
    closeChannel()
    browserDirect.close()
    gateway.close()
    clearInterval(beat); beat = undefined
    clearInterval(syncTimer); syncTimer = undefined
  }

  /**
   * Publishes (or updates) an HTTP/WS shared service: `name` plus `url` (or `localPort` + optional `entry`), optional `slug`.
   * Linxiq 1.0: POST /api/v1/services {deviceId, slug, name, localPort, entry?} and PATCH /api/v1/services/:id
   * {name?, localPort?, entry?, status?} (strict schema: never send slug on PATCH, never send target/by/command).
   */
  async function publish({ name, url, localPort: localPortArg, key, slug, entry: entryArg, authorization } = {}, { localOnly, submit = call, by } = {}) {
    if (publishing) throw fail('正在发布另一项服务，请稍后再试', 'SERVICE_PUBLISH_BUSY')
    load()
    const label = String(name ?? '').trim()
    if (!label || label.length > 64) throw fail('请给服务起个名字（不超过 64 个字）', 'INVALID_ARGUMENT')
    const chosenSlug = normalizeServiceSlug(slug)
    if (authorization !== undefined && authorization !== null && authorization !== ''
      && (typeof authorization !== 'string' || authorization.length > 4096 || /[\0\r\n]/.test(authorization))) throw fail('Authorization 要写在一行里（不超过 4096 个字）', 'INVALID_ARGUMENT')
    let sourceUrl = url
    if ((sourceUrl === undefined || sourceUrl === null || sourceUrl === '') && localPortArg !== undefined) {
      const portNum = Number(localPortArg)
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) throw fail('端口要是 1 到 65535 的整数', 'INVALID_ARGUMENT')
      const suffix = entryArg !== undefined && entryArg !== '' ? String(entryArg) : '/'
      sourceUrl = `http://127.0.0.1:${portNum}${suffix.startsWith('/') ? suffix : '/' + suffix}`
    }
    if (!sourceUrl) throw fail('请给服务地址（如 http://127.0.0.1:3000）或本机端口 localPort', 'INVALID_ARGUMENT')
    let { target, entry } = serviceAddress(sourceUrl, { localOnly: localOnly || localPortArg !== undefined })
    if (entryArg !== undefined && entryArg !== null && String(entryArg).trim() !== '') {
      const rawEntry = String(entryArg).trim()
      const normalizedEntry = rawEntry.startsWith('/') ? rawEntry : `/${rawEntry}`
      entry = serviceAddress(`${target}${normalizedEntry}`, { localOnly: localOnly || localPortArg !== undefined }).entry
    }
    const localPort = portOf(target)
    let item = items.find(other => (key && (other.key === key || other.id === key)) || other.name === label)
    if (!item) {
      if (items.length >= MAX_SERVICES) throw fail(MESSAGES.SERVICE_DEVICE_LIMIT_REACHED, 'SERVICE_DEVICE_LIMIT_REACHED')
      item = { key: keyFor(label, new Set(items.map(other => other.key))), name: label, target, ...(by ? { by } : {}) }
    }
    const scope = loadedFrom
    publishing = true
    try {
      await ensure()
      if (scope !== files().list) throw fail('账号已更换，请重试发布', 'SERVICE_ACCOUNT_CHANGED')
      const devId = currentDeviceId()
      const unwrap = answer => answer?.service ?? answer
      let dto
      let updatedExisting = false
      if (item.id) {
        // patchServiceSchema is .strict(): only name, localPort, entry, status.
        try {
          dto = unwrap(await submit('PATCH', `/api/v1/services/${encodeURIComponent(item.id)}`, { name: label, localPort, entry: entry ?? '/', status: 'active' }))
          updatedExisting = Boolean(dto?.id)
        } catch (error) {
          if (error.code !== 'SERVICE_NOT_FOUND' && error.code !== 'HTTP_404') throw error
        }
      }
      if (!updatedExisting) {
        if (!devId) throw fail('这台电脑的设备 ID 还没准备好，请稍后再试', 'SERVICE_UNSUPPORTED')
        for (let attempt = 0; ; attempt++) {
          const candidateSlug = attempt === 0 && item.slug && item.id === undefined && slug === undefined ? item.slug : slugCandidate(label, chosenSlug)
          try {
            dto = unwrap(await submit('POST', '/api/v1/services', { deviceId: devId, slug: candidateSlug, name: label, localPort, entry: entry ?? '/' }))
            break
          } catch (error) {
            if (chosenSlug || error.code !== 'SERVICE_SLUG_TAKEN' || attempt >= 3) {
              if (!chosenSlug && error.code === 'SERVICE_SLUG_TAKEN') throw fail('自动生成的域名前缀冲突，请换一个 slug 重试', 'SERVICE_SLUG_TAKEN')
              throw error
            }
          }
        }
      }
      if (!dto || typeof dto.id !== 'string' || typeof dto.host !== 'string') throw fail('服务器返回的服务信息不完整', 'SERVICE_UNSUPPORTED')
      if (scope !== files().list) throw fail('账号已更换，请重试发布', 'SERVICE_ACCOUNT_CHANGED')
      const prevTarget = item.target, prevPort = item.localPort
      Object.assign(item, { name: dto.name ?? label, target, localPort: dto.localPort ?? localPort, id: dto.id, host: dto.host, url: dtoUrl(dto) ?? item.url, version: dto.version ?? item.version ?? 1, at: Date.now() })
      if (prevTarget !== item.target && item.id) { gateway.revoke(item.id, Infinity); browserDirect.revoke(item.id, Infinity) }
      else if (prevPort && prevPort !== item.localPort) { gateway.revoke(item.id, Infinity); browserDirect.revoke(item.id, Infinity) }
      if (dto.slug) item.slug = dto.slug
      if (item.entry) {
        // item.entry reflects what the visitor lands on; dto.entry is authoritative from the Server.
        if (dto.entry && dto.entry !== '/') item.entry = dto.entry
        else delete item.entry
      } else if (dto.entry && dto.entry !== '/') item.entry = dto.entry
      else delete item.entry
      item.paused = dto.status !== 'active'
      delete item.directPaths
      delete item.command
      delete item.cwd
      if (typeof authorization === 'string' && authorization) item.authorization = authorization
      else if (authorization === '' || authorization === null) delete item.authorization
      if (by) item.by = by
      if (!items.includes(item)) items.push(item)
      remote.set(item.key, toRemote(dto, item.key))
      directoryChanged()
      save()
      startLoops()
      void heartbeat()
      // Give the newly opened publisher channel a brief window to finish its WSS handshake so an
      // immediate `link_services list` right after `publish` reflects `online` instead of `connecting`.
      if (channel && reach() === 'none') {
        const waitUntil = Date.now() + 3_000
        while (!closed && reach() === 'none' && Date.now() < waitUntil) {
          await new Promise(resolve => setTimeout(resolve, 100))
        }
      }
      return view(item)
    } catch (error) {
      if (scope === files().list && !items.length) stopAll()
      throw error
    } finally { publishing = false }
  }

  /** by: who removes it here when not the person at this computer (an Agent's link_services, the command line). */
  async function remove(which, { by: _by } = {}) {
    load()
    const item = items.find(entry => entry.key === which || entry.name === which || entry.id === which || entry.slug === which)
    if (!item) throw fail('没有这个服务', 'SERVICE_NOT_FOUND')
    if (item.id) {
      try { await call('DELETE', `/api/v1/services/${encodeURIComponent(item.id)}`) }
      catch (error) { if (error.code !== 'SERVICE_NOT_FOUND' && error.code !== 'HTTP_404' && error.code !== 'HTTP_405') throw error }
    }
    if (item.id) { gateway.revoke(item.id, Infinity); browserDirect.revoke(item.id, Infinity) }
    items = items.filter(entry => entry !== item); remote.delete(item.key); health.delete(item.key)
    directoryChanged()
    save()
    if (!items.length) stopAll()
    return { removed: item.name }
  }

  async function setPaused(which, paused, { submit = call } = {}) {
    load()
    const item = items.find(entry => entry.key === which || entry.name === which || entry.id === which || entry.slug === which)
    if (!item) throw fail('没有这个服务', 'SERVICE_NOT_FOUND')
    if (!item.id) throw fail('这个服务还没有在服务器上发布完成', 'SERVICE_NOT_FOUND')
    const answer = await submit('PATCH', `/api/v1/services/${encodeURIComponent(item.id)}`, { status: paused ? 'paused' : 'active' })
    const dto = answer?.service ?? answer
    const entry = dto?.id ? toRemote(dto, item.key) : toRemote({ id: item.id, slug: item.slug, host: item.host, localPort: item.localPort, version: (remote.get(item.key)?.version ?? 1) + 1, status: paused ? 'paused' : 'active', entry: item.entry ?? '/' }, item.key)
    item.paused = paused
    remote.set(item.key, entry)
    if (paused) { gateway.revoke(item.id, Infinity); browserDirect.revoke(item.id, Infinity) }
    directoryChanged()
    save()
    return view(item)
  }

  /** How visitors reach this computer now: its publisher tunnel or not yet connected. */
  function reach() {
    return channel?.status().connected ? 'workbench' : 'none'
  }

  function view(item) {
    const found = remote.get(item.key), checked = health.get(item.key)
    const pausedByPlan = found?.status === 'paused_by_plan'
    const status = !item.id ? 'pending' : pausedByPlan || found?.disabled ? 'disabled' : found?.paused || item.paused ? 'paused' : checked && !checked.ok ? 'app-down' : reach() !== 'none' ? 'online' : 'connecting'
    const slug = item.slug ?? found?.slug
    return { id: item.id, key: item.key, name: item.name, target: item.target, localPort: item.localPort ?? (item.target ? portOf(item.target) : undefined), ...(slug ? { slug } : {}), ...(item.entry ? { entry: item.entry } : {}),
      ...(item.authorization ? { authorization: true } : {}),
      ...(item.host ?? found?.host ? { host: item.host ?? found?.host } : {}),
      ...(item.url || found?.url ? { url: item.url ?? found?.url } : {}), status, ...(checked && !checked.ok ? { error: checked.error } : {}),
      ...(item.by ? { by: item.by } : {}) }
  }

  return {
    /** Picks up where it left off (services published earlier run again). */
    start() {
      load()
      if (items.length) void ensure().catch(error => log(`services: ${error.message}`))
    },
    publish,
    peer: gateway.peer,
    remove,
    setPaused,
    /**
     * The 打开 button (1.0): open the service's https address directly; the Go data plane answers an unauthenticated
     * browser with 303 to `<RemoteOrigin>/app/service-enter` (one-time enter code + subdomain session cookie, §11).
     */
    async openLink(url) {
      let address
      try { address = new URL(String(url)) } catch { return undefined }
      if (address.protocol !== 'https:' || !address.host) return undefined
      return address.href
    },
    /**
     * An Agent's browser here opening `url`: the service's https address when it belongs to the account (its own or
     * shared with it via a team; one scoped directory read per minute for hits; a known service-domain miss refreshes once), else undefined.
     */
    async agentOpenLink(url) {
      let address
      try { address = new URL(String(url)) } catch { return undefined }
      if (address.protocol !== 'https:') return undefined
      load()
      const host = address.host.toLowerCase()
      const suffix = publisher?.hostSuffix?.replace(/^\./, '').toLowerCase()
      const hasHost = hosts => hosts.has(host)
      const found = suffix && address.hostname.endsWith('.' + suffix)
        ? await accountHosts.find(hasHost) : hasHost(await accountHosts.list())
      if (!found) return undefined
      const local = direct && await direct(address.href).catch(()=>undefined)
      return local ?? this.openLink(address.href)
    },
    /** Self-hosted STUN servers learned from GET /api/v1/site for Layer 2 WAN P2P & Layer 3 browser direct. */
    stunServers() {
      load()
      return Array.isArray(publisher?.stunServers) ? publisher.stunServers : []
    },
    /** Public service subdomain suffix (e.g. `.dev-app.linxiq.com`). */
    hostSuffix() {
      load()
      return publisher?.hostSuffix
    },
    /** Resolves an active service published by THIS computer by its public host (for 0ms loopback fast-path). */
    resolveLocal(host) {
      load()
      const wanted = String(host ?? '').toLowerCase()
      if (!wanted) return undefined
      for (const item of items) {
        const found = remote.get(item.key)
        const itemHost = String(found?.host ?? item.host ?? '').toLowerCase()
        if (!itemHost || itemHost !== wanted) continue
        const active = found ? found.status === 'active' : !item.paused
        return {
          id: found?.id ?? item.id,
          name: item.name,
          host: itemHost,
          target: item.target,
          localPort: found?.localPort ?? item.localPort,
          version: found?.version ?? item.version ?? 1,
          hasAuthorization: Boolean(item.authorization),
          active,
        }
      }
      return undefined
    },
    list() {
      load()
      return {
        items: items.map(view),
        reach: reach(),
        gatewayPort: gateway.port,
        channel: channel?.status() ?? { running: false, connected: false, activeStreams: 0, queuedBytes: 0 },
        ...(publisher?.hostSuffix ? { hostSuffix: publisher.hostSuffix } : {}),
      }
    },
    /** By the IDs the Server has for them. */
    published() { load(); return items.filter(item => item.id).map(({ id, name }) => ({ id, name })) },
    /** For the account's other devices and Agents (describe): what is published here. */
    brief() {
      load()
      return items.filter(item => item.url).map(item => ({ name: item.name, url: item.url, status: view(item).status }))
    },
    close() { closed = true; accountHosts.invalidate(); stopAll() },
    /** Forgets this account's local service list (the Server's services are unchanged). */
    forget() { stopAll(); const { list, legacyTunnel } = files(); rmSync(list, { force: true }); rmSync(legacyTunnel, { force: true }); loadedFrom = undefined; load() },
    exists: () => existsSync(files().list),
  }
}
