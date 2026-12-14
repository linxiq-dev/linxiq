/**
 * Sign-ins of sites in this browser, for linxiq's 登录同步 (its tray's 浏览器 page): which of the sites the person
 * lists have cookies here, and copying a site's cookies from one browser on this computer to another. Answered only to
 * the computer's linxiq over the local connection (link.js); controllers have no method that reaches it, and the
 * values never leave the computer.
 *
 *   { action: 'summary', domains }   → { [domain]: number of cookies }
 *   { action: 'export', domain }     → { cookies: [...] }   (chrome.cookies shape)
 *   { action: 'import', cookies }    → { set, failed }
 */
import { isAgentBrowser } from './link.js'
import { sessionTab } from './tabs.js'

const domainOf = value => String(value ?? '').trim().toLowerCase().replace(/^\.+/, '')

async function all(domain) {
  return chrome.cookies.getAll({ domain: domainOf(domain) })
}

const portableCookies = list => list.map(({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate, hostOnly, session }) =>
  ({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate, hostOnly, session }))
const cookieUrl = cookie => `${cookie.secure ? 'https' : 'http'}://${domainOf(cookie.domain)}${cookie.path || '/'}`

async function importCookies(list) {
  let set = 0, failed = 0
  for (const cookie of (Array.isArray(list) ? list : []).slice(0, 2000)) {
    const details = { url: cookieUrl(cookie), name: cookie.name, value: cookie.value, path: cookie.path || '/',
      secure: !!cookie.secure, httpOnly: !!cookie.httpOnly, ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
      ...(cookie.sameSite && cookie.sameSite !== 'unspecified' ? { sameSite: cookie.sameSite } : {}),
      ...(!cookie.session && cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}) }
    try { (await chrome.cookies.set(details)) ? set++ : failed++ } catch { failed++ }
  }
  return { set, failed }
}

async function useStorage(origin, action, data) {
  const open = (await chrome.tabs.query({})).find(tab => {
    try { return new URL(tab.url).origin === origin } catch { return false }
  })
  let tab = open
  try {
    if (!tab) {
      tab = await chrome.tabs.create({ url: origin, active: false }).catch(async () => {
        const window = await chrome.windows.create({ url: origin, focused: false })
        return window.tabs?.[0]
      })
    }
    if (!tab?.id) throw new Error('无法打开网站')
    for (let i = 0; i < 40; i++) {
      const now = await chrome.tabs.get(tab.id)
      if (now.status === 'complete') break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const [answer] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [origin, action, data ?? null],
      func: (expected, mode, values) => {
        if (location.origin !== expected) return null
        if (mode === 'write') Object.entries(values).forEach(([key, value]) => localStorage.setItem(key, value))
        if (mode === 'clear') localStorage.clear()
        return mode === 'read' ? { entries: Object.entries(localStorage) } : { done: true }
      },
    })
    if (!answer?.result) throw new Error('网站跳转了，无法读取或修改登录状态')
    return answer.result
  } finally {
    if (!open && tab?.id) await chrome.tabs.remove(tab.id).catch(() => {})
  }
}

async function borrow(params) {
  const { action } = params
  if (action === 'borrow-login') {
    if (!isAgentBrowser()) return { needed: false }
    const tab = await sessionTab(params.session)
    if (!/^https?:/.test(tab?.url ?? '')) return { needed: false }
    const origin = new URL(tab.url).origin
    const [answer] = await chrome.scripting.executeScript({ target: { tabId: tab.id },
      func: () => [...document.querySelectorAll('input[type=password]')].some(field => field.getClientRects().length) })
    return { origin, needed: answer?.result === true }
  }
  const url = new URL(params.origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== params.origin) throw new Error('无效的网站地址')
  if ((action === 'borrow-export') === isAgentBrowser()) throw new Error('只能从本人的浏览器借给 Agent 浏览器')
  const list = (await all(url.hostname)).filter(cookie => domainOf(cookie.domain) === url.hostname && !cookie.partitionKey)
  if (action === 'borrow-export') {
    const { entries } = await useStorage(url.origin, 'read')
    if (JSON.stringify(entries).length > 4_000_000 || list.length > 2000) throw new Error('登录状态太大，无法借用')
    return { cookies: portableCookies(list), localStorage: entries }
  }
  if (action === 'borrow-import') {
    const state = params.state
    if (!Array.isArray(state?.cookies) || state.cookies.length > 2000 || state.cookies.some(cookie => domainOf(cookie.domain) !== url.hostname) ||
      !Array.isArray(state.localStorage) || JSON.stringify(state.localStorage).length > 4_000_000 ||
      state.localStorage.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(value => typeof value !== 'string'))) {
      throw new Error('网站登录状态无效')
    }
    const imported = await importCookies(state.cookies)
    await useStorage(url.origin, 'write', Object.fromEntries(state.localStorage))
    return imported
  }
  if (action === 'borrow-clear') {
    await useStorage(url.origin, 'clear')
    for (const cookie of list) {
      if (!await chrome.cookies.remove({ url: cookieUrl(cookie), name: cookie.name, storeId: cookie.storeId })) throw new Error('有 Cookie 未能清除，请重试')
    }
    return { cleared: true }
  }
  throw new Error('Unknown sign-in action')
}

export async function cookies(params = {}) {
  if (typeof params.action === 'string' && params.action.startsWith('borrow-')) return borrow(params)
  if (params.action === 'summary') {
    const domains = (Array.isArray(params.domains) ? params.domains : []).map(domainOf).filter(Boolean).slice(0, 100)
    return Object.fromEntries(await Promise.all(domains.map(async domain => [domain, (await all(domain)).length])))
  }
  if (params.action === 'export') {
    const list = await all(params.domain)
    return { cookies: portableCookies(list) }
  }
  if (params.action === 'import') {
    return importCookies(params.cookies)
  }
  throw new Error('Unknown cookies action')
}
