/**
 * chrome.debugger on demand: attached for a call, detached a few seconds after the last one, so the
 * browser's "… started debugging this browser" bar shows only while the Agent acts (docs 5.3.5).
 *
 * The browser detaches by itself at times (some navigations, the page's process replaced); the next
 * command then attaches again and is sent once more. When the person cancels on the browser's bar,
 * the extension stops for this tab for a while and says so, instead of attaching again.
 */
const IDLE_MS = 4000
const CANCEL_HOLD_MS = 60_000
const tabs = new Map() // tabId → { attached, busy, timer }
const cancelled = new Map() // tabId → time the person cancelled
const dialogs = new Map() // tabId → the page's own dialog open now (alert, confirm, prompt, beforeunload)
const listeners = new Set() // (tabId, method, params) => void, for nextEvent

/**
 * The page's own dialogs (alert, confirm, prompt, "leave site?") block it until answered: they are learnt from the
 * debugger while it is attached (it is during and a few seconds after every input, and while a tab closes or
 * navigates) and answered with dialog. While one is open the debugger stays attached, so the answer can be given.
 *
 * A dialog that opened while the debugger was away is not reported when it attaches again, cannot be answered through
 * it, and holds Page.enable until it closes (Edge 2026-11-28): attaching then reports it as unseen (DialogUnseen), and
 * the person or the desktop tool answers it in the browser window (drawn inside it, or a small window of its own in front).
 */
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return
  if (method === 'Page.javascriptDialogOpening') {
    dialogs.set(source.tabId, { type: params.type, message: String(params.message ?? '').slice(0, 500), ...(params.type === 'prompt' ? { defaultPrompt: String(params.defaultPrompt ?? '') } : {}), url: params.url, at: Date.now() })
  } else if (method === 'Page.javascriptDialogClosed') dialogs.delete(source.tabId)
  for (const listener of listeners) { try { listener(source.tabId, method, params) } catch { /* a waiter's own problem */ } }
})
chrome.tabs.onRemoved.addListener(tabId => dialogs.delete(tabId))

/** The page's own dialog open in the tab now, if the debugger saw it open. */
export const pendingDialog = tabId => dialogs.get(tabId)

/** The next debugger event `method` of the tab within `ms` (its params), or undefined. Start waiting before acting. */
export function nextEvent(tabId, method, ms) {
  let listener, timer
  const promise = new Promise(resolve => {
    listener = (tab, name, params) => { if (tab === tabId && name === method) resolve(params) }
    listeners.add(listener)
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return { promise: promise.finally(() => { listeners.delete(listener); clearTimeout(timer) }), cancel: () => { listeners.delete(listener); clearTimeout(timer) } }
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return
  dialogs.delete(source.tabId)
  const entry = tabs.get(source.tabId)
  if (entry) entry.attached = false
  if (reason === 'canceled_by_user') cancelled.set(source.tabId, Date.now())
  console.info(`linxiq: debugger detached from tab ${source.tabId} (${reason})`)
})

export class PersonStopped extends Error {}
/** The page shows a dialog that opened while the debugger was away: only the browser window answers it. */
export class DialogUnseen extends Error {
  constructor() { super('The page did not answer within 4 s: most likely it shows a dialog of its own (such as "Leave site?" or an alert) that opened while the extension was not watching it, which the extension cannot answer. If the browser window shows no such dialog, the page is busy: try again shortly') }
}
/** How long Page.enable may take before the page counts as held by an unseen dialog. */
const ENABLE_MS = 4000

async function attach(tabId, entry) {
  const at = cancelled.get(tabId)
  if (at && Date.now() - at < CANCEL_HOLD_MS) throw new PersonStopped('The person stopped the assistant in this tab (Cancel on the browser\'s debugging bar); ask them before acting here again')
  cancelled.delete(tabId)
  if (entry.attached) return
  try { await chrome.debugger.attach({ tabId }, '1.3') }
  catch (error) {
    const message = String(error?.message ?? error)
    if (/another debugger|already attached/i.test(message) && !/extension/i.test(message)) throw new Error('Another debugger (DevTools or another extension) is attached to this tab; close it and try again')
    if (!/already attached/i.test(message)) throw error
  }
  entry.attached = true
  // Page events: the page's own dialogs. A dialog already open holds Page.enable (and is not reported): the page is
  // marked as showing an unseen dialog until enable completes, which it does once the dialog is answered.
  const enabled = chrome.debugger.sendCommand({ tabId }, 'Page.enable').then(() => true, () => true)
  let timer
  const inTime = await Promise.race([enabled, new Promise(resolve => { timer = setTimeout(() => resolve(false), ENABLE_MS) })]).finally(() => clearTimeout(timer))
  if (inTime) return
  dialogs.set(tabId, { type: 'unknown', message: '', unseen: true, at: Date.now() })
  enabled.then(() => { if (dialogs.get(tabId)?.unseen) dialogs.delete(tabId) })
  throw new DialogUnseen()
}

/** Run `work(send)` with the debugger attached to the tab; it detaches when the tab is idle again. */
export async function withDebugger(tabId, work) {
  let entry = tabs.get(tabId)
  if (!entry) tabs.set(tabId, entry = { attached: false, busy: 0, timer: undefined })
  clearTimeout(entry.timer)
  entry.busy += 1
  try {
    await attach(tabId, entry)
    // Held by a dialog the debugger did not see open: commands would wait for its answer.
    if (dialogs.get(tabId)?.unseen) throw new DialogUnseen()
    const send = async (method, params = {}) => {
      try { return await chrome.debugger.sendCommand({ tabId }, method, params) }
      catch (error) {
        if (!/not attached|detached/i.test(String(error?.message))) throw error
        entry.attached = false
        await attach(tabId, entry)
        return chrome.debugger.sendCommand({ tabId }, method, params)
      }
    }
    return await work(send)
  } finally {
    entry.busy -= 1
    if (entry.busy === 0) entry.timer = setTimeout(function idle() {
      if (tabs.get(tabId) !== entry || entry.busy !== 0) return
      // A dialog of the page is open: stay attached so it can be answered.
      if (dialogs.has(tabId)) { entry.timer = setTimeout(idle, IDLE_MS); return }
      tabs.delete(tabId)
      if (entry.attached) chrome.debugger.detach({ tabId }).catch(() => {})
    }, IDLE_MS)
  }
}
