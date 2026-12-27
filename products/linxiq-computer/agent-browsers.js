/**
 * Agent browsers (2026-12-07): browser profiles linxiq keeps on this computer for Agents, apart from the person's own.
 * Each is a data folder of its own (--user-data-dir) with the linxiq extension, named for what it is used for ("小红书",
 * "小红书号2"): its sign-ins are its own, several can run at once, and each Agent works in a window of its own there
 * (the extension's link.json says agent: true). The person's browsers stay as they are.
 *
 *   agent-browsers.json (home)       { version: 1, profiles: [{ id: "agent-<6 hex>", name, brand, createdAt }] }
 *   <person's LocalAppData>/linxiq/agent-browsers/<id>   the browser's data folder (the browser runs as the person)
 *   extensionFolder(home, <brand>-agent-<6 hex>)         the extension's files, as for the person's profiles
 *
 * Edge loads the extension from its folder at each start (--load-extension), and keeps it running only in developer
 * mode (else it turns it off at the next start); developer mode is the browser's own protected setting, switched on once
 * for a new Edge Agent browser through its extensions page (enableDeveloperMode). Branded Chrome ignores --load-extension
 * since 137: a Chrome Agent browser gets the extension once through the extensions page (installExtension), and keeps it.
 * No Agent browser syncs (--disable-sync) or signs in by itself (Edge's implicit sign-in to the computer's Microsoft
 * account is switched off): Edge signed a new profile in to the person's account and brought their saved passwords and
 * history into it (MacBook, Edge 158, 2026-12-07).
 * Agents can create Agent browsers and start them; only the person removes one (it takes its sign-ins with it).
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import { desktopSession } from '../../core/sdk/desktop/spawn.js'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { browserInstalled, extensionFolder, extensionIn, extensionSource, launchBrowser, linkPort, prepareExtension } from './browser-install.js'
import { agentBrowserName, brandName, browserId } from './browsers.js'
import { browserNetworkArgs, checkBrowserNetwork } from './browser-network.js'
import { checkFingerprintConfig, defaultFingerprintConfig, fingerprintLaunchArgs } from './fingerprint-kernel.js'
import { localeForCountry } from './proxy-pool.js'
import { whereTo } from './where-to.js'

/**
 * Linxiq 1.0 converges strictly to 2 browser modes (§13.1, M3.6):
 *   1. User Browser (via browser extension in browsers.js)
 *   2. Agent Fingerprint Browser (isolated C++ fingerprint kernel + configurable proxy/geo)
 * The legacy "standalone non-fingerprint Edge/Chrome Profile" 3rd mode is removed.
 */
export const AGENT_BRANDS = ['fingerprint']
const DAILY_BRANDS = ['fingerprint']
/** Brands that load the extension from the command line. */
const LOADS_EXTENSION = new Set(['fingerprint'])
/** Brands that need developer mode flipped on once via extensions page before keeping --load-extension across restarts. */
const NEEDS_DEV_MODE = new Set(['fingerprint'])
const MAX = 32

export const agentBrowsersFile = home => join(home, 'agent-browsers.json')
/** The same folder (Windows paths in any case, with either slash). */
const samePath = (a, b) => typeof a === 'string' && (process.platform === 'win32' ? a.replaceAll('/', '\\').toLowerCase() === b.replaceAll('/', '\\').toLowerCase() : a === b)

/** The data folder of an Agent browser: the person's (the browser runs as them and writes there). */
export function agentDataFolder(home, id) {
  const local = desktopSession()?.localAppData
  return join(local ? join(local, 'linxiq') : home, 'agent-browsers', id)
}

/** What a name must be: 1–24 characters, no slash (a browser is named <computer>/<browser>) or control character. */
export function agentName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (!name || [...name].length > 24 || /[/\\\u0000-\u001f\u007f]/.test(name)) throw Object.assign(new Error('Name the Agent browser with 1–24 characters, without / or \\ (such as 小红书 or 工作)'), { code: 'INVALID_ARGUMENT' })
  return name
}

const VALID_WINDOW_STATES = new Set(['normal', 'maximized', 'minimized', 'fullscreen'])
const VALID_ACTIVITY_MODES = new Set(['reload', 'interact', 'both', 'cdp_focus', 'focus_rotate'])

export function normalizeGeo(geo) {
  if (!geo || typeof geo !== 'object') return null
  const out = {}
  if (typeof geo.country === 'string' && /^[A-Z]{2}$/i.test(geo.country.trim())) out.country = geo.country.trim().toUpperCase()
  if (typeof geo.timezone === 'string' && /^[A-Za-z0-9_/+.-]{2,64}$/.test(geo.timezone.trim())) out.timezone = geo.timezone.trim()
  if (typeof geo.lang === 'string' && /^[A-Za-z0-9_-]{2,24}$/.test(geo.lang.trim())) out.lang = geo.lang.trim()
  if (typeof geo.acceptLanguage === 'string' && geo.acceptLanguage.trim()) out.acceptLanguage = geo.acceptLanguage.trim().slice(0, 120)
  return Object.keys(out).length ? out : null
}

function normalizeKeepaliveConfig(input, existing = null) {
  if (!input || typeof input !== 'object') return undefined
  const mode = VALID_ACTIVITY_MODES.has(input.activityMode)
    ? input.activityMode
    : (VALID_ACTIVITY_MODES.has(existing?.activityMode) ? existing.activityMode : undefined)
  const selector = typeof input.activitySelector === 'string' && input.activitySelector.trim()
    ? input.activitySelector.trim().slice(0, 200)
    : (typeof existing?.activitySelector === 'string' && existing.activitySelector.trim() ? existing.activitySelector.trim().slice(0, 200) : undefined)
  return {
    enabled: input.enabled === true,
    ...(typeof input.url === 'string' && /^https?:\/\//i.test(input.url) ? { url: input.url.slice(0, 500) } : (existing?.url ? { url: existing.url } : {})),
    minIntervalSec: Math.max(60, Math.min(Number(input.minIntervalSec) || existing?.minIntervalSec || 600, 86400)),
    maxIntervalSec: Math.max(120, Math.min(Number(input.maxIntervalSec) || existing?.maxIntervalSec || 1200, 86400)),
    ...(mode && mode !== 'reload' ? { activityMode: mode } : {}),
    ...(selector ? { activitySelector: selector } : {}),
    ...(mode === 'focus_rotate' ? {
      yieldToUserInput: input.yieldToUserInput !== false,
      ...(Number.isFinite(Number(input.focusDurationMs)) ? { focusDurationMs: Math.max(1000, Math.min(3000, Math.round(Number(input.focusDurationMs)))) } : {}),
    } : {}),
  }
}

/** Validate and normalize persisted window bounds (`{ left, top, width, height, state? }`). */
export function normalizeWindowBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null
  const left = Math.round(Number(bounds.left))
  const top = Math.round(Number(bounds.top))
  const width = Math.round(Number(bounds.width))
  const height = Math.round(Number(bounds.height))
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) return null
  if (width < 200 || width > 16_384 || height < 150 || height > 16_384) return null
  if (left < -16_384 || left > 16_384 || top < -16_384 || top > 16_384) return null
  const state = VALID_WINDOW_STATES.has(bounds.state) ? bounds.state : 'normal'
  return { left, top, width, height, state }
}

/**
 * How an Agent browser starts: its data folder, the extension (where the brand loads it so), no first-run pages; a
 * blank window when the person opens it or when it is a visible fingerprint browser (Chromium fingerprint kernel exits
 * under `--no-startup-window`), none when an Agent starts daily Edge/Chrome (each Agent's tabs open a window of their own).
 */
export function agentLaunchArgs({ brand, data, extension, window = false, extra = [], network, fingerprint, geo, display = 'visible', windowBounds } = {}) {
  const isFp = brand === 'fingerprint'
  const headless = isFp && display === 'headless' && !window
  const bounds = headless ? null : normalizeWindowBounds(windowBounds)
  const fpArgs = isFp ? fingerprintLaunchArgs({ fingerprint, geo, display: headless ? 'headless' : 'visible', windowBounds: bounds ?? undefined }) : []
  const boundsArgs = !isFp && bounds ? [`--window-position=${bounds.left},${bounds.top}`, `--window-size=${bounds.width},${bounds.height}`] : []
  const startsWithWindow = window || headless || (isFp && display !== 'headless')
  const startup = startsWithWindow ? ['about:blank'] : ['--no-startup-window']
  return [`--user-data-dir=${data}`, ...(LOADS_EXTENSION.has(brand) ? [`--load-extension=${extension}`] : []),
    '--no-first-run', '--no-default-browser-check', '--disable-sync', SILENT_DEBUGGER,
    ...(brand === 'edge' ? [EDGE_NO_IMPLICIT_SIGNIN] : []),
    ...fpArgs, ...boundsArgs, ...browserNetworkArgs(network), ...extra, ...startup]
}
/**
 * No "linxiq started debugging this browser" bar in an Agent browser: the extension's input goes through the debugger,
 * and each time the bar came the pages got shorter, which they see (resize events, 613 → 557 px in 9 steps; with the
 * switch none: ext-test silent.mjs, Chromium 1228, 2026-12-13). The person's own browsers keep the bar.
 */
const SILENT_DEBUGGER = '--silent-debugger-extension-api'
/**
 * Edge signs a new profile in to the Microsoft account of the computer by itself (implicit sign-in: Windows
 * msImplicitSignin, macOS msEdgeMacImplicitSignin; TOWER-PC and MacBook, Edge 158, 2026-12-07): not in an Agent browser.
 */
const EDGE_NO_IMPLICIT_SIGNIN = '--disable-features=msImplicitSignin,msEdgeMacImplicitSignin'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A profile's developer mode, as the browser keeps it (in Secure Preferences, which only the browser writes). */
export function developerModeOn(profileDir) {
  for (const name of ['Secure Preferences', 'Preferences']) {
    try { if (JSON.parse(readFileSync(join(profileDir, name), 'utf8'))?.extensions?.ui?.developer_mode === true) return true } catch { /* none yet */ }
  }
  return false
}

/** True when Chromium/Edge recorded a disable reason (e.g. 16777216 DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION) for our unpacked extension. */
export function extensionDisabledIn(profileDir, extPath) {
  if (!extPath) return false
  for (const name of ['Secure Preferences', 'Preferences']) {
    try {
      const settings = JSON.parse(readFileSync(join(profileDir, name), 'utf8'))?.extensions?.settings
      if (!settings || typeof settings !== 'object') continue
      for (const entry of Object.values(settings)) {
        if (!entry || typeof entry !== 'object' || !samePath(entry.path, extPath)) continue
        if (Array.isArray(entry.disable_reasons) && entry.disable_reasons.length > 0) return true
      }
    } catch { /* none yet */ }
  }
  return false
}

/**
 * Switch developer mode on in a new or recovered Edge/Chromium Agent browser, once (only the browser itself can):
 * `start(extra)` starts it with a debugging port on loopback (DevToolsActivePort), its extensions page switches
 * developer mode on (chrome.developerPrivate), re-enables the linxiq extension if Chromium disabled it, and closes again.
 */
export async function enableDeveloperMode({ data, brand = 'edge', extension, start, timeoutMs = 30_000 }) {
  const portFile = join(data, 'DevToolsActivePort')
  rmSync(portFile, { force: true })
  start(DEVTOOLS_ARGS)
  const deadline = Date.now() + timeoutMs
  let port
  while (!port && Date.now() < deadline) {
    await sleep(300)
    try { port = Number.parseInt(readFileSync(portFile, 'utf8').split('\n')[0], 10) || undefined } catch { /* not yet */ }
  }
  if (!port) throw Object.assign(new Error('The new Agent browser did not start for its setup'), { code: 'BROWSER_SETUP_FAILED' })
  let target
  for (let i = 0; i < 20 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl } catch { await sleep(250) } }
  if (!target) throw Object.assign(new Error('The new Agent browser did not answer its setup'), { code: 'BROWSER_SETUP_FAILED' })
  const ws = new WebSocket(target, { perMessageDeflate: false })
  await once(ws, 'open')
  let next = 0
  const waiting = new Map()
  ws.on('message', data => { const message = JSON.parse(String(data)); const done = waiting.get(message.id); if (done) { waiting.delete(message.id); done(message) } })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out`)) }, 10_000)
    waiting.set(id, message => { clearTimeout(timer); message.error ? reject(new Error(message.error.message)) : resolve(message.result) })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  try {
    const extensionsUrl = brand === 'edge' ? 'edge://extensions' : 'chrome://extensions'
    const { targetId } = await send('Target.createTarget', { url: extensionsUrl })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const evaluate = async expression => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value
    let ready = false
    for (let i = 0; i < 40 && !ready; i++) { ready = await evaluate(`typeof chrome?.developerPrivate?.updateProfileConfiguration === 'function'`).catch(() => false); if (!ready) await sleep(250) }
    if (!ready) throw new Error('its extensions page did not load')
    const on = await evaluate(`chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => chrome.developerPrivate.getProfileConfiguration()).then(config => config.inDeveloperMode)`)
    if (on !== true) throw new Error('developer mode did not turn on')
    // If Chromium previously disabled the unpacked linxiq extension (e.g. DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION), re-enable it now.
    const extHint = JSON.stringify(String(extension ?? '').toLowerCase())
    await evaluate(`(async () => {
      if (typeof chrome?.developerPrivate?.getExtensionsInfo !== 'function') return;
      const hint = ${extHint};
      const list = await chrome.developerPrivate.getExtensionsInfo();
      for (const ext of list || []) {
        const pathMatch = hint && typeof ext.path === 'string' && ext.path.replaceAll('/', '\\\\').toLowerCase() === hint.replaceAll('/', '\\\\');
        const nameMatch = ext.location === 'UNPACKED' && /linxiq|灵栖/i.test(String(ext.name || ''));
        if ((pathMatch || nameMatch) && ext.state !== 'ENABLED') {
          if (typeof chrome.developerPrivate.enable === 'function') await chrome.developerPrivate.enable(ext.id, true).catch(() => {});
          else if (typeof chrome.developerPrivate.updateExtensionConfiguration === 'function') await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ext.id }).catch(() => {});
        }
      }
    })()`).catch(() => {})
    await send('Browser.close').catch(() => {})
  } catch (error) {
    throw Object.assign(new Error(`The new Agent browser could not be set up: ${error.message}`), { code: 'BROWSER_SETUP_FAILED' })
  } finally { ws.terminate() }
  // Closed: its port answers no more (the next start must not reach the closing browser).
  for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); await sleep(250) } catch { break } }
  await sleep(500)
}

/** An Agent browser started for Playwright: a debugging port of its choosing (DevToolsActivePort), on loopback. */
const DEVTOOLS_ARGS = ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1']
const run = (file, args) => new Promise((resolve, reject) => execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout) => error && !stdout ? reject(error) : resolve(String(stdout ?? ''))))
function windowsProfileProcesses(data) {
  const quoted = data.replace(/'/g, "''")
  return "$pattern = '(?:^|\\s)\"?--user-data-dir=\"?' + [regex]::Escape('" + quoted + "') + '\"?(?:\\s|$)'; " +
    "Get-CimInstance Win32_Process -Filter \"Name = 'msedge.exe' OR Name = 'chrome.exe'\" | " +
    'Where-Object { $_.CommandLine -match $pattern }'
}

async function posixProfilePids(data, exec) {
  const flag = " --user-data-dir=" + data
  const list = await exec('ps', ['-axww', '-o', 'pid=,command=']).catch(() => '')
  return list.split('\n').map(line => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter(match => match && (match[2].includes(flag + ' ') || match[2].endsWith(flag))).map(match => Number(match[1]))
}

async function profilePids(data) {
  if (process.platform !== 'win32') return posixProfilePids(data, run)
  const list = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    windowsProfileProcesses(data) + ' | Select-Object -ExpandProperty ProcessId']).catch(() => '')
  return list.split(/\s+/).filter(value => /^\d+$/.test(value)).map(Number)
}

async function windowsProfilePidList(data, exec) {
  const out = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    windowsProfileProcesses(data) + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }']).catch(() => '')
  const rows = []
  for (const line of String(out).split(/\r?\n/)) {
    const idx = line.indexOf('\t')
    const pidText = (idx >= 0 ? line.slice(0, idx) : line).trim()
    if (!/^\d+$/.test(pidText)) continue
    rows.push({ pid: Number(pidText), commandLine: idx >= 0 ? line.slice(idx + 1) : '' })
  }
  return rows
}

/**
 * Gracefully end the processes of a browser whose data folder is `data` (its `--user-data-dir`), and only those.
 * On Windows:
 *   1. Ask open windows to close normally (`CloseMainWindow`) and wait for profile save + exit.
 *   2. For background processes kept alive by extensions, send graceful `taskkill /PID` (no `/F`) to the main browser process.
 *   3. Force-kill (`Stop-Process -Force`) ONLY if processes still remain after timeout.
 */
export async function killDataFolder(data, {
  platform = process.platform,
  exec = run,
  kill = process.kill.bind(process),
  gracefulMs = 5000,
  bgGraceMs = 3000,
  pollMs = 250,
} = {}) {
  if (platform === 'win32') {
    let procs = await windowsProfilePidList(data, exec)
    if (!procs.length) return { graceful: true, forced: false }

    // Phase 1: close visible windows cleanly so Chromium flushes Preferences (`exit_type: "Normal"`).
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      windowsProfileProcesses(data)
      + ' | ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { $null = $p.CloseMainWindow() } }',
    ]).catch(() => '')

    const waitUntilGone = async timeout => {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        await sleep(pollMs)
        procs = await windowsProfilePidList(data, exec)
        if (!procs.length) return true
      }
      procs = await windowsProfilePidList(data, exec)
      return !procs.length
    }

    if (await waitUntilGone(gracefulMs)) return { graceful: true, forced: false }

    // Phase 2: gracefully ask lingering background root browser process (MV3 extension keepalive) to exit.
    const roots = procs.filter(p => !/\s--type=/.test(p.commandLine))
    const targets = roots.length ? roots : procs
    for (const { pid } of targets) {
      await exec('taskkill.exe', ['/PID', String(pid)]).catch(() => '')
    }
    if (await waitUntilGone(bgGraceMs)) return { graceful: true, forced: false }

    // Phase 3: force-kill ONLY after graceful timeout elapsed.
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      windowsProfileProcesses(data) + ' | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }']).catch(() => '')
    return { graceful: false, forced: true }
  }
  const pids = await posixProfilePids(data, exec)
  for (const pid of pids) { try { kill(pid, 'SIGTERM') } catch { /* gone already */ } }
  if (!pids.length) return { graceful: true, forced: false }
  await sleep(Math.min(3000, gracefulMs))
  const remaining = await posixProfilePids(data, exec)
  let forced = false
  for (const pid of pids) {
    if (remaining.includes(pid)) { forced = true; try { kill(pid, 'SIGKILL') } catch { /* ended */ } }
  }
  return { graceful: !forced, forced }
}

export class AgentBrowsers {
  /**
   * @param {{ home: string, token: () => string, port?: () => number | undefined, connected: (id: string) => boolean,
   *   waitFor: (id: string, ms: number) => Promise<boolean>, install?: (options: object) => Promise<object>,
   *   launch?: (brand: string, args: string[]) => void, installed?: (brand: string) => boolean, source?: () => string,
   *   now?: () => number, log?: (line: string) => void }} options
   *   install: the extensions page flow (installExtension with this computer's desktop driver), for Chrome.
   */
  constructor({ home, token, port = () => undefined, connected, waitFor, install, launch = (brand, args) => launchBrowser(brand, args, home), installed = brand => browserInstalled(brand, home),
    source = extensionSource, setup = enableDeveloperMode, now = Date.now, log = () => {}, kill = killDataFolder, pids = profilePids, gracefulClose = null,
    privateProfile = () => false, probeProxy = async () => { throw new Error('无法检测代理') },
    createRelay = async () => { throw new Error('无法启动本机 SOCKS5 转接') }, proxyGateway = null }) {
    Object.assign(this, { home, token, port, connected, waitFor, install, launch, installed, source, setup, now, log, kill, pids, gracefulClose, privateProfile, probeProxy, createRelay, proxyGateway })
    this.file = agentBrowsersFile(home)
    this.opening = new Map()
    this.debugOpening = new Map()
    this.reviving = new Map()
    this.restoring = new Map()
    this.networkChanges = new Set()
    this.exits = new Map()
    this.relays = new Map()
    this.lastUsed = new Map()
  }

  /** Persist last known window bounds (`{ left, top, width, height, state }`) for an Agent browser. */
  saveWindowBounds(which, bounds) {
    const clean = normalizeWindowBounds(bounds)
    if (!clean) return null
    const profile = this.find(which)
    if (!profile) return null
    const cur = profile.windowBounds
    if (cur && cur.left === clean.left && cur.top === clean.top && cur.width === clean.width && cur.height === clean.height && cur.state === clean.state) {
      return cur
    }
    this.write(this.read().map(item => item.id === profile.id ? { ...item, windowBounds: clean } : item))
    return clean
  }

  /** Ask extension to capture window bounds & close windows cleanly before OS-level graceful stop. */
  async closeGracefully(profile) {
    if (this.connected(profile.browser) && typeof this.gracefulClose === 'function') {
      const res = await this.gracefulClose(profile.browser).catch(() => null)
      if (res?.bounds) this.saveWindowBounds(profile.id, res.bounds)
      for (let i = 0; i < 20 && this.connected(profile.browser); i++) await sleep(100)
    }
    await this.kill(agentDataFolder(this.home, profile.id))
  }

  read() {
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'))
      return Array.isArray(saved?.profiles) ? saved.profiles.filter(item => /^agent-[0-9a-f]{6}$/.test(item?.id) && AGENT_BRANDS.includes(item?.brand) && typeof item.name === 'string') : []
    } catch { return [] }
  }

  write(profiles) { writeFileAtomic(this.file, JSON.stringify({ version: 1, profiles }, null, 2) + '\n', 0o600) }

  /** The Agent browsers here: { id, name, brand, createdAt, browser (its connector ID), title ("Agent·小红书"), running }. */
  list() {
    return this.read().map(profile => {
      const browser = browserId(profile.brand, profile.id)
      return { ...profile, browser, title: agentBrowserName(profile.name), running: this.connected(browser), exit: this.exits.get(profile.id) }
    })
  }

  /** One Agent browser by its ID, its connector ID, its name or its title ("Agent·小红书"); undefined when none. */
  find(which) {
    const wanted = String(which ?? '').trim().toLowerCase()
    return this.list().find(item => [item.id, item.browser, item.name.toLowerCase(), item.title.toLowerCase()].includes(wanted))
  }

  /** A new Agent browser (not started): Edge/Chrome by default for daily use; or brand 'fingerprint' for isolated fingerprint kernel. */
  create({ name, brand, network, display, fingerprint, geo, keepalive, idleCloseMinutes } = {}) {
    const clean = agentName(name)
    const profiles = this.read()
    if (profiles.length >= MAX) throw Object.assign(new Error(`This computer already has ${MAX} Agent browsers; the person can remove some there: ${whereTo('浏览器管理', 'browsers agent remove <名称>')}`), { code: 'LIMIT_REACHED' })
    if (profiles.some(item => item.name.toLowerCase() === clean.toLowerCase())) throw Object.assign(new Error(`This computer already has an Agent browser named ${clean}`), { code: 'ALREADY_EXISTS' })
    if (brand !== undefined && !AGENT_BRANDS.includes(brand)) throw Object.assign(new Error(`An Agent browser is ${AGENT_BRANDS.map(brandName).join(' or ')}`), { code: 'INVALID_ARGUMENT' })
    const chosen = brand ?? DAILY_BRANDS.find(item => this.installed(item))
    if (!chosen || !this.installed(chosen)) throw Object.assign(new Error(brand ? `这台电脑未安装 ${brandName(brand)}。请在浏览器管理中检查。` : '未找到 Edge 或 Chrome，请先安装其中一个浏览器。'), { code: 'BROWSER_NOT_INSTALLED' })
    const checkedNetwork = network !== undefined ? checkBrowserNetwork(network) : undefined
    const chosenDisplay = display === 'headless' ? 'headless' : undefined
    const chosenFp = chosen === 'fingerprint' ? checkFingerprintConfig(fingerprint ?? defaultFingerprintConfig()) : undefined
    const checkedGeo = normalizeGeo(geo)
    const checkedIdle = Number.isFinite(idleCloseMinutes) && idleCloseMinutes > 0 ? Math.min(Math.round(idleCloseMinutes), 1440) : undefined
    const checkedKeepalive = normalizeKeepaliveConfig(keepalive)
    let id
    do id = `agent-${randomBytes(3).toString('hex')}`; while (profiles.some(item => item.id === id))
    const profile = {
      id, name: clean, brand: chosen, createdAt: new Date(this.now()).toISOString(),
      ...(checkedNetwork ? { network: checkedNetwork } : {}),
      ...(chosenDisplay ? { display: chosenDisplay } : {}),
      ...(chosenFp ? { fingerprint: chosenFp } : {}),
      ...(checkedGeo ? { geo: checkedGeo } : {}),
      ...(checkedIdle ? { idleCloseMinutes: checkedIdle } : {}),
      ...(checkedKeepalive ? { keepalive: checkedKeepalive } : {}),
    }
    try {
      this.write([...profiles, profile])
    } catch (error) {
      // The profile is not usable until its complete descriptor is persisted.
      // Restore the exact prior ledger if an atomic write implementation fails.
      try { if (this.read().some(item => item.id === id)) this.write(profiles) } catch { /* preserve original error */ }
      throw error
    }
    this.log(`browsers: Agent browser ${clean} (${chosen}, ${id}) created`)
    return this.list().find(item => item.id === id)
  }

  /** Bind before returning success. Never remove existing profiles or user data. */
  async createBound(options) {
    const { network } = options
    if (network?.mode !== 'pool' || !network.pinNode) return this.create(options)
    if (network.nodeId && this.read().some(p => p.network?.nodeId === network.nodeId)) {
      throw Object.assign(Error('代理节点已绑定其他浏览器'), { code: 'PROXY_NODE_IN_USE' })
    }
    const profile = this.create(options)
    try {
      await this.prepareNetwork(profile)
      return this.find(profile.id)
    } catch (error) {
      this.exits.delete(profile.id)
      await this.proxyGateway?.release('browser:' + profile.id).catch(() => {})
      this.write(this.read().filter(p => p.id !== profile.id))
      throw error
    }
  }

  /** The extension's folder for this Agent browser, with the files of this linxiq and its link.json. */
  prepare(profile) {
    const browser = browserId(profile.brand, profile.id), folder = extensionFolder(this.home, browser)
    const version = file => { try { return JSON.parse(readFileSync(join(file, 'manifest.json'), 'utf8')).version } catch { return undefined } }
    if (!existsSync(join(folder, 'link.json')) || version(folder) !== version(this.source())) {
      prepareExtension({ home: this.home, token: this.token(), brand: profile.brand, profile: profile.id, profileName: profile.name, folder, port: this.port(), link: { agent: true }, source: this.source() })
    } else linkPort(folder, this.port())
    return folder
  }

  /**
   * Start an Agent browser and wait for its extension: `window` opens a blank window (the person opening it); an Agent
   * gets none, its own window comes with its first page. Running already: nothing to do. One start at a time each.
   */
  open(which, { window = false } = {}) {
    const profile = this.find(which)
    if (!profile) return Promise.reject(Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' }))
    if (this.networkChanges.has(profile.id)) return Promise.reject(new Error('正在更新这个浏览器的网络设置'))
    const debugging = this.debugOpening.get(profile.id)
    if (debugging) return debugging.then(() => this.open(which, { window }))
    if (profile.running) {
      // The person asks to see it: a new window in the running browser (it takes the arguments of a second start).
      if (window) this.launch(profile.brand, agentLaunchArgs({ brand: profile.brand, data: agentDataFolder(this.home, profile.id), extension: extensionFolder(this.home, profile.browser), window, windowBounds: profile.windowBounds }))
      return Promise.resolve({ opened: false, connected: true, browser: profile.browser })
    }
    let pending = this.opening.get(profile.id)
    if (!pending) {
      pending = this.start(profile, window).finally(() => this.opening.delete(profile.id))
      this.opening.set(profile.id, pending)
    }
    return pending
  }

  /**
   * Start it again where it runs without a window and can open none any more: Edge goes on in the background once its last
   * window is closed, and refuses every new one. Nothing is open in it then; its sign-ins are kept in its folder. With a
   * blank window this time, which keeps it going.
   */
  async revive(which) {
    const profile = this.find(which)
    let pending = profile && this.reviving.get(profile.id)
    if (!pending) {
      if (!profile?.running || this.networkChanges.has(profile.id) || this.debugOpening.has(profile.id)) return false
      pending = (async () => {
        await this.kill(agentDataFolder(this.home, profile.id))
        for (let i = 0; i < 40 && this.connected(profile.browser); i++) await sleep(100)
        if (this.connected(profile.browser)) return false
        this.releaseRelay(profile.id)
        this.log(`browsers: Agent browser ${profile.name} had no window and could open none: started again`)
        return (await this.start(this.find(profile.id), true)).connected !== false
      })().finally(() => this.reviving.delete(profile.id))
      this.reviving.set(profile.id, pending)
    }
    return pending
  }

  async start(profile, window) {
    const data = agentDataFolder(this.home, profile.id)
    const hadData = existsSync(data)
    const network = await this.prepareNetwork(profile)
    if (network.mode !== 'proxy' || !network.secret || !network.url.startsWith('socks5:')) {
      try { return await this.launchProfile(profile, window, network) } catch (error) {
        if (!hadData) rmSync(data, { recursive: true, force: true })
        throw error
      }
    }
    const relay = await this.createRelay(network)
    this.releaseRelay(profile.id)
    const entry = { relay, browser: profile.browser, opening: true }
    this.relays.set(profile.id, entry)
    try {
      const result = await this.launchProfile(profile, window, { mode: 'proxy', url: relay.url })
      if (result.connected === false) this.releaseRelay(profile.id)
      return result
    } catch (error) {
      this.releaseRelay(profile.id)
      if (!hadData) rmSync(data, { recursive: true, force: true })
      throw error
    } finally {
      entry.opening = false
      this.refreshRelays()
    }
  }

  async launchProfile(profile, window, network, extra = []) {
    const extension = this.prepare(profile), data = agentDataFolder(this.home, profile.id)
    const effectiveGeo = network?.geo ?? profile.geo
    const launchOpts = {
      brand: profile.brand, data, extension, window, network, extra,
      fingerprint: profile.fingerprint, geo: effectiveGeo, display: profile.display, windowBounds: profile.windowBounds,
    }
    const args = agentLaunchArgs(launchOpts)
    if (!LOADS_EXTENSION.has(profile.brand) && !samePath(extensionIn(join(data, 'Default')).path, extension)) {
      // Chrome, the first time: the extension through its extensions page (the person's desktop, about half a minute).
      if (!this.install) throw Object.assign(new Error('Chrome needs the extension installed once, on the desktop of this computer'), { code: 'BROWSER_SETUP_NEEDED' })
      this.log(`browsers: Agent browser ${profile.name}: installing the extension in Chrome`)
      await this.install({ brand: profile.brand, profile: profile.id, profileName: profile.name, link: { agent: true },
        launch: () => this.launch(profile.brand, agentLaunchArgs({ ...launchOpts, window: true })),
        ...(extra.length ? { launchPids: () => profilePids(data) } : {}) })
      this.lastUsed.set(profile.id, this.now())
      return { opened: true, connected: true, browser: profile.browser, installed: true }
    }
    const defaultDir = join(data, 'Default')
    if (NEEDS_DEV_MODE.has(profile.brand) && (!developerModeOn(defaultDir) || extensionDisabledIn(defaultDir, extension))) {
      // Edge & Chromium 148+ fingerprint kernel: developer mode on, once, so unpacked extension stays enabled across restarts.
      this.log(`browsers: Agent browser ${profile.name}: setting it up (developer mode)`)
      await this.setup({
        data,
        brand: profile.brand,
        extension,
        start: devExtra => this.launch(profile.brand, agentLaunchArgs({
          ...launchOpts,
          window: profile.brand !== 'fingerprint',
          display: profile.brand === 'fingerprint' ? 'headless' : launchOpts.display,
          extra: devExtra,
        })),
      })
    }
    const startsWithWindow = window || (profile.brand === 'fingerprint' && profile.display !== 'headless')
    this.launch(profile.brand, args)
    this.log(`browsers: Agent browser ${profile.name} started (${profile.brand}${profile.display === 'headless' && !window ? ', headless' : ''})`)
    let connected = await this.waitFor(profile.browser, startsWithWindow ? 30_000 : 12_000)
    if (!connected && !startsWithWindow && profile.display !== 'headless') {
      // Without a window some Edge profiles end again at once (Windows 11, Edge 158, 2026-12-17): with a blank one it stays.
      this.log(`browsers: Agent browser ${profile.name} did not stay without a window: started with one`)
      this.launch(profile.brand, agentLaunchArgs({ ...launchOpts, window: true }))
      connected = await this.waitFor(profile.browser, 30_000)
    }
    if (connected) this.lastUsed.set(profile.id, this.now())
    return { opened: true, connected, browser: profile.browser }
  }

  /**
   * The DevTools endpoint of an Agent browser, for Playwright on this computer (chromium.connectOverCDP(url)): it runs
   * with a debugging port on loopback. Not running, it starts with one; running without one, it starts again with one
   * when `restart` (its windows close and open again). → { url, browser, title, restarted? }
   */
  async devtools(which, { restart = false, beforeRestart, signal, autoSetup = false } = {}) {
    const profile = this.find(which)
    if (!profile) throw Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' })
    if (this.privateProfile(profile.id)) throw new Error('这个浏览器包含受保护的登录或代填状态，不能公开调试地址')
    if (this.debugOpening.has(profile.id) || this.networkChanges.has(profile.id)) throw new Error('浏览器正在开启调试或修改网络')
    const opening = this.openDebugProfile(profile, { restart, beforeRestart, signal, autoSetup })
      .finally(() => this.debugOpening.delete(profile.id))
    this.debugOpening.set(profile.id, opening)
    return opening
  }

  async openDebugProfile(profile, { restart, beforeRestart, signal, autoSetup }) {
    const data = agentDataFolder(this.home, profile.id), portFile = join(data, 'DevToolsActivePort')
    const endpoint = () => this.debugEndpoint(profile.id)
    await this.opening.get(profile.id)?.catch(() => {})
    signal?.throwIfAborted()
    const running = this.connected(profile.browser)
    if (running) {
      const url = await endpoint()
      if (url) return { url, browser: profile.browser, title: profile.title }
      if (!restart) throw Object.assign(new Error(`${profile.title} is running without a debugging port: call again with restart true (its windows close and open again)`), { code: 'BROWSER_RESTART_NEEDED' })
    }
    if (!LOADS_EXTENSION.has(profile.brand) && (!autoSetup || running) &&
      !samePath(extensionIn(join(data, 'Default')).path, this.prepare(profile))) {
      throw Object.assign(new Error(`${profile.title} is not set up yet: open it once with link_browser first`), { code: 'BROWSER_SETUP_NEEDED' })
    }
    const network = await this.prepareNetwork(profile)
    if (running) {
      await beforeRestart?.()
      signal?.throwIfAborted()
      if (this.privateProfile(profile.id)) throw new Error('这个浏览器包含受保护的登录或代填状态，不能开启调试')
      await this.closeGracefully(profile)
      for (let i = 0; i < 40 && this.connected(profile.browser); i++) await sleep(250)
      if (this.connected(profile.browser)) throw new Error('这个 Agent 浏览器尚未退出，无法开启本机调试')
      await sleep(500)
    }
    // Once a restart has closed the browser, finish reopening it even if the requesting call ends meanwhile.
    if (!running) signal?.throwIfAborted()
    if (this.privateProfile(profile.id)) throw new Error('这个浏览器包含受保护的登录或代填状态，不能开启调试')
    rmSync(portFile, { force: true })
    await this.launchProfile(profile, false, network, DEVTOOLS_ARGS)
    let url
    for (const until = this.now() + 30_000; !url && this.now() < until;) { url = await endpoint(); if (!url) await sleep(300) }
    if (!url) throw Object.assign(new Error(`${profile.title} did not start with a debugging port`), { code: 'BROWSER_START_FAILED' })
    this.log(`browsers: Agent browser ${profile.name} started for Playwright${running ? ' (again)' : ''}`)
    return { url, browser: profile.browser, title: profile.title, ...(running ? { restarted: true } : {}) }
  }

  async debugEndpoint(id) {
    const file = join(agentDataFolder(this.home, id), 'DevToolsActivePort')
    let port
    try { port = Number.parseInt(readFileSync(file, 'utf8').split('\n')[0], 10) } catch { return undefined }
    if (!(port > 0 && port <= 65535)) return undefined
    try {
      const result = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      return (await result.json()).webSocketDebuggerUrl
    } catch { return undefined }
  }

  async debugActive(id) { return this.debugOpening.has(id) || Boolean(await this.debugEndpoint(id)) }

  async prepareNetwork(profile) {
    const network = checkBrowserNetwork(profile.network)
    if (network.mode === 'pool') {
      if (!this.proxyGateway) throw Object.assign(new Error('本机代理池网关未启用，请先配置代理池'), { code: 'PROXY_GATEWAY_UNAVAILABLE' })
      const ownerId = `browser:${profile.id}`
      const existingLease = typeof this.proxyGateway.status === 'function'
        ? this.proxyGateway.status()?.leases?.find(l => l.ownerId === ownerId) ?? null
        : null
      // Exclude nodes already pinned by OTHER profiles so every pinned profile gets its own dedicated fixed IP
      const excludeNodeIds = !network.nodeId
        ? this.read().filter(p => p.id !== profile.id && p.network?.mode === 'pool' && p.network?.nodeId).map(p => p.network.nodeId)
        : []
      const lease = await this.proxyGateway.lease({
        ownerId,
        country: network.country,
        bucket: network.bucket,
        nodeId: network.nodeId,
        pinNode: Boolean(network.pinNode),
        excludeNodeIds,
        preferResidential: network.preferResidential,
        preferIpv4: network.preferIpv4,
      })
      const releaseIfNew = async () => {
        if (!existingLease || existingLease.leaseId !== lease.leaseId) {
          await this.proxyGateway.release(lease.leaseId).catch(() => {})
        }
      }
      if (network.nodeId && network.pinNode && network.nodeId !== lease.nodeId) {
        await releaseIfNew()
        throw Object.assign(Error('固定节点不匹配'), { code: 'PROXY_NODE_MISMATCH' })
      }
      if (network.expectedExitIp && (lease.exitIp !== network.expectedExitIp || lease.hasIpv6Drift !== false || !lease.timezone || !lease.country)) {
        await releaseIfNew()
        throw Object.assign(Error('固定出口发生变化或缺少验证信息'), { code: 'PROXY_EXIT_MISMATCH' })
      }
      if (lease.hasIpv6Drift === true) {
        await releaseIfNew()
        throw Object.assign(new Error('代理节点存在 IPv6 漂移，已阻止绑定'), { code: 'PROXY_IPV6_DRIFT' })
      }
      if (network.country && lease.country && lease.country.toUpperCase() !== network.country.toUpperCase()) {
        await releaseIfNew()
        throw Object.assign(new Error(`代理出口地区（${lease.country}）与设定地区（${network.country}）不一致，已阻止启动`), { code: 'PROXY_GEO_MISMATCH' })
      }
      const countryCode = (lease.country || network.country || '').toUpperCase()
      const loc = countryCode ? localeForCountry(countryCode) : null
      if (profile.geo?.timezone && lease.timezone && profile.geo.timezone !== lease.timezone) {
        await releaseIfNew()
        throw Object.assign(new Error('代理出口时区与国家不一致，已阻止绑定'), { code: 'PROXY_TIMEZONE_MISMATCH' })
      }
      // Timezone aligns with exit IP/country; language stays uniform English (`en-US`) unless explicitly overridden
      const alignedGeo = {
        country: countryCode || loc?.country || '',
        timezone: profile.geo?.timezone || lease.timezone || loc?.timezone || '',
        lang: profile.geo?.lang || 'en-US',
        acceptLanguage: profile.geo?.acceptLanguage || 'en-US,en;q=0.9',
      }
      // Persist pinned nodeId & aligned geo on first pin so cold restarts keep the exact same IP & timezone
      if (network.pinNode === true && lease.nodeId && (network.nodeId !== lease.nodeId || !network.expectedExitIp && lease.exitIp)) {
        const nextNetwork = { ...network, nodeId: lease.nodeId, ...(lease.exitIp ? { expectedExitIp: lease.exitIp } : {}) }
        const nextGeo = normalizeGeo(alignedGeo)
        this.write(this.read().map(item => item.id === profile.id
          ? { ...item, network: nextNetwork, ...(nextGeo ? { geo: nextGeo } : {}) }
          : item))
      }
      this.exits.set(profile.id, {
        ip: lease.exitIp, region: lease.country, city: lease.city, timezone: alignedGeo.timezone,
        lang: alignedGeo.lang, acceptLanguage: alignedGeo.acceptLanguage, port: lease.port, leaseId: lease.leaseId, nodeName: lease.nodeName, nodeId: lease.nodeId,
      })
      return { mode: 'proxy', url: lease.http, geo: alignedGeo, leaseId: lease.leaseId }
    }
    if (network.mode === 'proxy') {
      const exit = await this.probeProxy(network)
      this.exits.set(profile.id, exit)
      const loc = exit?.country ? localeForCountry(exit.country) : null
      const alignedGeo = normalizeGeo({
        country: profile.geo?.country || exit?.country,
        timezone: profile.geo?.timezone || loc?.timezone,
        lang: profile.geo?.lang || 'en-US',
        acceptLanguage: profile.geo?.acceptLanguage || 'en-US,en;q=0.9',
      })
      return alignedGeo ? { ...network, geo: alignedGeo } : network
    }
    this.exits.delete(profile.id)
    return profile.geo ? { ...network, geo: profile.geo } : network
  }

  /**
   * Restore a persisted pool-backed Mihomo lease (exact `port` and `nodeId`) when an already-running
   * Agent browser reconnects after linxiq restarts or crashes, so the browser regains internet without restarting.
   */
  async restoreNetwork(which) {
    const profile = this.find(which)
    if (!profile || profile.network?.mode !== 'pool' || !this.proxyGateway) return null
    if (this.opening.has(profile.id) || this.networkChanges.has(profile.id)) return null
    const ownerId = `browser:${profile.id}`
    const alreadyActive = this.proxyGateway.status().leases.some(l => l.ownerId === ownerId)
    if (alreadyActive) return null
    if (this.restoring.has(profile.id)) return this.restoring.get(profile.id)

    const saved = typeof this.proxyGateway.savedLease === 'function' ? this.proxyGateway.savedLease(ownerId) : null
    if (!saved) return null

    const job = (async () => {
      const network = checkBrowserNetwork(profile.network)
      let lease
      try {
        lease = await this.proxyGateway.lease({
          ownerId,
          nodeId: saved.nodeId,
          port: saved.port,
          strictPort: true,
          pinNode: Boolean(network.pinNode),
          country: network.country,
          bucket: network.bucket,
          preferResidential: network.preferResidential,
          preferIpv4: network.preferIpv4,
        })
      } catch (err) {
        if (err?.code !== 'PROXY_NODE_NOT_FOUND' || network.pinNode === true) {
          if (network.pinNode === true && err?.code === 'PROXY_NODE_NOT_FOUND') {
            throw Object.assign(new Error(`固定节点 ${saved.nodeId} 已不存在，为防止切换 IP 已拒绝自动漂移`), { code: 'PROXY_PINNED_NODE_UNAVAILABLE' })
          }
          throw err
        }
        lease = await this.proxyGateway.lease({
          ownerId,
          port: saved.port,
          strictPort: true,
          country: network.country,
          bucket: network.bucket,
          preferResidential: network.preferResidential,
          preferIpv4: network.preferIpv4,
        })
      }
      const exit = {
        ip: lease.exitIp, region: lease.country, city: lease.city, timezone: lease.timezone,
        lang: lease.lang, port: lease.port, leaseId: lease.leaseId, nodeName: lease.nodeName,
      }
      this.exits.set(profile.id, exit)
      this.log(`browsers: Agent browser ${profile.name} restored proxy lease on port ${lease.port} (${lease.nodeName})`)
      return lease
    })().finally(() => this.restoring.delete(profile.id))

    this.restoring.set(profile.id, job)
    return job
  }

  /**
   * Startup recovery after linxiq-service restart or silent auto-update:
   * scan saved pool leases and restore exact port + pinned node for any Agent browser
   * whose process is still alive (even before its extension reconnects).
   */
  async restoreRunningNetworks({ retries = 3, delayMs = 2000 } = {}) {
    if (!this.proxyGateway || typeof this.proxyGateway.savedLease !== 'function') {
      return { restored: [], failed: [] }
    }
    const restored = []
    const failed = []
    const profiles = this.read().filter(p => p?.network?.mode === 'pool')
    for (const profile of profiles) {
      const ownerId = `browser:${profile.id}`
      const saved = this.proxyGateway.savedLease(ownerId)
      if (!saved) continue
      const browser = browserId(profile.brand, profile.id)
      const activeIds = this.connected(browser)
        ? [1]
        : await Promise.resolve(this.pids(agentDataFolder(this.home, profile.id))).catch(() => [])
      if (!Array.isArray(activeIds) || activeIds.length === 0) continue
      let ok = false
      let lastErr = null
      for (let attempt = 0; attempt < Math.max(1, retries); attempt++) {
        try {
          const lease = await this.restoreNetwork(profile.id)
          if (lease) {
            restored.push({ id: profile.id, name: profile.name, port: lease.port, nodeId: lease.nodeId, exitIp: lease.exitIp })
          }
          ok = true
          break
        } catch (err) {
          lastErr = err
          if (err?.code === 'PROXY_PINNED_NODE_UNAVAILABLE' || err?.code === 'PROXY_PORT_IN_USE') break
          if (attempt + 1 < Math.max(1, retries) && delayMs > 0) await sleep(delayMs)
        }
      }
      if (!ok) {
        this.log(`browsers: startup proxy restore failed for ${profile.name} (${lastErr?.message ?? 'unknown'})`)
        failed.push({ id: profile.id, name: profile.name, error: lastErr?.message ?? 'unknown' })
      }
    }
    return { restored, failed }
  }

  /**
   * Hot-swap an active pool-backed Agent browser's exit IP WITHOUT restarting the browser,
   * or rebind a stopped pool-backed profile's pinned node & expectedExitIp cleanly in place.
   */
  async switchIp(which, { nodeId, sameCountry = true } = {}) {
    const profile = this.find(which)
    if (!profile) throw Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' })
    if (!this.proxyGateway) throw Object.assign(new Error('本机代理池网关未启用'), { code: 'PROXY_GATEWAY_UNAVAILABLE' })
    const ownerId = `browser:${profile.id}`
    const hasActiveLease = typeof this.proxyGateway.status === 'function'
      ? Boolean(this.proxyGateway.status()?.leases?.some(l => l.ownerId === ownerId))
      : true

    let lease
    let coldProbed = false
    if (hasActiveLease) {
      lease = await this.proxyGateway.rebind(ownerId, { nodeId, sameCountry })
    } else if (!profile.running && profile.network?.mode === 'pool') {
      const network = checkBrowserNetwork(profile.network)
      if (nodeId && this.read().some(p => p.id !== profile.id && p.network?.mode === 'pool' && p.network?.pinNode && p.network?.nodeId === nodeId)) {
        throw Object.assign(Error('代理节点已绑定其他浏览器'), { code: 'PROXY_NODE_IN_USE' })
      }
      const excludeNodeIds = !nodeId
        ? this.read().filter(p => p.network?.mode === 'pool' && p.network?.nodeId).map(p => p.network.nodeId)
        : []
      const targetCountry = sameCountry ? (network.country || profile.geo?.country || undefined) : undefined
      lease = await this.proxyGateway.lease({
        ownerId,
        nodeId,
        country: targetCountry,
        bucket: network.bucket,
        pinNode: Boolean(network.pinNode),
        excludeNodeIds,
        preferResidential: network.preferResidential,
        preferIpv4: network.preferIpv4,
      })
      coldProbed = true
      try {
        if (lease.hasIpv6Drift === true) {
          throw Object.assign(new Error('代理节点存在 IPv6 漂移，已阻止绑定'), { code: 'PROXY_IPV6_DRIFT' })
        }
        if (targetCountry && lease.country && lease.country.toUpperCase() !== targetCountry.toUpperCase()) {
          throw Object.assign(new Error(`代理出口地区（${lease.country}）与设定地区（${targetCountry}）不一致，已阻止绑定`), { code: 'PROXY_GEO_MISMATCH' })
        }
      } finally {
        await this.proxyGateway.release(lease.leaseId).catch(() => {})
      }
    } else {
      lease = await this.proxyGateway.rebind(ownerId, { nodeId, sameCountry })
    }

    const exit = { ip: lease.exitIp, region: lease.country, city: lease.city, timezone: lease.timezone, lang: lease.lang, acceptLanguage: lease.acceptLanguage, port: coldProbed ? undefined : lease.port, leaseId: coldProbed ? undefined : lease.leaseId, nodeName: lease.nodeName, nodeId: lease.nodeId }
    if (!coldProbed) this.exits.set(profile.id, exit)
    else this.exits.delete(profile.id)

    if (profile.network?.mode === 'pool' && (profile.network.pinNode === true || profile.network.nodeId || profile.network.expectedExitIp)) {
      const nextNetwork = { ...profile.network, nodeId: lease.nodeId }
      if (lease.exitIp) nextNetwork.expectedExitIp = lease.exitIp
      else delete nextNetwork.expectedExitIp
      if (lease.country && nextNetwork.country) nextNetwork.country = lease.country.toUpperCase()
      const nextGeo = normalizeGeo({
        country: lease.country || profile.geo?.country,
        timezone: lease.timezone || profile.geo?.timezone,
        lang: profile.geo?.lang || 'en-US',
        acceptLanguage: profile.geo?.acceptLanguage || 'en-US,en;q=0.9',
      })
      this.write(this.read().map(item => item.id === profile.id
        ? { ...item, network: nextNetwork, ...(nextGeo ? { geo: nextGeo } : {}) }
        : item))
    }
    this.log(`browsers: Agent browser ${profile.name} ${coldProbed ? 'rebound cold' : 'hot-swapped'} IP to ${lease.exitIp} (${lease.country})`)
    return { browser: profile.browser, title: profile.title, exit, restarted: false }
  }

  /** Gracefully stop a running Agent browser to free RAM (cold state: sign-ins, cookies & seed stay on disk). */
  async stop(which) {
    const profile = this.find(which)
    if (!profile) throw Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' })
    await this.closeGracefully(profile)
    for (let i = 0; i < 30 && this.connected(profile.browser); i++) await sleep(100)
    this.releaseRelay(profile.id)
    await this.proxyGateway?.release(`browser:${profile.id}`).catch(() => {})
    this.exits.delete(profile.id)
    this.lastUsed.delete(profile.id)
    this.log(`browsers: Agent browser ${profile.name} stopped (cold)`)
    return { stopped: profile.id, name: profile.name, running: this.connected(profile.browser) }
  }

  touch(which) {
    const profile = this.find(which)
    if (profile) this.lastUsed.set(profile.id, this.now())
  }

  /** Update persistent keepalive settings (e.g., randomized refresh & anti-sleep interaction for cloud-agent web apps). */
  setKeepalive(which, input) {
    const profile = this.find(which)
    if (!profile) throw Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' })
    const keepalive = input && input.enabled === true ? normalizeKeepaliveConfig(input, profile.keepalive) : undefined
    this.write(this.read().map(item => {
      if (item.id !== profile.id) return item
      const { keepalive: _old, ...rest } = item
      return keepalive ? { ...rest, keepalive } : rest
    }))
    return this.find(profile.id)
  }

  /** Reap idle non-keepalive browsers whose `idleCloseMinutes` has elapsed. */
  async reapIdle() {
    const reaped = []
    for (const profile of this.list()) {
      if (!profile.running || profile.keepalive?.enabled === true || !profile.idleCloseMinutes) continue
      const last = this.lastUsed.get(profile.id)
      if (!last) { this.lastUsed.set(profile.id, this.now()); continue }
      if (this.now() - last >= profile.idleCloseMinutes * 60_000) {
        await this.stop(profile.id).catch(() => {})
        reaped.push(profile.id)
      }
    }
    return reaped
  }

  releaseRelay(id) {
    const entry = this.relays.get(id)
    if (!entry) return
    this.relays.delete(id)
    clearTimeout(entry.timer)
    entry.relay.close()
  }

  refreshRelays() {
    for (const [id, entry] of this.relays) {
      if (entry.opening || this.connected(entry.browser)) {
        clearTimeout(entry.timer); entry.timer = undefined
      } else if (!entry.timer) {
        entry.timer = setTimeout(() => {
          if (this.relays.get(id) === entry && !this.connected(entry.browser)) this.releaseRelay(id)
        }, 3000)
        entry.timer.unref?.()
      }
    }
  }

  closeRelays() { for (const id of this.relays.keys()) this.releaseRelay(id) }

  async setNetwork(which, input) {
    const profile = this.find(which)
    if (!profile) throw new Error('没有这个 Agent 浏览器')
    if (this.networkChanges.has(profile.id) || this.opening.has(profile.id) || this.debugOpening.has(profile.id)) throw new Error('浏览器正在启动或修改网络')
    this.networkChanges.add(profile.id)
    try {
      const network = checkBrowserNetwork(input)
      const exit = network.mode === 'proxy' ? await this.probeProxy(network) : undefined
      this.write(this.read().map(item => item.id === profile.id ? { ...item, network } : item))
      if (exit) this.exits.set(profile.id, exit); else this.exits.delete(profile.id)
      if (profile.running) {
        await this.closeGracefully(profile)
        for (let i = 0; i < 40 && this.connected(profile.browser); i++) await sleep(100)
        if (this.connected(profile.browser)) throw new Error('浏览器尚未退出，请关闭后重新打开')
        this.releaseRelay(profile.id)
        await this.proxyGateway?.release(`browser:${profile.id}`).catch(() => {})
        await this.start({ ...this.find(profile.id), network }, profile.display !== 'headless')
      }
      return { network, exit: this.exits.get(profile.id) ?? exit, restarted: profile.running }
    } finally {
      this.networkChanges.delete(profile.id)
    }
  }

  /** Remove an Agent browser and everything in it (its sign-ins too). The person's call; refused while it runs. */
  remove(which) {
    const profile = this.find(which)
    if (!profile) throw Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' })
    if (profile.running || this.opening.has(profile.id) || this.debugOpening.has(profile.id)) throw Object.assign(new Error(`${profile.title} is open: close its windows first`), { code: 'BROWSER_RUNNING' })
    const data = agentDataFolder(this.home, profile.id)
    try { rmSync(data, { recursive: true, force: true }) } catch (error) {
      throw Object.assign(new Error(`${profile.title} could not be removed (${error.code ?? error.message}); is it still open?`), { code: 'BROWSER_RUNNING' })
    }
    rmSync(extensionFolder(this.home, profile.browser), { recursive: true, force: true })
    this.write(this.read().filter(item => item.id !== profile.id))
    this.releaseRelay(profile.id)
    this.log(`browsers: Agent browser ${profile.name} (${profile.id}) removed`)
    return { removed: profile.id, name: profile.name }
  }

  /** The Agent browsers that are not running, as describe's browsersClosed lists them. */
  closed() {
    return this.list().filter(item => !item.running).map(item => ({ id: item.browser, brand: item.brand, profile: item.id, profileName: item.name, name: item.title, agent: true }))
  }

  /** The loopback port in each Agent browser's link.json (computer-id.js: when none of the usual ports is free). */
  syncPort() {
    for (const profile of this.read()) {
      const folder = extensionFolder(this.home, browserId(profile.brand, profile.id))
      try { if (existsSync(folder)) linkPort(folder, this.port()) } catch (error) { this.log(`browsers: Agent browser ${profile.name}: ${error.message}`) }
    }
  }

  /** A newer extension shipped: the folders of the Agent browsers get it, and a running one reloads (`reload(id)`). */
  refresh(reload) {
    for (const profile of this.list()) {
      const folder = extensionFolder(this.home, profile.browser)
      if (!existsSync(folder)) continue
      try {
        const before = readFileSync(join(folder, 'manifest.json'), 'utf8')
        this.prepare(profile)
        if (profile.running && readFileSync(join(folder, 'manifest.json'), 'utf8') !== before) reload(profile.browser)
      } catch (error) { this.log(`browsers: Agent browser ${profile.name}: ${error.message}`) }
    }
  }
}
