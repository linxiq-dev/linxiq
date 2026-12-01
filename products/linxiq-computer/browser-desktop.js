/**
 * Browser and desktop hand over to each other on this computer (docs/device-connectors.md 5.3.6, step 3): what a
 * browser's extension cannot reach (a file dialog of the system, a permission prompt or the download panel of the
 * browser itself) goes to the desktop tool with the window it is in, and a desktop read of a browser window says that
 * its page is better operated with the browser tool (faster, without the keyboard and mouse).
 *
 *   checkUpload   the files an upload names: the owner allows files on this computer, and the person signed in here
 *                 can read each (a file, not a folder); else the call is refused before the browser sees it
 *   withDesktop   a browser result marked needsDesktop gets desktop: { device, pid, window_id, title, why }, the
 *                 browser window whose title starts with the session tab's
 *   browserHint   a desktop read of a browser window that has the extension: a note, once per operator and window
 *   browserPids   which processes are browsers: input the desktop tool sends to their windows goes in the foreground
 */
import { isAbsolute } from 'node:path'

/** A browser's process (Windows) or application (macOS) name, as the desktop driver lists windows by it. */
const PROCESS = {
  win32: { edge: 'msedge', chrome: 'chrome', brave: 'brave', vivaldi: 'vivaldi', opera: 'opera', chromium: 'chromium' },
  darwin: { edge: 'Microsoft Edge', chrome: 'Google Chrome', brave: 'Brave Browser', vivaldi: 'Vivaldi', opera: 'Opera', chromium: 'Chromium' },
}
export const processOf = (brand, platform = process.platform) => PROCESS[platform]?.[brand]
const BROWSER_APPS = new Set(Object.values(PROCESS[process.platform] ?? {}).map(name => name.toLowerCase()))
/** A browser's process or application name ("msedge.exe", "Google Chrome"). */
export const isBrowserApp = name => BROWSER_APPS.has(String(name ?? '').replace(/\.exe$/i, '').toLowerCase())

/**
 * Input the desktop tool sends to a browser's window goes in the foreground: Chromium drops clicks and keys posted to
 * its own controls (a permission prompt, the download panel) while the driver reports them done (example-pc, Edge,
 * 2026-11-27). `isBrowserPid(pid)` says which processes are browsers (desktop driver windows, cached a minute).
 */
export const FOREGROUND_IN_BROWSERS = new Set(['click', 'double_click', 'right_click', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey', 'run_steps'])
export function browserPids(listAll, { ttlMs = 60_000, clock = Date.now } = {}) {
  let known = new Map(), at = 0
  return async pid => {
    if (!known.has(pid) || clock() - at > ttlMs) {
      const rows = windowRows(await listAll().catch(() => undefined))
      if (rows.length) { known = new Map(rows.map(row => [row.pid, isBrowserApp(row.app)])); at = clock() }
    }
    return known.get(pid) === true
  }
}

/** The JSON body of a tool result's first text (the browser's and the desktop's answers are JSON), or undefined. */
function body(reply) {
  const text = reply?.message?.result?.content?.find?.(item => item.type === 'text')
  if (!text) return undefined
  try { return { text, value: JSON.parse(text.text) } } catch { return undefined }
}

/**
 * The files of an upload, or an Error that says why not. `readable(paths)` lists the files the person signed in here
 * can read ({ files: [{ abs }] }, computer/file-transfer.js readableFiles, as that person).
 */
export async function checkUpload(files, { filesAllowed, readable }) {
  if (!Array.isArray(files) || !files.length || files.length > 20 || files.some(file => typeof file !== 'string' || !file || file.includes('\0'))) return new Error('upload takes files: 1–20 absolute paths on this computer')
  if (!filesAllowed) return new Error('The owner of this computer has not allowed files (linxiq tray, Files): no file of this computer can be uploaded. Ask your user to switch Files on, or to upload the file themselves.')
  const relative = files.find(file => !isAbsolute(file))
  if (relative) return new Error(`Not an absolute path on this computer: ${relative}`)
  const found = new Set(((await readable(files).catch(() => null))?.files ?? []).map(file => file.abs))
  const missing = files.filter(file => !found.has(file))
  if (missing.length) return new Error(`Not a file the person signed in here can read (missing, a folder, or not theirs): ${missing.join(', ')}. Nothing was uploaded.`)
  return files
}

/** Rows { pid, window_id, title } of a desktop driver's list_windows answer. */
export function windowRows(result) {
  let value = result
  if (typeof result?.text === 'string') { try { value = JSON.parse(result.text) } catch { value = result } }
  const rows = value?.data?.windows
  if (Array.isArray(rows)) return rows.map(row => ({ pid: row.pid, window_id: row.window_id, title: String(row.title ?? ''), app: row.app_name }))
  return [...String(value?.text ?? '').matchAll(/- (.+?) \(pid (\d+)\) "(.*)" \[window_id: (\d+)\]/g)].map(match => ({ pid: Number(match[2]), window_id: Number(match[4]), title: match[3], app: match[1] }))
}

/**
 * The browser window showing the session tab: a window of the browser's process whose title starts with the tab's
 * title (a browser titles its window with its active tab's; the browser's window action makes the session tab active).
 */
export async function browserWindow({ brand, title, listWindows }) {
  const app = processOf(brand)
  if (!app || !title) return undefined
  const rows = windowRows(await listWindows(app).catch(() => undefined))
  return rows.find(row => row.title.startsWith(title)) ?? rows.find(row => row.title.includes(title))
}

/** A browser result marked needsDesktop: the computer and browser window for link_computer go with it. */
export async function withDesktop(reply, { brand, computer, listWindows }) {
  const found = body(reply)
  if (!found?.value?.needsDesktop) return reply
  const { needsDesktop: why, ...rest } = found.value
  const title = rest.window?.title ?? rest.page?.title
  const window = await browserWindow({ brand, title, listWindows })
  rest.desktop = window
    ? { device: computer, pid: window.pid, window_id: window.window_id, title: window.title, why, tool: 'link_computer: read it with get_window_state, then act on the browser\'s own controls by element_token right away (input to a browser window goes in the foreground: the window comes to the front). The browser hides an unanswered prompt after a few seconds (into an icon in its address bar, which opens it again): when a click changed nothing, read the window again.' }
    : { device: computer, why, note: 'The browser window was not found: list_windows on the computer shows it (its title starts with the page title).' }
  found.text.text = JSON.stringify(rest)
  return reply
}

/**
 * A desktop read of a window of a browser that has the extension: say once (per operator and window) that its page is
 * better operated with link_browser. `seen` remembers what was said.
 */
export function browserHint(reply, { browsers, computer, operator, seen }) {
  const found = body(reply)
  const data = found?.value?.data
  if (!data || !Number.isSafeInteger(data.window_id)) return reply
  const app = String(data.app_name ?? '').replace(/\.exe$/i, '').toLowerCase()
  const browser = browsers.find(item => String(processOf(item.brand) ?? '').toLowerCase() === app)
  if (!browser) return reply
  const key = `${operator ?? ''}:${data.window_id}`
  if (seen.has(key)) return reply
  seen.add(key)
  if (seen.size > 500) seen.delete(seen.values().next().value)
  const content = reply.message.result.content
  content.push({ type: 'text', text: `[linxiq] 这是 ${computer}/${browser.name} 的窗口：网页里的内容用 link_browser（设备 ${computer}/${browser.name}）操作，更快、不抢键盘鼠标；这个工具留给浏览器自身的界面（权限提示、下载面板、系统文件对话框）。` })
  return reply
}
