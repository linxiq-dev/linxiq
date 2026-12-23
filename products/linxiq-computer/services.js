/**
 * The service workbench on this computer: web services of this computer the person publishes (a name and a local
 * address), opened at `https://<slug>.app.linxiq.cn:20444/` after signing in to linxiq, shared from the workbench.
 *
 *   the list    <home>/services/<account>.json: each service's key, name, optional slug and target (only this computer
 *               sets targets), or the command of a stdio MCP server (service-stdio.js)
 *   the gateway service-gateway.js on 127.0.0.1: forwards a request only with a signed Ed25519 assertion for it
 *   the channel service-workbench-channel.js: outbound WSS to `wss://publisher.app.linxiq.cn:20444/_linxiq/publisher`
 *               with 16 KiB binary DATA frames, 64 KiB credit window, WS 101 tunneling and `rtc.*` WebRTC bridge
 *   direct      service-browser-direct.js (browser WebRTC DataChannel) + storage/service-peer.js (desktop LAN/P2P)
 *   the Server  PUT publisher / items, a long poll for changes (a visitor removed, paused), a heartbeat every 30 s
 *
 * A target is this computer (127.0.0.1, localhost, ::1) or an address of its local network, never linxiq's own ports.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { createGateway } from './service-gateway.js'
import { createWorkbenchChannel, WORKBENCH_PUBLISHER_HOST, WORKBENCH_PUBLISHER_PATH } from './service-workbench-channel.js'
import { createStdioService, stdioCommand } from './service-stdio.js'
import { createBrowserDirectBridge } from './service-browser-direct.js'
import { isLoopback, normalizeDirectPaths } from './service-direct-resource.js'

const BEAT_MS = 30_000
const POLL_MS = 25_000
const MEMBERSHIP_LEASE_MS = 60_000
/** Services one computer publishes (the Server's limit too, besides the account's 20). */
const MAX_SERVICES = 10
/** How long the account's service hostnames are kept for the Agents' browser (agentOpenLink). */
const HOSTS_TTL_MS = 60_000
/** Ports of linxiq itself on this computer (the browser extensions' loopback, the gateway): never a published target. */
const OWN_PORTS = new Set([47821, 47822, 47823, 47831, 47832, 47833])
const LOCAL_HOST = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/i
const SERVICE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const RESERVED_SLUGS = new Set(['publisher', 'www', 'api', 'app', 'ws', 'auth', 'admin', 'static', 'assets'])
const MESSAGES = {
  METHOD_NOT_FOUND: '这个灵栖服务器还没有开通服务工作台',
  SERVICE_UNSUPPORTED: '只有登录了灵栖账号的电脑能发布服务',
  SERVICE_LIMIT_REACHED: '已达到上限（每个账号最多 20 个服务、10 台发布的电脑）',
  SERVICE_DEVICE_LIMIT_REACHED: '这台电脑已经发布了 10 个服务，先移除不用的再发布',
  SERVICE_NOT_FOUND: '没有这个服务',
  SERVICE_LOCAL_TARGET_REQUIRED: '这台服务器只能发布本机回环地址上的服务',
  SERVICE_TARGET_NOT_ALLOWED: '灵栖不允许发布这个转发目标',
  SERVICE_SLUG_TAKEN: '这个域名前缀已被占用，请换一个',
  SERVICE_SLUG_INVALID: '域名前缀只能使用小写字母、数字和短横线（1-63 位）',
  RATE_LIMITED: '操作太频繁，请稍后再试',
}
const fail = (message, code) => Object.assign(new Error(message), { code })

export function normalizeServiceSlug(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = String(raw).trim().toLowerCase()
  if (!SERVICE_SLUG.test(value) || RESERVED_SLUGS.has(value)) throw fail(MESSAGES.SERVICE_SLUG_INVALID, 'INVALID_ARGUMENT')
  return value
}

/** The target the Server keeps for a command (never the command itself, which may hold a key): changes with it. */
export function stdioTarget({ command, cwd }) {
  return `stdio://localhost/${createHash('sha256').update(JSON.stringify([command, cwd ?? ''])).digest('hex').slice(0, 16)}`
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
  return { target: `${url.protocol}//${url.host}`, ...(entry !== '/' ? { entry } : {}) }
}

/** A key the Server knows the service by: from its name, or a new one. */
function keyFor(name, taken) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'svc'
  for (let i = 1; ; i++) { const key = i === 1 ? base : `${base}-${i}`; if (!taken.has(key)) return key }
}

export function createServices({ home, direct, server, account, token, log = () => {}, fetch: request = globalThis.fetch,
  WebSocketImpl, timing = {}, stdio = createStdioService,
  /** Each visitor's request let in: the service's name and who called (the assertion), for the activity. */
  onCall = () => {},
  /** A service went down (two looks in a row) or is back: { id, name, target?, state, since, at, error?, told, asked }. */
  onTurn = async () => ({ told: [] }),
  /** Why there is no Server to ask now (not signed in, signed out there, still connecting), in the person's words. */
  notReady = () => '这台电脑还没有登录灵栖账号' }) {
  let items = [], publisher, loadedFrom, remote = new Map(), remoteVersion = -1, polling = false, beat, closed = false, starting, publishing = false
  let membershipUntil = 0, membershipTimer
  let browserDirect
  /** The account's service hosts (agentOpenLink): { at, hosts }. */
  let accountHosts
  const health = new Map()
  /** Services that did not answer just now, by key: how often in a row, since when. And those whose turn is being told, or could not be. */
  const silent = new Map(), telling = new Set(), untold = new Set()
  /** The stdio MCP servers of command services, by key: { target, service } (no command runs before a session asks). */
  const bridges = new Map()
  const times = { beat: BEAT_MS, ...timing }
  let channel, publisherTicket
  const gateway = createGateway({
    edgeKey: () => publisher?.assertionPublicKey ?? publisher?.edgeKey,
    route: id => {
      for (const item of items) {
        const found = remote.get(item.key)
        if (found?.id !== id) continue
        const destination = item.command ? { handle: bridgeFor(item).handle } : { target: new URL(item.target) }
        return { id, name: item.name, ...(item.authorization ? { authorization: item.authorization } : {}), ...destination, host: found.host, version: found.version,
          ...(Array.isArray(item.directPaths) && Array.isArray(found.directPaths) &&
            { directPaths: item.directPaths.filter(path => found.directPaths.includes(path)) }),
          userIds: found.userIds && (Date.now() < membershipUntil ? found.userIds : []),
          active: !found.paused && !found.disabled && (found.target === undefined || found.target === item.target) }
      }
      return undefined
    },
    log,
    onCall: (service, claims) => onCall(service.name, claims),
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
    browserDirect?.close(); browserDirect = undefined
    closeBridges([])
    loadedFrom = list; remote = new Map(); remoteVersion = -1
    clearTimeout(membershipTimer); membershipUntil = 0
    try {
      const saved = JSON.parse(readFileSync(list, 'utf8'))
      items = Array.isArray(saved.items) ? saved.items.filter(item => typeof item?.key === 'string' && typeof item.target === 'string') : []
      publisher = saved.publisher
    } catch { items = []; publisher = undefined }
  }
  function bridgeFor(item) {
    let bridge = bridges.get(item.key)
    if (bridge?.target !== item.target) {
      bridge?.service.close()
      bridge = { target: item.target, service: stdio({ command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}), log }) }
      bridges.set(item.key, bridge)
    }
    return bridge.service
  }
  /** Ends the commands of services no longer in `kept` (removed, changed, another account), their sessions with them. */
  function closeBridges(kept = items) {
    for (const [key, bridge] of [...bridges]) {
      if (kept.some(item => item.key === key && item.command && item.target === bridge.target)) continue
      bridge.service.close(); bridges.delete(key)
    }
  }
  function save() {
    const { dir, list } = files()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(list, JSON.stringify({ items, ...(publisher ? { publisher } : {}) }, null, 2) + '\n', 0o600)
  }

  async function call(method, path, body, { wait, signal } = {}) {
    const base = server()
    if (!base) throw fail(notReady(), 'SERVICE_UNSUPPORTED')
    const access = await token()
    let response
    try {
      response = await request(new URL(path, base), {
        method, headers: { authorization: `Bearer ${access}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), ...(signal && { redirect: 'error' }), signal: AbortSignal.any([AbortSignal.timeout(wait ? wait + 15_000 : 30_000), ...(signal ? [signal] : [])]),
      })
    } catch (error) { throw fail(`连不上灵栖服务器（${error.cause?.code ?? error.name}）`, 'UNAVAILABLE') }
    const data = await response.json().catch(() => ({}))
    if (!response.ok) { const code = data?.error?.code ?? `HTTP_${response.status}`; throw fail(MESSAGES[code] ?? `灵栖服务器拒绝了请求（${code}）`, code) }
    return data
  }

  function extractPublisherAuth(answer) {
    const publisherHost = answer.publisherHost ?? WORKBENCH_PUBLISHER_HOST
    const publisherUrl = answer.publisherUrl ?? `wss://${publisherHost}${WORKBENCH_PUBLISHER_PATH}`
    const rawTicket = typeof answer.ticket === 'string' ? answer.ticket : undefined
    const expiresAt = Number(answer.expiresAt ?? (Date.now() + 60_000))
    const assertionPublicKey = answer.assertionPublicKey ?? answer.edgeKey
    return {
      publisherUrl,
      publisherHost,
      hostSuffix: answer.hostSuffix,
      assertionPublicKey,
      ticket: rawTicket,
      expiresAt,
    }
  }

  function applyPublisherAuth(answer) {
    const auth = extractPublisherAuth(answer)
    publisher = {
      ...(auth.assertionPublicKey ? { assertionPublicKey: auth.assertionPublicKey } : publisher?.assertionPublicKey ? { assertionPublicKey: publisher.assertionPublicKey } : {}),
      ...(auth.hostSuffix ? { hostSuffix: auth.hostSuffix } : publisher?.hostSuffix ? { hostSuffix: publisher.hostSuffix } : {}),
      publisherHost: auth.publisherHost,
      publisherUrl: auth.publisherUrl,
    }
    publisherTicket = auth.ticket ? { ticket: auth.ticket, expiresAt: auth.expiresAt, url: auth.publisherUrl } : undefined
    save()
    return auth
  }

  async function refreshPublisher(port) {
    const answer = await call('PUT', '/api/v1/services/publisher?memberSessions=1', { gatewayPort: port })
    return applyPublisherAuth(answer)
  }

  async function fetchWorkbenchTicket() {
    const answer = await call('POST', '/api/v1/services/workbench-ticket', {})
    return applyPublisherAuth(answer)
  }

  /** Gateway, outbound workbench publisher channel, and the Server's record of this computer. */
  function ensure() {
    return starting ??= (async () => {
      const port = await gateway.listen()
      await refreshPublisher(port)
      openChannel()
      startLoops()
    })().finally(() => { starting = undefined })
  }

  function openChannel() {
    if (channel || !publisherTicket) return
    channel = createWorkbenchChannel({
      url: () => publisher?.publisherUrl,
      gatewayPort: () => gateway.port,
      direct: () => browserDirect,
      ...(WebSocketImpl ? { WebSocketImpl } : {}),
      log,
      timing,
      ticket: async fresh => {
        const current = publisherTicket
        publisherTicket = undefined
        if (!fresh && current && current.expiresAt - Date.now() > 5_000) return current
        await fetchWorkbenchTicket()
        const next = publisherTicket
        publisherTicket = undefined
        return next
      },
    })
    channel.start()
  }
  function closeChannel() {
    channel?.stop(); channel = undefined
  }

  function applyRemote(view) {
    if (view?.assertionPublicKey || view?.publisherUrl || view?.hostSuffix || view?.publisherHost) {
      const nextPub = {
        ...(publisher ?? {}),
        ...(view.assertionPublicKey ? { assertionPublicKey: view.assertionPublicKey } : {}),
        ...(view.hostSuffix ? { hostSuffix: view.hostSuffix } : {}),
        ...(view.publisherHost ? { publisherHost: view.publisherHost } : {}),
        ...(view.publisherUrl ? { publisherUrl: view.publisherUrl } : {}),
      }
      if (JSON.stringify(nextPub) !== JSON.stringify(publisher)) {
        publisher = nextPub
        save()
      }
    }
    const next = new Map((view.items ?? []).map(item => [item.key, item]))
    clearTimeout(membershipTimer)
    membershipUntil = Date.now() + MEMBERSHIP_LEASE_MS
    if ([...next.values()].some(item => item.userIds)) {
      membershipTimer = setTimeout(() => {
        for (const item of remote.values()) if (item.userIds) gateway.keepUsers(item.id, [])
      }, MEMBERSHIP_LEASE_MS).unref()
    }
    for (const [key, before] of remote) {
      const after = next.get(key)
      // Access taken away there (a visitor removed, paused, stopped): connections let in before end now.
      if (!after || after.version > before.version || after.paused || after.disabled) if (before.id) gateway.revoke(before.id, after && !after.paused && !after.disabled ? after.version : Infinity)
      if (before.directPaths && JSON.stringify(before.directPaths) !== JSON.stringify(after?.directPaths)) browserDirect?.revoke(before.id)
      if (after?.userIds) gateway.keepUsers(after.id, after.userIds)
    }
    remote = next; remoteVersion = view.version ?? remoteVersion
    // Removed in the workbench: gone here too (not one just published, which an answer from before may not list yet).
    const kept = items.filter(item => !item.id || next.has(item.key) || Date.now() - (item.at ?? 0) < 60_000)
    if (kept.length !== items.length) {
      for (const item of items) if (!kept.includes(item)) log(`services: ${item.name} was removed in the workbench`)
      items = kept; save(); closeBridges()
    }
    refreshBrowserDirect()
  }

  function refreshBrowserDirect() {
    const enabled = !closed && items.some(item => {
      const found = remote.get(item.key)
      return found?.directPaths?.length && !found.paused && !found.disabled && Array.isArray(item.directPaths) && item.directPaths.length
    })
    if (!enabled) { browserDirect?.close(); browserDirect = undefined; return }
    browserDirect ??= createBrowserDirectBridge({ gateway })
    browserDirect.check()
  }

  async function poll() {
    if (polling) return
    polling = true
    while (!closed && items.length) {
      try {
        const accountFile = loadedFrom
        const view = await call('GET', `/api/v1/services/device?wait=${POLL_MS}&version=${remoteVersion}`, undefined, { wait: POLL_MS })
        if (accountFile === files().list) applyRemote(view)
      }
      catch (error) { log(`services: ${error.message}`); await new Promise(resolve => setTimeout(resolve, 10_000).unref?.()) }
    }
    polling = false
  }

  function check(item) {
    if (item.command) return Promise.resolve(bridgeFor(item).check())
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
    await call('POST', '/api/v1/services/heartbeat', { items: results.map(([key, result]) => ({ key, ...result })) }).catch(error => log(`services: heartbeat: ${error.message}`))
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
    void poll()
    if (!beat) { beat = setInterval(() => void heartbeat(), times.beat); beat.unref?.(); void heartbeat() }
  }
  function stopAll() {
    browserDirect?.close(); browserDirect = undefined
    clearTimeout(membershipTimer); membershipUntil = 0
    closeChannel(); publisherTicket = undefined
    gateway.close(); closeBridges([])
    clearInterval(beat); beat = undefined
  }

  /**
   * Publishes (or updates) a service: `name` and `url` (the local address), or `command` (and `cwd`) for an MCP server
   * that speaks stdio. Optional `slug` sets the subdomain label under `*.app.linxiq.cn:20444`.
   */
  async function publish({ name, url, command, cwd, key, slug, authorization, directPaths } = {}, { localOnly, submit = call, by, probeMs = 60_000 } = {}) {
    if (publishing) throw fail('正在发布另一项服务，请稍后再试', 'SERVICE_PUBLISH_BUSY')
    load()
    const label = String(name ?? '').trim()
    if (!label || label.length > 64) throw fail('请给服务起个名字（不超过 64 个字）', 'INVALID_ARGUMENT')
    const chosenSlug = normalizeServiceSlug(slug)
    const run = command === undefined || command === null || command === '' ? undefined : stdioCommand(command, cwd)
    // The app's own Authorization (a cloud connector cannot send it: its header carries linxiq's token): kept here only.
    // undefined keeps what was set; '' or null clears it.
    if (authorization !== undefined && authorization !== null && authorization !== ''
      && (typeof authorization !== 'string' || authorization.length > 4096 || /[\0\r\n]/.test(authorization))) throw fail('Authorization 要写在一行里（不超过 4096 个字）', 'INVALID_ARGUMENT')
    if (run && url) throw fail('地址和命令只能给一个：网页应用给地址，只支持 stdio 的 MCP 服务给命令', 'INVALID_ARGUMENT')
    const { target, entry } = run ? { target: stdioTarget(run) } : serviceAddress(url, { localOnly })
    let item = items.find(other => (key && other.key === key) || other.name === label)
    const paths = normalizeDirectPaths(directPaths ?? (item?.target === target ? item.directPaths ?? [] : []))
    if (paths.length && (run || !isLoopback(new URL(target).hostname)))
      throw fail('浏览器直连只适用于发布自本机回环地址的网页资源', 'SERVICE_LOCAL_TARGET_REQUIRED')
    if (!item) {
      if (items.length >= MAX_SERVICES) throw fail(MESSAGES.SERVICE_DEVICE_LIMIT_REACHED, 'SERVICE_DEVICE_LIMIT_REACHED')
      item = { key: keyFor(label, new Set(items.map(other => other.key))), name: label, target, ...(by ? { by } : {}) }
    }
    const scope = loadedFrom
    publishing = true
    try {
      // A new command answers MCP's initialize before the Server hears of it: a typo or a missing program says so now.
      let note
      if (run && !(item.id && item.target === target)) {
        const trial = stdio({ ...run, log })
        try { await trial.probe(probeMs) }
        catch (error) {
          if (error.code !== 'TIMEOUT') throw fail(`这个命令没能作为 MCP 服务跑起来：${error.message}`, 'SERVICE_COMMAND_FAILED')
          note = `${error.message}，先发布了；第一次运行 npx、uvx 之类要下载时会慢，如果一直连不上，请检查命令`
        } finally { trial.close() }
      }
      await ensure()
      if (scope !== files().list) throw fail('账号已更换，请重试发布', 'SERVICE_ACCOUNT_CHANGED')
      const effectiveSlug = chosenSlug ?? item.slug
      const published = await submit('PUT', `/api/v1/services/items/${item.key}`, { name: label, target, ...(effectiveSlug ? { slug: effectiveSlug } : {}), ...(entry ? { entry } : {}), ...(item.by ? { by: item.by } : {}),
        ...(paths.length && { directPaths: paths }) })
      if (scope !== files().list) throw fail('账号已更换，请重试发布', 'SERVICE_ACCOUNT_CHANGED')
      if (item.id && item.target !== target) gateway.revoke(item.id)
      if (item.id && (item.target !== target || authorization !== undefined || JSON.stringify(item.directPaths ?? []) !== JSON.stringify(paths)))
        browserDirect?.revoke(item.id)
      Object.assign(item, { name: label, target, id: published.id, host: published.host, url: published.url, at: Date.now() })
      const resolvedSlug = published.slug ?? effectiveSlug
      if (resolvedSlug) item.slug = resolvedSlug
      else delete item.slug
      if (entry) item.entry = entry
      else delete item.entry
      if (paths.length) item.directPaths = paths
      else delete item.directPaths
      if (run) { item.command = run.command; if (run.cwd) item.cwd = run.cwd; else delete item.cwd }
      else { delete item.command; delete item.cwd }
      if (typeof authorization === 'string' && authorization) item.authorization = authorization
      else if (authorization === '' || authorization === null) delete item.authorization
      if (!items.includes(item)) items.push(item)
      remote.set(item.key, published)
      save()
      closeBridges()
      startLoops()
      refreshBrowserDirect()
      void heartbeat()
      return { ...view(item), ...(note ? { note } : {}) }
    } catch (error) {
      if (scope === files().list && !items.length) stopAll()
      throw error
    } finally { publishing = false }
  }

  /** by: who removes it here when not the person at this computer (an Agent's link_services, the command line). */
  async function remove(which, { by } = {}) {
    load()
    const item = items.find(entry => entry.key === which || entry.name === which || entry.id === which)
    if (!item) throw fail('没有这个服务', 'SERVICE_NOT_FOUND')
    try { await call('DELETE', `/api/v1/services/items/${item.key}`, by ? { by } : undefined) } catch (error) { if (error.code !== 'SERVICE_NOT_FOUND') throw error }
    if (item.id) gateway.revoke(item.id)
    items = items.filter(entry => entry !== item); remote.delete(item.key); health.delete(item.key)
    save(); closeBridges()
    if (!items.length) stopAll()
    else refreshBrowserDirect()
    return { removed: item.name }
  }

  async function setPaused(which, paused, { submit = call } = {}) {
    load()
    const item = items.find(entry => entry.key === which || entry.name === which || entry.id === which)
    if (!item) throw fail('没有这个服务', 'SERVICE_NOT_FOUND')
    const saved = await submit('PATCH', `/api/v1/services/items/${item.key}`, { paused })
    remote.set(item.key, saved)
    // Paused: visitors' connections end, and the commands of a stdio service with them.
    if (paused) { gateway.revoke(saved.id); bridges.get(item.key)?.service.close(); bridges.delete(item.key) }
    refreshBrowserDirect()
    return view(item)
  }

  /** How visitors reach this computer now: its domestic workbench channel or not yet connected. */
  function reach() {
    return channel?.status().connected ? 'workbench' : 'none'
  }

  function view(item) {
    const found = remote.get(item.key), checked = health.get(item.key)
    const status = !item.id ? 'pending' : found?.disabled ? 'disabled' : found?.paused ? 'paused' : checked && !checked.ok ? 'app-down' : reach() !== 'none' ? 'online' : 'connecting'
    const slug = item.slug ?? found?.slug
    const directPaths = item.directPaths?.length ? item.directPaths : undefined
    return { key: item.key, name: item.name, target: item.target, ...(slug ? { slug } : {}), ...(item.entry ? { entry: item.entry } : {}),
      ...(item.authorization ? { authorization: true } : {}),
      ...(directPaths ? { directPaths } : {}),
      ...(item.command ? { mcp: 'stdio', command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}), sessions: bridges.get(item.key)?.service.status().sessions ?? 0 } : {}), ...(item.url ? { url: item.url } : {}), status, ...(checked && !checked.ok ? { error: checked.error } : {}),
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
     * The 打开 button: a one-use link (POST /api/v1/workbench/open) that lets this computer's browser into the service
     * without the web sign-in; undefined when the Server gave something else.
     */
    async openLink(url) {
      const address = new URL(url), asked = address.pathname + address.search + address.hash
      const host = address.host.toLowerCase()
      const { url: link } = asked === '/' ? await call('POST', '/api/v1/workbench/open', { host })
        : await call('POST', '/api/v1/workbench/open', { host, page: asked })
          .catch(error => { if (error.code === 'INVALID_MESSAGE') return call('POST', '/api/v1/workbench/open', { host }); throw error })
      let page
      try { page = new URL(link) } catch { page = undefined }
      if (page && (page.protocol === 'https:' || page.origin === new URL(server()).origin) && page.pathname === '/app/service-open'
        && /^#[A-Za-z0-9_-]{43}$/.test(page.hash)) return page.href
      log('services: open link: the Server answered something else')
      return undefined
    },
    /**
     * An Agent's browser here opening `url`: a one-use link when it is one of the account's services (its own or one
     * shared with it; hosts read from the workbench at most once a minute), else undefined.
     */
    async agentOpenLink(url) {
      let address
      try { address = new URL(String(url)) } catch { return undefined }
      if (address.protocol !== 'https:') return undefined
      if (!accountHosts || Date.now() - accountHosts.at > HOSTS_TTL_MS) {
        const list = await call('GET', '/api/v1/workbench/services')
        const hosts = [...(list.items ?? []), ...(list.shared ?? [])].flatMap(item => { try { return [new URL(item.url).host.toLowerCase()] } catch { return [] } })
        accountHosts = { at: Date.now(), hosts: new Set(hosts) }
      }
      if (!accountHosts.hosts.has(address.host.toLowerCase())) return undefined
      const local = direct && await direct(address.href).catch(()=>undefined)
      return local ?? this.openLink(address.href)
    },
    list() {
      load()
      return {
        items: items.map(view),
        reach: reach(),
        channel: channel?.status() ?? { running: false, connected: false, activeStreams: 0, queuedBytes: 0 },
        ...(publisher?.hostSuffix ? { hostSuffix: publisher.hostSuffix } : {}),
      }
    },
    /** By the IDs the Server has for them. */
    published() { load(); return items.filter(item => item.id).map(({ id, name }) => ({ id, name })) },
    /** For the account's other devices and Agents (describe): what is published here. */
    brief() {
      load()
      return items.filter(item => item.url).map(item => ({ name: item.name, url: item.url, status: view(item).status, ...(item.directPaths?.length ? { directPaths: item.directPaths } : {}), ...(item.command ? { mcp: 'stdio' } : {}) }))
    },
    close() { closed = true; stopAll() },
    /** Forgets this account's local service list (the Server's directory is changed in the workbench). */
    forget() { stopAll(); const { list, legacyTunnel } = files(); rmSync(list, { force: true }); rmSync(legacyTunnel, { force: true }); loadedFrom = undefined; load() },
    exists: () => existsSync(files().list),
  }
}
