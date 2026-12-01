/**
 * A person working in a session from a controller's remote browser page (a view opened with reveal, screen.js):
 * the tab as a screencast (Page.startScreencast through the debugger), so frames come as the page paints instead
 * of the browser's two captures a second for the whole extension. The debugger stays attached while the page is
 * open, and the browser's "started debugging" bar shows that someone is working there; it ends with the last such
 * view. When the debugger cannot be held (the person cancelled on that bar, DevTools open), frames fall back to
 * captures.
 */
import { withDebugger } from './cdp.js'

const casts = new Map() // tabId → { frame, release, users: Set<view ID>, failed }

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.screencastFrame') return
  const cast = casts.get(source.tabId)
  chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  if (cast) cast.frame = { data: params.data, metadata: params.metadata, at: Date.now() }
})
chrome.debugger.onDetach.addListener(source => {
  const cast = casts.get(source.tabId)
  if (!cast) return
  // The page's process was replaced or the person cancelled: start again on the next frame asked for.
  cast.release?.(); cast.release = undefined; cast.frame = undefined
})

function begin(tabId, cast) {
  if (cast.release || cast.failed) return
  let release
  const held = new Promise(resolve => { release = resolve })
  cast.release = release
  withDebugger(tabId, async send => {
    await send('Page.enable')
    await send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1920, maxHeight: 1920, everyNthFrame: 1 })
    await held
    await send('Page.stopScreencast').catch(() => {})
  }).catch(error => {
    console.info(`linxiq: screencast of tab ${tabId} unavailable (${error?.message ?? error})`)
    cast.failed = true; cast.release = undefined
  })
}

/** The view `viewId` watches tab `tabId` as a screencast (again: no-op). */
export function watchCast(tabId, viewId) {
  for (const [id, cast] of casts) if (id !== tabId && cast.users.delete(viewId) && !cast.users.size) stopCast(id)
  let cast = casts.get(tabId)
  if (!cast) casts.set(tabId, cast = { frame: undefined, release: undefined, users: new Set(), failed: false })
  cast.users.add(viewId)
  begin(tabId, cast)
}

/** The view stopped watching (closed or expired). */
export function unwatchCast(viewId) {
  for (const [tabId, cast] of casts) if (cast.users.delete(viewId) && !cast.users.size) stopCast(tabId)
}

function stopCast(tabId) {
  const cast = casts.get(tabId)
  casts.delete(tabId)
  cast?.release?.()
}

/**
 * The newest screencast frame of the tab while its screencast runs: { data (JPEG base64), cssWidth, cssHeight, at }.
 * A page that does not change sends no new frame, so the last one stays the picture.
 */
export function castFrame(tabId) {
  const cast = casts.get(tabId)
  if (!cast) return undefined
  if (!cast.release && !cast.failed) begin(tabId, cast)
  const frame = cast.frame
  if (!frame || !cast.release) return undefined
  return { data: frame.data, cssWidth: Math.round(frame.metadata?.deviceWidth || 0), cssHeight: Math.round(frame.metadata?.deviceHeight || 0), at: frame.at }
}
