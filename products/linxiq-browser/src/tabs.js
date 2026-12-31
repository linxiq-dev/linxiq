/**
 * Agent sessions and their tabs. Each session (a name the Agent chooses) has one tab in a linxiq tab group.
 * Every operator (an Agent session on this computer: linxiq names it with each call, linxiq.com/operator) has a
 * group of its own, titled with its name and in its colour, so the person sees whose tabs they are; a session's tab
 * is in its operator's group (remembered across updates of the extension). A call without an operator uses the
 * group "linxiq". By default the groups are in
 * the person's current window; with the popup's "separate window" setting each one is in a window of its own that
 * is not brought in front of their work. A person can drag tabs into a group or out of it. The mapping survives a
 * service-worker restart and an update or reload of the extension (storage.local), and ends with the browser.
 *
 * linxiq's scheduler gives a session name to one operator at a time; here a session cannot switch to a tab that
 * another operator's session works in.
 */
import { isAgentBrowser } from './link.js'
const GROUP_TITLE = 'linxiq'
const adoptedStartupTabs = new Set()
const KEY = 'sessions'
const LEFT = 'left' // session → tabs it left behind in the group when a page opened a new tab (closed with it)
const OWNERS = 'owners' // session → operator id
const OPERATORS = 'operators' // operator id → { title, label, color, groupId? }
const ADOPTED = 'adopted' // String(tabId) → { session, operator, label, url, title, attachedAt }
/** The operators' colours (linxiq's coordinator.js COLORS) as tab group colours. */
/** Each kind of Agent its own (products/linxiq-computer/look.js), and the colours a linxiq before 0.10.23 sends. */
const GROUP_COLORS = { '#3d6bff': 'blue', '#8b5cf6': 'purple', '#16a34a': 'green', '#0891b2': 'cyan', '#475569': 'grey', '#db2777': 'pink', '#65a30d': 'green', '#18181b': 'grey', '#64748b': 'grey',
  '#b284ff': 'purple', '#f784aa': 'pink', '#60daae': 'green', '#f4b242': 'orange', '#4ccce0': 'cyan', '#dd71ec': 'pink', '#e85262': 'red', '#b8dc36': 'yellow', '#507eec': 'blue' }
/**
 * chrome.storage.local: { separate: boolean } (the popup sets it); default: the current window, and in an Agent browser
 * (linxiq's own profile for Agents) a window of its own for each Agent, so Agents working at once do not cover each other.
 */
export const WINDOW_KEY = 'tabWindow'
const separateWindow = async () => {
  const saved = (await chrome.storage.local.get(WINDOW_KEY))[WINDOW_KEY]
  return saved ? saved.separate === true : isAgentBrowser()
}
// Everything is kept in storage.local: an update or reload of the extension (it clears storage.session) must leave
// every Agent its session's tab and the groups it made recognized. The operators' groups are checked against their
// titles too, since a group id can come back after the browser restarts. Sessions, their owners and the tabs they
// left end with the browser: tab ids do not carry over, so they are cleared when the browser starts, before any call.
const SESSION_KEYS = [KEY, LEFT, OWNERS, ADOPTED]
let started = Promise.resolve()
chrome.runtime.onStartup.addListener(() => { started = chrome.storage.local.remove(SESSION_KEYS).catch(() => {}) })
const stored = async key => { await started; return (await chrome.storage.local.get(key))[key] ?? {} }
const store = async (key, value) => { await started; await chrome.storage.local.set({ [key]: value }) }

/**
 * The operator of a call, from linxiq's linxiq.com/operator { id, label, color, assistant, task }; undefined
 * without one (an older linxiq, a call from elsewhere).
 */
export function operatorOf(meta) {
  if (!meta || typeof meta.id !== 'string' || !/^[0-9a-f]{8}$/.test(meta.id)) return undefined
  const who = String(meta.assistant || meta.controller || 'Agent').trim().slice(0, 24)
  const task = typeof meta.task === 'string' ? meta.task.trim() : ''
  return { id: meta.id, label: String(meta.label || who).slice(0, 80), title: task ? `${who} · ${[...task].length > 10 ? `${[...task].slice(0, 9).join('')}…` : task}` : who,
    color: typeof meta.color === 'string' && /^#[0-9a-f]{6}$/i.test(meta.color) ? meta.color.toLowerCase() : undefined }
}

/** A call of `op` on `session`: the session is its (linxiq gave it the name), and its group follows its name. */
export async function claim(session, op) {
  if (!op) return
  const owners = await stored(OWNERS)
  if (owners[session] !== op.id) { owners[session] = op.id; await store(OWNERS, owners) }
  const operators = await stored(OPERATORS), known = operators[op.id], now = Date.now()
  if (known?.title === op.title && known?.label === op.label && known?.color === op.color && now - (known.at ?? 0) < 3_600_000) return
  operators[op.id] = { ...known, title: op.title, label: op.label, color: op.color, at: now }
  // Operators not seen for a week are forgotten (their groups are the person's tabs by then).
  for (const [id, item] of Object.entries(operators)) if (now - (item.at ?? 0) > 7 * 86_400_000) delete operators[id]
  await store(OPERATORS, operators)
  if (known?.groupId !== undefined && known.title !== op.title) await chrome.tabGroups.update(known.groupId, { title: op.title }).catch(() => {})
}

/** The ids of the linxiq groups now (the operators' and the plain "linxiq" one). */
async function ourGroups() {
  const operators = Object.values(await stored(OPERATORS)).filter(item => item.groupId !== undefined)
  const ours = group => group.title === GROUP_TITLE || operators.some(item => item.groupId === group.id && (item.title === undefined || item.title === group.title))
  return new Set((await chrome.tabGroups.query({})).filter(ours).map(item => item.id))
}

/** Who works in a tab: { session, operator (id), label } of the session bound to it, if any. */
export async function holderOf(tabId) {
  const map = await sessions(), owners = await stored(OWNERS), operators = await stored(OPERATORS), adopted = await stored(ADOPTED)
  const adoptedInfo = adopted[String(tabId)]
  const session = Object.keys(map).find(name => map[name] === tabId) ?? adoptedInfo?.session
  if (!session) return undefined
  const operator = owners[session] ?? adoptedInfo?.operator ?? undefined
  return { session, operator, label: (operator ? operators[operator]?.label : undefined) ?? adoptedInfo?.label ?? undefined, adopted: Boolean(adoptedInfo) }
}

export async function isAdoptedTab(tabId) {
  if (!Number.isInteger(tabId)) return false
  const adopted = await stored(ADOPTED)
  return Boolean(adopted[String(tabId)])
}

export async function adoptedEntry(tabId) {
  if (!Number.isInteger(tabId)) return undefined
  const adopted = await stored(ADOPTED)
  return adopted[String(tabId)]
}

export async function adoptedSessions() {
  const adopted = await stored(ADOPTED)
  return Object.entries(adopted).map(([id, info]) => ({ tabId: Number(id), ...info })).filter(item => Number.isInteger(item.tabId))
}

/**
 * Binds an existing user tab to `session` IN PLACE after explicit owner authorization.
 * Never moves the tab to another window/group, never reloads, never navigates, never switches active tab.
 */
export async function adoptTab(session, tabId, { operator, label } = {}) {
  const id = Number(tabId)
  if (!Number.isInteger(id) || id < 0) throw new Error('attach takes a valid integer tabId (from tabs with all: true)')
  const tab = await chrome.tabs.get(id).catch(() => undefined)
  if (!tab) throw new Error('No tab with that tabId; list them with tabs (all: true)')
  const holder = await holderOf(tab.id), owners = await stored(OWNERS), mine = operator ?? owners[session]
  if (holder && holder.session !== session && (!mine || !holder.operator || holder.operator !== mine)) {
    throw new Error(`该标签页已被其他会话或助手占用（${holder.label ?? holder.session}），无法绑定。`)
  }
  const map = await sessions()
  // If this session previously adopted a different tab, unbind the previous adopted record cleanly (never closing it).
  const adopted = await stored(ADOPTED)
  const prevTabId = map[session]
  if (prevTabId !== undefined && prevTabId !== tab.id && adopted[String(prevTabId)]?.session === session) {
    delete adopted[String(prevTabId)]
  }
  map[session] = tab.id
  adopted[String(tab.id)] = {
    session,
    operator: mine ?? null,
    label: label ?? null,
    url: tab.url ?? '',
    title: tab.title ?? '',
    attachedAt: Date.now(),
  }
  await save(map)
  await store(ADOPTED, adopted)
  return tab
}

/**
 * Releases `session` from its bound tab WITHOUT closing the tab.
 * Works for adopted user tabs (and also cleans up session mapping if called explicitly).
 */
export async function detachSession(session) {
  const map = await sessions(), adopted = await stored(ADOPTED), owners = await stored(OWNERS)
  const tabId = map[session]
  let detached = false
  let resolvedTabId = tabId
  if (tabId !== undefined) {
    delete map[session]
    detached = true
  }
  for (const [key, entry] of Object.entries(adopted)) {
    if (entry?.session === session || (tabId !== undefined && Number(key) === tabId)) {
      if (resolvedTabId === undefined) resolvedTabId = Number(key)
      delete adopted[key]
      detached = true
    }
  }
  if (owners[session] !== undefined) delete owners[session]
  await save(map)
  await store(ADOPTED, adopted)
  await store(OWNERS, owners)
  return { detached, ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}) }
}

/** Immediately revokes owner authorization for an adopted user tab (triggered from popup「撤销授权」). */
export async function revokeAdoptedTab(tabId) {
  const id = Number(tabId)
  if (!Number.isInteger(id)) return { revoked: false }
  const map = await sessions(), adopted = await stored(ADOPTED), owners = await stored(OWNERS)
  const entry = adopted[String(id)]
  const session = entry?.session ?? Object.keys(map).find(name => map[name] === id)
  if (!entry && !session) return { revoked: false }
  delete adopted[String(id)]
  if (session) {
    if (map[session] === id) delete map[session]
    delete owners[session]
  }
  await save(map)
  await store(ADOPTED, adopted)
  await store(OWNERS, owners)
  return { revoked: true, tabId: id, session }
}

const sessions = () => stored(KEY)
const save = map => store(KEY, map)

/**
 * A page of a session that opens a new tab (window.open, a link with target=_blank; 12306's search
 * does this) moves the session to the new tab: it joins the group and the session follows it, the old
 * tab stays. The next result of the session says so (takeFollowNote).
 */
const opened = new Map() // opener tab ID → promise of the note, set as soon as the new tab exists
chrome.tabs.onCreated.addListener(tab => {
  if (tab.openerTabId === undefined) return
  opened.set(tab.openerTabId, (async () => {
    const map = await sessions()
    const session = Object.keys(map).find(name => map[name] === tab.openerTabId)
    if (!session) return undefined
    const opener = await chrome.tabs.get(tab.openerTabId).catch(() => undefined)
    const adopted = await stored(ADOPTED)
    if (adopted[String(tab.openerTabId)]) return undefined
    if (opener && (await ourGroups()).has(opener.groupId)) await chrome.tabs.group({ groupId: opener.groupId, tabIds: [tab.id] }).catch(() => {})
    map[session] = tab.id; await save(map)
    const left = await stored(LEFT)
    left[session] = [...(left[session] ?? []), tab.openerTabId].slice(-20); await store(LEFT, left)
    return `The page opened a new tab; session ${session} now works in it (the previous tab stays open in the group).`
  })())
})
/** The note when the tab opened a new tab the session now follows (waiting for the move to finish). */
export async function takeFollowNote(tabId) {
  const pending = opened.get(tabId)
  if (!pending) return undefined
  opened.delete(tabId)
  return pending.catch(() => undefined)
}

/** The group of an operator (its own), or the plain "linxiq" group for a call without one. */
async function group(operatorId) {
  if (operatorId) {
    const known = (await stored(OPERATORS))[operatorId]
    if (known?.groupId === undefined) return undefined
    const found = await chrome.tabGroups.get(known.groupId).catch(() => undefined)
    return found && (known.title === undefined || found.title === known.title) ? found : undefined
  }
  const [found] = await chrome.tabGroups.query({ title: GROUP_TITLE })
  return found
}

/** The session working in a tab, if any. */
export async function sessionOfTab(tabId) {
  const map = await sessions()
  return Object.keys(map).find(name => map[name] === tabId)
}

/** The tab of a session, or undefined when it has none (or its tab was closed, left the group, or had adoption revoked). */
export async function sessionTab(session) {
  const map = await sessions(), tabId = map[session]
  if (tabId === undefined) return undefined
  const adopted = await stored(ADOPTED)
  try {
    const tab = await chrome.tabs.get(tabId)
    if ((await ourGroups()).has(tab.groupId) || adopted[String(tab.id)]?.session === session) return tab
  } catch { /* closed */ }
  delete map[session]; await save(map)
  if (adopted[String(tabId)]?.session === session) { delete adopted[String(tabId)]; await store(ADOPTED, adopted) }
  return undefined
}

/** The person's current browser window, or undefined when none is open. */
/** The person's current normal window; undefined when the browser has none open (it runs in the background). */
async function currentWindow() {
  try {
    if (!(await chrome.windows.getAll({ windowTypes: ['normal'] })).length) return undefined
    const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
    return window?.type === 'normal' ? window : undefined
  } catch { return undefined }
}

/**
 * The group where the setting wants it: moved into the current window when the group has a window of
 * its own (and the setting is the current window), or out into a new unfocused window when it shares
 * one with the person's tabs (and the setting is a separate window). Undefined when there is no group.
 */
async function placedGroup(existing) {
  if (!existing) return undefined
  const separate = await separateWindow()
  const others = (await chrome.tabs.query({ windowId: existing.windowId })).some(tab => tab.groupId !== existing.id)
  if (!separate && !others) {
    const current = await currentWindow()
    if (current && current.id !== existing.windowId) await chrome.tabGroups.move(existing.id, { windowId: current.id, index: -1 })
  } else if (separate && others) {
    const window = await chrome.windows.create({ focused: false, type: 'normal' })
    const blank = window.tabs?.[0]
    await chrome.tabGroups.move(existing.id, { windowId: window.id, index: -1 })
    if (blank) await chrome.tabs.remove(blank.id).catch(() => {})
  }
  return chrome.tabGroups.get(existing.id).catch(() => undefined)
}

// Only the sole untouched tab of a dedicated Agent window can be adopted.
export async function startupTab(windowId) {
  const tabs = await chrome.tabs.query({ windowId })
  if (tabs.length !== 1) return
  const [tab] = tabs
  const blank = url => !url || ['about:blank', 'chrome://newtab/', 'edge://newtab/'].includes(url)
  if (Number.isInteger(tab.id) && tab.groupId === -1 && !tab.pinned &&
      (tab.url || tab.pendingUrl) && blank(tab.url) && blank(tab.pendingUrl) &&
      !Object.values(await sessions()).includes(tab.id)) return tab
}

/** A new tab for the session in its operator's group (creating the group the first time, where the setting says). */
export async function openTab(session, url) {
  const operatorId = (await stored(OWNERS))[session], operators = await stored(OPERATORS), operator = operatorId ? operators[operatorId] : undefined
  const existing = await placedGroup(await group(operatorId))
  let tab
  if (existing) {
    tab = await chrome.tabs.create({ windowId: existing.windowId, url, active: true })
    await chrome.tabs.group({ groupId: existing.id, tabIds: [tab.id] })
  } else {
    const separate = await separateWindow()
    const current = await currentWindow()
    const blank = isAgentBrowser() && current ? await startupTab(current.id) : undefined
    if (blank && !adoptedStartupTabs.has(blank.id)) {
      adoptedStartupTabs.add(blank.id)
      try { tab = await chrome.tabs.update(blank.id, { url, active: true }) }
      catch (error) { adoptedStartupTabs.delete(blank.id); throw error }
    } else if (current && !separate) tab = await chrome.tabs.create({ windowId: current.id, url, active: true })
    else tab = (await chrome.windows.create({ url, focused: false, type: 'normal' })).tabs[0]
    const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } })
    await chrome.tabGroups.update(groupId, { title: operator?.title ?? GROUP_TITLE, color: GROUP_COLORS[operator?.color] ?? 'purple' })
    if (operator) { operators[operatorId] = { ...operator, groupId }; await store(OPERATORS, operators) }
  }
  const map = await sessions(); map[session] = tab.id; await save(map)
  return tab
}

/** Move the session to another tab of the group (one from listTabs). */
export async function bindSession(session, tabId) {
  const id = Number(String(tabId ?? '').replace(/^@?t/i, ''))
  if (!Number.isInteger(id) || id < 0) throw new Error('switch takes tabId: the number of a tab from the tabs action')
  const tab = await chrome.tabs.get(id).catch(() => undefined)
  if (!tab || !(await ourGroups()).has(tab.groupId)) throw new Error('switch takes a tabId of a linxiq group (see tabs)')
  const holder = await holderOf(tab.id), mine = (await stored(OWNERS))[session]
  if (holder && holder.session !== session && holder.operator && holder.operator !== mine) throw new Error(`That tab is another operator's (${holder.label ?? 'another Agent'}); it was not switched to. Open a tab of your own with open.`)
  const map = await sessions(); map[session] = tab.id; await save(map)
  return tab
}

/**
 * Ungroup a tab if it belongs to one of our linxiq groups and is the last tab remaining in that group,
 * so Chromium does not archive the emptied group into Saved Tab Groups / bookmarks bar on close.
 * Returns the saved group metadata so it can be restored if a `beforeunload` dialog keeps the tab open.
 */
async function ungroupIfLastInOurGroup(tabId, groups) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!tab || tab.groupId === undefined || tab.groupId === -1 || !groups.has(tab.groupId)) return null
  const peers = await chrome.tabs.query({ groupId: tab.groupId }).catch(() => [])
  if (peers.length > 1) return null
  const meta = await chrome.tabGroups.get(tab.groupId).catch(() => undefined)
  await chrome.tabs.ungroup(tabId).catch(() => {})
  return meta ? { title: meta.title, color: meta.color, windowId: tab.windowId } : { windowId: tab.windowId }
}

async function regroupAfterCancel(tabId, meta) {
  if (!meta) return
  try {
    const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: meta.windowId } })
    await chrome.tabGroups.update(groupId, { ...(meta.title ? { title: meta.title } : {}), ...(meta.color ? { color: meta.color } : {}) })
  } catch { /* best effort */ }
}

/** Ungroup all tabs in linxiq groups (used before graceful window close so Chromium doesn't archive them). */
export async function ungroupAllOurGroups() {
  const groups = await ourGroups().catch(() => new Set())
  if (!groups.size) return 0
  const tabs = (await Promise.all([...groups].map(groupId => chrome.tabs.query({ groupId }).catch(() => [])))).flat()
  const ids = tabs.map(t => t.id).filter(Number.isInteger)
  if (ids.length) await chrome.tabs.ungroup(ids).catch(() => {})
  return ids.length
}

/**
 * End the session: its tab and the tabs it left behind (pages that opened a new tab) close, unless another session
 * uses them. `closeTab(tabId)` closes one tab and answers { closed } or, when its page asks before leaving,
 * { dialog } / { unseen }: then the session stays, working in that tab, until the dialog is answered (dialog), and
 * the answer is { closed: false, tabId, ... } with what the page asked. After a "leave" answer, closing the session
 * again goes on with what is left. → { closed: true } when the session is gone.
 */
export async function closeSession(session, closeTab = async tabId => { await chrome.tabs.remove(tabId).catch(() => {}); return { closed: true } }) {
  const groups = await ourGroups()
  const tab = await sessionTab(session)
  // Safety invariant (P3-2): an adopted user tab is NEVER closed by close or detach — unbind only.
  if (tab && await isAdoptedTab(tab.id)) {
    const detached = await detachSession(session)
    const left = await stored(LEFT); if (left[session]) { delete left[session]; await store(LEFT, left) }
    return { closed: true, detached: true, tabId: detached.tabId ?? tab.id }
  }
  if (tab) {
    const ungrouped = await ungroupIfLastInOurGroup(tab.id, groups)
    const outcome = await closeTab(tab.id)
    if (!outcome.closed) {
      await regroupAfterCancel(tab.id, ungrouped)
      return { ...outcome, closed: false, tabId: tab.id }
    }
  }
  const left = await stored(LEFT), behind = left[session] ?? []
  const map = await sessions()
  const used = new Set(Object.entries(map).filter(([name]) => name !== session).map(([, id]) => id))
  for (const id of behind) {
    if (used.has(id) || await isAdoptedTab(id)) continue
    const old = await chrome.tabs.get(id).catch(() => undefined)
    if (!old || !groups.has(old.groupId)) continue
    const ungrouped = await ungroupIfLastInOurGroup(id, groups)
    const outcome = await closeTab(id)
    // This tab asks before leaving: the session works in it until the answer.
    if (!outcome.closed) {
      await regroupAfterCancel(id, ungrouped)
      map[session] = id; await save(map); return { ...outcome, closed: false, tabId: id }
    }
  }
  delete map[session]; await save(map)
  delete left[session]; await store(LEFT, left)
  const owners = await stored(OWNERS); delete owners[session]; await store(OWNERS, owners)
  return { closed: true }
}

/**
 * How a linxiq tab is shown to the operator of `asking` (a session name): its own sessions by name, another
 * operator's tab by that operator (it can be read, not switched to). Without `asking`: every session by name.
 */
async function marker(asking) {
  const map = await sessions(), owners = await stored(OWNERS), operators = await stored(OPERATORS), mine = asking === undefined ? undefined : owners[asking]
  const byTab = Object.fromEntries(Object.entries(map).map(([name, id]) => [id, name]))
  return tabId => {
    const session = byTab[tabId]
    if (session === undefined) return { session: null }
    const owner = owners[session]
    if (asking === undefined || !owner || owner === mine) return { session }
    return { session: null, operator: operators[owner]?.label ?? 'another Agent' }
  }
}

/** Every tab of the browser (all windows), for reading: linxiq groups' and adopted user tabs are marked with their session. */
export async function allTabs(asking) {
  const groups = await ourGroups(), mark = await marker(asking), adopted = await stored(ADOPTED)
  return (await chrome.tabs.query({})).filter(tab => tab.id !== undefined).map(tab => {
    const isGroup = groups.has(tab.groupId)
    const isAdopted = Boolean(adopted[String(tab.id)])
    return {
      tabId: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title, active: tab.active,
      ...(tab.discarded ? { asleep: true } : {}),
      ...(isGroup ? { group: true, ...mark(tab.id) } : {}),
      ...(isAdopted ? { adopted: true, ...mark(tab.id) } : {}),
    }
  })
}

/** Tabs of the linxiq groups plus adopted user tabs, with the session each belongs to (another operator's: by that operator). */
export async function listTabs(asking) {
  const groups = await ourGroups(), mark = await marker(asking), adopted = await stored(ADOPTED)
  const seen = new Set()
  const tabs = []
  for (const tab of (await Promise.all([...groups].map(groupId => chrome.tabs.query({ groupId })))).flat()) {
    if (tab.id === undefined || seen.has(tab.id)) continue
    seen.add(tab.id)
    tabs.push({ tabId: tab.id, ...mark(tab.id), url: tab.url, title: tab.title, active: tab.active, ...(adopted[String(tab.id)] ? { adopted: true } : {}) })
  }
  for (const key of Object.keys(adopted)) {
    const id = Number(key)
    if (!Number.isInteger(id) || seen.has(id)) continue
    const tab = await chrome.tabs.get(id).catch(() => undefined)
    if (!tab) continue
    seen.add(id)
    tabs.push({ tabId: tab.id, ...mark(tab.id), adopted: true, url: tab.url, title: tab.title, active: tab.active })
  }
  return tabs
}

/** Make the tab the visible one of its window (input goes to a page that is shown). */
export async function show(tab) {
  if (!tab.active) await chrome.tabs.update(tab.id, { active: true })
}

// The top document of each tab: when it was committed and when it was parsed (DOMContentLoaded).
const documents = new Map() // tabId → { committed, ready }
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => { if (frameId === 0) documents.set(tabId, { committed: Date.now(), ready: 0 }) })
chrome.webNavigation.onDOMContentLoaded.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return
  const entry = documents.get(tabId)
  if (entry) entry.ready = Date.now(); else documents.set(tabId, { committed: 0, ready: Date.now() })
})
chrome.tabs.onRemoved.addListener(tabId => {
  documents.delete(tabId)
  navigations.delete(tabId)
  adoptedStartupTabs.delete(tabId)
  void (async () => {
    const adopted = await stored(ADOPTED)
    if (!adopted[String(tabId)]) return
    const entry = adopted[String(tabId)]
    delete adopted[String(tabId)]
    await store(ADOPTED, adopted)
    const map = await sessions()
    if (entry?.session && map[entry.session] === tabId) {
      delete map[entry.session]
      await save(map)
    }
  })().catch(() => {})
})
// When each tab's top frame last started to go to another page (a tab whose pictures still load is "loading" too).
const navigations = new Map() // tabId → time
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => { if (frameId === 0) navigations.set(tabId, Date.now()) })
/** Whether the tab's top frame started to go to another page since `since`. */
export const navigatedSince = (tabId, since) => (navigations.get(tabId) ?? 0) >= since

/**
 * Until the tab's page can be used, at most `ms`: its document parsed (DOMContentLoaded) since `since`, or the whole
 * page loaded. Pictures and other slow parts of a page do not hold it (loaded waits for them). True when it did.
 */
export function ready(tabId, since, ms = 15_000) {
  return new Promise(resolve => {
    let done = false
    const finish = value => {
      if (done) return
      done = true; clearTimeout(timer); clearInterval(poll)
      chrome.webNavigation.onDOMContentLoaded.removeListener(parsed); chrome.tabs.onUpdated.removeListener(updated)
      resolve(value)
    }
    const parsed = details => { if (details.tabId === tabId && details.frameId === 0) finish(true) }
    const updated = (id, change) => { if (id === tabId && change.status === 'complete') finish(true) }
    const check = () => {
      const entry = documents.get(tabId)
      if (entry?.ready && entry.ready >= since && entry.ready >= entry.committed) { finish(true); return }
      chrome.tabs.get(tabId).then(tab => { if (tab.status === 'complete') finish(true) }, () => finish(false))
    }
    chrome.webNavigation.onDOMContentLoaded.addListener(parsed); chrome.tabs.onUpdated.addListener(updated)
    const timer = setTimeout(() => finish(false), ms), poll = setInterval(check, 250)
    check()
  })
}

/** Wait until the tab finished loading, at most `ms`; true when it did. */
export function loaded(tabId, ms = 15_000) {
  return new Promise(resolve => {
    let done = false, timer, poll
    const finish = value => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer); clearInterval(poll); resolve(value) }
    const listener = (id, change) => { if (id === tabId && change.status === 'complete') finish(true) }
    const check = () => chrome.tabs.get(tabId).then(tab => { if (tab.status === 'complete') finish(true) }, () => finish(false))
    timer = setTimeout(() => finish(false), ms)
    chrome.tabs.onUpdated.addListener(listener)
    // The event can come before this listener (a fast page): ask for the state too, now and then.
    check(); poll = setInterval(check, 250)
  })
}

const KEEPALIVE_URLS_KEY = 'keepaliveUrls'

function originOfUrl(url) {
  try {
    const u = new URL(String(url ?? ''))
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin.toLowerCase() : ''
  } catch { return '' }
}

/**
 * Discard inactive non-keepalive tabs inside an Agent browser to reclaim renderer RAM while preserving
 * tab strips and login cookies. Protects active, pinned, audible, and keepalive-URL-matched normal tabs.
 */
export async function discardIdleTabs({ idleMs = 10 * 60_000, preserveUrls, agent = isAgentBrowser() } = {}) {
  if (!agent) return []
  let urls = Array.isArray(preserveUrls) ? preserveUrls : null
  if (!urls) {
    const saved = await chrome.storage.local.get(KEEPALIVE_URLS_KEY).catch(() => ({}))
    urls = Array.isArray(saved?.[KEEPALIVE_URLS_KEY]) ? saved[KEEPALIVE_URLS_KEY] : []
  }
  const protectedOrigins = new Set(urls.map(originOfUrl).filter(Boolean))
  const cutoff = Date.now() - Math.max(60_000, idleMs)
  const discarded = []
  const all = await chrome.tabs.query({ discarded: false })
  for (const tab of all) {
    if (!tab.id || tab.active || tab.pinned || tab.audible) continue
    const tabOrigin = originOfUrl(tab.url)
    if (tabOrigin && protectedOrigins.has(tabOrigin)) continue
    if (typeof tab.lastAccessed === 'number' && tab.lastAccessed > cutoff) continue
    try { await chrome.tabs.discard(tab.id); discarded.push(tab.id) } catch { /* tab cannot be discarded */ }
  }
  return discarded
}
