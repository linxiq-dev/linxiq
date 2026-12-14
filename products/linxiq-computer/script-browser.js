import { paymentOrSensitiveDocument } from '../linxiq-browser/src/flow-script.js'

const WRITES = new Set(['goto', 'goBack', 'goForward', 'reload', 'click', 'fill', 'press', 'check', 'uncheck', 'hover', 'selectOption', 'dragTo', 'scrollIntoViewIfNeeded'])
const PAGE = new Set(['goto', 'goBack', 'goForward', 'reload', 'title', 'url', 'waitForLoadState', 'waitForTimeout'])
const ELEMENT = new Set(['click', 'fill', 'press', 'check', 'uncheck', 'hover', 'selectOption', 'dragTo', 'count', 'isVisible', 'isEnabled',
  'innerText', 'textContent', 'allTextContents', 'waitFor', 'scrollIntoViewIfNeeded'])
const LOCATOR = new Set(['getByText', 'getByRole', 'getByLabel', 'getByTestId', 'locator'])
const refused = () => new Error('此浏览器操作未获允许')
const validText = (value, max = 2000) => typeof value === 'string' && value.length <= max
const options = (value, keys) => {
  if (value == null) return {}
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw refused()
  return value
}

function resolveLocator(page, path) {
  if (!Array.isArray(path) || path.length < 1 || path.length > 10) throw refused()
  let current = page
  for (const [index, entry] of path.entries()) {
    if (!Array.isArray(entry) || entry.length !== 2 || !Array.isArray(entry[1])) throw refused()
    const [method, args] = entry
    if (LOCATOR.has(method) && (index === 0 || method !== 'getByTestId')) {
      if (!validText(args[0], 500) || args.length > 2) throw refused()
      const opts = options(args[1], method === 'getByRole' ? ['name', 'exact', 'checked', 'disabled', 'expanded', 'selected', 'level'] : ['exact', 'hasText'])
      if (Object.values(opts).some(value => !['string', 'number', 'boolean'].includes(typeof value))) throw refused()
      current = current[method](args[0], opts)
    } else if (index && method === 'nth' && args.length === 1 && Number.isInteger(args[0]) && Math.abs(args[0]) < 1000) current = current.nth(args[0])
    else if (index && ['first', 'last'].includes(method) && !args.length) current = current[method]()
    else if (index && method === 'filter' && args.length === 1) {
      const opts = options(args[0], ['hasText', 'hasNotText', 'visible'])
      if (Object.values(opts).some(value => !['string', 'boolean'].includes(typeof value))) throw refused()
      current = current.filter(opts)
    } else throw refused()
  }
  return current
}

function clipped(value) {
  if (Array.isArray(value)) return value.slice(0, 80).map(text => String(text).slice(0, 300))
  return typeof value === 'string' ? value.slice(0, 3000) : value
}

/** Only the fixed, already prepared tab is available. Browser/Context, evaluation, requests and downloads are excluded. */
export function scriptBrowserDispatch({ page, policy, ensureTab, mutable, timeout = 5000 }) {
  return async request => {
    await ensureTab()
    policy(page.url())
    if (await page.evaluate(paymentOrSensitiveDocument)) throw refused()
    if (WRITES.has(request.method) && !mutable) throw refused()
    const { call, method, args } = request
    if (!Array.isArray(args) || args.length > 2) throw refused()
    let result
    if (call === 'page' && PAGE.has(method)) {
      if (method === 'goto') {
        if (!validText(args[0])) throw refused()
        const url = new URL(args[0], page.url())
        if (url.username || url.password) throw refused()
        policy(url.href)
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout })
        result = null
      } else if (method === 'url') {
        const url = new URL(page.url())
        result = url.origin + url.pathname
      } else if (method === 'waitForTimeout') {
        if (!Number.isFinite(args[0]) || args[0] < 0 || args[0] > 2000) throw refused()
        await new Promise(resolve => setTimeout(resolve, args[0]))
      } else if (method === 'waitForLoadState') {
        if (!['load', 'domcontentloaded', 'networkidle'].includes(args[0] ?? 'load')) throw refused()
        await page.waitForLoadState(args[0], { timeout })
      } else if (method === 'title') result = await page.title()
      else { await page[method]({ waitUntil: 'domcontentloaded', timeout }); result = null }
    } else if (call === 'locator' && ELEMENT.has(method)) {
      const target = resolveLocator(page, request.locator)
      if (WRITES.has(method)) {
        const unsafe = await target.evaluate(element => {
          const label = [element.getAttribute('aria-label'), element.getAttribute('name'), element.getAttribute('placeholder'),
            element.getAttribute('formaction'), ...Array.from(element.labels ?? [], label => label.textContent), element.textContent].join(' ')
          return element.matches('input[type=password], input[autocomplete~=one-time-code], input[autocomplete^=cc-], input[type=file]') ||
            /密码|验证码|动态码|卡号|支付|付款|转账|password|verification[ -]?code|\b(?:pay|checkout|transfer)\b/i.test(label)
        }, undefined, { timeout })
        if (unsafe) throw refused()
      }
      if (['fill', 'press'].includes(method)) {
        if (!validText(args[0])) throw refused()
        if (method === 'press' && /(?:meta|control|alt|shift|insert)\b/i.test(args[0])) throw refused()
        await target[method](args[0], { timeout })
      } else if (method === 'click') {
        const opts = options(args[0], ['button', 'clickCount'])
        if (opts.clickCount !== undefined && ![1, 2, 3].includes(opts.clickCount)) throw refused()
        await target.click({ ...opts, timeout })
      }
      else if (method === 'dragTo') await target.dragTo(resolveLocator(page, args[0]), { timeout })
      else if (method === 'selectOption') {
        const value = args[0]
        if (!validText(value, 200) && !(Array.isArray(value) && value.length <= 30 && value.every(item => validText(item, 200)))) throw refused()
        await target.selectOption(value, { timeout })
      } else if (method === 'waitFor') await target.waitFor({ ...options(args[0], ['state']), timeout })
      else if (['count', 'isVisible', 'isEnabled', 'allTextContents'].includes(method)) result = await target[method]()
      else result = await target[method]({ timeout })
    } else throw refused()
    policy(page.url())
    if (await page.evaluate(paymentOrSensitiveDocument)) throw refused()
    return clipped(result)
  }
}
