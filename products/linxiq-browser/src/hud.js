/**
 * Who operates a tab, shown outside the page: the extension's toolbar button on that tab (a badge "AI" in the
 * operator's colour, "!" when the person is asked or holds the tab; its tooltip says who and the last steps) and
 * its popup, which lists the operated tabs with the person's buttons:
 *
 *   停止       the person takes the tab over: the Agent's writes on it are refused until 交还
 *   暂停/继续  the Agent waits and nobody operates (the same pause as a controller's screen dock)
 *   交还       give the tab back to the Agent (it is woken)
 *   终止远控   end this remote control: every hold ends and each controller's next call is told (device.js)
 *
 * Nothing is put into the page: no element, attribute or style of the extension (sites such as Google Flow count a
 * page an extension changed against the person). The linxiq computer shows the operators on its screen as well.
 */
import { screens, TARGET, screenOf } from './screen.js'
import { sessionTab, sessionOfTab } from './tabs.js'

const SHOW_MS = 30_000 // after the last step, as on a computer (core/device-tools/control.js AGENT_ACTIVE_MS)
const ENDED_SHOW_MS = 8_000
export const OWNER = 'owner:local'
export const OWNER_PAUSE = 'owner:pause'
export const LOCAL_PERSON = '本机用户'

const sessions = new Map() // session → { by, assistant, at, running: label?, last: { label, ok, at }?, tabId (shown on) }
let ended = null // { at } after 终止 (any source), so the HUD says so briefly

const short = label => [...String(label)].length > 12 ? `${[...String(label)].slice(0, 11).join('')}…` : String(label)

/** The step bar: the two steps before and the current one, oldest first. */
function steps(status, entry, lead) {
  const recent = (status.agent.recent ?? []).map(step => ({ label: step.label, ok: step.ok !== false }))
  const running = entry?.running ?? (status.agent.running ? status.agent.step : undefined)
  // Not running: the last call, a read (snapshot, screenshot) when it came after the last write.
  const read = entry?.last && entry.last.at > (status.agent.lastStepAt ?? 0) ? { label: entry.last.label, ok: entry.last.ok } : undefined
  const current = running ? { label: running, running: true } : read ?? recent.pop()
  const parts = recent.slice(-2).map(step => step.ok ? short(step.label) : `✗ ${short(step.label)}`)
  if (current) parts.push(current.running ? `正在：${current.label}` : current.ok ? `刚才：${current.label}` : `✗ ${current.label}`)
  return parts.length ? `${lead}${parts.join(' → ')}` : ''
}

/** What a session shows now, or null for none (the shape show() takes). */
export function model(session, status, entry, now = Date.now()) {
  // The operator's name from linxiq's scheduler (assistant · task), else the controller and its assistant.
  const who = entry?.who ?? (entry?.by ? `${entry.by} 的 ${entry.assistant ?? 'Agent'}` : entry?.assistant ?? 'Agent')
  const button = (label, action, enabled, color) => ({ label, action, enabled, color })
  const controls = ({ stop, paused, handBack }) => [
    button('停止', 'interrupt', stop, '#d32f2f'),
    paused ? button('继续', 'handback', true, '#1496af') : button('暂停', 'hold', stop, '#8a4fd1'),
    button('交还', 'handback', handBack, '#1496af'),
    button('终止远控', 'terminate', true, '#782222'),
  ]
  const shown = (fields, until = now + 24 * 3600_000) => ({ session, ...fields, ...(entry?.color ? { color: entry.color } : {}), until })
  // After 终止, until a new call of the Agent (its first is told; the one after works again).
  if (ended && now - ended.at < ENDED_SHOW_MS && entry && !entry.running && (entry.at ?? 0) < ended.at) return shown({ attention: true, title: '已终止远程控制', detail: '主控已断开；Agent 下次调用会被告知远控已终止', buttons: [] }, ended.at + ENDED_SHOW_MS)
  const human = status.holder === 'human' ? status.human : undefined
  if (human?.viewer === OWNER) return shown({ attention: true, title: '你正在操作这个标签页', detail: `${who} 已停下；操作完点“交还”让它继续`, buttons: controls({ stop: false, paused: false, handBack: true }) })
  if (human?.paused) {
    const paused = entry?.by && human.from === entry.by ? entry.assistant ?? 'Agent' : who
    const title = human.from === LOCAL_PERSON ? `你暂停了 ${paused}` : `${human.from ?? '主控'} 暂停了 ${paused}`
    return shown({ attention: true, title, detail: `${steps(status, entry, '暂停前：')}${steps(status, entry, '') ? '  ' : ''}点“继续”让它接着做`, buttons: controls({ stop: true, paused: true, handBack: false }) })
  }
  if (status.handoff) return shown({ attention: true, title: `${who} 请你帮忙`, detail: status.handoff.reason || '需要你在这个标签页上完成一步，点“停止”后操作', buttons: controls({ stop: true, paused: false, handBack: false }) })
  if (human) return shown({ attention: true, title: `${human.from ?? '有人'} 正在远程操作这个标签页`, detail: '点“停止”收回控制', buttons: controls({ stop: true, paused: false, handBack: false }) })
  const last = Math.max(entry?.at ?? 0, status.agent.lastStepAt ?? 0)
  if (entry?.running || status.agent.running || now - last < SHOW_MS) {
    return shown({ attention: false, running: Boolean(entry?.running || status.agent.running), title: `${who} 正在操作这个标签页`, detail: steps(status, entry, '') || '操作期间请先不要动这个标签页', buttons: controls({ stop: true, paused: false, handBack: false }) }, entry?.running || status.agent.running ? now + 24 * 3600_000 : last + SHOW_MS)
  }
  return null
}

const DEFAULT_TITLE = '灵栖 linxiq'
const timers = new Map() // tabId → timer that takes the badge off when its view ends

/** Show a view (or none, for null) on the extension's toolbar button for that tab: badge, colour and tooltip. */
async function show(tabId, view) {
  clearTimeout(timers.get(tabId)); timers.delete(tabId)
  const live = view && view.until > Date.now()
  try {
    await chrome.action.setBadgeText({ tabId, text: live ? (view.attention ? '!' : 'AI') : '' })
    await chrome.action.setTitle({ tabId, title: live ? [view.title, view.detail].filter(Boolean).join('\n') : DEFAULT_TITLE })
    if (!live) return
    await chrome.action.setBadgeBackgroundColor({ tabId, color: view.attention ? '#e88c20' : /^#[0-9a-f]{6}$/i.test(view.color ?? '') ? view.color : '#14a0b8' })
    await chrome.action.setBadgeTextColor?.({ tabId, color: '#ffffff' })
    timers.set(tabId, setTimeout(() => { void show(tabId, null) }, Math.min(view.until - Date.now(), 2 ** 31 - 1)))
  } catch { /* the tab is gone */ }
}

/** Show the state of a session on its tab now (and take it off a tab the session left). */
export async function refresh(session) {
  const entry = sessions.get(session)
  const tab = await sessionTab(session).catch(() => undefined)
  const view = tab ? model(session, screens.status(TARGET, screenOf(session)), entry) : null
  if (entry?.tabId !== undefined && entry.tabId !== tab?.id) await show(entry.tabId, null)
  if (!tab) return
  if (view || entry?.tabId === tab.id) await show(tab.id, view)
  if (entry) entry.tabId = view ? tab.id : undefined
  else if (view) sessions.set(session, { at: 0, tabId: tab.id })
}

/** The operated tabs with what they show, for the popup: [{ tabId, page, title, detail, attention, color, buttons }]. */
export async function list() {
  const shown = []
  for (const [session, entry] of sessions) {
    if (entry.tabId === undefined) continue
    const view = model(session, screens.status(TARGET, screenOf(session)), entry)
    if (!view || view.until <= Date.now()) continue
    const tab = await chrome.tabs.get(entry.tabId).catch(() => undefined)
    if (tab) shown.push({ tabId: tab.id, page: tab.title || tab.url || '', title: view.title, detail: view.detail, attention: view.attention === true, color: view.color, buttons: view.buttons })
  }
  return shown
}

/** Every session with a HUD or a hold (after any change of the arbitration). */
export async function refreshAll() {
  const names = new Set(sessions.keys())
  for (const [key, state] of screens.screens) if (state.holder === 'human') names.add(key.split('|')[1].replace(/^browser:/, ''))
  for (const session of names) await refresh(session)
}

/** An Agent call on a session begins (who and what, from the call) and ends. */
export async function begin(session, { by, assistant, label, who, color }) {
  const entry = sessions.get(session) ?? {}
  sessions.set(session, { ...entry, by: by ?? entry.by, assistant: assistant ?? entry.assistant, who: who ?? entry.who, color: color ?? entry.color, at: Date.now(), running: label })
  await refresh(session)
}
export async function end(session, ok = true) {
  const entry = sessions.get(session)
  if (entry) { if (entry.running) entry.last = { label: entry.running, ok, at: Date.now() }; entry.running = undefined; entry.at = Date.now() }
  await refresh(session)
}

/** 终止 happened (from here or a controller): the HUDs say so briefly, then go. */
export async function remoteControlEnded() {
  ended = { at: Date.now() }
  await refreshAll()
  setTimeout(() => { void refreshAll() }, ENDED_SHOW_MS + 200)
}

/** A button of the popup for an operated tab: act on the session of that tab. `terminate` is device.js's 终止. */
export async function press(tabId, action, terminate) {
  const session = await sessionOfTab(tabId)
  if (!session || sessions.get(session)?.tabId !== tabId) throw new Error('这个标签页现在没有助手在操作')
  const screen = screenOf(session)
  if (action === 'interrupt') await screens.take(TARGET, screen, { viewer: OWNER, from: LOCAL_PERSON })
  else if (action === 'hold') await screens.take(TARGET, screen, { viewer: OWNER_PAUSE, from: LOCAL_PERSON, paused: true })
  else if (action === 'handback') screens.release(TARGET, screen, {})
  else if (action === 'terminate') await terminate()
  else throw new Error('Unknown HUD action')
  await refresh(session)
  return { done: action }
}

// Any change of the arbitration (a controller's pause, a takeover from a view, a handback) shows the new state.
void (async () => {
  for (;;) {
    const version = screens.version
    await screens.wait(version, 25_000)
    if (screens.version !== version) await refreshAll().catch(() => {})
  }
})()
// A tab that loads another page keeps its state on the toolbar button.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return
  for (const [session, entry] of sessions) if (entry.tabId === tabId) void refresh(session)
})
