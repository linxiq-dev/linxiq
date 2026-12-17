/**
 * Agent-browser-only keepalive handler (仅限 Agent 浏览器的无打扰保活).
 *
 * - Strictly refuses personal Chrome/Edge browsers (`isAgentBrowser()` must be true).
 * - Reuses an already-open normal tab matching the keepalive URL origin and reloads it in place;
 *   if absent, opens a normal background tab (`active: false`) inside an existing normal window
 *   (no tab group, no new window when one exists, no focus steal).
 * - Skips and lets the caller retry later when a human is actively operating, an input/textarea/
 *   contenteditable has unsent text, an Agent is operating, or handoff/takeover/recording is active.
 * - Verifies post-reload page health without relying solely on `innerText` (occluded/hidden windows
 *   may report `innerText.length === 0` even when the DOM loaded cleanly).
 */
import { RpcError } from './link.js'

export const KEEPALIVE_URLS_KEY = 'keepaliveUrls'
const DEFAULT_USER_ACTIVE_MS = 60_000
const FOCUS_MIN_MS = 1000
const FOCUS_MAX_MS = 3000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let lastUserActivityAt = 0

export function noteUserActivity(at = Date.now()) {
  if (Number.isFinite(at) && at > lastUserActivityAt) lastUserActivityAt = at
}

export function getLastUserActivityAt() {
  return lastUserActivityAt
}

export function normalizeOrigin(url) {
  try {
    const parsed = new URL(String(url ?? ''))
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.origin.toLowerCase()
  } catch {
    return ''
  }
}

/** Login/authorization pages are a terminal session signal, never a healthy keepalive. */
export function isLoginUrl(url) {
  try {
    const parsed = new URL(String(url ?? ''))
    return /(?:^|\/)(?:login|signin|sign-in)(?:\/|$)/i.test(parsed.pathname)
  } catch { return false }
}

export function matchesKeepaliveUrl(tabUrl, keepaliveUrls) {
  const origin = normalizeOrigin(tabUrl)
  if (!origin || !Array.isArray(keepaliveUrls) || !keepaliveUrls.length) return false
  return keepaliveUrls.some(u => normalizeOrigin(u) === origin)
}

export async function getKeepaliveUrls(storage = chrome.storage?.local) {
  if (!storage) return []
  try {
    const data = await storage.get(KEEPALIVE_URLS_KEY)
    return Array.isArray(data?.[KEEPALIVE_URLS_KEY]) ? data[KEEPALIVE_URLS_KEY].filter(u => Boolean(normalizeOrigin(u))) : []
  } catch {
    return []
  }
}

export async function setKeepaliveUrls(urls, storage = chrome.storage?.local) {
  if (!storage) return []
  const clean = [...new Set((urls ?? []).filter(u => Boolean(normalizeOrigin(u))).map(u => String(u).slice(0, 500)))]
  await storage.set({ [KEEPALIVE_URLS_KEY]: clean }).catch(() => {})
  return clean
}

/**
 * Evaluate post-reload page health. Explicitly does NOT fail merely because `innerTextLength === 0`
 * (Chromium returns empty `innerText` for hidden/occluded windows even on healthy pages).
 */
export function isPageHealthy(tab, probe) {
  if (!tab) return { healthy: false, reason: '标签页不存在' }
  const url = String(tab.url ?? '')
  if (!/^https?:\/\//i.test(url)) {
    return { healthy: false, reason: url.startsWith('chrome-error://') ? '页面加载出错（chrome-error）' : `页面未停留在有效网页（${url || '空白'}）` }
  }
  if (tab.status && tab.status !== 'complete') {
    return { healthy: false, reason: `页面尚未加载完成（${tab.status}）` }
  }
  if (!probe) return { healthy: true }
  if (probe.readyState === 'loading') {
    return { healthy: false, reason: '文档仍处于 loading 状态', visibilityState: probe.visibilityState }
  }
  const hasDom = (Number(probe.htmlLength) || 0) > 100
    || (Number(probe.textContentLength) || 0) > 0
    || (Number(probe.childCount) || 0) > 0
    || Boolean(String(probe.title ?? '').trim())
  if (!hasDom) {
    return { healthy: false, reason: '页面 DOM 为空', visibilityState: probe.visibilityState }
  }
  return { healthy: true, visibilityState: probe.visibilityState }
}

/** Read-only page script: detects unsent draft text in inputs/textareas/contenteditable and active typing. */
function pageDraftCheckScript() {
  const nonTextTypes = new Set(['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color'])
  let hasUnsentInput = false
  let userTyping = false
  const active = document.activeElement
  const isEditable = el => {
    if (!el || el.nodeType !== 1) return false
    if (el.isContentEditable) return true
    const tag = el.tagName
    if (tag === 'TEXTAREA') return !el.readOnly && !el.disabled
    if (tag === 'INPUT') {
      const type = String(el.type || 'text').toLowerCase()
      return !nonTextTypes.has(type) && !el.readOnly && !el.disabled
    }
    return false
  }
  if (document.hasFocus() && isEditable(active)) userTyping = true
  for (const el of document.querySelectorAll('textarea')) {
    if (el.disabled || el.readOnly) continue
    if (String(el.value ?? '').trim().length > 0) { hasUnsentInput = true; break }
  }
  if (!hasUnsentInput) {
    for (const el of document.querySelectorAll('[contenteditable="true"], [contenteditable=""], [role="textbox"]')) {
      if (el.getAttribute?.('aria-readonly') === 'true') continue
      const text = String(el.textContent ?? '').trim()
      if (text.length > 0 && (el.isContentEditable || el.getAttribute?.('contenteditable') !== null)) {
        hasUnsentInput = true
        break
      }
    }
  }
  if (!hasUnsentInput) {
    for (const el of document.querySelectorAll('input')) {
      if (el.disabled || el.readOnly) continue
      const type = String(el.type || 'text').toLowerCase()
      if (nonTextTypes.has(type)) continue
      const val = String(el.value ?? '').trim()
      if (!val) continue
      if (el === active || val !== String(el.defaultValue ?? '').trim()) {
        hasUnsentInput = true
        break
      }
    }
  }
  return { hasUnsentInput, userTyping, hasFocus: document.hasFocus() }
}

/** Read-only page script: gathers DOM health signals independent of viewport occlusion / innerText. */
function pageHealthCheckScript() {
  const body = document.body
  return {
    readyState: document.readyState,
    visibilityState: document.visibilityState,
    title: document.title || '',
    htmlLength: document.documentElement ? document.documentElement.outerHTML.length : 0,
    textContentLength: body ? String(body.textContent ?? '').trim().length : 0,
    childCount: body ? body.children.length : 0,
    innerTextLength: body ? String(body.innerText ?? '').trim().length : 0,
  }
}

async function defaultInspectDraft(tabId) {
  if (!chrome.scripting?.executeScript) return { hasUnsentInput: false, userTyping: false }
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: pageDraftCheckScript })
    return res?.result ?? { hasUnsentInput: false, userTyping: false }
  } catch {
    return { hasUnsentInput: false, userTyping: false }
  }
}

async function defaultProbeHealth(tabId) {
  if (!chrome.scripting?.executeScript) return null
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: pageHealthCheckScript })
    return res?.result ?? null
  } catch {
    return null
  }
}

/**
 * Safe non-destructive in-page activity pulse to prevent cloud-app idle sleep.
 * Strictly refuses to click links, buttons, form controls, or interactive handlers.
 */
function pageActivityScript(selector) {
  const interactiveSelector = 'a,button,input,textarea,select,option,[role="button"],[role="link"],[onclick],form,summary,[contenteditable="true"]'
  const isSafe = el => Boolean(el && el.nodeType === 1 && !el.closest(interactiveSelector))

  let target = null
  if (selector && typeof selector === 'string') {
    try {
      const candidate = document.querySelector(selector)
      if (isSafe(candidate)) target = candidate
    } catch { /* ignore invalid selector */ }
  }
  if (!target) {
    const candidates = [
      document.querySelector('main'),
      document.body,
    ].filter(Boolean)
    for (const el of candidates) {
      if (isSafe(el)) { target = el; break }
    }
  }

  let clicked = false
  let targetTag = ''
  if (target) {
    const rect = target.getBoundingClientRect()
    const cx = Math.max(2, Math.min(window.innerWidth - 2, Math.round(rect.left + Math.min(rect.width * 0.15, 24))))
    const cy = Math.max(2, Math.min(window.innerHeight - 2, Math.round(rect.top + Math.min(rect.height * 0.15, 24))))
    const hit = document.elementFromPoint(cx, cy) || target
    if (isSafe(hit)) {
      const evInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window }
      hit.dispatchEvent(new MouseEvent('mousemove', evInit))
      hit.dispatchEvent(new MouseEvent('mousedown', evInit))
      hit.dispatchEvent(new MouseEvent('mouseup', evInit))
      hit.dispatchEvent(new MouseEvent('click', evInit))
      clicked = true
      targetTag = hit.tagName
    }
  }

  // Subtle reversible scroll pulse to trigger scroll/activity listeners without moving viewport
  const prevY = window.scrollY
  let scrolled = false
  if (document.documentElement && document.documentElement.scrollHeight > window.innerHeight + 8) {
    const delta = prevY + 24 < document.documentElement.scrollHeight ? 24 : -24
    window.scrollBy(0, delta)
    window.scrollTo(window.scrollX, prevY)
    scrolled = true
  }

  return { performed: clicked || scrolled, clicked, scrolled, targetTag }
}

async function defaultPerformActivity(tabId, selector = '') {
  if (!chrome.scripting?.executeScript) return { performed: false, clicked: false, scrolled: false }
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageActivityScript,
      args: [selector || ''],
    })
    return res?.result ?? { performed: false, clicked: false, scrolled: false }
  } catch {
    return { performed: false, clicked: false, scrolled: false }
  }
}

async function defaultHasAgentActivity() { return false }
function defaultHasHumanTakeover() { return false }
async function defaultIsRecording() { return false }

/**
 * Execute one gentle keepalive cycle inside an Agent browser.
 */
export async function runKeepalive({
  url,
  protectUrls = [],
  userActiveMs = DEFAULT_USER_ACTIVE_MS,
  syncOnly = false,
  activityMode = 'reload',
  activitySelector = '',
  focusDurationMs = 1500,
  focusSeed = 0,
  yieldToUserInput = true,
} = {}, deps = {}) {
  const checkAgent = deps.isAgentBrowser ?? (() => false)
  if (!checkAgent()) {
    throw new RpcError('FORBIDDEN', '保活只允许在 Agent 浏览器中运行，不能用于个人浏览器')
  }

  const storage = deps.storage ?? chrome.storage?.local
  const tabsApi = deps.tabs ?? chrome.tabs
  const windowsApi = deps.windows ?? chrome.windows
  const waitLoaded = deps.loaded ?? (async () => true)
  const now = deps.now ?? Date.now
  const checkHandoff = deps.hasPendingHandoff ?? (() => false)
  const checkTakeover = deps.hasHumanTakeover ?? defaultHasHumanTakeover
  const checkAgentBusy = deps.hasAgentActivity ?? defaultHasAgentActivity
  const checkRecording = deps.isRecording ?? defaultIsRecording
  const inspectDraft = deps.inspectDraft ?? defaultInspectDraft
  const probeHealth = deps.probeHealth ?? defaultProbeHealth
  const performActivity = deps.performActivity ?? defaultPerformActivity
  const getUserActiveAt = deps.getLastUserActivityAt ?? getLastUserActivityAt

  const allUrls = [...(url ? [url] : []), ...(Array.isArray(protectUrls) ? protectUrls : [])]
  if (allUrls.length) await setKeepaliveUrls(allUrls, storage)
  if (syncOnly) return { ok: true, synced: allUrls.length }

  const targetOrigin = normalizeOrigin(url)
  if (!targetOrigin) throw new RpcError('INVALID_ARGUMENT', '保活地址必须是有效的 http(s) URL')

  // Skip conditions (never disturb user or active Agent)
  if (checkHandoff()) return { ok: true, skipped: true, reason: 'handoff' }
  if (checkTakeover()) return { ok: true, skipped: true, reason: 'takeover' }
  if (await checkRecording()) return { ok: true, skipped: true, reason: 'recording' }
  if (await checkAgentBusy()) return { ok: true, skipped: true, reason: 'agent-active' }

  const recentUserAt = getUserActiveAt()
  if (yieldToUserInput && recentUserAt > 0 && now() - recentUserAt < userActiveMs) {
    return { ok: true, skipped: true, reason: 'user-active' }
  }

  const normalWindows = await windowsApi.getAll({ windowTypes: ['normal'] }).catch(() => [])
  const normalWindowIds = new Set(normalWindows.map(w => w.id))
  const allTabs = await tabsApi.query({}).catch(() => [])

  // Prefer already-open normal tab matching the target origin (prefer non-grouped normal tabs, most recently accessed)
  const matching = allTabs
    .filter(t => t.id !== undefined && normalWindowIds.has(t.windowId) && normalizeOrigin(t.url) === targetOrigin)
    .sort((a, b) => {
      const aUngrouped = a.groupId === undefined || a.groupId === -1 ? 0 : 1
      const bUngrouped = b.groupId === undefined || b.groupId === -1 ? 0 : 1
      if (aUngrouped !== bUngrouped) return aUngrouped - bUngrouped
      return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)
    })

  let targetTab = matching[0]
  const mode = ['reload', 'interact', 'both', 'cdp_focus', 'focus_rotate'].includes(activityMode) ? activityMode : 'reload'
  let action = ['interact', 'focus_rotate', 'cdp_focus'].includes(mode) ? mode : 'reload'
  let didNavigate = false

  if (targetTab) {
    // Check for unsent draft or active typing before reloading or interacting
    if (!targetTab.discarded) {
      const draft = await inspectDraft(targetTab.id)
      if (draft?.userTyping) return { ok: true, skipped: true, reason: 'user-active', tabId: targetTab.id, url: targetTab.url }
      if (draft?.hasUnsentInput) return { ok: true, skipped: true, reason: 'unsent-input', tabId: targetTab.id, url: targetTab.url }
    }
    if (!['interact', 'focus_rotate', 'cdp_focus'].includes(mode) || targetTab.discarded) {
      await tabsApi.reload(targetTab.id)
      didNavigate = true
      action = mode === 'both' ? 'reload+interact' : 'reload'
    }
  } else {
    action = 'open'
    didNavigate = true
    const existingWin = normalWindows[0]
    if (existingWin) {
      // Normal background tab inside existing normal window — no new window, no tab group, no focus steal
      targetTab = await tabsApi.create({ windowId: existingWin.id, url, active: false })
    } else {
      const created = await windowsApi.create({ url, focused: false, type: 'normal' })
      targetTab = created?.tabs?.[0]
    }
    if (!targetTab?.id) {
      return { ok: false, skipped: false, action, healthy: false, error: '无法打开保活标签页' }
    }
  }

  // Focus rotation is an explicit, short foreground pulse. Preserve the user's
  // focused window/tab and restore it after the page has observed visibility.
  let focus = null
  if (mode === 'focus_rotate' && targetTab?.id) {
    if (yieldToUserInput && getUserActiveAt() > 0 && now() - getUserActiveAt() < userActiveMs) {
      return { ok: true, skipped: true, reason: 'user-active', tabId: targetTab.id, url: targetTab.url }
    }
    const windows = await windowsApi.getAll({ windowTypes: ['normal'] }).catch(() => [])
    const previous = windows.find(w => w.focused)
    const priorTab = (await tabsApi.query({ active: true })).find(tab => tab.windowId === previous?.id)
    try {
      if (windowsApi.update) await windowsApi.update(targetTab.windowId, { focused: true })
      if (tabsApi.update) await tabsApi.update(targetTab.id, { active: true })
      const duration = Math.max(FOCUS_MIN_MS, Math.min(FOCUS_MAX_MS, Number(focusDurationMs) || 1500))
      // Seed is accepted for deterministic staggering telemetry and diagnostics.
      focus = { durationMs: duration, seed: Number.isFinite(focusSeed) ? focusSeed : 0 }
      await sleep(duration)
    } finally {
      const restore = !getUserActiveAt() || now() - getUserActiveAt() > 3000
      if (restore && previous?.id !== undefined && windowsApi.update) await windowsApi.update(previous.id, { focused: true }).catch(() => {})
      if (restore && priorTab?.id !== undefined && tabsApi.update) await tabsApi.update(priorTab.id, { active: true }).catch(() => {})
    }
    action = 'focus_rotate'
  }

  if (mode === 'cdp_focus' && targetTab?.id) {
    const debuggerApi = deps.debugger ?? chrome.debugger
    if (!debuggerApi?.attach || !debuggerApi?.sendCommand) {
      return { ok: true, skipped: true, reason: 'cdp-unavailable', tabId: targetTab.id, url: targetTab.url }
    }
    const debugTarget = { tabId: targetTab.id }
    let attached = false
    try {
      await debuggerApi.attach(debugTarget, '1.3')
      attached = true
      await debuggerApi.sendCommand(debugTarget, 'Emulation.setFocusEmulationEnabled', { enabled: true })
      action = 'cdp_focus'
    } finally {
      if (attached) await debuggerApi.detach(debugTarget).catch(() => {})
    }
  }

  if (didNavigate) await waitLoaded(targetTab.id, 15_000)

  let interaction = null
  if (mode === 'interact' || mode === 'both') {
    interaction = await performActivity(targetTab.id, activitySelector)
  }

  const refreshed = await tabsApi.get(targetTab.id).catch(() => targetTab)
  const probe = await probeHealth(targetTab.id)
  const health = isPageHealthy(refreshed, probe)
  const sessionExpired = isLoginUrl(refreshed.url || url)

  return {
    ok: health.healthy && !sessionExpired,
    skipped: false,
    action,
    tabId: refreshed.id,
    url: refreshed.url || url,
    title: refreshed.title || probe?.title || '',
    healthy: health.healthy,
    ...(sessionExpired ? { sessionExpired: true, error: '检测到登录页，登录会话已失效' } : {}),
    ...(health.visibilityState ? { visibilityState: health.visibilityState } : {}),
    ...(interaction ? { interaction } : {}),
    ...(health.reason && !sessionExpired ? { error: health.reason } : {}),
  }
}
