/**
 * A session's tab for the account's controllers: live view (frames) and takeover, over the same
 * deviceTools/screen* methods a linxiq computer answers (products/linxiq-computer/screen-host.js), so a
 * controller's preview window and its "device screen" sidebar work unchanged.
 *
 *   screenOpen · screenFrame · screenKeepalive · screenClose     a view of browser:<session>, frames on demand
 *   screenSessions · screenStart                                 the sessions (tabs of the group); a person's own session
 *   screenHolder { take | release | state }                      who controls it (the shared arbitration)
 *   screenControl                                                one input step from the view's frame
 *
 * Arbitration is core/device-tools/control.js, the same as on computers: while a person holds a
 * session's screen, the Agent's writes on it fail without running ("wait for the handback"), reads
 * keep working, and takeovers, handbacks and handoff requests go into the event journal that
 * controllers read with link.events to wake a waiting conversation.
 *
 * Views live in this service worker: a view's frames keep it awake, and a view that is not asked
 * for 60 s closes. The person's input goes to the page through the debugger, like the Agent's.
 */
import { ScreenControl } from '../../../core/sdk/device/control.js'
import { withDebugger } from './cdp.js'
import { sessionTab, show, listTabs, openTab } from './tabs.js'
import { key as pressKey, captureTab } from './page.js'
import { watchCast, unwatchCast, castFrame } from './cast.js'

export const screens = new ScreenControl()
export const TARGET = 'local'
export const screenOf = session => `browser:${session}`

const SOURCE = /^browser:([A-Za-z0-9_.-]{1,64})$/
const ACTIONS = ['click', 'right_click', 'drag', 'scroll', 'key', 'text', 'back', 'forward', 'reload', 'navigate']
const INTERVAL_MS = 700
const IDLE_MS = 60_000
const views = new Map() // view ID → { source, session, opener, viewer, seen, frames: Map<frame ID, frame> }
const captures = new Map() // session → { at, frame } (several views of one session share a capture)
const CAPTURE_GAP_MS = 550
let lastCapture = 0

function view(viewId) {
  const entry = views.get(viewId)
  if (!entry) throw new Error('预览已关闭或过期，请重新打开。')
  entry.seen = Date.now()
  return entry
}
function close(viewId) {
  unwatchCast(viewId)
  if (!views.delete(viewId)) return { closed: true }
  screens.releaseViewer(viewId)
  return { closed: true }
}
setInterval(() => { for (const [id, entry] of views) if (Date.now() - entry.seen > IDLE_MS) close(id) }, 15_000)?.unref?.()

async function tabOf(session) {
  const tab = await sessionTab(session)
  if (!tab) throw new Error(`浏览器会话 ${session} 已关闭。`)
  return tab
}

/**
 * The session's tab as shown, with the CSS size of its page for mapping a point of the frame.
 *
 * The browser captures only the shown tab of a window. Looking never brings a tab forward by itself: with two
 * sessions in one window, previews of both used to switch between them on every frame. A tab that is not shown
 * gives its last frame, marked hidden; it is shown when a person holds the session or looks at it on purpose
 * (a view opened with reveal: the remote browser page), and the Agent's own input shows it (tool.js).
 */
async function capture(session, { reveal = false, viewId } = {}) {
  const cached = captures.get(session)
  const tab = await tabOf(session)
  if (!tab.active) {
    if (reveal || screens.status(TARGET, screenOf(session)).holder === 'human') await show(tab)
    else if (cached) return { ...cached.frame, hidden: true }
    else throw new Error('这个会话的标签页在后台，画面要等它显示时才有。')
  }
  // A remote browser page watches the tab as a screencast (cast.js): frames as the page paints.
  if (reveal && viewId) {
    watchCast(tab.id, viewId)
    const cast = castFrame(tab.id)
    // A screencast frame of the last second; without one (a page that does not change, or a window the browser does
    // not draw) the tab is captured as before.
    if (cast?.cssWidth && cast?.cssHeight && Date.now() - cast.at < 1000) {
      if (cached?.frame.castAt === cast.at && cached.frame.tabId === tab.id) return cached.frame
      const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${cast.data}`)).blob())
      const frame = { id: crypto.randomUUID(), time: Date.now(), castAt: cast.at, mimeType: 'image/jpeg', width: bitmap.width, height: bitmap.height, tabId: tab.id, url: tab.url,
        cssWidth: cast.cssWidth, cssHeight: cast.cssHeight, dataBase64: cast.data }
      bitmap.close?.()
      captures.set(session, { at: Date.now(), frame })
      return frame
    }
    // No fresh screencast frame: the page drawn through the debugger. A window covered by other windows is not
    // painted on Windows (the browser stops drawing it), so the shown-tab capture and the screencast give its last
    // picture; capturing "beyond the viewport" (here: exactly the visible part) makes the page draw now.
    try {
      const shot = await Promise.race([withDebugger(tab.id, async send => {
        const metrics = await send('Page.getLayoutMetrics')
        const view = metrics.cssVisualViewport ?? metrics.cssLayoutViewport ?? {}
        const clip = { x: view.pageX ?? 0, y: view.pageY ?? 0, width: view.clientWidth || 1, height: view.clientHeight || 1, scale: 1 }
        const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60, captureBeyondViewport: true, clip })
        return { data, cssWidth: Math.round(view.clientWidth || 0), cssHeight: Math.round(view.clientHeight || 0) }
      }), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))])
      if (shot.cssWidth && shot.cssHeight) {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${shot.data}`)).blob())
        const frame = { id: crypto.randomUUID(), time: Date.now(), mimeType: 'image/jpeg', width: bitmap.width, height: bitmap.height, tabId: tab.id, url: tab.url,
          cssWidth: shot.cssWidth, cssHeight: shot.cssHeight, dataBase64: shot.data }
        bitmap.close?.()
        captures.set(session, { at: Date.now(), frame })
        return frame
      }
    } catch (error) { console.info(`linxiq: debugger capture of ${session} failed (${error?.message ?? error})`) }
  }
  if (cached && Date.now() - cached.at < 500) return cached.frame
  // The browser allows two captures a second for the whole extension: they are spaced out.
  const wait = lastCapture + CAPTURE_GAP_MS - Date.now()
  if (wait > 0) await new Promise(done => setTimeout(done, wait))
  lastCapture = Date.now()
  const url = await captureTab(tab, 60)
  const blob = await (await fetch(url)).blob()
  const bitmap = await createImageBitmap(blob)
  const shown = await chrome.tabs.get(tab.id)
  const frame = { id: crypto.randomUUID(), time: Date.now(), mimeType: 'image/jpeg', width: bitmap.width, height: bitmap.height, tabId: tab.id, url: shown.url,
    cssWidth: shown.width || bitmap.width, cssHeight: shown.height || bitmap.height, dataBase64: url.slice(url.indexOf(',') + 1) }
  bitmap.close?.()
  captures.set(session, { at: Date.now(), frame })
  return frame
}

const fraction = (request, key) => {
  const value = request[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('坐标必须位于当前画面内。')
  return value
}

/** One input step of a person, on the page of the frame they looked at. */
async function input(entry, request) {
  const frame = entry.frames.get(request.frameId)
  if (!frame || Date.now() - frame.time > 10_000) throw new Error('画面已过期，请等待新画面后操作。')
  if (!ACTIONS.includes(request.action)) throw new Error('此画面不支持该操作。')
  const tab = await tabOf(entry.session)
  if (tab.id !== frame.tabId) throw new Error('会话已切换到另一个标签页，请等待新画面。')
  const at = name => ({ x: Math.round(fraction(request, `x${name}`) * frame.cssWidth), y: Math.round(fraction(request, `y${name}`) * frame.cssHeight) })
  const { action } = request
  if (action === 'back') await chrome.tabs.goBack(tab.id)
  else if (action === 'forward') await chrome.tabs.goForward(tab.id)
  else if (action === 'reload') await chrome.tabs.reload(tab.id)
  else if (action === 'key') await pressKey(tab.id, request.key)
  else if (action === 'navigate') {
    const url = String(request.url ?? '').trim()
    if (!/^https?:\/\//i.test(url) || url.length > 4096) throw new Error('请输入 http 或 https 开头的网址。')
    await chrome.tabs.update(tab.id, { url })
  }
  else await withDebugger(tab.id, async send => {
    const mouse = (type, { x, y }, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, ...extra })
    if (action === 'text') {
      if (typeof request.text !== 'string' || !request.text.length || request.text.length > 4096) throw new Error('请输入 1–4096 字符。')
      await send('Input.insertText', { text: request.text })
    } else if (action === 'scroll') {
      const point = request.x === undefined ? { x: Math.round(frame.cssWidth / 2), y: Math.round(frame.cssHeight / 2) } : at('')
      const step = 400 * (request.direction === 'up' ? -1 : request.direction === 'down' ? 1 : 0), side = 400 * (request.direction === 'left' ? -1 : request.direction === 'right' ? 1 : 0)
      await mouse('mouseWheel', point, { deltaX: side, deltaY: step })
    } else {
      const button = action === 'right_click' ? 'right' : 'left', from = at('')
      await mouse('mouseMoved', from)
      await mouse('mousePressed', from, { button, clickCount: 1 })
      if (action === 'drag') { const to = at('2'); for (let i = 1; i <= 8; i++) await mouse('mouseMoved', { x: Math.round(from.x + (to.x - from.x) * i / 8), y: Math.round(from.y + (to.y - from.y) * i / 8) }, { button }) ; await mouse('mouseReleased', to, { button, clickCount: 1 }) }
      else await mouse('mouseReleased', from, { button, clickCount: 1 })
    }
  })
  captures.delete(entry.session)
  return { status: 'executed', confirmation: 'browser' }
}

/** The methods, keyed as a controller calls them (`deviceTools/<name>`); `name()` is this browser's device name. */
export function screenMethods(name) {
  return {
    async screenOpen(request, peer) {
      const source = request?.source ?? ''
      const match = SOURCE.exec(source)
      if (!match) throw new Error('Only a browser session (browser:<session>) of this browser can be viewed')
      const tab = await tabOf(match[1]), reveal = request?.reveal === true
      if (reveal) await show(tab)
      const id = crypto.randomUUID()
      views.set(id, { source, session: match[1], reveal, opener: peer?.connectionId, viewer: peer?.deviceId, seen: Date.now(), frames: new Map() })
      return { id, source, kind: 'browser', name: `${name()} · ${match[1]}`, intervalMs: INTERVAL_MS, actions: ACTIONS, video: false, platform: 'browser' }
    },
    async screenFrame(request) {
      const entry = view(request?.viewId)
      const frame = await capture(entry.session, { reveal: entry.reveal, viewId: request.viewId })
      entry.frames.set(frame.id, frame)
      for (const [id, old] of entry.frames) if (entry.frames.size > 12 || Date.now() - old.time > 10_000) entry.frames.delete(id)
      return { id: frame.id, mimeType: frame.mimeType, width: frame.width, height: frame.height, time: frame.time, control: true, url: frame.url, ...(frame.hidden ? { hidden: true } : {}), dataBase64: frame.dataBase64 }
    },
    screenKeepalive(request) { view(request?.viewId); return { active: true } },
    /** The sessions of this browser (the tabs of the group with a session), for a controller's list. */
    async screenSessions() {
      return (await listTabs()).filter(tab => tab.session).map(tab => ({ session: tab.session, source: screenOf(tab.session), url: tab.url, title: tab.title, active: tab.active }))
    },
    /** A person's own session (to operate the browser from a controller): its tab, opened with `url` when it has none. */
    async screenStart(request) {
      const session = String(request?.session ?? 'web')
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(session)) throw new Error('Invalid session name')
      const url = typeof request?.url === 'string' && /^https?:\/\//i.test(request.url) ? request.url : 'https://www.bing.com/'
      const tab = await sessionTab(session) ?? await openTab(session, url)
      await show(tab)
      return { session, source: screenOf(session), url: tab.url || url }
    },
    screenClose(request) { return close(request?.viewId) },
    /** take | release | state (state waits up to waitMs for a change after `version`). */
    async screenHolder(request) {
      const { viewId, action = 'state', from, version, waitMs } = request ?? {}
      if (request?.paused === true) throw new Error('远控支持接管和交还')
      const entry = view(viewId)
      if (action === 'take') return { ...await screens.take(TARGET, entry.source, { viewer: viewId, from }), arbitrated: true, viewer: viewId }
      if (action === 'release') return { ...screens.release(TARGET, entry.source, { viewer: viewId }), arbitrated: true, viewer: viewId }
      if (action !== 'state') throw new Error('Unknown screen control action')
      if (Number.isSafeInteger(version)) await screens.wait(version, Math.min(Number(waitMs) || 0, 25_000))
      view(viewId)
      return { ...screens.status(TARGET, entry.source), arbitrated: true, viewer: viewId }
    },
    /** One input step from the view, only while that view holds the screen. */
    screenControl(request) {
      const entry = view(request?.viewId)
      return screens.human(TARGET, entry.source, request.viewId, request, () => input(entry, request))
    },
  }
}

/** The views (and any control) opened on a connection end with it. */
export function peerClosed(connectionId) {
  for (const [id, entry] of views) if (entry.opener === connectionId) close(id)
}
