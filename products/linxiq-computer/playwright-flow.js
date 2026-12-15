import { describeExpect, describeStep, EXPECT_MS, onSites } from '../linxiq-browser/src/flow.js'
import { protectedPage } from '../linxiq-browser/src/protected.js'
import { approvedScriptShape, paymentOrSensitiveDocument } from '../linxiq-browser/src/flow-script.js'
import { runIsolatedScript } from './script-sandbox.js'
import { scriptBrowserDispatch } from './script-browser.js'
import { FLOW_CONTROLS, collectRows, runControl } from '../linxiq-browser/src/flow-controls.js'

const FIELDS = new Set(['fill', 'type', 'check', 'uncheck', 'select', 'focus', 'value'])
const blocked = message => Object.assign(new Error(message), { code: 'FLOW_STOPPED' })

export function chooseFlowRunner({ requested, profile, privateProfile, steps }) {
  if (requested !== undefined && !['extension', 'playwright'].includes(requested)) throw blocked('请选择扩展或 Playwright 执行器')
  if (requested === 'extension') return 'extension'
  const pwScripts = steps.some(step => step.action === 'script' && step.engine === 'playwright')
  const compatible = profile && !privateProfile && !steps.some(step => step.action === 'person' ||
    step.action === 'fill' && typeof step.text === 'object' || step.irreversible === 'payment' ||
    step.action === 'script' && step.engine === 'page' && !pwScripts)
  if (!compatible && requested === 'playwright') throw blocked('此浏览器或做法需要使用扩展执行器')
  return compatible ? 'playwright' : 'extension'
}

const BORROWING = '这个 Agent 浏览器正在处理借登录，暂不能重启并开启本机调试'

async function requireIdleFlowBrowser({ borrowing, restartStatus, signal }) {
  if (borrowing()) throw blocked(BORROWING)
  let status
  try { status = await restartStatus() }
  catch {
    signal?.throwIfAborted()
    throw blocked('无法确认这个 Agent 浏览器没有待处理的人工求助或录制，暂不能重启')
  }
  if (borrowing()) throw blocked(BORROWING)
  if (status?.busy === 'handoff') throw blocked('这个 Agent 浏览器正在等待本人协助，暂不能重启')
  if (status?.busy === 'recording') throw blocked('本人正在这个 Agent 浏览器录制做法，暂不能重启')
  if (status?.busy === 'takeover') throw blocked('本人正在操作这个 Agent 浏览器，暂不能重启')
  if (status?.ready !== true) throw blocked('这个 Agent 浏览器暂时无法安全重启')
}

export async function prepareFlowRunner({ requested, profile, steps, agentBrowsers, borrowing, restartStatus, flowTab, signal, connect = connectFlowTab }) {
  const needsPlaywright = steps.some(step => step.action === 'script' && step.engine === 'playwright')
  const privateProfile = profile && agentBrowsers.privateProfile(profile.id)
  if (privateProfile && (requested === 'playwright' || needsPlaywright && requested !== 'extension') && borrowing()) throw blocked(BORROWING)
  const runner = chooseFlowRunner({ requested, profile, privateProfile, steps })
  if (runner === 'extension') return { runner }
  try {
    if (borrowing()) throw blocked(BORROWING)
    const { url } = await agentBrowsers.devtools(profile.id, {
      restart: true, autoSetup: true, signal,
      beforeRestart: () => requireIdleFlowBrowser({ borrowing, restartStatus, signal }),
    })
    signal?.throwIfAborted()
    const prepared = await flowTab()
    return { runner, prepared, connection: await connect(url, prepared.targetId) }
  } catch (error) {
    signal?.throwIfAborted()
    if (requested === 'playwright' || needsPlaywright) throw error
    return { runner: 'extension' }
  }
}

export function locatorFor(page, target, action) {
  const exact = target.exact ? { exact: true } : {}
  const name = target.name ?? target.text
  let found
  if (target.role) found = page.getByRole(target.role, { name, ...exact })
  else if (target.name && FIELDS.has(action)) found = page.getByLabel(name, exact)
  else found = page.getByText(name, exact)
  return target.nth ? found.nth(target.nth - 1) : found
}

async function ordinaryField(locator, timeout) {
  const sensitive = await locator.evaluate(element => {
    const label = [element.getAttribute('aria-label'), element.getAttribute('placeholder'), element.id, element.getAttribute('name'),
      ...Array.from(element.labels ?? [], label => label.textContent)].join(' ')
    return element.matches('input[type=password], [autocomplete~=one-time-code], [autocomplete~=cc-number], [autocomplete~=cc-csc]') ||
      /密码|验证码|动态码|安全码|卡号|password|passcode|verification[ -]?code|\botp\b/i.test(label)
  }, undefined, { timeout })
  if (sensitive) throw blocked('需要本人操作密码、验证码或支付信息')
}

async function selectOption(locator, values, timeout) {
  const mapped = await locator.evaluate((element, values) => values.map(value => {
    const option = [...element.options].find(option => [option.value, option.label, option.text.trim()].includes(value))
    if (!option) return null
    return option.value
  }), values, { timeout })
  if (mapped.includes(null)) throw blocked('找不到指定选项')
  await locator.selectOption(mapped, { timeout })
}

async function perform(page, step, loc, reads, timeout, policy) {
  const options = { timeout }
  switch (step.action) {
    case 'open': await page.goto(step.url, { ...options, waitUntil: 'domcontentloaded' }); return
    case 'click': await loc.click({ ...options, button: step.button, clickCount: step.clickCount }); return
    case 'drag': await loc.dragTo(locatorFor(page, step.toTarget, 'drag'), options); return
    case 'hover': case 'check': case 'uncheck': case 'focus': await loc[step.action](options); return
    case 'fill': await ordinaryField(loc, timeout); await loc.fill(step.text, options); return
    case 'type': await ordinaryField(loc, timeout); await loc.press('End', options); await loc.pressSequentially(step.text, options); return
    case 'select': await selectOption(loc, step.values ?? [step.text], timeout); return
    case 'form':
      for (const [label, value] of Object.entries(step.fields)) {
        policy(page.url())
        const field = page.getByLabel(label, { exact: true })
        if (typeof value === 'boolean') await field.setChecked(value, options)
        else {
          await ordinaryField(field, timeout)
          if (await field.evaluate(el => el.localName === 'select', undefined, options)) await selectOption(field, [value], timeout)
          else await field.fill(value, options)
        }
      }
      return
    case 'press': {
      const focused = page.locator(':focus').first()
      if (await focused.count()) await ordinaryField(focused, timeout)
      const aliases = { ctrl: 'Control', control: 'Control', cmd: 'Meta', meta: 'Meta', alt: 'Alt', shift: 'Shift' }
      await page.keyboard.press(step.key.split('+').map(key => aliases[key.toLowerCase()] ?? key).join('+'))
      return
    }
    case 'wait':
      if (step.waitFor?.load) await page.waitForLoadState('load', options)
      else if (step.waitFor) {
        const result = await verify(page, step.waitFor, timeout, policy)
        if (result) throw blocked(result.error)
      } else await new Promise(resolve => setTimeout(resolve, step.waitMs))
      return
    case 'text': {
      const text = await (loc ?? page.locator('body')).innerText(options)
      const offset = step.offset ?? 0
      reads.push({ action: 'text', text: text.slice(offset, offset + (step.maxChars ?? 20_000)) }); return
    }
    case 'value':
      await ordinaryField(loc, timeout)
      reads.push({ action: 'value', value: await loc.inputValue(options) }); return
    case 'back': await page.goBack({ ...options, waitUntil: 'domcontentloaded' }); return
    case 'forward': await page.goForward({ ...options, waitUntil: 'domcontentloaded' }); return
    case 'reload': await page.reload({ ...options, waitUntil: 'domcontentloaded' }); return
    case 'scroll': {
      if (loc) await loc.hover(options)
      const [x, y] = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[step.direction ?? 'down']
      await page.mouse.wheel(x * (step.amount ?? 600), y * (step.amount ?? 600)); return
    }
    default: throw blocked('此步骤需要扩展执行器')
  }
}

async function verify(page, expect, timeout, policy) {
  const deadline = Date.now() + timeout
  let actual
  do {
    const url = page.url()
    policy(url)
    const text = (expect.text !== undefined || expect.gone !== undefined) ?
      await page.locator('body').innerText({ timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined) : undefined
    const matched = {
      ...(expect.url !== undefined ? { url: url.includes(expect.url) } : {}),
      ...(expect.text !== undefined ? { text: Boolean(text?.includes(expect.text)) } : {}),
      ...(expect.gone !== undefined ? { gone: text !== undefined && !text.includes(expect.gone) } : {}),
    }
    if (Object.values(matched).every(Boolean)) return undefined
    actual = { url, matched }
    if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, Math.min(150, deadline - Date.now())))
  } while (Date.now() < deadline)
  return { expect, actual, error: `预期${describeExpect(expect)}。实际网址：${actual.url}。未满足：${Object.keys(actual.matched).filter(key => !actual.matched[key]).join('、')}` }
}

/** Run deterministic steps on one prepared, dedicated Agent tab. */
export async function runPlaywrightFlow({ page, steps, flow, version, rules, confirmFlowStep, document, ensureTab = () => {}, signal, params, pageScript }) {
  const results = [], reads = []
  const policy = url => {
    if (!onSites(url, flow.sites) || protectedPage(url, rules)) throw blocked('页面不在做法允许的网站')
    signal?.throwIfAborted()
  }
  let failed
  for (const [index, step] of steps.entries()) {
    const number = index + 1
    const status = { step: number, does: describeStep(step) }
    const timeout = step.timeoutMs ?? (step.optional ? 2000 : 10_000)
    const loc = step.target ? locatorFor(page, step.target, step.action) : undefined
    let applied = false
    try {
      await ensureTab()
      policy(step.action === 'open' ? step.url : page.url())
      const smallScript = step.action === 'script' && step.engine === 'page'
      if (step.action === 'script' && await page.evaluate(paymentOrSensitiveDocument)) throw blocked('付款或敏感页面不能运行脚本')
      if (step.irreversible && !smallScript) {
        const at = page.url(), loaded = await document()
        const answer = await confirmFlowStep?.({ step: number, url: step.action === 'open' ? step.url : at, signal })
        if (!answer?.allowed || at !== page.url() || loaded !== await document()) throw blocked('未确认或页面已切换')
        await ensureTab()
        policy(step.action === 'open' ? step.url : at)
      }
      if (FLOW_CONTROLS.has(step.action)) {
        const data = await runControl(step, {
          ready: async () => {
            await ensureTab()
            policy(page.url())
            if (!await loc.count() || !await loc.isVisible() || !await loc.isEnabled()) return undefined
            if (await page.evaluate(paymentOrSensitiveDocument)) throw blocked('付款或敏感页面不能运行点击控制步骤')
            return loc
          },
          click: async target => {
            await target.click({ timeout: Math.min(timeout, 2500) })
            await new Promise(resolve => setTimeout(resolve, 120))
            policy(page.url())
          },
          extract: ({ selector, fields, maxItems }) => page.evaluate(
            '(' + collectRows.toString() + ')(...' + JSON.stringify([selector, fields, maxItems]) + ')'),
        })
        reads.push({ action: step.action, ...data })
      } else if (smallScript) {
        const url = page.url(), loader = await document()
        const answer = await confirmFlowStep?.({ step: number, url, signal })
        if (!answer?.allowed || url !== page.url() || loader !== await document() || !pageScript) throw blocked('页面脚本未获允许或页面已切换')
        reads.push({ action: 'script', value: await pageScript(step, url) })
      } else if (step.action === 'script') {
        try {
          const value = await runIsolatedScript({ code: approvedScriptShape('playwright', step.code).code, params, signal,
            dispatch: scriptBrowserDispatch({ page, policy, ensureTab, mutable: step.irreversible === true, timeout }) })
          reads.push({ action: 'script', value })
        } catch (error) { throw blocked(error.message) }
      } else await perform(page, step, loc, reads, timeout, policy)
      applied = true
      policy(page.url())
      const mismatch = step.expect && await verify(page, step.expect, step.timeoutMs ?? EXPECT_MS, policy)
      if (mismatch) { failed = { ...status, ...mismatch, ok: false }; results.push(failed); break }
      results.push({ ...status, ok: true })
    } catch (error) {
      const what = error.code === 'FLOW_STOPPED' || error.code === 'NOT_CONFIRMED' ? error.message :
        error.name === 'TimeoutError' ? '页面或控件没有及时出现' : '浏览器没有完成这一步'
      if (!applied && step.optional && !step.irreversible && error.name === 'TimeoutError' && !signal?.aborted) {
        results.push({ ...status, ok: false, skipped: true, error: what }); continue
      }
      failed = { ...status, ok: false, error: what }; results.push(failed); break
    }
  }
  const url = page.url()
  const allowed = onSites(url, flow.sites) && !protectedPage(url, rules)
  const snapshot = failed && allowed && !signal?.aborted ?
    (await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(0, 3000) : undefined
  return { success: !failed, runner: 'playwright', flow: flow.name, version, total: steps.length,
    completed: results.filter(step => step.ok).length, steps: results, ...(reads.length ? { reads } : {}),
    ...(allowed ? { page: { url }, ...(snapshot ? { snapshot } : {}) } : {}),
    ...(failed ? { stoppedAt: failed.step, error: failed.error, ...(flow.guide ? { guide: flow.guide } : {}), fix: '从当前标签页检查停止的步骤。' } : {}) }
}

export async function connectFlowTab(url, targetId, { chromium } = {}) {
  const endpoint = new URL(url)
  if (!['ws:', 'http:'].includes(endpoint.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
    endpoint.username || endpoint.password) throw blocked('Playwright 只连接本机 Agent 浏览器')
  chromium ??= (await import('playwright-core')).chromium
  const browser = await chromium.connectOverCDP(url, { timeout: 10_000 })
  let session
  try {
    for (const page of browser.contexts()[0]?.pages() ?? []) {
      session = await page.context().newCDPSession(page)
      const { targetInfo } = await session.send('Target.getTargetInfo')
      if (targetInfo.targetId === targetId) {
        const document = async () => (await session.send('Page.getFrameTree')).frameTree.frame.loaderId
        return { page, document, close: () => browser.close() }
      }
      await session.detach()
    }
    throw blocked('Playwright 没有找到该会话的标签页')
  } catch (error) {
    await browser.close().catch(() => {})
    throw error
  }
}

export async function withFlowNavigation(page, sites, rules, run) {
  const guard = async route => {
    const requested = route.request()
    if (requested.isNavigationRequest() && requested.frame() === page.mainFrame() &&
      (!onSites(requested.url(), sites) || protectedPage(requested.url(), rules))) await route.abort()
    else await route.continue()
  }
  await page.route('**/*', guard)
  try { return await run() } finally { await page.unroute('**/*', guard).catch(() => {}) }
}
