/**
 * Who operates a tab, shown outside the page: the extension's toolbar button on that tab (a badge "AI" in the
 * operator's colour, "!" when the person is asked or holds the tab; its tooltip says who and the last steps) and
 * its popup, which lists the operated tabs with the person's buttons:
 *
 *   接管        the person takes this tab and its pending help step
 *   交还给 AI   give the tab back to the Agent
 *   终止远控   end this remote control: every hold ends and each controller's next call is told (device.js)
 *
 * Nothing is put into the page: no element, attribute or style of the extension (sites such as Google Flow count a
 * page an extension changed against the person). The linxiq computer shows the operators on its screen as well.
 */
import { screens, TARGET, screenOf } from './screen.js'
import { adoptedSessions, isAdoptedTab, sessionTab, sessionOfTab } from './tabs.js'
import { handoffFor } from './handoff.js'

const SHOW_MS = 30_000 // after the last step, as on a computer (core/device-tools/control.js AGENT_ACTIVE_MS)
const ENDED_SHOW_MS = 8_000
export const OWNER = 'owner:local'
export const LOCAL_PERSON = '本机用户'

const sessions = new Map() // session → { by, assistant, at, running: label?, last: { label, ok, at }?, tabId (shown on) }
const pendingAttaches = new Map() // promptId → { id, tabId, session, agent, reason, url, title, expiresAt, timer, resolve }
let ended = null // { at } after 终止 (any source), so the HUD says so briefly

/** Requests owner approval inside the extension popup + toolbar `!` badge to attach an existing user tab. */
export function requestAttachPrompt({ id, tabId, session, agent, reason, url, title, timeoutMs = 120_000 }) {
  const promptId = String(id || `attach-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const expiresAt = Date.now() + Math.max(5_000, Number(timeoutMs) || 120_000)
  return new Promise(resolve => {
    const finish = result => {
      const item = pendingAttaches.get(promptId)
      if (!item) return
      clearTimeout(item.timer)
      pendingAttaches.delete(promptId)
      void refreshTabBadge(item.tabId)
      resolve(result)
    }
    const timer = setTimeout(() => finish({ approved: false, source: 'expired' }), Math.max(5_000, expiresAt - Date.now()))
    pendingAttaches.set(promptId, {
      id: promptId,
      tabId: Number(tabId),
      session: String(session ?? ''),
      agent: String(agent || 'Agent').slice(0, 64),
      reason: String(reason || '').slice(0, 300),
      url: String(url || ''),
      title: String(title || ''),
      expiresAt,
      timer,
      finish,
    })
    void show(Number(tabId), {
      attention: true,
      title: `${String(agent || 'Agent')} 请求操作此标签页`,
      detail: String(reason || '点开扩展图标允许或拒绝'),
      until: expiresAt,
    })
  })
}

export function decideAttachPrompt(id, approve) {
  const item = pendingAttaches.get(String(id ?? ''))
  if (!item) throw new Error('该授权请求已过期或已在别处处理')
  item.finish({ approved: approve === true, source: 'popup' })
  return { ok: true, id: item.id, approved: approve === true }
}

export function cancelAttachPrompt(id) {
  const item = pendingAttaches.get(String(id ?? ''))
  if (!item) return { cancelled: false }
  item.finish({ approved: false, source: 'cancelled' })
  return { cancelled: true, id: item.id }
}

async function refreshTabBadge(tabId) {
  const pending = [...pendingAttaches.values()].find(item => item.tabId === tabId && item.expiresAt > Date.now())
  if (pending) {
    await show(tabId, {
      attention: true,
      title: `${pending.agent} 请求操作此标签页`,
      detail: pending.reason || '点开扩展图标允许或拒绝',
      until: pending.expiresAt,
    })
    return
  }
  const session = await sessionOfTab(tabId).catch(() => undefined)
  if (session) { await refresh(session); return }
  await show(tabId, null)
}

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
export function model(session, status, entry, now = Date.now(), { adopted = false } = {}) {
  // The operator's name from linxiq's scheduler (assistant · task), else the controller and its assistant.
  const who = entry?.who ?? (entry?.by ? `${entry.by} 的 ${entry.assistant ?? 'Agent'}` : entry?.assistant ?? 'Agent')
  const button = (label, action, enabled, color) => ({ label, action, enabled, color })
  const controls = (local = false) => [
    local ? button('交还给 AI', 'handback', true, '#1496af') : button('接管', 'interrupt', true, '#1496af'),
    ...(adopted ? [button('撤销授权', 'revoke', true, '#d97706')] : []),
    button('结束远控', 'terminate', true, '#782222'),
  ]
  const shown = (fields, until = now + 24 * 3600_000) => ({ session, ...fields, ...(adopted ? { adopted: true } : {}), ...(entry?.color ? { color: entry.color } : {}), until })
  const request = handoffFor(session)
  if (request) return shown({ attention: true, title: request.needsCode ? '需要验证码' : `${who} 请你帮忙`,
    detail: request.reason, request, buttons: adopted ? [button('撤销授权', 'revoke', true, '#d97706')] : [] }, request.expiresAt)
  // After 终止, until a new call of the Agent (its first is told; the one after works again).
  if (ended && now - ended.at < ENDED_SHOW_MS && entry && !entry.running && (entry.at ?? 0) < ended.at) return shown({ attention: true, title: '已终止远程控制', detail: '主控已断开；Agent 下次调用会被告知远控已终止', buttons: [] }, ended.at + ENDED_SHOW_MS)
  const human = status.holder === 'human' ? status.human : undefined
  if (human?.viewer === OWNER) return shown({ attention: true, title: '你正在操作这个标签页', detail: `${who} 已停下；操作完点“交还给 AI”让它继续`, buttons: controls(true) })
  if (status.handoff) return shown({ attention: true, title: `${who} 请你帮忙`, detail: status.handoff.reason || '需要你在这个标签页上完成一步，点“接管”后操作', buttons: controls() })
  if (human) return shown({ attention: true, title: `${human.from ?? '有人'} 正在远程操作这个标签页`, detail: '点“接管”收回控制', buttons: controls() })
  const last = Math.max(entry?.at ?? 0, status.agent.lastStepAt ?? 0)
  if (entry?.running || status.agent.running || now - last < SHOW_MS) {
    return shown({ attention: false, running: Boolean(entry?.running || status.agent.running), title: `${who} 正在操作${adopted ? '你授权的标签页' : '这个标签页'}`, detail: steps(status, entry, '') || '操作期间请先不要动这个标签页', buttons: controls() }, entry?.running || status.agent.running ? now + 24 * 3600_000 : last + SHOW_MS)
  }
  if (adopted) {
    return shown({ attention: false, running: false, title: `${who} 已绑定你授权的标签页`, detail: '保持原位未刷新；可随时点「撤销授权」立即解绑（不会关闭标签页）', buttons: controls() }, now + 24 * 3600_000)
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
  const adopted = tab ? await isAdoptedTab(tab.id).catch(() => false) : false
  const view = tab ? model(session, screens.status(TARGET, screenOf(session)), entry, Date.now(), { adopted }) : null
  if (entry?.tabId !== undefined && entry.tabId !== tab?.id) await show(entry.tabId, null)
  if (!tab) {
    if (entry) entry.tabId = undefined
    return
  }
  if (view || entry?.tabId === tab.id) await show(tab.id, view)
  if (entry) entry.tabId = view ? tab.id : undefined
  else if (view) sessions.set(session, { at: 0, tabId: tab.id })
}

/** The operated tabs + pending attach requests with what they show, for the popup. */
export async function list() {
  const shown = []
  const now = Date.now()
  for (const pending of pendingAttaches.values()) {
    if (pending.expiresAt <= now) continue
    shown.push({
      tabId: pending.tabId,
      session: pending.session,
      page: pending.title ? `${pending.title} (${pending.url})` : pending.url,
      title: `${pending.agent} 请求操作现有标签页`,
      detail: pending.reason ? `原因：${pending.reason}（仅原地绑定、不刷新，结束绝不关闭原标签）` : '仅原地绑定此标签页，可随时撤销授权',
      attention: true,
      attachPrompt: { id: pending.id, agent: pending.agent, reason: pending.reason, url: pending.url, title: pending.title },
      buttons: [],
    })
  }
  const seenSessions = new Set()
  for (const [session, entry] of sessions) {
    if (entry.tabId === undefined) continue
    const adopted = await isAdoptedTab(entry.tabId).catch(() => false)
    const view = model(session, screens.status(TARGET, screenOf(session)), entry, now, { adopted })
    if (!view || view.until <= now) continue
    const tab = await chrome.tabs.get(entry.tabId).catch(() => undefined)
    if (tab) {
      seenSessions.add(session)
      shown.push({ tabId: tab.id, session, request: view.request, adopted, running: view.running === true, page: view.request?.url ?? (tab.title || tab.url || ''),
        title: view.title, detail: view.detail, attention: view.attention === true, color: view.color, buttons: view.buttons })
    }
  }
  // Also include adopted tabs that survived a service-worker restart before any fresh begin() call.
  for (const info of await adoptedSessions().catch(() => [])) {
    if (seenSessions.has(info.session)) continue
    const tab = await chrome.tabs.get(info.tabId).catch(() => undefined)
    if (!tab) continue
    const entry = { who: info.label || 'Agent', at: info.attachedAt ?? 0, tabId: tab.id }
    const view = model(info.session, screens.status(TARGET, screenOf(info.session)), entry, now, { adopted: true })
    if (!view) continue
    shown.push({ tabId: tab.id, session: info.session, adopted: true, running: false, page: tab.title || tab.url || '',
      title: view.title, detail: view.detail, attention: view.attention === true, color: view.color, buttons: view.buttons })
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
export async function press(tabId, action, terminate, { revoke } = {}) {
  const session = await sessionOfTab(tabId)
  const adopted = await isAdoptedTab(tabId).catch(() => false)
  if (action === 'revoke' && adopted && typeof revoke === 'function') {
    await revoke(tabId)
    await show(tabId, null)
    if (session) sessions.delete(session)
    return { done: 'revoke' }
  }
  if (!session || (sessions.get(session)?.tabId !== tabId && !adopted)) throw new Error('这个标签页现在没有助手在操作')
  const screen = screenOf(session)
  if (action === 'interrupt') await screens.take(TARGET, screen, { viewer: OWNER, from: LOCAL_PERSON })
  else if (action === 'handback') screens.release(TARGET, screen, { viewer: OWNER })
  else if (action === 'terminate') await terminate()
  else throw new Error('Unknown HUD action')
  await refresh(session)
  return { done: action }
}

// Any change of the arbitration (a takeover from a view or a handback) shows the new state.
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
