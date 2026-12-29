/**
 * Unified browser hub service for the 1.0 WebUI local bridge (§13.1 two browser modes):
 *   1. User browsers (Chrome/Edge/… with the linxiq extension, reached through BrowserHub)
 *   2. Agent fingerprint browsers (isolated profile per Agent browser, also reached through BrowserHub)
 *
 * This module is a pure service layer over injected dependencies — it touches no files, sockets or processes
 * by itself. Everything returned to WebUI is plain JSON-serializable data (functions, undefined and circular
 * references removed) with proxy credentials stripped: `password`-like fields are dropped and proxy URLs
 * carrying `user:pass@` are masked down to `host:port`.
 */

const DEFAULT_EXTENSION_TIMEOUT_MS = 20_000
const MAX_SANITIZE_DEPTH = 12
const SECRET_KEY = /(?:password|passwd|passphrase|^pass$|^pwd$|proxy[_-]?pass|private[_-]?key|authorization)/i
const PROXY_SCHEMES_DEFAULT_PORT = { 'http:': '80', 'https:': '443', 'socks5:': '1080', 'socks5h:': '1080' }

const invalidArgument = message => Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' })

/** host:port of a proxy address (with or without scheme/userinfo); undefined when unusable. */
function hostPortOf(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const text = value.trim()
  try {
    const url = new URL(text.includes('://') ? text : `http://${text}`)
    if (!url.hostname) return undefined
    if (url.port) return `${url.hostname}:${url.port}`
    return url.host
  } catch {
    const tail = text.replace(/^[^@/]+@/, '').split(/[/?#]/)[0]
    return tail || undefined
  }
}

/** Strip credentials from a string: bare proxy URLs become host:port, credentials inside longer text are removed. */
function cleanString(value) {
  const text = String(value)
  const trimmed = text.trim()
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      if (url.username || url.password) {
        const masked = hostPortOf(trimmed)
        if (masked) return masked
      }
    } catch { /* fall through to pattern cleanup */ }
  }
  if (/^[^/\s@:]+:[^/\s@]*@[^/\s]+$/.test(trimmed)) return trimmed.slice(trimmed.lastIndexOf('@') + 1)
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+@/g, '$1')
    .replace(/(?:password|passwd|passphrase)\s*[=:]\s*[^\s,;&]+/gi, '[已隐藏]')
}

/** JSON-serializable copy without functions/circular references/undefined, and without proxy passwords. */
export function toSerializable(value, ancestors = new Set(), depth = 0) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string') return cleanString(value)
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type === 'boolean') return value
  if (type === 'bigint') return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString()
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (value instanceof Error) return toSerializable({ message: value.message, ...(value.code !== undefined ? { code: value.code } : {}) }, ancestors, depth)
  if (depth >= MAX_SANITIZE_DEPTH || ancestors.has(value)) return undefined
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => toSerializable(item, ancestors, depth + 1) ?? null)
    const out = {}
    for (const key of Object.keys(value)) {
      if (SECRET_KEY.test(key)) continue
      let raw
      try { raw = value[key] } catch { continue }
      const clean = toSerializable(raw, ancestors, depth + 1)
      if (clean !== undefined) out[key] = clean
    }
    return out
  } catch {
    return undefined
  } finally {
    ancestors.delete(value)
  }
}

const asArray = (value, ...keys) => {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') {
    for (const key of keys) if (Array.isArray(value[key])) return value[key]
  }
  return []
}

const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0

function requireText(value, message) {
  if (!nonEmptyString(value)) throw invalidArgument(message)
  return value
}

function pickDefined(source, keys) {
  const out = {}
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key]
  return out
}

function summarizeFingerprint(fingerprint) {
  if (fingerprint === undefined || fingerprint === null) return undefined
  if (typeof fingerprint !== 'object') return toSerializable(fingerprint)
  return toSerializable(pickDefined(fingerprint, ['seed', 'platform', 'platformVersion', 'brand', 'brandVersion', 'windowSize']))
}

function summarizeNetwork(network, proxyField) {
  if (network === undefined && proxyField === undefined) return undefined
  const src = network && typeof network === 'object' ? network : {}
  const rawProxy = src.proxy ?? proxyField
  const rawUrl = src.url ?? (typeof rawProxy === 'string' ? rawProxy : rawProxy && typeof rawProxy === 'object' ? rawProxy.url : undefined)
  const out = {}
  if (typeof src.mode === 'string') out.mode = src.mode
  else if (rawUrl || rawProxy) out.mode = 'proxy'
  const proxyUrl = typeof rawUrl === 'string' ? hostPortOf(rawUrl) : undefined
  let proxyText
  if (typeof rawProxy === 'string') proxyText = hostPortOf(rawProxy)
  else if (rawProxy && typeof rawProxy === 'object') proxyText = typeof rawProxy.url === 'string' ? hostPortOf(rawProxy.url) : (rawProxy.host ? `${rawProxy.host}${rawProxy.port !== undefined ? `:${rawProxy.port}` : ''}` : undefined)
  if (!proxyText && src.host) proxyText = `${src.host}${src.port !== undefined ? `:${src.port}` : ''}`
  if (proxyUrl) out.url = proxyUrl
  else if (proxyText) out.url = proxyText
  if (proxyText || rawProxy !== undefined) out.proxy = proxyText ?? proxyUrl
  if (typeof src.protocol === 'string') out.protocol = src.protocol.replace(/[^a-z0-9:]/gi, '').slice(0, 10)
  for (const key of ['country', 'bucket', 'nodeId', 'expectedExitIp']) if (nonEmptyString(src[key])) out[key] = src[key]
  for (const key of ['pinNode', 'preferResidential', 'preferIpv4', 'sticky']) if (typeof src[key] === 'boolean') out[key] = src[key]
  if (out.mode === 'proxy' || src.secret !== undefined) out.hasSecret = Boolean(src.secret)
  return toSerializable(out)
}

function summarizeExit(exit) {
  if (exit === undefined || exit === null) return undefined
  if (typeof exit !== 'object') return toSerializable(exit)
  return toSerializable(pickDefined(exit, ['ip', 'region', 'city', 'timezone', 'nodeId']))
}

function normalizeUserProfile(profile, brand, connectedIds) {
  const p = profile && typeof profile === 'object' ? profile : {}
  const dir = nonEmptyString(p.dir) ? p.dir : (nonEmptyString(p.profile) ? p.profile : 'Default')
  const fallbackId = `${brand || 'browser'}-${dir}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const id = nonEmptyString(p.id) ? p.id : fallbackId
  const connected = Boolean(p.connected || connectedIds.has(id))
  const installed = Boolean(p.extensionInstalled ?? p.installed)
  const name = nonEmptyString(p.name) ? p.name : (nonEmptyString(p.profileName) ? p.profileName : dir)
  const out = {
    id,
    dir,
    profile: dir,
    name,
    profileName: nonEmptyString(p.profileName) ? p.profileName : name,
    installed,
    extensionInstalled: installed,
    byLinxiq: Boolean(p.byLinxiq),
    disabled: Boolean(p.disabled),
    running: typeof p.running === 'boolean' ? p.running || connected : connected,
    connected,
    installing: Boolean(p.installing),
  }
  if (typeof p.developerMode === 'boolean') out.developerMode = p.developerMode
  if (nonEmptyString(p.version)) out.version = p.version
  if (nonEmptyString(p.path)) out.path = p.path
  return out
}

function userBrowserHint({ installed, extensionInstalled, connected, profiles, fallbackHint }) {
  if (!installed) return '未安装该浏览器'
  if (!extensionInstalled) return '尚未安装灵栖扩展，可点击安装并接入'
  if (!connected) {
    if (profiles.some(item => item.disabled)) return '灵栖扩展已被停用，请在浏览器扩展管理页启用后刷新'
    if (profiles.some(item => item.extensionInstalled && item.developerMode === false)) return '扩展已安装但未连接；请打开浏览器，并在扩展管理页开启开发者模式'
    return '扩展已安装但未连接，请打开浏览器并确认灵栖扩展正在运行'
  }
  return nonEmptyString(fallbackHint) ? cleanString(fallbackHint) : undefined
}

function normalizeUserBrowser(item, connectedIds) {
  const b = item && typeof item === 'object' ? item : {}
  const brand = typeof b.brand === 'string' ? b.brand : ''
  const profiles = (Array.isArray(b.profiles) ? b.profiles : []).map(profile => normalizeUserProfile(profile, brand, connectedIds))
  const installed = typeof b.installed === 'boolean' ? b.installed : true
  const extensionInstalled = profiles.length > 0
    ? profiles.some(profile => profile.extensionInstalled) || b.extensionInstalled === true
    : b.extensionInstalled === true
  const connected = profiles.some(profile => profile.connected) || b.connected === true
  const running = profiles.some(profile => profile.running) || b.running === true || connected
  const out = {
    brand,
    name: nonEmptyString(b.name) ? b.name : brand,
    installed,
    extensionInstalled,
    running,
    connected,
    profiles,
  }
  const hint = userBrowserHint({ installed, extensionInstalled, connected, profiles, fallbackHint: b.hint })
  if (hint) out.hint = hint
  return out
}

function summarizeAgentBrowser(item) {
  const p = item && typeof item === 'object' ? item : {}
  const out = {
    id: nonEmptyString(p.id) ? p.id : (typeof p.browser === 'string' ? p.browser : ''),
    name: typeof p.name === 'string' ? p.name : (typeof p.title === 'string' ? p.title : ''),
    brand: typeof p.brand === 'string' ? p.brand : '',
    running: Boolean(p.running ?? p.connected ?? false),
  }
  if (typeof p.browser === 'string') out.browser = p.browser
  if (typeof p.title === 'string') out.title = p.title
  if (typeof p.createdAt === 'string') out.createdAt = p.createdAt
  if (typeof p.display === 'string') out.display = p.display
  if (typeof p.idleCloseMinutes === 'number') out.idleCloseMinutes = p.idleCloseMinutes
  if (p.keepalive && typeof p.keepalive === 'object') out.keepalive = toSerializable(p.keepalive)
  const fingerprint = summarizeFingerprint(p.fingerprint)
  if (fingerprint !== undefined) out.fingerprint = fingerprint
  const network = summarizeNetwork(p.network, p.proxy)
  if (network !== undefined) out.network = network
  const exit = summarizeExit(p.exit)
  if (exit !== undefined) out.exit = exit
  return out
}

function errorReason(error) {
  const raw = error?.message ?? error
  if (!nonEmptyString(raw)) return ''
  return cleanString(String(raw)).replace(/\s+/g, ' ').trim().slice(0, 120)
}

function withTimeout(work, ms, message) {
  const promise = Promise.resolve(work)
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(message), { code: 'EXTENSION_ENSURE_TIMEOUT' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * @param {{ controlBrowsers?: object, agentBrowsers?: object, extensionBridge?: object,
 *   ensureAgentExtension?: (profileInfo: object) => Promise<object|boolean|void> | object | boolean | void,
 *   extensionTimeoutMs?: number, log?: (line: string) => void }} options
 *   controlBrowsers: `control.browsers` from main.mjs (`browsers`, `browserInstall`, `browserAdopt`,
 *   `agentBrowserCreate`, `agentBrowserOpen`, `agentBrowserStop`, `agentBrowserSwitchIp`, `agentBrowserKeepalive`,
 *   `agentBrowserRemove`, `agentBrowsers` — each taking a single object argument except `browsers()`).
 *   agentBrowsers: `AgentBrowsers` instance (`list()`, `find()`, `setKeepalive()`).
 *   extensionBridge: `BrowserHub` (`list()`) or `{ list?, status? }` returning connected extension browsers.
 *   ensureAgentExtension: optional post-open hook ensuring the linxiq extension is loaded in that profile
 *   (Chrome 137+ ignores --load-extension and needs extensions-page install; Edge needs developer mode once).
 *   It receives `{ id, name, brand, profile, profileName, browser, connected, openResult }`; returning `false` or
 *   `{ ready: false }` / `{ ok: false }` / `{ connected: false }` marks extension not ready, throwing or timing out
 *   (default 20 s) also marks `extensionReady: false` without failing the whole `agentOpen` request.
 *   log: single-line logger (`line => …`).
 */
export function createBrowserHubService(options = {}) {
  const { controlBrowsers, agentBrowsers, extensionBridge, ensureAgentExtension, log } = options ?? {}
  const configuredTimeout = options?.extensionTimeoutMs ?? options?.extensionTimeout
  const extensionTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_EXTENSION_TIMEOUT_MS
  const writeLog = line => { try { log?.(line) } catch { /* logging must never break browser control */ } }

  async function readConnectedBrowsers() {
    if (!extensionBridge) return []
    try {
      let raw
      if (typeof extensionBridge.list === 'function') raw = await extensionBridge.list()
      else if (Array.isArray(extensionBridge.list)) raw = extensionBridge.list
      else if (typeof extensionBridge.status === 'function') raw = await extensionBridge.status()
      else if (extensionBridge.browsers && typeof extensionBridge.browsers.list === 'function') raw = await extensionBridge.browsers.list()
      else return []
      return toSerializable(asArray(raw, 'browsers', 'connected', 'connectedBrowsers')) ?? []
    } catch (error) {
      writeLog(`browser-hub: connected browsers read failed (${cleanString(error?.message ?? error)})`)
      return []
    }
  }

  async function readUserBrowsers(connectedBrowsers) {
    try {
      if (typeof controlBrowsers?.browsers !== 'function') return []
      const raw = await controlBrowsers.browsers()
      const connectedIds = new Set((connectedBrowsers ?? []).map(item => item && typeof item === 'object' ? item.id : undefined).filter(Boolean))
      return asArray(raw, 'browsers')
        .filter(item => item && typeof item === 'object' && nonEmptyString(item.brand))
        .map(item => toSerializable(normalizeUserBrowser(item, connectedIds)))
    } catch (error) {
      writeLog(`browser-hub: user browsers read failed (${cleanString(error?.message ?? error)})`)
      return []
    }
  }

  async function readAgentBrowsers() {
    try {
      let raw
      if (typeof agentBrowsers?.list === 'function') raw = await agentBrowsers.list()
      else if (typeof controlBrowsers?.agentBrowsers === 'function') raw = await controlBrowsers.agentBrowsers()
      else return []
      return asArray(raw, 'browsers').map(item => toSerializable(summarizeAgentBrowser(item)))
    } catch (error) {
      writeLog(`browser-hub: agent browsers read failed (${cleanString(error?.message ?? error)})`)
      return []
    }
  }

  async function list() {
    const connectedBrowsers = await readConnectedBrowsers()
    const [user, agent] = await Promise.all([readUserBrowsers(connectedBrowsers), readAgentBrowsers()])
    return toSerializable({ ok: true, userBrowsers: user, agentBrowsers: agent, connectedBrowsers })
  }

  function findAgentRecord(target, openedBrowser) {
    try {
      if (typeof agentBrowsers?.find === 'function') {
        const found = agentBrowsers.find(target)
        if (found && typeof found === 'object') return found
      }
    } catch { /* fall back to list() */ }
    try {
      const raw = typeof agentBrowsers?.list === 'function' ? agentBrowsers.list() : undefined
      const list = asArray(raw, 'browsers')
      const wanted = String(target).toLowerCase()
      return list.find(item => item && typeof item === 'object' && [item.id, item.name, item.browser, item.title].some(value => typeof value === 'string' && value.toLowerCase() === wanted))
        ?? (openedBrowser ? list.find(item => item && item.browser === openedBrowser) : undefined)
    } catch {
      return undefined
    }
  }

  function requireControlMethod(name) {
    const fn = controlBrowsers?.[name]
    if (typeof fn !== 'function') throw Object.assign(new Error(`当前客户端不支持该浏览器操作（缺少 ${name} 接口）`), { code: 'UNSUPPORTED' })
    return fn
  }

  function requireAgentTarget(params) {
    const raw = params.name ?? params.id
    if (!nonEmptyString(raw)) throw invalidArgument('请指定 Agent 浏览器名称或 ID（name 或 id）')
    return String(raw)
  }

  async function ensureExtensionForAgent(target, params, openedRaw) {
    const record = findAgentRecord(target, openedRaw && typeof openedRaw === 'object' ? openedRaw.browser : undefined)
    const profileInfo = toSerializable({
      id: record?.id ?? params.id,
      profileId: record?.id,
      name: record?.name ?? target,
      brand: record?.brand ?? params.brand,
      profile: params.profile ?? record?.id ?? 'Default',
      profileName: params.profileName ?? record?.name ?? target,
      browser: openedRaw?.browser ?? record?.browser,
      connected: typeof openedRaw?.connected === 'boolean' ? openedRaw.connected : record?.running,
      folder: openedRaw?.folder ?? openedRaw?.extensionFolder ?? record?.folder,
      dataDir: openedRaw?.dataDir ?? record?.dataDir,
      openResult: openedRaw ?? null,
    })
    const defaultNotReadyHint = '浏览器已启动，灵栖扩展尚未就绪；请在扩展管理页确认灵栖扩展已加载并启用（Edge 需开启开发者模式），稍后刷新。'
    if (typeof ensureAgentExtension !== 'function') {
      const connected = openedRaw && typeof openedRaw === 'object' && 'connected' in openedRaw ? Boolean(openedRaw.connected) : true
      return connected ? { extensionReady: true } : { extensionReady: false, extensionHint: '浏览器已启动，灵栖扩展暂未连上；请确认扩展已加载并启用，稍后刷新。' }
    }
    try {
      const result = await withTimeout(Promise.resolve().then(() => ensureAgentExtension(profileInfo)), extensionTimeoutMs, '确保灵栖扩展就位超时')
      if (result && typeof result === 'object') {
        let ready
        if (typeof result.extensionReady === 'boolean') ready = result.extensionReady
        else if (typeof result.ready === 'boolean') ready = result.ready
        else if (typeof result.ok === 'boolean') ready = result.ok
        else if (typeof result.connected === 'boolean') ready = result.connected
        else ready = true
        const hint = nonEmptyString(result.hint) ? cleanString(result.hint) : (nonEmptyString(result.message) ? cleanString(result.message) : undefined)
        if (!ready) return { extensionReady: false, extensionHint: hint ?? defaultNotReadyHint }
        return hint ? { extensionReady: true, extensionHint: hint } : { extensionReady: true }
      }
      if (result === false) return { extensionReady: false, extensionHint: defaultNotReadyHint }
      return { extensionReady: true }
    } catch (error) {
      writeLog(`browser-hub: ensureAgentExtension failed for ${target} (${cleanString(error?.message ?? error)})`)
      if (error?.code === 'EXTENSION_ENSURE_TIMEOUT') {
        return { extensionReady: false, extensionHint: '浏览器已启动，灵栖扩展仍在加载或等待确认（检查超时）。请在扩展管理页确认灵栖扩展已启用，稍后刷新列表。' }
      }
      const reason = errorReason(error)
      return { extensionReady: false, extensionHint: reason ? `浏览器已启动，但灵栖扩展尚未就位：${reason}。请在扩展管理页确认扩展已加载并启用，稍后刷新。` : defaultNotReadyHint }
    }
  }

  /**
   * @param {{ op: string } & Record<string, unknown>} [input]
   * Supported op values:
   *   installExtension { brand, profile?, profileName? } → { ok, result, browsers: userBrowsers, userBrowsers }
   *   adopt            { brand, profile, folder, profileName? } → { ok, result, browsers: userBrowsers, userBrowsers }
   *   agentCreate      { name, brand?, fingerprint?, network?, display?, geo?, keepalive?, idleCloseMinutes? } → { ok, created, browsers, agentBrowsers }
   *   agentOpen        { name | id } → { ok, opened, extensionReady, extensionHint?, browsers, agentBrowsers }
   *   agentStop        { name | id } → { ok, result, browsers, agentBrowsers }
   *   agentSwitchIp    { name | id, nodeId?, sameCountry? } → { ok, result, exit?, browsers, agentBrowsers }
   *   agentKeepalive   { name | id, keepalive? , enabled? } → { ok, result, browsers, agentBrowsers }
   *   agentRemove      { name | id } → { ok, result, removed?, browsers, agentBrowsers }
   */
  async function action(input = {}) {
    const params = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
    const { op } = params

    switch (op) {
      case 'installExtension': {
        requireText(params.brand, '安装扩展需要指定浏览器品牌（brand，如 edge、chrome）')
        const request = { brand: params.brand }
        if (params.profile !== undefined) request.profile = params.profile
        if (params.profileName !== undefined) request.profileName = params.profileName
        const result = toSerializable((await requireControlMethod('browserInstall')(request)) ?? {})
        const current = await list()
        return toSerializable({ ok: true, result, browsers: current.userBrowsers, userBrowsers: current.userBrowsers })
      }
      case 'adopt': {
        requireText(params.brand, '接入扩展需要指定浏览器品牌（brand）')
        requireText(params.profile, '接入扩展需要指定浏览器资料目录（profile，如 Default）')
        requireText(params.folder, '接入扩展需要指定扩展所在文件夹（folder）')
        const request = { brand: params.brand, profile: params.profile, folder: params.folder }
        if (params.profileName !== undefined) request.profileName = params.profileName
        const result = toSerializable((await requireControlMethod('browserAdopt')(request)) ?? {})
        const current = await list()
        return toSerializable({ ok: true, result, browsers: current.userBrowsers, userBrowsers: current.userBrowsers })
      }
      case 'agentCreate': {
        requireText(params.name, '新建 Agent 浏览器需要填写名称（name）')
        const request = { name: params.name }
        for (const key of ['brand', 'fingerprint', 'network', 'display', 'geo', 'keepalive', 'idleCloseMinutes']) {
          if (params[key] !== undefined) request[key] = params[key]
        }
        const createdRaw = typeof controlBrowsers?.agentBrowserCreate === 'function'
          ? await controlBrowsers.agentBrowserCreate(request)
          : typeof agentBrowsers?.create === 'function' ? await agentBrowsers.create(request) : requireControlMethod('agentBrowserCreate')(request)
        const created = toSerializable(createdRaw ?? {})
        const current = await list()
        return toSerializable({ ok: true, created, browsers: current.agentBrowsers, agentBrowsers: current.agentBrowsers })
      }
      case 'agentOpen': {
        const target = requireAgentTarget(params)
        const openedRaw = await requireControlMethod('agentBrowserOpen')({ name: target })
        const opened = toSerializable(openedRaw === undefined ? {} : openedRaw)
        const ensured = await ensureExtensionForAgent(target, params, openedRaw)
        const current = await list()
        return toSerializable({ ok: true, opened, ...ensured, browsers: current.agentBrowsers, agentBrowsers: current.agentBrowsers })
      }
      case 'agentStop': {
        const target = requireAgentTarget(params)
        const result = toSerializable((await requireControlMethod('agentBrowserStop')({ name: target })) ?? {})
        const current = await list()
        return toSerializable({ ok: true, result, browsers: current.agentBrowsers, agentBrowsers: current.agentBrowsers })
      }
      case 'agentSwitchIp': {
        const target = requireAgentTarget(params)
        const network = params.network && typeof params.network === 'object' ? params.network : {}
        const request = { name: target }
        const nodeId = params.nodeId ?? network.nodeId
        const sameCountry = params.sameCountry ?? network.sameCountry
        if (nodeId !== undefined) request.nodeId = nodeId
        if (sameCountry !== undefined) request.sameCountry = sameCountry
        const result = toSerializable((await requireControlMethod('agentBrowserSwitchIp')(request)) ?? {})
        const current = await list()
        const out = { ok: true, result, browsers: current.agentBrowsers, agentBrowsers: current.agentBrowsers }
        if (result && typeof result === 'object' && result.exit !== undefined) out.exit = result.exit
        return toSerializable(out)
      }
      case 'agentKeepalive': {
        const target = requireAgentTarget(params)
        // webview-bridge's browsers.action allowlist forwards `network` rather than `keepalive`.
        const network = params.network && typeof params.network === 'object' && !Array.isArray(params.network) ? params.network : undefined
        const keepalive = params.keepalive !== undefined ? params.keepalive
          : (network?.keepalive && typeof network.keepalive === 'object' ? network.keepalive
            : (typeof params.enabled === 'boolean' ? { enabled: params.enabled }
              : (network && typeof network.enabled === 'boolean' && network.mode === undefined ? network : undefined)))
        let resultRaw
        if (typeof controlBrowsers?.agentBrowserKeepalive === 'function') {
          resultRaw = await controlBrowsers.agentBrowserKeepalive({ name: target, ...(keepalive !== undefined ? { keepalive } : {}) })
        } else if (typeof agentBrowsers?.setKeepalive === 'function') {
          resultRaw = await agentBrowsers.setKeepalive(target, keepalive)
        } else {
          throw Object.assign(new Error('当前客户端不支持保活设置（缺少 agentBrowserKeepalive 接口）'), { code: 'UNSUPPORTED' })
        }
        const result = toSerializable(resultRaw ?? {})
        const current = await list()
        return toSerializable({ ok: true, result, browsers: current.agentBrowsers, agentBrowsers: current.agentBrowsers })
      }
      case 'agentRemove': {
        const target = requireAgentTarget(params)
        const result = toSerializable((await requireControlMethod('agentBrowserRemove')({ name: target })) ?? {})
        const current = await list()
        const out = { ok: true, result, browsers: current.agentBrowsers, agentBrowsers: current.agentBrowsers }
        if (result && typeof result === 'object' && result.removed !== undefined) out.removed = result.removed
        return toSerializable(out)
      }
      default: {
        const shown = typeof op === 'string' ? op : String(op ?? '')
        throw invalidArgument(`不支持的浏览器操作（op）：${shown ? shown.slice(0, 40) : '空'}；支持 installExtension / adopt / agentCreate / agentOpen / agentStop / agentSwitchIp / agentKeepalive / agentRemove`)
      }
    }
  }

  return { list, action }
}

export default createBrowserHubService
