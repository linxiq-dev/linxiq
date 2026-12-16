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
import { whereToTurnOn } from './where-to.js'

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
  if (!filesAllowed) return new Error(`The owner of this computer has not allowed files: no file of this computer can be uploaded. Ask your user to switch them on there (${whereToTurnOn('files')}), or to upload the file themselves.`)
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
    ? { device: computer, pid: window.pid, window_id: window.window_id, title: window.title, why, tool: 'In one call: link_browser steps with a step { action: "desktop", desktop: [{ tool: "click", args: { role: "button", name: "<its button>" } }] } acts on this window. Or link_computer: read it with get_window_state, then act on the browser\'s own controls by element_token right away (input to a browser window goes in the foreground: the window comes to the front). The browser hides an unanswered prompt after a few seconds (into an icon in its address bar, which opens it again): when a click changed nothing, read the window again.' }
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

const PAYS = /^(?:确认|确定|立即|马上|继续|免密)*(?:付款|支付|转账|提交订单|下单)|^(?:pay\b|pay now|place (?:your )?order|confirm (?:and |& )?pay)/i
/**
 * A browser steps call that also acts on the browser's own window (docs/device-connectors.md 5.3.6): steps
 * { action: 'desktop', desktop: [{ tool, args }] } go to the desktop tool of this computer as one run_steps on the window
 * of the session's tab (what the page cannot reach: a dialog of the system or of the browser, its download panel); the
 * page's steps around them go to the browser. One call, one answer, numbered as the Agent wrote it.
 *
 * relay(connector, message) runs one MCP message here as a link.mcp call of the same peer would (all of its checks:
 * the owner's switches, a person in control, linxiq's own windows, the local record) → { message } with the reply.
 */
export async function mixedSteps({ connector, message, relay }) {
  const args = message.params.arguments
  const parts = []
  args.steps.forEach((step, index) => {
    const kind = step?.action === 'desktop' ? 'desktop' : 'browser'
    if (kind === 'browser' && parts.at(-1)?.kind === 'browser') parts.at(-1).steps.push(step)
    else parts.push({ kind, start: index, steps: [step] })
  })
  const lastBrowser = parts.findLastIndex(part => part.kind === 'browser')
  const steps = [], reads = [], notes = []
  let error, page, seen, extra = {}
  // Each part is a call of its own: its own request id (a browser answers a request id it has seen with that answer again).
  // (letters, digits, _ and -, at most 64: as the desktop tool takes them).
  const meta = message.params._meta ?? {}, requestId = meta['linxiq.com/requestId']
  let part = 0
  const ask = async (name, id, argumentsOf) => {
    const own = typeof requestId === 'string' ? `${requestId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 56)}-p${++part}` : undefined
    const _meta = { ...meta, ...(own ? { 'linxiq.com/requestId': own } : {}) }
    const reply = await relay(name, { jsonrpc: '2.0', id, method: 'tools/call', params: { ...message.params, _meta, name: name === connector ? message.params.name : 'computer', arguments: argumentsOf } })
    const found = body(reply)
    // A refusal in words (not JSON) is said as it is.
    const said = reply?.message?.result?.content?.find?.(item => item.type === 'text')?.text
    return { reply, value: found?.value, isError: reply?.message?.result?.isError === true || Boolean(reply?.message?.error), text: found?.text?.text ?? said ?? reply?.message?.error?.message }
  }
  const common = Object.fromEntries(['session', 'pace', 'conversation', 'task'].filter(key => args[key] !== undefined).map(key => [key, args[key]]))
  for (const [n, part] of parts.entries()) {
    if (part.kind === 'browser') {
      const { value, text } = await ask(connector, `${message.id}-${n}`, { ...args, steps: part.steps, ...(n === lastBrowser ? {} : { observe: false }) })
      if (!value) { error = `Step ${part.start + 1}: ${String(text ?? 'the browser did not answer').slice(0, 300)}`; break }
      for (const item of value.steps ?? []) steps.push({ ...item, step: item.step + part.start })
      if (value.reads) reads.push(...value.reads)
      if (value.note) notes.push(value.note)
      if (value.page) page = value.page
      if (value.snapshot !== undefined || value.changes !== undefined) seen = value.snapshot !== undefined ? { snapshot: value.snapshot } : { changes: value.changes }
      for (const key of ['dialog', 'desktop', 'pageErrors', 'failedRequests', 'downloads']) if (value[key] !== undefined) extra[key] = value[key]
      if (value.success === false) { error = String(value.error ?? 'a step failed').replace(/^Step (\d+)/, (_, k) => `Step ${Number(k) + part.start}`); break }
      continue
    }
    // The window of the session's tab, as the desktop tool lists it.
    const step = part.steps[0]
    const actions = Array.isArray(step.desktop) ? step.desktop : []
    if (!actions.length || actions.length > 20 || actions.some(item => !item || typeof item.tool !== 'string')) { error = `Step ${part.start + 1} (desktop) takes desktop: 1–20 { tool, args } for the browser's window`; steps.push({ step: part.start + 1, action: 'desktop', ok: false }); break }
    // What pays on the page is a click of the page, where the person is asked first (payments.js).
    if (actions.some(item => PAYS.test(String(item.args?.name ?? item.args?.label ?? item.args?.text ?? '').replace(/\s+/g, ' ').trim()))) { error = `Step ${part.start + 1} (desktop): a button that pays is clicked on the page itself (click with reason), where the person is asked first`; break }
    const where = await ask(connector, `${message.id}-${n}w`, { ...common, action: 'window' })
    const win = where.value?.desktop
    if (!Number.isSafeInteger(win?.pid) || !Number.isSafeInteger(win?.window_id)) { error = `Step ${part.start + 1} (desktop): the browser window of this session was not found (${String(where.value?.error ?? win?.note ?? where.text ?? '').slice(0, 200)})`; steps.push({ step: part.start + 1, action: 'desktop', ok: false }); break }
    const owned = { ...(args.conversation ? { conversation: args.conversation } : {}), ...(args.task ? { task: args.task } : {}) }
    const runOn = async (where, k) => {
      try {
        return await ask('computer', `${message.id}-${n}d${k}`, { ...owned, action: 'run_steps', args: { pid: where.pid, window_id: where.window_id, steps: actions.map(item => ({ tool: item.tool, args: item.args ?? {} })), observe: {} } })
      } catch (failure) { return { isError: true, text: failure?.message ?? String(failure) } }
    }
    let done = await runOn(win, 0)
    // A dialog the browser shows as a small window of its own (an alert on a Mac, "Leave site?" while a tab closes)
    // holds the browser window behind it: the same steps go to that window.
    if ((done.isError || done.value?.ok === false) && ['foreground_unavailable', 'dialog_in_front'].includes(done.value?.errorCode)) {
      const front = await dialogWindow({ win, error: done.value, list: () => ask('computer', `${message.id}-${n}l`, { ...owned, action: 'list_windows', args: {} }).then(found => found.value) })
      if (front) { done = await runOn(front, 1); win.dialog = { window_id: front.window_id, title: front.title } }
    }
    const ok = !done.isError && done.value?.ok !== false
    steps.push({ step: part.start + 1, action: 'desktop', ok })
    reads.push({ action: 'desktop', window: { pid: win.pid, window_id: win.window_id, title: win.title, ...(win.dialog ? { dialog: win.dialog } : {}) }, ok, ...(done.value?.text ? { result: String(done.value.text).slice(0, 2000) } : done.text ? { result: String(done.text).slice(0, 600) } : {}) })
    if (!ok) { error = `Step ${part.start + 1} (desktop) failed: ${String(done.value?.error ?? done.text ?? 'the desktop tool refused').slice(0, 300)}`; break }
  }
  const answer = { success: !error, completed: steps.filter(item => item.ok).length, total: args.steps.length, steps, ...(reads.length ? { reads } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}), ...(error ? { error } : {}), ...extra, ...(page ? { page } : {}), ...(seen ?? {}) }
  return { message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(answer) }], ...(error ? { isError: true } : {}) } } }
}

const DIALOG_TITLE = /says$|显示$|網頁顯示|says:|對話方塊|对话框|dialog|leave site|离开此网站|離開網站/i
/**
 * The window of the browser's own process in front of its window: the one the desktop tool named (dialog_in_front), or
 * another window of that process, a dialog's title first.
 */
export async function dialogWindow({ win, error, list }) {
  const named = error?.dialog_window ?? error?.dialog ?? error?.front_window
  if (Number.isSafeInteger(named?.window_id)) return { pid: named.pid ?? win.pid, window_id: named.window_id, title: String(named.title ?? '') }
  const rows = windowRows(await list().catch(() => undefined)).filter(row => row.pid === win.pid && row.window_id !== win.window_id)
  return rows.find(row => DIALOG_TITLE.test(row.title)) ?? (rows.length === 1 ? rows[0] : undefined)
}
