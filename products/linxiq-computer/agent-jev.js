/**
 * Jev on the controller: an Agent's `linxiq mcp` lets Jev decide its intent and goal calls (agent-decision.js), and
 * the person turns that on or off on this computer (the Agent 接入 page, `linxiq jev`), apart from DSH.
 *
 *   <home>/jev.json        { enabled?, endpoint?, model?, minConfidence?, proxy? }: enabled is the person's choice;
 *                          proxy { mode: system | none | custom, url? } is how this computer reaches the service
 *   <home>/jev.key         the API key alone, readable by this user only
 *   <home>/jev-check.json  the last check of a key with the decision service (a digest of the key, never the key)
 *
 * The key, the first found: the environment variable JEV_API_KEY (or LINXIQ_JEV_API_KEY); the file that
 * JEV_API_KEY_FILE names; jev.key; the key in DSH's decision settings (DSH_JEV_CONFIG, else ~/.dsh). A key from the
 * environment stays in memory. Endpoint and model: jev.json, else DSH's settings, else Jev's defaults.
 *
 * On or off: the person's choice once they made one. Until then Jev is on when there is a key that the decision
 * service accepts: it is checked when linxiq or an Agent's MCP server starts, again after 10 minutes at the most.
 *
 * The requests go from this computer (the Agent's `linxiq mcp`), not through the Remote. Some regions are refused
 * (HTTP 451), so they can go through a proxy: by default the system's (HTTPS_PROXY, else Windows' or macOS' proxy
 * settings), or none, or an address the person gives.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { JevSettingsStore, decisionDefaults, proxyDefaults } from '../../core/sdk/device/jev-settings.js'
import { testJevConnection } from '../../core/sdk/jev/client.js'

export const JEV_KEY_VARIABLES = ['JEV_API_KEY', 'LINXIQ_JEV_API_KEY']
export const JEV_KEY_FILE_VARIABLE = 'JEV_API_KEY_FILE'
const CHECK_TTL_MS = 10 * 60_000

export const jevFiles = home => ({ settings: join(home, 'jev.json'), key: join(home, 'jev.key'), check: join(home, 'jev-check.json') })

const cleanKey = text => {
  const key = String(text ?? '').trim()
  return key && key.length <= 8192 && !/\s/.test(key) ? key : undefined
}
const readKeyFile = file => { try { return cleanKey(readFileSync(file, 'utf8')) } catch { return undefined } }
const keyDigest = key => createHash('sha256').update(key).digest('hex').slice(0, 16)

/**
 * Why a check failed, from its error: region (HTTP 451, the service refuses where the request comes from), key (401,
 * 403), network (no connection, a time-out, a proxy that refused) or service (anything else).
 */
export function checkFailure(error = '') {
  const text = String(error)
  if (/HTTP 451\b/.test(text)) return 'region'
  if (/HTTP 40[13]\b/.test(text)) return 'key'
  if (/request failed|timed out|proxy|ECONN|ENOTFOUND|EAI_AGAIN/i.test(text)) return 'network'
  return 'service'
}

/** A failed check in words: { label, hint }, the same for the CLI, the page and the Agents. */
export function checkProblem(check) {
  return {
    region: { label: '决策服务拒绝了这个地区的请求（HTTP 451）', hint: '换一个能访问海外的代理：灵栖设置 → Agent 接入 → Jev 增强 → 代理，或 linxiq jev proxy <地址>' },
    key: { label: 'key 无效或没有权限', hint: '换一个 Jev API key' },
    network: { label: '连不上决策服务', hint: '检查网络，或换一个代理' },
    service: { label: '决策服务返回了错误', hint: '稍后再检查一次' },
  }[check?.failure ?? checkFailure(check?.error)]
}

/** A proxy address as the decision requests take it: http(s)://host[:port], no credentials or path; undefined if not. */
export function proxyAddress(text) {
  let url
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(text).trim()) ? String(text).trim() : `http://${String(text).trim()}`) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, '') !== '' || !url.hostname) return undefined
  return url.origin
}

/** Windows' proxy setting ("host:port", or "http=…;https=…;socks=…"): the address for HTTPS. */
function windowsProxy(server) {
  const parts = Object.fromEntries(String(server).split(';').map(part => part.includes('=') ? part.split('=') : ['', part]).map(([k, v]) => [k.trim().toLowerCase(), v?.trim()]))
  return proxyAddress(parts.https ?? parts.http ?? parts[''] ?? '')
}

/**
 * The system's proxy for HTTPS: { url, source } or undefined. The environment (HTTPS_PROXY, HTTP_PROXY, ALL_PROXY)
 * first, then Windows' Internet settings or macOS' network proxy settings. A PAC script is not followed.
 */
export function systemProxy({ platform = process.platform, env = process.env, run = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 3000, windowsHide: true }) } = {}) {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const url = env[name] && proxyAddress(env[name])
    if (url) return { url, source: `env:${name.toUpperCase()}` }
  }
  try {
    if (platform === 'win32') {
      const text = run(env.SystemRoot ? join(env.SystemRoot, 'System32', 'reg.exe') : 'reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'])
      const value = name => text.match(new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+?)\\s*$`, 'mi'))?.[1]
      if (/^0x0*1$/i.test(value('ProxyEnable') ?? '')) {
        const url = windowsProxy(value('ProxyServer') ?? '')
        if (url) return { url, source: 'windows' }
      }
    } else if (platform === 'darwin') {
      const text = run('scutil', ['--proxy'])
      const value = name => text.match(new RegExp(`^\\s*${name}\\s*:\\s*(\\S+)`, 'm'))?.[1]
      for (const kind of ['HTTPS', 'HTTP']) {
        if (value(`${kind}Enable`) !== '1' || !value(`${kind}Proxy`)) continue
        const url = proxyAddress(`${value(`${kind}Proxy`)}:${value(`${kind}Port`) ?? 80}`)
        if (url) return { url, source: 'macos' }
      }
    }
  } catch {}
  return undefined
}
const readJson = file => { try { const value = JSON.parse(readFileSync(file, 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value : {} } catch { return {} } }

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode: 0o600 })
  // %LOCALAPPDATA% is the user's own on Windows; elsewhere the mode keeps it to this user.
  if (process.platform !== 'win32') chmodSync(temporary, 0o600)
  renameSync(temporary, file)
}

/** The key and where it came from (source env | env-file | file | dsh, detail: the variable or the file); undefined without one. */
export function findJevKey({ home, env = process.env, dshFile }) {
  for (const name of JEV_KEY_VARIABLES) {
    const key = cleanKey(env[name])
    if (key) return { key, source: 'env', detail: name }
  }
  if (env[JEV_KEY_FILE_VARIABLE]) {
    const key = readKeyFile(env[JEV_KEY_FILE_VARIABLE])
    if (key) return { key, source: 'env-file', detail: env[JEV_KEY_FILE_VARIABLE] }
  }
  const file = jevFiles(home).key, own = readKeyFile(file)
  if (own) return { key: own, source: 'file', detail: file }
  if (dshFile && existsSync(dshFile)) {
    try {
      const key = cleanKey(new JevSettingsStore(dshFile).provider('jev').apiKey)
      if (key) return { key, source: 'dsh', detail: dshFile }
    } catch {}
  }
  return undefined
}

/**
 * The Jev of this computer's person, for one process: { status, check, setEnabled, resetChoice, saveKey, clearKey,
 * store }. `test` checks a key with the decision service (testJevConnection); `findProxy` gives the system's proxy.
 */
export function createJevControl({ home, env = process.env, dshFile, test = testJevConnection, now = Date.now, ttlMs = CHECK_TTL_MS, findProxy = () => systemProxy({ env }) }) {
  const files = jevFiles(home)
  let checking = null, systemCache = null

  function settingsFor(found) {
    let base = { ...decisionDefaults.jev, proxy: { ...proxyDefaults } }
    if (dshFile && existsSync(dshFile)) {
      try {
        const dsh = new JevSettingsStore(dshFile).provider('jev')
        base = { ...base, endpoint: dsh.endpoint, model: dsh.model, minConfidence: dsh.minConfidence }
      } catch {}
    }
    const own = readJson(files.settings)
    if (typeof own.endpoint === 'string' && own.endpoint) base.endpoint = own.endpoint
    if (typeof own.model === 'string' && own.model) base.model = own.model
    if (typeof own.minConfidence === 'number' && own.minConfidence >= 0 && own.minConfidence <= 1) base.minConfidence = own.minConfidence
    const proxy = proxyChoice()
    base.proxy = proxy.url ? { enabled: true, url: proxy.url } : { enabled: false, url: proxyDefaults.url }
    return { ...base, provider: 'jev', apiKey: found?.key ?? '' }
  }

  /** How the requests reach the service: { mode, url?, source? } (url undefined: direct). */
  function proxyChoice() {
    const own = readJson(files.settings).proxy
    const mode = ['system', 'none', 'custom'].includes(own?.mode) ? own.mode
      // Settings written before the modes: { enabled, url }.
      : own && typeof own.enabled === 'boolean' ? (own.enabled ? 'custom' : 'none') : 'system'
    if (mode === 'none') return { mode }
    if (mode === 'custom') { const url = proxyAddress(own.url ?? ''); return url ? { mode, url, source: 'custom' } : { mode } }
    // The system's settings are read at most every 30 seconds (each decision reads the settings).
    if (!systemCache || now() - systemCache.at > 30_000) systemCache = { at: now(), found: findProxy() }
    return systemCache.found ? { mode, ...systemCache.found } : { mode }
  }

  /** The last check of this key at this endpoint, when it is recent enough. */
  function lastCheck(found, settings) {
    const saved = readJson(files.check)
    const proxy = settings.proxy.enabled ? settings.proxy.url : ''
    if (!found || saved.key !== keyDigest(found.key) || saved.endpoint !== settings.endpoint || (saved.proxy ?? '') !== proxy) return undefined
    return saved
  }

  function status() {
    const found = findJevKey({ home, env, dshFile })
    const settings = settingsFor(found)
    const own = readJson(files.settings)
    const choice = typeof own.enabled === 'boolean' ? own.enabled : null
    const checked = lastCheck(found, settings)
    const available = checked?.ok === true
    const enabled = Boolean(found) && (choice === true || (choice === null && available))
    const reason = !found ? 'no-key' : choice === false ? 'off' : checked && !checked.ok ? 'check-failed' : !checked && choice === null ? 'not-checked' : null
    return {
      enabled, choice, available, reason,
      key: found ? { source: found.source, detail: found.detail } : null,
      check: checked ? { ok: checked.ok, at: checked.at, ...(checked.error ? { error: checked.error, failure: checkFailure(checked.error) } : {}), ...(checked.latencyMs ? { latencyMs: checked.latencyMs } : {}) } : null,
      endpoint: settings.endpoint, model: settings.model,
      proxy: (({ mode, url, source }) => ({ mode, url: url ?? null, source: source ?? null }))(proxyChoice()),
      files: { key: files.key, settings: files.settings },
    }
  }

  /** Check the key with the decision service (once per 10 minutes unless forced); the new status. */
  async function check({ force = false } = {}) {
    const found = findJevKey({ home, env, dshFile })
    if (!found) return status()
    const settings = settingsFor(found)
    const previous = lastCheck(found, settings)
    if (!force && previous && now() - Date.parse(previous.at) < ttlMs) return status()
    checking ??= (async () => {
      let result
      try {
        const answer = await test(settings, { timeoutMs: 10_000 })
        result = { ok: true, ...(answer?.latencyMs ? { latencyMs: answer.latencyMs } : {}) }
      } catch (error) {
        result = { ok: false, error: String(error?.message ?? error).slice(0, 200) }
      }
      try { writePrivate(files.check, JSON.stringify({ key: keyDigest(found.key), endpoint: settings.endpoint, proxy: settings.proxy.enabled ? settings.proxy.url : '', at: new Date(now()).toISOString(), ...result }, null, 2) + '\n') } catch {}
    })().finally(() => { checking = null })
    await checking
    return status()
  }

  function writeSettings(change) {
    const own = readJson(files.settings)
    change(own)
    writePrivate(files.settings, JSON.stringify(own, null, 2) + '\n')
  }

  return {
    status, check,
    /** The person's choice: on or off from now on. */
    setEnabled: enabled => { writeSettings(own => { own.enabled = Boolean(enabled) }); return status() },
    /** The proxy: 'system' (the default), 'none', or 'custom' with its address. */
    setProxy: (mode, url) => {
      if (!['system', 'none', 'custom'].includes(mode)) throw new Error('代理方式是 system（跟随系统）、none（不使用）或 custom（自定义地址）')
      const address = mode === 'custom' ? proxyAddress(url ?? '') : undefined
      if (mode === 'custom' && !address) throw new Error('代理地址写成 http://主机:端口，例如 http://127.0.0.1:7890')
      writeSettings(own => { own.proxy = address ? { mode, url: address } : { mode } })
      return status()
    },
    /** Back to the default: on with a key that works. */
    resetChoice: () => { writeSettings(own => { delete own.enabled }); return status() },
    saveKey: key => {
      const clean = cleanKey(key)
      if (!clean) throw new Error('Jev API key 不能为空，也不能带空格或换行')
      writePrivate(files.key, clean + '\n')
      rmSync(files.check, { force: true })
      return status()
    },
    clearKey: () => { rmSync(files.key, { force: true }); rmSync(files.check, { force: true }); return status() },
    /** A settings store for the decision code (read/get/provider), with this computer's choice and key. */
    store: () => {
      const read = () => {
        const found = findJevKey({ home, env, dshFile })
        return { ...settingsFor(found), enabled: status().enabled }
      }
      return {
        read,
        provider: name => name === 'jev' ? read() : { ...decisionDefaults[name], provider: name, proxy: { ...proxyDefaults } },
        get: () => {
          const value = read()
          return { enabled: value.enabled, provider: 'jev', model: value.model, minConfidence: value.minConfidence,
            revision: createHash('sha256').update(JSON.stringify([value.enabled, value.endpoint, value.model, value.minConfidence, value.proxy, value.apiKey ? keyDigest(value.apiKey) : ''])).digest('hex') }
        },
      }
    },
  }
}

/** How the person adds a key, for the page and the CLI. */
export function jevKeyHelp({ platform = process.platform, keyFile } = {}) {
  return {
    env: platform === 'win32'
      ? 'setx JEV_API_KEY "<你的 Jev API key>"   （设置后重启 Agent 和灵栖才能读到）'
      : 'echo \'export JEV_API_KEY="<你的 Jev API key>"\' >> ~/.zshrc   （或 ~/.bashrc；重开终端并重启 Agent 后生效）',
    file: `linxiq jev key   （在提示处粘贴 key，保存到 ${keyFile ?? '<灵栖目录>/jev.key'}，只有本人可读）`,
    fileVariable: `${JEV_KEY_FILE_VARIABLE}=<密钥文件的路径>   （key 放在自己的文件里时，让灵栖从这个文件读）`,
  }
}
