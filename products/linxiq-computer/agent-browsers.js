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
 * Edge loads the extension from its folder at each start (--load-extension). Branded Chrome ignores that switch since
 * 137: a Chrome Agent browser gets the extension once through the extensions page (installExtension), and keeps it.
 * Agents can create Agent browsers and start them; only the person removes one (it takes its sign-ins with it).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { desktopSession } from '../../core/sdk/desktop/spawn.js'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { browserInstalled, extensionFolder, extensionIn, extensionSource, launchBrowser, linkPort, prepareExtension } from './browser-install.js'
import { agentBrowserName, brandName, browserId } from './browsers.js'

/** Browsers an Agent browser can be (Edge first: it loads the extension by itself). */
export const AGENT_BRANDS = ['edge', 'chrome']
/** Brands that load the extension from the command line (branded Chrome does not, since 137). */
const LOADS_EXTENSION = new Set(['edge'])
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

/**
 * How an Agent browser starts: its data folder, the extension (where the brand loads it so), no first-run pages; a
 * blank window when the person opens it, none when an Agent does (each Agent's tabs open a window of their own).
 */
export function agentLaunchArgs({ brand, data, extension, window = false }) {
  return [`--user-data-dir=${data}`, ...(LOADS_EXTENSION.has(brand) ? [`--load-extension=${extension}`] : []),
    '--no-first-run', '--no-default-browser-check', ...(window ? ['about:blank'] : ['--no-startup-window'])]
}

export class AgentBrowsers {
  /**
   * @param {{ home: string, token: () => string, port?: () => number | undefined, connected: (id: string) => boolean,
   *   waitFor: (id: string, ms: number) => Promise<boolean>, install?: (options: object) => Promise<object>,
   *   launch?: (brand: string, args: string[]) => void, installed?: (brand: string) => boolean, source?: () => string,
   *   now?: () => number, log?: (line: string) => void }} options
   *   install: the extensions page flow (installExtension with this computer's desktop driver), for Chrome.
   */
  constructor({ home, token, port = () => undefined, connected, waitFor, install, launch = launchBrowser, installed = browserInstalled,
    source = extensionSource, now = Date.now, log = () => {} }) {
    Object.assign(this, { home, token, port, connected, waitFor, install, launch, installed, source, now, log })
    this.file = agentBrowsersFile(home)
    this.opening = new Map()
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
      return { ...profile, browser, title: agentBrowserName(profile.name), running: this.connected(browser) }
    })
  }

  /** One Agent browser by its ID, its connector ID, its name or its title ("Agent·小红书"); undefined when none. */
  find(which) {
    const wanted = String(which ?? '').trim().toLowerCase()
    return this.list().find(item => [item.id, item.browser, item.name.toLowerCase(), item.title.toLowerCase()].includes(wanted))
  }

  /** A new Agent browser (not started): Edge when it is installed here, else Chrome; or the brand asked for. */
  create({ name, brand } = {}) {
    const clean = agentName(name)
    const profiles = this.read()
    if (profiles.length >= MAX) throw Object.assign(new Error(`This computer already has ${MAX} Agent browsers; the person can remove some in the tray`), { code: 'LIMIT_REACHED' })
    if (profiles.some(item => item.name.toLowerCase() === clean.toLowerCase())) throw Object.assign(new Error(`This computer already has an Agent browser named ${clean}`), { code: 'ALREADY_EXISTS' })
    if (brand !== undefined && !AGENT_BRANDS.includes(brand)) throw Object.assign(new Error(`An Agent browser is ${AGENT_BRANDS.map(brandName).join(' or ')}`), { code: 'INVALID_ARGUMENT' })
    const chosen = brand ?? AGENT_BRANDS.find(item => this.installed(item))
    if (!chosen || !this.installed(chosen)) throw Object.assign(new Error(`${brand ? brandName(brand) : 'Neither Edge nor Chrome'} is installed on this computer`), { code: 'BROWSER_NOT_INSTALLED' })
    let id
    do id = `agent-${randomBytes(3).toString('hex')}`; while (profiles.some(item => item.id === id))
    const profile = { id, name: clean, brand: chosen, createdAt: new Date(this.now()).toISOString() }
    this.write([...profiles, profile])
    this.log(`browsers: Agent browser ${clean} (${chosen}, ${id}) created`)
    return this.list().find(item => item.id === id)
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
    if (profile.running) {
      // The person asks to see it: a new window in the running browser (it takes the arguments of a second start).
      if (window) this.launch(profile.brand, agentLaunchArgs({ brand: profile.brand, data: agentDataFolder(this.home, profile.id), extension: extensionFolder(this.home, profile.browser), window }))
      return Promise.resolve({ opened: false, connected: true, browser: profile.browser })
    }
    let pending = this.opening.get(profile.id)
    if (!pending) {
      pending = this.start(profile, window).finally(() => this.opening.delete(profile.id))
      this.opening.set(profile.id, pending)
    }
    return pending
  }

  async start(profile, window) {
    const extension = this.prepare(profile), data = agentDataFolder(this.home, profile.id)
    const args = agentLaunchArgs({ brand: profile.brand, data, extension, window })
    if (!LOADS_EXTENSION.has(profile.brand) && !samePath(extensionIn(join(data, 'Default')).path, extension)) {
      // Chrome, the first time: the extension through its extensions page (the person's desktop, about half a minute).
      if (!this.install) throw Object.assign(new Error('Chrome needs the extension installed once, on the desktop of this computer'), { code: 'BROWSER_SETUP_NEEDED' })
      this.log(`browsers: Agent browser ${profile.name}: installing the extension in Chrome`)
      await this.install({ brand: profile.brand, profile: profile.id, profileName: profile.name, link: { agent: true },
        launch: () => this.launch(profile.brand, agentLaunchArgs({ brand: profile.brand, data, extension, window: true })) })
      return { opened: true, connected: true, browser: profile.browser, installed: true }
    }
    this.launch(profile.brand, args)
    this.log(`browsers: Agent browser ${profile.name} started (${profile.brand})`)
    return { opened: true, connected: await this.waitFor(profile.browser, 30_000), browser: profile.browser }
  }

  /** Remove an Agent browser and everything in it (its sign-ins too). The person's call; refused while it runs. */
  remove(which) {
    const profile = this.find(which)
    if (!profile) throw Object.assign(new Error(`No Agent browser ${which} on this computer`), { code: 'BROWSER_NOT_FOUND' })
    if (profile.running || this.opening.has(profile.id)) throw Object.assign(new Error(`${profile.title} is open: close its windows first`), { code: 'BROWSER_RUNNING' })
    const data = agentDataFolder(this.home, profile.id)
    try { rmSync(data, { recursive: true, force: true }) } catch (error) {
      throw Object.assign(new Error(`${profile.title} could not be removed (${error.code ?? error.message}); is it still open?`), { code: 'BROWSER_RUNNING' })
    }
    rmSync(extensionFolder(this.home, profile.browser), { recursive: true, force: true })
    this.write(this.read().filter(item => item.id !== profile.id))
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
