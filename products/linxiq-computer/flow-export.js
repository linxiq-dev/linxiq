import { checkFlow, describeStep, EXPECT_MS } from '../linxiq-browser/src/flow.js'
import { LINXIQ_SITES } from '../linxiq-browser/src/protected.js'

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}/g
const quote = value => JSON.stringify(value)

function expression(text, transform = value => value) {
  const parts = []
  let end = 0
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (match.index > end) parts.push(quote(text.slice(end, match.index)))
    parts.push(transform(`String(params.${match[1]})`))
    end = match.index + match[0].length
  }
  if (end < text.length || !parts.length) parts.push(quote(text.slice(end)))
  return parts.join(' + ')
}

function address(text) {
  const [, origin, path, tail] = /^(https?:\/\/[^/?#]*)([^?#]*)(.*)$/is.exec(text)
  return [
    expression(origin, value => `hostParam(${value})`),
    path && expression(path, value => `encodeURIComponent(${value}).replace(/%2F/gi, "/")`),
    tail && expression(tail, value => `encodeURIComponent(${value})`),
  ].filter(Boolean).join(' + ')
}

const LABELLED = new Set(['fill', 'type', 'focus', 'select', 'check', 'uncheck', 'value'])
function locator({ role, name, text, exact, nth }, action) {
  const options = exact === undefined ? '' : `, { exact: ${exact} }`
  let found
  if (role) found = `page.getByRole(${quote(role)} as Parameters<Page["getByRole"]>[0], { name: ${expression(name || text)}${exact === undefined ? '' : `, exact: ${exact}`} })`
  else if (text || !LABELLED.has(action)) found = `page.getByText(${expression(name || text)}${options})`
  else found = `page.getByLabel(${expression(name)}${options})`
  return nth === undefined ? found : `${found}.nth(${nth - 1})`
}

const visibleText = text => `page.getByText(${expression(text)}).filter({ visible: true }).first()`
const urlAssert = (part, timeout) => `await expect(page).toHaveURL(url => url.href.includes(${expression(part)}), { timeout: ${timeout} })`

function assertions(expect, timeout) {
  const lines = Object.entries(expect ?? {}).map(([key, value]) => key === 'url' ? urlAssert(value, timeout) :
    `await expect(${visibleText(value)}).${key === 'gone' ? 'toBeHidden' : 'toBeVisible'}({ timeout: ${timeout} })`)
  return lines.length < 2 ? lines : ['await Promise.all([', ...lines.map(line => `  ${line.slice(6)},`), '])']
}

function actionLines(step, target) {
  const timeout = step.timeoutMs ?? (step.optional ? 2000 : 10_000)
  const options = `{ timeout: ${timeout} }`
  const field = (verb, value) => `await ${target}.${verb}(${value === undefined ? '' : `${expression(value)}, `}${options})`
  switch (step.action) {
    case 'open': return [`const destination = ${address(step.url)}`, 'assertSite(destination)', `await page.goto(destination, ${options})`]
    case 'click': {
      const extra = [step.button && `button: ${quote(step.button)}`, step.clickCount && `clickCount: ${step.clickCount}`].filter(Boolean)
      return [`await ${target}.click({ ${[...extra, `timeout: ${timeout}`].join(', ')} })`]
    }
    case 'fill': return [`await checkField(${target})`, field('fill', step.text)]
    case 'type': return [`await checkField(${target})`, `await ${target}.press("End", ${options})`, field('pressSequentially', step.text)]
    case 'check': case 'uncheck': case 'hover': case 'focus': return [field(step.action)]
    case 'press': return target ? [`await checkField(${target})`, field('press', step.key)] : ['await checkField(page.locator(":focus"), true)', `await page.keyboard.press(${expression(step.key)})`]
    case 'drag': return [`await ${target}.dragTo(${locator(step.toTarget, 'drag')}, ${options})`]
    case 'select': return [`await select(${target}, [${(step.values ?? [step.text]).map(value => expression(value)).join(', ')}], ${timeout})`]
    case 'form': return Object.entries(step.fields).map(([label, value]) => {
      const field = `page.getByLabel(${quote(label)})`
      return typeof value === 'boolean' ? `await ${field}.setChecked(${value}, ${options})` : `await fillFormField(${field}, ${expression(value)}, ${timeout})`
    })
    case 'wait': {
      const wait = step.waitFor
      if (!wait) return [`await page.waitForTimeout(${step.waitMs})`]
      if (wait.load) return [`await page.waitForLoadState("load", ${options})`]
      if (wait.url !== undefined) return [urlAssert(wait.url, timeout)]
      return assertions({ text: wait.text }, timeout)
    }
    case 'text': return [`reads.push((await ${target ?? 'page.locator("body")'}.innerText(${options})).slice(${step.offset ?? 0}, ${(step.offset ?? 0) + (step.maxChars ?? 20_000)}))`]
    case 'value': return [`await checkField(${target})`, `reads.push(await ${target}.inputValue(${options}))`]
    case 'back': return [`await page.goBack(${options})`]
    case 'forward': return [`await page.goForward(${options})`]
    case 'reload': return [`await page.reload(${options})`]
    case 'scroll': {
      const [x, y] = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[step.direction ?? 'down']
      const amount = step.amount ?? 600
      return [...(target ? [field('hover')] : []), `await page.mouse.wheel(${x * amount}, ${y * amount})`]
    }
    case 'person': return ['await page.pause()']
    case 'ifExists':
      return [`const control = ${target}`, `if (await control.isVisible() && await control.isEnabled()) await control.click(${options})`]
    case 'repeatUntil':
      return [`const control = ${target}`, `for (let attempt = 0; attempt < ${step.maxIterations}; attempt++) {`,
        '  assertSite(page.url())', '  if (!await control.isVisible() || !await control.isEnabled()) break',
        `  await control.click(${options})`, '}']
    case 'extract':
      return [
        `const rows = await page.evaluate(({ selector, fields, maxItems }) => {`,
        '  const rows = Array.from(document.querySelectorAll<HTMLElement>(selector))',
        '    .filter(row => row.getClientRects().length > 0 && getComputedStyle(row).visibility !== "hidden").slice(0, maxItems)',
        '  return rows.map(row => Object.fromEntries(Object.entries(fields).map(([key, field]) => {',
        '    const item = field ? row.querySelector<HTMLElement>(field) : row',
        '    const visible = item && item.getClientRects().length && !item.matches("input, textarea, [contenteditable], [data-linxiq-vault-filled]")',
        '    return [key, visible ? item.innerText.trim().slice(0, 300) : ""]',
        '  })))', `}, ${quote({ selector: step.selector, fields: step.fields, maxItems: step.maxItems })})`,
        'reads.push(JSON.stringify(rows))',
      ]
    default: throw new Error(`Unknown flow action ${step.action}`)
  }
}

function stepLines(step, index) {
  const comment = `// ${index + 1}. ${describeStep(step).replace(/[\r\n\u2028\u2029]+/g, ' ')}`
  if (step.irreversible === 'payment') return [comment, 'throw new Error("需要本人确认并执行本次付款")']
  if (step.action === 'script') return [comment, 'throw new Error("这一步需要灵栖内的脚本授权")']
  if (step.action === 'fill' && typeof step.text === 'object') return [comment, 'throw new Error("这一步需要灵栖本机保险箱")']
  const target = step.target ? locator(step.target, step.action) : undefined
  const lines = [comment]
  if (step.action !== 'open') lines.push('assertSite(page.url())')
  if (step.irreversible) lines.push('if (params.allowIrreversible !== true) throw new Error("请先确认不可逆步骤")')
  const body = [...actionLines(step, target), 'assertSite(page.url())', ...assertions(step.expect, step.timeoutMs ?? EXPECT_MS)]
  if (step.optional && target && !step.irreversible) {
    lines.push(`if (await present(${target}, ${step.timeoutMs ?? 2000})) {`, ...body.map(line => `  ${line}`), '}')
  } else lines.push(...body)
  return lines
}

const CHECK_FIELD = [
  'async function checkField(field: Locator, allowEmpty = false) {',
  '  if (allowEmpty && !await field.count()) return',
  '  const sensitive = await field.evaluate(el => {',
  '    const label = [el.getAttribute("name"), el.getAttribute("id"), el.getAttribute("placeholder"), el.getAttribute("aria-label"), ...Array.from((el as HTMLInputElement).labels ?? [], label => label.textContent)].join(" ")',
  '    return el.matches(\'input[type=password], input[autocomplete~=one-time-code], input[autocomplete~=cc-number], input[autocomplete~=cc-csc], input[autocomplete~=current-password], input[autocomplete~=new-password]\') || /密码|验证码|动态码|安全码|卡号|password|passcode|one[ -]?time[ -]?(?:code|password)|verification[ -]?code|\\botp\\b/i.test(label)',
  '  }, undefined, { timeout: 10_000 })',
  '  if (sensitive) throw new Error("需要本人操作密码、验证码或支付信息")',
  '}', '',
]

const SELECT = [
  'async function select(field: Locator, values: string[], timeout: number) {',
  '  const options = await field.evaluate(el => Array.from((el as HTMLSelectElement).options, option => ({ value: option.value, label: option.label })), undefined, { timeout })',
  '  const picked = values.map(value => {',
  '    const option = options.find(option => option.value === value || option.label === value)',
  '    if (!option) throw new Error("找不到选项：" + value)',
  '    return option.value',
  '  })',
  '  await field.selectOption(picked, { timeout })',
  '}', '',
]

function playwright(flow) {
  const active = flow.steps.filter(step => step.irreversible !== 'payment')
  const actions = active.map(step => step.action)
  const read = actions.some(action => ['text', 'value', 'extract'].includes(action))
  const fields = actions.some(action => ['fill', 'type', 'form', 'press', 'value'].includes(action))
  const select = actions.includes('select') || actions.includes('form')
  const optional = active.some(step => step.optional && step.target && !step.irreversible)
  const allowFlag = flow.params.some(param => param.name === 'allowIrreversible')
  if (allowFlag && active.some(step => step.irreversible)) throw new Error('The flow parameter allowIrreversible conflicts with the export approval flag')
  const hasAssertions = active.some(step => step.expect || (step.action === 'wait' && (step.waitFor?.text !== undefined || step.waitFor?.url !== undefined)))
  const imports = [hasAssertions ? 'expect' : '', 'type Page', fields || select || optional ? 'type Locator' : ''].filter(Boolean).join(', ')
  const code = [`import { ${imports} } from "@playwright/test"`, '', 'type Params = {',
    ...flow.params.map(({ name }) => `  ${name}: string | number`), ...(!allowFlag ? ['  allowIrreversible?: boolean'] : []), '}', '']
  if (!flow.steps.length) return [...code, 'export async function run(_page: Page, _params: Params) {', `  return { guide: ${quote(flow.guide)} }`, '}', ''].join('\n')
  code.push(
    'function assertSite(address: string) {',
    '  const { protocol, hostname, pathname } = new URL(address)',
    `  const sites: string[] = ${quote(flow.sites)}`,
    `  const protectedHosts: string[] = ${quote(LINXIQ_SITES.hosts)}`,
    '  if (!["http:", "https:"].includes(protocol) || !sites.some(site => hostname === site || hostname.endsWith("." + site))) {',
    '    throw new Error("当前网址不在做法的适用范围内")',
    '  }',
    '  if (protectedHosts.includes(hostname) && (pathname === "/app" || pathname.startsWith("/app/"))) {',
    '    throw new Error("灵栖页面只能由本人操作")',
    '  }',
    '}', '',
  )
  if (active.some(step => step.url && /^https?:\/\/[^/?#]*\{\{/i.test(step.url))) code.push(
    'function hostParam(value: string) {',
    '  if (!/^[A-Za-z0-9.-]*$/.test(value)) throw new Error("网站参数无效")',
    '  return value',
    '}', '',
  )
  if (fields) code.push(...CHECK_FIELD)
  if (select) code.push(...SELECT)
  if (actions.includes('form')) code.push(
    'async function fillFormField(field: Locator, text: string, timeout: number) {',
    '  await checkField(field)',
    '  if (await field.evaluate(el => el.localName === "select", undefined, { timeout })) await select(field, [text], timeout)',
    '  else await field.fill(text, { timeout })',
    '}', '',
  )
  if (optional) code.push(
    'async function present(field: Locator, timeout: number) {',
    '  try { await field.waitFor({ state: "visible", timeout }); return true }',
    '  catch (error) { if (error instanceof Error && error.name === "TimeoutError") return false; throw error }',
    '}', '',
  )
  code.push('export async function run(page: Page, params: Params) {')
  if (read) code.push('  const reads: string[] = []')
  for (const [index, step] of flow.steps.entries()) {
    code.push('  {', ...stepLines(step, index).map(line => `    ${line}`), '  }')
  }
  if (read) code.push('  return reads')
  return [...code, '}', ''].join('\n')
}

export function exportFlow(input, format) {
  const flow = checkFlow(input)
  if (format === 'playwright') return playwright(flow)
  if (format === 'skill') {
    const headings = [`# ${flow.name}`, '', ...(flow.description ? [flow.description, ''] : []), ...(flow.guide ? [flow.guide, ''] : [])]
    return [...headings, `适用网站：${flow.sites.join('、')}`,
      ...(flow.steps.length ? ['', ...flow.steps.map((step, index) => `${index + 1}. ${describeStep(step)}`)] : []), ''].join('\n')
  }
  throw new Error('format is playwright or skill')
}
