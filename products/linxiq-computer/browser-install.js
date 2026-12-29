/**
 * The Chromium browsers on this computer, their profiles, and the linxiq extension in each (2026-11-27: linxiq
 * installs the extension itself; no store, no sign-in in the browser).
 *
 *   scanBrowsers()          which browsers are installed, each profile's name, whether the extension is in it (and from
 *                           which folder), whether its developer mode is on
 *   prepareExtension(…)     the extension's files in a folder of its own for one browser profile, with link.json (the
 *                           token browsers.js checks, and which browser and profile this is)
 *   installExtension(…)     prepare, open that profile's extensions page and load the folder there: developer mode on,
 *                           "Load unpacked", the folder; done when the browser connects (browsers.js)
 *
 * Without a store listing, "Load unpacked" in developer mode is the one way a browser takes an extension it did not get
 * from its store (Windows machines outside a domain refuse policy installs of other extensions; branded Chrome ignores
 * --load-extension since 137). linxiq clicks it with its own desktop driver, as a person would.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopKeep, desktopSession, desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { brandName, browserId } from './browsers.js'
import { findFingerprintKernel } from './fingerprint-kernel.js'

/** The extension's ID (fixed by the public key in its manifest). */
export const EXTENSION_ID = 'mfacepnecfamadkniiklkokeihlijbba'

/** The person's folders (in a Windows service install the runtime is SYSTEM; the browsers are the person's). */
function folders() {
  const session = desktopSession()
  const home = session?.profile ?? homedir()
  return { home, local: session?.localAppData ?? process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), roaming: join(home, 'AppData', 'Roaming') }
}

/** Where each browser keeps its profiles and how it is started, per platform. */
function known() {
  const f = folders()
  const programs = [process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)']
  if (process.platform === 'win32') return [
    { brand: 'chrome', data: join(f.local, 'Google', 'Chrome', 'User Data'), exe: [...programs.map(p => join(p, 'Google', 'Chrome', 'Application', 'chrome.exe')), join(f.local, 'Google', 'Chrome', 'Application', 'chrome.exe')], page: 'chrome://extensions' },
    { brand: 'edge', data: join(f.local, 'Microsoft', 'Edge', 'User Data'), exe: programs.map(p => join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe')), page: 'edge://extensions' },
    { brand: 'brave', data: join(f.local, 'BraveSoftware', 'Brave-Browser', 'User Data'), exe: [...programs.map(p => join(p, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')), join(f.local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')], page: 'brave://extensions' },
    { brand: 'vivaldi', data: join(f.local, 'Vivaldi', 'User Data'), exe: [join(f.local, 'Vivaldi', 'Application', 'vivaldi.exe'), ...programs.map(p => join(p, 'Vivaldi', 'Application', 'vivaldi.exe'))], page: 'vivaldi://extensions' },
    { brand: 'opera', data: join(f.roaming, 'Opera Software', 'Opera Stable'), single: true, exe: [join(f.local, 'Programs', 'Opera', 'opera.exe'), ...programs.map(p => join(p, 'Opera', 'opera.exe'))], page: 'opera://extensions' },
    { brand: 'chromium', data: join(f.local, 'Chromium', 'User Data'), exe: [join(f.local, 'Chromium', 'Application', 'chrome.exe')], page: 'chrome://extensions' },
  ]
  if (process.platform === 'darwin') {
    const support = join(f.home, 'Library', 'Application Support')
    return [
      { brand: 'chrome', data: join(support, 'Google', 'Chrome'), app: 'Google Chrome', page: 'chrome://extensions' },
      { brand: 'edge', data: join(support, 'Microsoft Edge'), app: 'Microsoft Edge', page: 'edge://extensions' },
      { brand: 'brave', data: join(support, 'BraveSoftware', 'Brave-Browser'), app: 'Brave Browser', page: 'brave://extensions' },
      { brand: 'vivaldi', data: join(support, 'Vivaldi'), app: 'Vivaldi', page: 'vivaldi://extensions' },
      { brand: 'opera', data: join(support, 'com.operasoftware.Opera'), single: true, app: 'Opera', page: 'opera://extensions' },
      { brand: 'chromium', data: join(support, 'Chromium'), app: 'Chromium', page: 'chrome://extensions' },
    ]
  }
  const config = join(f.home, '.config')
  return [
    { brand: 'chrome', data: join(config, 'google-chrome'), bin: 'google-chrome', page: 'chrome://extensions' },
    { brand: 'edge', data: join(config, 'microsoft-edge'), bin: 'microsoft-edge', page: 'edge://extensions' },
    { brand: 'brave', data: join(config, 'BraveSoftware', 'Brave-Browser'), bin: 'brave-browser', page: 'brave://extensions' },
    { brand: 'vivaldi', data: join(config, 'vivaldi'), bin: 'vivaldi', page: 'vivaldi://extensions' },
    { brand: 'opera', data: join(config, 'opera'), single: true, bin: 'opera', page: 'opera://extensions' },
    { brand: 'chromium', data: join(config, 'chromium'), bin: 'chromium', page: 'chrome://extensions' },
  ]
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

/** The profiles of one browser: folder and the name the person gave it. */
function profilesOf(browser) {
  if (browser.single) return [{ dir: '.', name: brandName(browser.brand) }]
  const cache = readJson(join(browser.data, 'Local State'))?.profile?.info_cache ?? {}
  const listed = Object.entries(cache).map(([dir, info]) => ({ dir, name: typeof info?.name === 'string' && info.name ? info.name : dir }))
  if (listed.length) return listed.sort((a, b) => (a.dir === 'Default' ? -1 : b.dir === 'Default' ? 1 : a.dir.localeCompare(b.dir)))
  return existsSync(join(browser.data, 'Default')) ? [{ dir: 'Default', name: 'Default' }] : []
}

/** The extension in one profile: from which folder, enabled or not; and the profile's developer mode. */
export function extensionIn(profileDir) {
  const preferences = readJson(join(profileDir, 'Preferences')) ?? {}
  const secure = readJson(join(profileDir, 'Secure Preferences')) ?? {}
  const entry = secure.extensions?.settings?.[EXTENSION_ID] ?? preferences.extensions?.settings?.[EXTENSION_ID]
  const path = typeof entry?.path === 'string' ? entry.path : undefined
  return {
    installed: !!entry,
    ...(path ? { path, byLinxiq: existsSync(join(path, 'link.json')) } : {}),
    ...(entry && entry.state === 0 ? { disabled: true } : {}),
    developerMode: preferences.extensions?.ui?.developer_mode === true,
  }
}

/** The installed browsers here and their profiles (each with id, the connector ID browsers.js gives it). */
export function scanBrowsers() {
  return known().filter(browser => existsSync(browser.data) && profilesOf(browser).length).map(browser => ({
    brand: browser.brand, name: brandName(browser.brand),
    profiles: profilesOf(browser).map(profile => ({ id: browserId(browser.brand, profile.dir === '.' ? 'Default' : profile.dir), dir: profile.dir === '.' ? 'Default' : profile.dir, name: profile.name,
      ...extensionIn(profile.dir === '.' ? browser.data : join(browser.data, profile.dir)) })),
  }))
}

/** The built extension shipped with linxiq (next to the runtime), or LINXIQ_EXTENSION_DIR. */
export function extensionSource() {
  const candidates = [process.env.LINXIQ_EXTENSION_DIR, join(dirname(process.argv[1] ?? ''), 'browser-extension'), join(dirname(fileURLToPath(import.meta.url)), 'browser-extension')]
  const found = candidates.find(dir => dir && existsSync(join(dir, 'manifest.json')))
  if (!found) throw new Error('linxiq has no copy of the browser extension to install (browser-extension next to the runtime, or LINXIQ_EXTENSION_DIR)')
  return found
}

/** The folder linxiq keeps the extension in for one browser profile (the person's, since the browser reads it). */
export function extensionFolder(home, id) {
  const local = desktopSession()?.localAppData
  return join(local ? join(local, 'linxiq') : home, 'browsers', id)
}

/**
 * The extension's files for one browser profile, with link.json: its token, which browser and profile this is, and the
 * loopback port of this linxiq when it is not one of the usual ones (computer-id.js). An existing folder (a new linxiq
 * version) is refreshed in place, so the browser keeps loading it from there.
 */
export function prepareExtension({ home, token, brand, profile, profileName, folder, port, link = {}, source = extensionSource() }) {
  const id = browserId(brand, profile)
  const target = folder ?? extensionFolder(home, id)
  if (target !== source) {
    mkdirSync(target, { recursive: true })
    for (const name of ['background.js', 'content.js', 'manifest.json', 'popup.html', 'popup.js']) rmSync(join(target, name), { force: true })
    cpSync(source, target, { recursive: true, filter: from => !from.endsWith('link.json') })
  }
  writeLink(target, { token, brand, profile, ...(profileName ? { profileName } : {}), ...link, ...(port ? { port } : {}) })
  return { id, folder: target, version: readJson(join(target, 'manifest.json'))?.version }
}
const writeLink = (folder, link) => writeFileAtomic(join(folder, 'link.json'), JSON.stringify(link, null, 2) + '\n', 0o644)

/**
 * The loopback port in an installed folder's link.json, as this linxiq listens now (`port`; none for a usual one):
 * the extension reads it each time it connects. True when the file changed.
 */
export function linkPort(folder, port) {
  const link = readJson(join(folder, 'link.json'))
  if (!link?.token || (link.port ?? null) === (port ?? null)) return false
  const { port: _old, ...rest } = link
  writeLink(folder, { ...rest, ...(port ? { port } : {}) })
  return true
}

const isFile = path => { try { return statSync(path).isFile() } catch { return false } }
const isDir = path => { try { return statSync(path).isDirectory() } catch { return false } }

/** Whether a browser is installed here (its program found where it installs; on Linux, its command on the PATH). */
export function browserInstalled(brand, home = '') {
  if (brand === 'fingerprint') return Boolean(findFingerprintKernel(home))
  const browser = known().find(item => item.brand === brand)
  if (!browser) return false
  if (process.platform === 'win32') return browser.exe.some(isFile)
  if (process.platform === 'darwin') return [join('/Applications', `${browser.app}.app`), join(folders().home, 'Applications', `${browser.app}.app`)].some(isDir)
  return String(process.env.PATH ?? '').split(':').some(dir => dir && isFile(join(dir, browser.bin)))
}

/**
 * Start a browser with these arguments, as the person and outside linxiq's processes: it stays open when linxiq
 * restarts (desktopKeep; macOS: a new instance of the app, since a profile in a data folder of its own is another one).
 */
export function launchBrowser(brand, args, home = '') {
  if (brand === 'fingerprint') {
    const exe = findFingerprintKernel(home)
    if (!exe) throw new Error('这台电脑未找到独立浏览器内核，请在「设置 → 浏览器管理」检查安装状态。')
    desktopKeep(exe, args)
    return
  }
  const browser = known().find(item => item.brand === brand)
  if (!browser) throw new Error(`${brandName(brand)} is not a browser linxiq knows`)
  if (process.platform === 'darwin') return desktopSpawn('open', ['-na', browser.app, '--args', ...args], { stdio: 'ignore', detached: true }).unref()
  const exe = process.platform === 'win32' ? browser.exe.find(isFile) : browser.bin
  if (!exe) throw new Error(`${brandName(brand)} is not installed here`)
  desktopKeep(exe, args)
}

/** Start a browser on one profile with a page open (its extensions page, or a site). */
export function openBrowser(brand, profile, url) {
  const browser = known().find(item => item.brand === brand)
  if (!browser) throw new Error(`${brandName(brand)} is not a browser linxiq knows`)
  launchBrowser(brand, [...(browser.single ? [] : [`--profile-directory=${profile}`]), url ?? browser.page])
}

// Chromium's own single-instance handler forwards these arguments, including
// the requested profile, to the running Edge. LaunchServices open -na can
// start a second process that exits without the intended browser window.
function launchMacEdge(profile) {
  const locations = ['/Applications', join(homedir(), 'Applications')]
  const exe = locations.map(dir => join(dir, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge')).find(isFile)
  if (!exe) throw new Error('这台 Mac 上找不到 Microsoft Edge。请先安装 Edge。')
  desktopKeep(exe, [`--profile-directory=${profile}`, '--new-window', 'edge://extensions/'])
}

export const extensionsPage = brand => known().find(item => item.brand === brand)?.page ?? 'chrome://extensions'

// ── Loading the extension in a browser profile, with the desktop driver ────────────────────────────────────────────

const LABEL = {
  page: /扩展|Extensions/i,
  developer: /^(开发者模式|开发人员模式|开发人員模式|Developer mode)$/i,
  load: /^(加载未打包的扩展程序|加载已解压的扩展程序|加载解压缩的扩展|Load unpacked)$/i,
  dialog: /选择扩展|扩展程序目录|Select the extension|extension directory|选择文件夹|Select Folder|^(Open|打开|開啟)$/i,
  folder: /^(文件夹(?:\s*\(&?[A-Z]\))?[:：]?|Folder(?:\s*\(&?[A-Z]\))?[:：]?)$/i,
  choose: /^(选择文件夹|Select Folder|选择|Select)(?:\s*\(&?[A-Z]\))?$/i,
}
const PROCESS = { chrome: /chrome/i, edge: /msedge|microsoft edge/i, brave: /brave/i, opera: /opera/i, vivaldi: /vivaldi/i, chromium: /chrom/i }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const exec = promisify(execFile)
async function frontMacApplication() {
  try {
    const run = args => exec('/usr/bin/lsappinfo', args, { timeout: 1500, maxBuffer: 4096 }).then(result => result.stdout.trim())
    const asn = await run(['front'])
    return Number(/"pid"=(\d+)/.exec(await run(['info', '-only', 'pid', asn]))?.[1])
  } catch { return undefined }
}

/** The rows of a window read: { token, role, name, line } (element_token is "<snapshot>:<N>"). */
function rows(read) {
  const snapshot = read?.data?.snapshot_id, tree = String(read?.data?.tree_markdown ?? read?.text ?? '')
  return [...tree.matchAll(/\[(\d+)\] (\w+) "([^"]*)"([^\n]*)/g)].map(match => ({ token: `${snapshot}:${match[1]}`, role: match[2].replace(/^AX/, ''), name: match[3], line: match[0] }))
}

const findFolderField = fields =>
  fields.find(row => row.role === 'Edit' && /\bid=1152\b/.test(row.line)) ??
  fields.find(row => row.role === 'Edit' && LABEL.folder.test(row.name)) ??
  fields.find(row => row.role === 'Edit' && !/\bid=System\./.test(row.line) && /文件夹|Folder/i.test(row.name))

const findChooseButton = fields =>
  fields.find(row => row.role === 'Button' && LABEL.choose.test(row.name)) ??
  fields.find(row => row.role === 'Button' && /\bid=1\b/.test(row.line))

const findAddressField = fields =>
  fields.find(row => row.role === 'Edit' && (/\bid=41477\b/.test(row.line) || /^(地址|Address)/i.test(row.name)))

/**
 * Pick `folder` in a Windows Common Item Dialog (FOS_PICKFOLDERS).
 * Primary path: fill the Folder edit box (Control ID 1152) and click "Select Folder" (IDOK = 1).
 * Fallback for Windows 11 UIA bug: Win11's UIA proxy frequently exposes Edit 1152 as an unnamed
 * ControlType.Pane, so it is omitted from get_window_state while the confirm button (id=1) remains.
 * When that happens, focus the dialog's address bar (Ctrl+L), navigate into `folder`, then re-read
 * and click the confirm button.
 */
export async function pickWindowsFolder({ desktop, where, folder, delay = sleep }) {
  const readDialog = () => desktop('get_window_state', { ...where, max_elements: 1500, include_screenshot: false })
  let field, choose
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await delay(200)
    const fields = rows(await readDialog())
    field = findFolderField(fields)
    choose = findChooseButton(fields)
    if (field && choose) break
    if (choose && attempt >= 1) break
  }
  if (field && choose) {
    await desktop('run_steps', {
      ...where,
      steps: [
        { tool: 'set_value', args: { element_token: field.token, value: folder } },
        { tool: 'click', args: { element_token: choose.token } },
      ],
    })
    return
  }
  if (!choose) throw new Error('The folder dialog has no folder field or button')
  await desktop('bring_to_front', where).catch(() => {})
  await desktop('hotkey', { ...where, keys: ['ctrl', 'l'], delivery_mode: 'foreground' })
  await delay(200)
  const addr = findAddressField(rows(await readDialog().catch(() => null)))
  const filled = addr && (await desktop('set_value', { ...where, element_token: addr.token, value: folder }).catch(() => null))?.ok === true
  if (!filled) {
    const typed = await desktop('type_text', { ...where, text: folder, delivery_mode: 'foreground' })
    if (typed?.ok === false) throw new Error('The folder dialog could not accept the extension folder path')
  }
  await desktop('press_key', { ...where, key: 'return', delivery_mode: 'foreground' })
  let confirm
  for (let attempt = 0; attempt < 6 && !confirm; attempt++) {
    await delay(attempt === 0 ? 400 : 200)
    confirm = findChooseButton(rows(await readDialog().catch(() => null)))
  }
  if (!confirm) throw new Error('The folder dialog lost its confirm button after navigating to the extension folder')
  await desktop('click', { ...where, element_token: confirm.token })
}

/**
 * Load the extension in one browser profile: prepare its folder, open the profile's extensions page, turn developer
 * mode on when "Load unpacked" is not shown, choose the folder; done when the browser connects to this linxiq.
 *
 * @param {{ desktop: (tool: string, args: object) => Promise<object>, connected: (id: string, ms: number) => Promise<boolean>,
 *           home: string, token: string, brand: string, profile: string, profileName?: string, port?: number, link?: object,
 *           launch?: () => void, launchPids?: () => Promise<number[]>, log?: (line: string) => void }} options
 *   link: more of link.json (an Agent browser's { agent: true }); launch: starts the browser with a blank page (default:
 *   that profile of the person's browser). launchPids limits desktop actions to the new Agent browser's data folder.
 */
export async function installExtension({ desktop, connected, home, token, brand, profile, profileName, port, link, launch, launchPids, log = () => {} }) {
  const prepared = prepareExtension({ home, token, brand, profile, profileName, port, link })
  log(`browsers: installing into ${brandName(brand)} ${profile} from ${prepared.folder}`)
  // A browser does not open its own pages (chrome://extensions) from the command line: open a blank page in that
  // profile (its window comes to the front), then type the extensions page into its address bar.
  const windowsOf = async () => ((await desktop('list_windows', {}))?.data?.windows ?? []).filter(row => PROCESS[brand]?.test(String(row.app_name ?? '')) && row.is_on_screen !== false)
  const before = new Set((await windowsOf()).map(row => row.window_id))
  const macEdge = process.platform === 'darwin' && brand === 'edge'
  if (launch) launch()
  else if (macEdge) launchMacEdge(profile)
  else openBrowser(brand, profile, 'about:blank')
  let blank
  for (let i = 0; i < 30 && !blank; i++) {
    await sleep(500)
    const windows = await windowsOf()
    const pids = await launchPids?.()
    const rows = pids ? windows.filter(row => pids.includes(row.pid) && !before.has(row.window_id)) :
      macEdge ? windows.filter(row => !before.has(row.window_id)) : windows
    blank = rows.find(row => /about:blank|空白|新标签页|New Tab/i.test(String(row.title ?? ''))) ?? rows.find(row => !before.has(row.window_id))
  }
  if (!blank) throw new Error(macEdge ? 'Edge 没有打开所选资料的新窗口。请检查浏览器是否正在启动或等待你处理弹窗，再点重试。' : `${brandName(brand)} did not open a window`)
  const targetOf = row => ({ pid: row.pid, window_id: row.window_id })
  const hasControls = found => found.some(row => LABEL.load.test(row.name) || LABEL.developer.test(row.name))
  const mod = process.platform === 'darwin' ? 'cmd' : 'ctrl'
  async function macEdgeMenu(where) {
    const get = () => desktop('get_window_state', { ...where, max_elements: 500, include_screenshot: false }).then(rows, () => [])
    const buttons = await get()
    const extensions = buttons.find(row => /^(扩展|扩展程序|Extensions)$/i.test(row.name) && /Button/.test(row.role))
    if (!extensions) return false
    const clicked = await desktop('click', { ...where, element_token: extensions.token }).catch(() => null)
    if (clicked?.ok === false) return false
    const manage = (await get()).find(row => /^(管理扩展|管理扩展程序|Manage extensions)$/i.test(row.name))
    return manage ? (await desktop('click', { ...where, element_token: manage.token }).catch(() => null))?.ok === true : false
  }
  let page, found
  // Direct launch avoids typing into the address bar and works while a Chinese
  // input method is active. An isolated Agent instance can still start blank.
  for (let attempt = 0; attempt < 2 && !page; attempt++) {
    if (!macEdge || attempt > 0) {
      const where = targetOf(blank)
      await desktop('bring_to_front', where).catch(() => {})
      if (!macEdge || !await macEdgeMenu(where)) {
        await desktop('hotkey', { ...where, keys: [mod, 'l'], delivery_mode: 'foreground' })
        const toolbar = macEdge ? rows(await desktop('get_window_state', { ...where, max_elements: 240, include_screenshot: false }).catch(() => null)) : []
        const address = toolbar.find(row => /(?:地址.*搜索|Address and search bar)/i.test(row.name) && /^(Edit|TextField|TextBox)$/.test(row.role))
        const set = address && await desktop('set_value', { ...where, element_token: address.token, value: extensionsPage(brand) }).then(result => result?.ok === true, () => false)
        if (!set) await desktop('type_text', { ...where, text: extensionsPage(brand), delivery_mode: 'foreground' })
        await desktop('press_key', { ...where, key: 'return', delivery_mode: macEdge && set ? 'background' : 'foreground' })
      }
    }
    for (let i = 0; i < (macEdge ? 4 : 20) && !page; i++) {
      await sleep(450)
      for (const row of await windowsOf()) {
        if ((macEdge || launchPids) && (row.pid !== blank.pid || row.window_id !== blank.window_id)) continue
        if (!macEdge && !LABEL.page.test(String(row.title ?? ''))) continue
        const looked = rows(await desktop('get_window_state', { ...targetOf(row), max_elements: 500, include_screenshot: false }).catch(() => null))
        if (!hasControls(looked)) continue
        page = row
        found = looked
        break
      }
    }
    if (!macEdge) break
  }
  if (!page) throw new Error(macEdge
    ? '没有在这次打开的 Edge 窗口识别到扩展管理页。请在该资料里打开 edge://extensions，确认页面有「开发人员模式」后重试。'
    : `${brandName(brand)}'s extensions page did not open`)
  const target = targetOf(page)
  await desktop('bring_to_front', target).catch(() => {})
  const read = () => desktop('get_window_state', { ...target, max_elements: 500, include_screenshot: false })
  found = rows(await read())
  let load = found.find(row => LABEL.load.test(row.name))
  if (!load) {
    // The switch itself: Edge also has a text with the same name, and a click on the text turns nothing on.
    const named = found.filter(row => LABEL.developer.test(row.name))
    const developer = named.find(row => /actions=\[[^\]]*toggle/.test(row.line) || /^(Button|CheckBox|Switch|ToggleButton)$/.test(row.role)) ?? named[0]
    if (!developer) throw new Error(`Developer mode was not found on ${brandName(brand)}'s extensions page`)
    await desktop('click', { ...target, element_token: developer.token })
    for (let i = 0; i < 10 && !load; i++) { await sleep(400); found = rows(await read()); load = found.find(row => LABEL.load.test(row.name)) }
    if (!load) throw new Error('"Load unpacked" did not appear after turning developer mode on')
  }
  const beforeDialog = macEdge ? new Set((await windowsOf()).map(row => row.window_id)) : null
  const opened = await desktop('click', { ...target, element_token: load.token })
  if (opened?.ok === false) throw new Error('未能打开扩展目录选择框，请关闭 Edge 的其他弹窗后重试。')
  // The folder dialog (Windows: a window of its own; macOS: a sheet of the browser window).
  let dialog
  for (let i = 0; i < 20 && !dialog; i++) {
    await sleep(400)
    const listed = await desktop('list_windows', {})
    dialog = (listed?.data?.windows ?? []).find(row =>
      (macEdge ? row.pid === target.pid && !beforeDialog.has(row.window_id) : !launchPids || row.pid === blank.pid) &&
      PROCESS[brand]?.test(String(row.app_name ?? '')) && LABEL.dialog.test(String(row.title ?? '')))
  }
  if (process.platform === 'win32') {
    if (!dialog) throw new Error('The folder dialog did not open')
    const where = { pid: dialog.pid, window_id: dialog.window_id }
    await pickWindowsFolder({ desktop, where, folder: prepared.folder })
  } else {
    // Go to Folder is a second, untitled native sheet in recent Edge.
    // Keep input bound to that exact window, then return to the Open panel.
    const where = dialog ? targetOf(dialog) : target
    const priorWindows = macEdge ? new Set((await windowsOf()).map(row => row.window_id)) : null
    const goto = await desktop('hotkey', { ...where, keys: ['cmd', 'shift', 'g'], ...(macEdge ? { delivery_mode: 'foreground' } : {}) })
    if (goto?.ok === false) throw new Error('无法在 Edge 的目录选择框打开「前往文件夹」。请确认选择框在前面，再点重试。')
    let pathWindow = where
    for (let i = 0; i < (macEdge ? 5 : 1); i++) {
      await sleep(i ? 140 : 390)
      if (!macEdge) break
      const sheet = (await windowsOf()).find(row => row.pid === target.pid && !priorWindows.has(row.window_id) &&
        (!row.title || /前往文件夹|Go to Folder/i.test(row.title)))
      if (sheet) { pathWindow = targetOf(sheet); break }
    }
    async function sheetInput(sheet, tool, args) {
      if (!macEdge) return desktop(tool, { ...sheet, ...args })
      // Apple's file picker uses an out-of-process AppKit sheet. Sending
      // keys to Edge's PID can report success without reaching that sheet.
      const isFront = async () => (await windowsOf()).find(row => row.pid === sheet.pid)?.window_id === sheet.window_id &&
        await frontMacApplication() === sheet.pid
      if (!await isFront()) {
        const raised = await desktop('bring_to_front', sheet).catch(() => null)
        const confirmed = raised?.ok === true && raised.errorCode === 'bring_to_front_exact_window_verified' &&
          await frontMacApplication() === sheet.pid && (await windowsOf()).some(row => row.pid === sheet.pid && row.window_id === sheet.window_id)
        if (!confirmed && !await isFront()) return { ok: false }
      }
      return desktop(tool, { scope: 'desktop', ...args })
    }
    const fields = rows(await desktop('get_window_state', { ...pathWindow, max_elements: 420, include_screenshot: false }).catch(() => null))
    const pathField = fields.find(row => /^(TextField|Edit|TextBox)$/.test(row.role) && /前往|文件夹|目录|Go to|Folder/i.test(row.name))
    const filled = pathField && (await desktop('set_value', { ...pathWindow, element_token: pathField.token, value: prepared.folder }).catch(() => null))?.ok === true
    if (!filled) {
      const typed = await sheetInput(pathWindow, 'type_text', { text: prepared.folder })
      if (typed?.ok === false) throw new Error('未能填入扩展所在目录，请检查 Edge 的文件选择框。')
    }
    const entered = await sheetInput(pathWindow, 'press_key', { key: 'return' })
    if (entered?.ok === false) throw new Error('未能在文件选择框确认目录。')
    if (macEdge) {
      let picked = false
      for (let attempt = 0; attempt < 5 && !picked; attempt++) {
        await sleep(400)
        const visible = (await windowsOf()).filter(row => row.pid === target.pid)
        // The Go to Folder sheet can still be key for a short time.
        if (pathWindow.window_id !== where.window_id && visible.some(row => row.window_id === pathWindow.window_id)) continue
        const panel = visible.find(row => row.window_id === where.window_id) ??
          visible.find(row => LABEL.dialog.test(String(row.title ?? '')) && !beforeDialog.has(row.window_id))
        if (!panel) break
        const chosen = await sheetInput(targetOf(panel), 'press_key', { key: 'return' })
        picked = chosen?.ok !== false
      }
    } else {
      await sleep(600)
      const picked = await desktop('press_key', { ...where, key: 'return' })
      if (picked?.ok === false) throw new Error('未能确认加载扩展目录。请在浏览器的选择框里核对。')
    }
  }
  if (!await connected(prepared.id, 20_000)) throw new Error(macEdge
    ? `Edge 扩展未在 20 秒内连接灵栖。若目录选择框仍开着，请选中「${prepared.folder}」并确认；若已加载，请在 Edge 扩展管理页确认已启用「灵栖」。`
    : `${brandName(brand)} loaded the extension but it did not connect to linxiq within 20 s`)
  log(`browsers: ${brandName(brand)} ${profile} connected`)
  return { id: prepared.id, folder: prepared.folder, version: prepared.version }
}
