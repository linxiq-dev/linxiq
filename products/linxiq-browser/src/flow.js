/**
 * A flow of the account's 做法库 (link_flows): steps a person allowed into the library, replayed by the extension on
 * the computer whose browser runs them (tool.js, action flow) and only handed back to the Agent when a step fails.
 *
 *   flow   { name, description?, guide?, sites: [host], params?: [{ name, description?, example? }], steps?: [step], pace? }
 *   step   { action, target?, toTarget?, fields? (form: { label: text | true | false }), url?, text?, values?, key?, waitFor?, waitMs?, timeoutMs?, direction?, amount?,
 *            clickCount?, button?, perKey?, maxChars?, offset?, pace?, note?, optional?, expect?, irreversible? }
 *   target { role?, name?, text?, nth?, exact? }: found on the page by its label or text, as find finds it, never by a
 *            reference (references end with the page)
 *
 * Declarative on purpose (product-direction 七、15): a flow opens, clicks, fills, waits and reads, and only on its own
 * sites; there is no way to run code in the page. Values come from params as {{name}} (in an address: as they are in
 * the host, encoded but for slashes in the path, encoded after ? or #); secrets are never written into a flow. The client library (products/linxiq-computer/flows.js) checks
 * flows with the same checkFlow before the person is asked.
 */

import { approvedScriptShape } from './flow-script.js'
import { FLOW_CONTROLS } from './flow-controls.js'

export const FLOW_ACTIONS = ['open', 'click', 'fill', 'form', 'type', 'press', 'hover', 'check', 'uncheck', 'select', 'scroll', 'wait', 'text', 'value', 'back', 'forward', 'reload', 'focus', 'drag', 'person', 'script', ...FLOW_CONTROLS]
export const FLOW_LIMITS = { name: 80, description: 500, guide: 4000, sites: 10, params: 20, steps: 40, note: 200, text: 2000, label: 200, bytes: 24576 }
export const EXPECT_MS = 5_000
export const FLOW_CONFIRM_MS = 180_000
const TARGETED = new Set(['click', 'fill', 'type', 'hover', 'check', 'uncheck', 'select', 'focus', 'drag', 'value'])
const PARAM = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}/g
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$|^localhost$|^(?:\d{1,3}\.){3}\d{1,3}$/
const STEP_KEYS = new Set(['action', 'target', 'toTarget', 'fields', 'url', 'text', 'values', 'key', 'waitFor', 'waitMs', 'timeoutMs', 'direction', 'amount', 'clickCount', 'button', 'perKey', 'maxChars', 'offset', 'pace', 'note', 'optional', 'expect', 'irreversible', 'checkout', 'engine', 'code', 'maxIterations', 'selector', 'maxItems'])
const PERSON_KEYS = new Set(['action', 'note', 'expect'])
const SCRIPT_KEYS = new Set(['action', 'engine', 'code', 'note', 'expect', 'irreversible'])
const EXPECT_KEYS = new Set(['text', 'url', 'gone'])
const TARGET_KEYS = new Set(['role', 'name', 'text', 'nth', 'exact'])
const FLOW_KEYS = new Set(['name', 'description', 'guide', 'sites', 'params', 'steps', 'pace'])

const invalid = message => Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' })
const string = (value, max, what) => {
  if (typeof value !== 'string') throw invalid(`${what} must be text`)
  if ([...value].length > max) throw invalid(`${what} is at most ${max} characters`)
  return value
}
const only = (value, keys, what) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${what} must be an object`)
  const unknown = Object.keys(value).filter(key => !keys.has(key))
  if (unknown.length) throw invalid(`${what} has no ${unknown.join(', ')}`)
}

function checkExpect(expect, what) {
  only(expect, EXPECT_KEYS, what)
  const checked = {}
  for (const [key, value] of Object.entries(expect)) {
    const condition = string(value, key === 'url' ? 2000 : FLOW_LIMITS.label, `${what}.${key}`)
    if (!condition.trim()) throw invalid(`${what}.${key} cannot be blank`)
    checked[key] = condition
  }
  if (!Object.keys(checked).length) throw invalid(`${what} needs text, url or gone`)
  return checked
}

/** A site of a flow: a host name (example.com, which takes its subdomains too; *.example.com is the same). */
export function siteOf(value) {
  const host = string(value, 253, 'A site').trim().toLowerCase().replace(/^\*\./, '')
  if (!HOST.test(host)) throw invalid(`${value} is not a host name (example.com, without https:// or a path)`)
  return host
}
/** Whether an address is on one of the sites (the host itself or a subdomain of it). */
export function onSites(address, sites) {
  let host
  try { const url = new URL(address); if (!['http:', 'https:'].includes(url.protocol)) return false; host = url.hostname.toLowerCase() } catch { return false }
  return sites.some(site => host === site || host.endsWith(`.${site}`))
}
const hostOf = address => { try { return new URL(address).hostname } catch { return String(address).slice(0, 80) } }

export function checkTarget(target, what) {
  only(target, TARGET_KEYS, what)
  const checked = {}
  if (target.role !== undefined) checked.role = string(target.role, 40, `${what}.role`).trim().toLowerCase()
  if (target.name !== undefined) checked.name = string(target.name, FLOW_LIMITS.label, `${what}.name`).trim()
  if (target.text !== undefined) checked.text = string(target.text, FLOW_LIMITS.label, `${what}.text`).trim()
  if (!checked.name && !checked.text) throw invalid(`${what} needs name (its label) or text`)
  if (target.nth !== undefined) { if (!Number.isInteger(target.nth) || target.nth < 1 || target.nth > 20) throw invalid(`${what}.nth is 1–20`); checked.nth = target.nth }
  if (target.exact !== undefined) checked.exact = target.exact === true
  return checked
}

export function checkVaultReference(value) {
  only(value, new Set(['secret', 'field']), 'Vault reference')
  const secret = string(value.secret, 64, 'secret').trim()
  const field = string(value.field, 32, 'field')
  if (!secret || !/^[A-Za-z][A-Za-z0-9]*$/.test(field)) throw invalid('代填需要保险箱条目及字段')
  return { secret, field }
}

export function checkCheckout(value) {
  only(value, new Set(['amount', 'summary']), 'checkout')
  return { amount: checkTarget(value.amount, 'checkout.amount'), summary: checkTarget(value.summary, 'checkout.summary') }
}

function checkControl(step, what) {
  const common = ['action', 'note', 'expect', 'timeoutMs']
  const max = (value, fallback, limit) => {
    if (value === undefined) return fallback
    if (!Number.isInteger(value) || value < 1 || value > limit) throw invalid(`${what} 上限为 ${limit}`)
    return value
  }
  const result = { action: step.action,
    ...(step.note !== undefined ? { note: string(step.note, FLOW_LIMITS.note, `${what}.note`).trim() } : {}),
    ...(step.expect !== undefined ? { expect: checkExpect(step.expect, `${what}.expect`) } : {}) }
  if (step.timeoutMs !== undefined) {
    if (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 30_000) throw invalid(`${what}.timeoutMs is 100–30000`)
    result.timeoutMs = step.timeoutMs
  }
  if (step.action === 'extract') {
    only(step, new Set([...common, 'selector', 'fields', 'maxItems']), what)
    const selector = string(step.selector, 240, `${what}.selector`).trim()
    const fields = Object.entries(step.fields ?? {})
    if (!selector || !step.fields || Array.isArray(step.fields) || typeof step.fields !== 'object' || !fields.length || fields.length > 8 ||
      fields.some(([key]) => !/^[A-Za-z][a-zA-Z0-9_]{0,31}$/.test(key) || key === 'constructor')) throw invalid('提取需要行选择器和 1–8 个有名称的字段')
    return { ...result, selector, fields: Object.fromEntries(fields.map(([key, value]) => [key, string(value, 240, key).trim()])), maxItems: max(step.maxItems, 20, 100) }
  }
  only(step, new Set([...common, 'target', 'irreversible', ...(step.action === 'repeatUntil' ? ['maxIterations'] : [])]), what)
  const target = checkTarget(step.target, `${what}.target`)
  if (step.irreversible !== undefined && step.irreversible !== true ||
    /付款|支付|转账|\b(?:pay|transfer)\b/i.test(target.name ?? target.text)) throw invalid('控制步骤不能用于付款或转账')
  return { ...result, target, ...(step.irreversible ? { irreversible: true } : {}),
    ...(step.action === 'repeatUntil' ? { maxIterations: max(step.maxIterations, 10, 20) } : {}) }
}

function checkStep(step, index) {
  const what = `Step ${index + 1}`
  only(step, STEP_KEYS, what)
  if (!FLOW_ACTIONS.includes(step.action)) throw invalid(`${what}: action is one of ${FLOW_ACTIONS.join(', ')}`)
  if (FLOW_CONTROLS.has(step.action)) return checkControl(step, what)
  if (step.maxIterations !== undefined || step.selector !== undefined || step.maxItems !== undefined) throw invalid('这些字段用于控制步骤')
  if (step.action === 'person') {
    only(step, PERSON_KEYS, what)
    const note = string(step.note, FLOW_LIMITS.note, `${what}.note`).trim()
    if (!note) throw invalid(`${what} (person) needs note`)
    return { action: step.action, note, ...(step.expect !== undefined ? { expect: checkExpect(step.expect, `${what}.expect`) } : {}) }
  }
  if (step.action === 'script') {
    only(step, SCRIPT_KEYS, what)
    const { readonly } = approvedScriptShape(step.engine, step.code)
    if (step.irreversible !== undefined && step.irreversible !== true) throw invalid('脚本不能用于付款或转账')
    return { action: step.action, engine: step.engine, code: step.code,
      ...(!readonly || step.irreversible === true ? { irreversible: true } : {}),
      ...(step.note !== undefined ? { note: string(step.note, FLOW_LIMITS.note, `${what}.note`).trim() } : {}),
      ...(step.expect !== undefined ? { expect: checkExpect(step.expect, `${what}.expect`) } : {}) }
  }
  if (step.engine !== undefined || step.code !== undefined) throw invalid('engine and code are for script steps')
  const checked = { action: step.action }
  if (step.target !== undefined) checked.target = checkTarget(step.target, `${what}.target`)
  if (step.toTarget !== undefined) checked.toTarget = checkTarget(step.toTarget, `${what}.toTarget`)
  if (TARGETED.has(step.action) && !checked.target) throw invalid(`${what} (${step.action}) needs target`)
  if (step.action === 'drag' && !checked.toTarget) throw invalid(`${what} (drag) needs toTarget`)
  if (step.action === 'open') {
    checked.url = string(step.url ?? '', 2000, `${what}.url`).trim()
    if (!/^https?:\/\//i.test(checked.url)) throw invalid(`${what} (open) needs an http(s) url`)
  }
  if (step.text !== undefined) checked.text = step.action === 'fill' && typeof step.text === 'object' ? checkVaultReference(step.text) : string(step.text, FLOW_LIMITS.text, `${what}.text`)
  if (step.key !== undefined) checked.key = string(step.key, FLOW_LIMITS.text, `${what}.key`)
  if (step.checkout !== undefined) {
    if (step.action !== 'fill' || typeof checked.text !== 'object') throw invalid('checkout is for a vault fill')
    checked.checkout = checkCheckout(step.checkout)
  }
  if ((step.action === 'fill' || step.action === 'type') && checked.text === undefined) throw invalid(`${what} (${step.action}) needs text`)
  if (step.action === 'form') {
    const fields = step.fields
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length || Object.keys(fields).length > 30) throw invalid(`${what} (form) needs fields: 1–30 { label: value }`)
    checked.fields = Object.fromEntries(Object.entries(fields).map(([label, value]) => [string(label, FLOW_LIMITS.label, `${what}.fields label`).trim(),
      typeof value === 'boolean' ? value : string(value, FLOW_LIMITS.text, `${what}.fields.${label}`)]))
  } else if (step.fields !== undefined) throw invalid(`${what}: fields is for form`)
  if (step.action === 'press' && !checked.key) throw invalid(`${what} (press) needs key`)
  if (step.values !== undefined) {
    if (!Array.isArray(step.values) || !step.values.length || step.values.length > 20) throw invalid(`${what}.values is 1–20 options`)
    checked.values = step.values.map(value => string(value, FLOW_LIMITS.label, `${what}.values`))
  }
  if (step.action === 'select' && checked.text === undefined && !checked.values) throw invalid(`${what} (select) needs text or values`)
  if (step.waitFor !== undefined) {
    only(step.waitFor, new Set(['text', 'url', 'load']), `${what}.waitFor`)
    const { text, url, load } = step.waitFor
    if ([text, url, load].filter(value => value !== undefined).length !== 1) throw invalid(`${what}.waitFor is one of { text }, { url } or { load: true }`)
    checked.waitFor = text !== undefined ? { text: string(text, FLOW_LIMITS.label, `${what}.waitFor.text`) } : url !== undefined ? { url: string(url, 2000, `${what}.waitFor.url`) } : { load: true }
  }
  if (step.action === 'wait' && !checked.waitFor && step.waitMs === undefined) throw invalid(`${what} (wait) needs waitFor or waitMs`)
  const numbers = { waitMs: [0, 30_000], timeoutMs: [100, 30_000], amount: [1, 100_000], clickCount: [1, 3], maxChars: [1, 100_000], offset: [0, 10_000_000] }
  for (const [key, [low, high]] of Object.entries(numbers)) {
    if (step[key] === undefined) continue
    if (typeof step[key] !== 'number' || !Number.isFinite(step[key]) || step[key] < low || step[key] > high) throw invalid(`${what}.${key} is ${low}–${high}`)
    checked[key] = step[key]
  }
  if (step.direction !== undefined) { if (!['up', 'down', 'left', 'right'].includes(step.direction)) throw invalid(`${what}.direction is up, down, left or right`); checked.direction = step.direction }
  if (step.button !== undefined) { if (!['left', 'right', 'middle'].includes(step.button)) throw invalid(`${what}.button is left, right or middle`); checked.button = step.button }
  if (step.pace !== undefined) { if (!['human', 'fast'].includes(step.pace)) throw invalid(`${what}.pace is human or fast`); checked.pace = step.pace }
  if (step.perKey !== undefined) checked.perKey = step.perKey === true
  if (step.optional !== undefined) checked.optional = step.optional === true
  if (step.note !== undefined) checked.note = string(step.note, FLOW_LIMITS.note, `${what}.note`).trim()
  if (step.expect !== undefined) checked.expect = checkExpect(step.expect, `${what}.expect`)
  if (step.irreversible !== undefined) {
    if (step.irreversible !== true && step.irreversible !== 'payment') throw invalid(`${what}.irreversible is true or 'payment'`)
    checked.irreversible = step.irreversible
  }
  return checked
}

/** The placeholders a value uses. */
const placeholders = value => [...String(value).matchAll(PLACEHOLDER)].map(match => match[1])
/** Every string of a step that takes {{params}}. */
const templated = step => [step.url, step.text, step.key, ...(step.values ?? []), ...Object.values(step.fields ?? {}), step.target?.name, step.target?.text, step.toTarget?.name, step.toTarget?.text, step.waitFor?.text, step.waitFor?.url, ...Object.values(step.expect ?? {})].filter(value => typeof value === 'string')

/** A flow as the library keeps it and the extension runs it, or INVALID_ARGUMENT saying what is wrong. */
export function checkFlow(flow) {
  only(flow, FLOW_KEYS, 'A flow')
  if (new TextEncoder().encode(JSON.stringify(flow)).length > FLOW_LIMITS.bytes) throw invalid(`A flow is at most ${FLOW_LIMITS.bytes / 1024} KB`)
  const name = string(flow.name ?? '', FLOW_LIMITS.name, 'name').trim()
  if (!name) throw invalid('A flow needs a name')
  const checked = { name }
  if (flow.description !== undefined) checked.description = string(flow.description, FLOW_LIMITS.description, 'description').trim()
  if (flow.guide !== undefined) checked.guide = string(flow.guide, FLOW_LIMITS.guide, 'guide').trim()
  if (!Array.isArray(flow.sites) || !flow.sites.length || flow.sites.length > FLOW_LIMITS.sites) throw invalid(`sites lists the 1–${FLOW_LIMITS.sites} hosts the flow works on`)
  checked.sites = [...new Set(flow.sites.map(siteOf))]
  const params = flow.params ?? []
  if (!Array.isArray(params) || params.length > FLOW_LIMITS.params) throw invalid(`params is at most ${FLOW_LIMITS.params}`)
  checked.params = params.map((param, index) => {
    only(param, new Set(['name', 'description', 'example']), `Param ${index + 1}`)
    if (typeof param.name !== 'string' || !PARAM.test(param.name)) throw invalid(`Param ${index + 1}: name is a letter then letters, digits or _ (at most 32)`)
    return { name: param.name, ...(param.description !== undefined ? { description: string(param.description, FLOW_LIMITS.note, `Param ${param.name}.description`).trim() } : {}),
      ...(param.example !== undefined ? { example: string(param.example, FLOW_LIMITS.label, `Param ${param.name}.example`) } : {}) }
  })
  const names = checked.params.map(param => param.name)
  if (new Set(names).size !== names.length) throw invalid('Two params have the same name')
  const steps = flow.steps === undefined && checked.guide ? [] : flow.steps
  if (!Array.isArray(steps) || (!steps.length && !checked.guide) || steps.length > FLOW_LIMITS.steps) throw invalid(`steps is 1–${FLOW_LIMITS.steps} steps unless the flow has a guide`)
  checked.steps = steps.map(checkStep)
  if (checked.steps.length && checked.steps[0].action !== 'open') throw invalid('A flow starts with open (its first page)')
  const used = new Set(checked.steps.flatMap(templated).flatMap(placeholders))
  const undeclared = [...used].filter(name => !names.includes(name))
  if (undeclared.length) throw invalid(`The steps use {{${undeclared.join('}}, {{')}}}, which params does not declare`)
  // An address whose host is fixed is checked now; one with a param in its host, when it runs.
  for (const [index, step] of checked.steps.entries()) {
    if (step.action !== 'open') continue
    const fixed = step.url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]
    if (!placeholders(fixed).length && !onSites(step.url, checked.sites)) throw invalid(`Step ${index + 1} opens ${hostOf(step.url)}, which is not one of sites (${checked.sites.join(', ')})`)
  }
  if (flow.pace !== undefined) { if (!['human', 'fast'].includes(flow.pace)) throw invalid('pace is human or fast'); checked.pace = flow.pace }
  return checked
}

/** The steps with the params put in (each declared param given, as text; in an address, URL-encoded). */
export function bindParams(flow, params = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid('params is an object: { name: value }')
  const declared = flow.params.map(param => param.name)
  const unknown = Object.keys(params).filter(name => !declared.includes(name))
  if (unknown.length) throw invalid(`This flow takes no ${unknown.join(', ')} (it takes ${declared.join(', ') || 'no params'})`)
  const missing = declared.filter(name => typeof params[name] !== 'string' && typeof params[name] !== 'number')
  if (missing.length) throw invalid(`This flow needs ${missing.join(', ')}`)
  const values = Object.fromEntries(declared.map(name => [name, String(params[name])]))
  for (const [name, value] of Object.entries(values)) if ([...value].length > FLOW_LIMITS.text) throw invalid(`${name} is at most ${FLOW_LIMITS.text} characters`)
  const put = (value, encode = text => text) => value.replace(PLACEHOLDER, (_, name) => encode(values[name]))
  // In an address, by where the param stands: in the host as it is (a host name's letters only), in the path encoded
  // but for its slashes (owner/repo), after ? or # encoded whole.
  const address = template => {
    const cut = template.search(/[?#]/), head = cut < 0 ? template : template.slice(0, cut), tail = cut < 0 ? '' : template.slice(cut)
    const [, scheme = '', rest = head] = /^(https?:\/\/)(.*)$/i.exec(head) ?? []
    const slash = rest.indexOf('/'), host = slash < 0 ? rest : rest.slice(0, slash), path = slash < 0 ? '' : rest.slice(slash)
    const hostPart = put(host, value => { if (!/^[A-Za-z0-9.-]*$/.test(value)) throw invalid(`A param in the host name takes letters, digits, . and - only (not ${JSON.stringify(value.slice(0, 40))})`); return value })
    return scheme + hostPart + put(path, value => encodeURIComponent(value).replace(/%2F/gi, '/')) + put(tail, encodeURIComponent)
  }
  const target = target => target && { ...target, ...(target.name !== undefined ? { name: put(target.name) } : {}), ...(target.text !== undefined ? { text: put(target.text) } : {}) }
  return flow.steps.map(step => ({ ...step,
    ...(step.url !== undefined ? { url: address(step.url) } : {}), ...(typeof step.text === 'string' ? { text: put(step.text) } : {}),
    ...(step.key !== undefined ? { key: put(step.key) } : {}), ...(step.values ? { values: step.values.map(value => put(value)) } : {}),
    ...(step.target ? { target: target(step.target) } : {}), ...(step.toTarget ? { toTarget: target(step.toTarget) } : {}),
    ...(step.fields ? { fields: Object.fromEntries(Object.entries(step.fields).map(([label, value]) => [label, typeof value === 'string' ? put(value) : value])) } : {}),
    ...(step.expect ? { expect: Object.fromEntries(Object.entries(step.expect).map(([key, value]) => [key, put(value)])) } : {}),
    ...(step.waitFor?.text !== undefined ? { waitFor: { text: put(step.waitFor.text) } } : step.waitFor?.url !== undefined ? { waitFor: { url: put(step.waitFor.url) } } : {}) }))
}

/** Roles a step of each kind means when its target names none: a field to fill, something to click. */
const FIELDS = ['textbox', 'searchbox', 'combobox', 'spinbutton']
const PREFERRED = { fill: FIELDS, type: FIELDS, focus: FIELDS, select: ['combobox', 'listbox', ...FIELDS], check: ['checkbox', 'radio', 'switch', 'menuitemcheckbox'], uncheck: ['checkbox', 'radio', 'switch', 'menuitemcheckbox'],
  click: ['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch', 'treeitem', 'gridcell', 'cell'] }
const fold = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * The reference of the target among what find found for its words ([{ ref, role, name }]; find matched them on the
 * label, the placeholder, the value or the element's own text): its role when it names one (else the roles its action
 * means first), an exact label first, then a label that contains the words, then the rest (only exact ones with
 * exact), the nth of them.
 */
export function pickTarget(found, target, action) {
  return rankTargets(found, target, action)[(target.nth ?? 1) - 1]?.item.ref
}

/**
 * What find found for a target's words, best first → [{ item, closeness, rank }]: its role when it names one, an exact
 * label before one that contains the words before the rest (only exact ones with exact), then the roles its action
 * means (a field to fill, something to click), then the page's order.
 */
export function rankTargets(found, target, action) {
  const wanted = fold(target.name ?? target.text)
  const closeness = item => fold(item.name) === wanted ? 0 : fold(item.name).includes(wanted) ? 1 : 2
  const roles = !target.role && PREFERRED[action]
  const rank = item => { if (!roles) return 0; const at = roles.indexOf(fold(item.role)); return at < 0 ? roles.length : at }
  return found.filter(item => !target.role || fold(item.role) === target.role)
    .map((item, index) => ({ item, index, closeness: closeness(item), rank: rank(item) }))
    .filter(entry => !target.exact || entry.closeness === 0)
    .sort((a, b) => a.closeness - b.closeness || a.rank - b.rank || a.index - b.index)
}

const label = target => `「${target.name ?? target.text}」${target.role ? `（${target.role}）` : ''}${target.nth > 1 ? `第 ${target.nth} 个` : ''}`
const EXPECT_LABELS = { text: '出现', url: '网址包含', gone: '消失' }
export const describeExpect = expect => Object.entries(expect).map(([key, value]) => `${EXPECT_LABELS[key]}「${value}」`).join('、')
/** What a step does, in the person's words: what they are shown when asked to allow the flow, and in a failure. */
export function describeStep(step) {
  if (step.action === 'person') return `${step.note}（由你来做）${step.expect ? `。做完应看到：${describeExpect(step.expect)}` : ''}`
  if (step.action === 'script') return `运行${step.engine === 'page' ? '页面' : ' Playwright '}脚本${step.irreversible ? '（回放前先问你）' : '（只读）'}${step.note ? ` · ${step.note}` : ''}`
  if (FLOW_CONTROLS.has(step.action)) {
    const text = step.action === 'extract' ? `提取列表，最多 ${step.maxItems} 条` :
      step.action === 'ifExists' ? `如果出现${label(step.target)}，点一下` : `重复点${label(step.target)}，最多 ${step.maxIterations} 次`
    return text + (step.irreversible ? '（回放前先问你）' : '') + (step.note ? `（${step.note}）` : '') +
      (step.expect ? `。做完应看到：${describeExpect(step.expect)}` : '')
  }
  const t = step.target ? label(step.target) : ''
  const said = {
    open: () => `打开 ${step.url}`, click: () => `${step.clickCount === 2 ? '双击' : step.button === 'right' ? '右键点' : '点'}${t}`,
    fill: () => `在${t}里填 ${typeof step.text === 'object' ? `保险箱「${step.text.secret}」的 ${step.text.field}` : step.text}`,
    form: () => `填表：${Object.entries(step.fields ?? {}).map(([label, value]) => value === true ? `勾选「${label}」` : value === false ? `不勾「${label}」` : `「${label}」填 ${value}`).join('，')}`, type: () => `在${t}里接着输入 ${step.text}`, press: () => `按 ${step.key}`, hover: () => `把鼠标移到${t}上`,
    check: () => `勾选${t}`, uncheck: () => `取消勾选${t}`, select: () => `在${t}里选 ${step.values?.join('、') ?? step.text}`,
    scroll: () => `${t ? `在${t}里` : ''}往${{ up: '上', down: '下', left: '左', right: '右' }[step.direction ?? 'down']}滚${step.amount ? ` ${step.amount} 像素` : ''}`,
    wait: () => step.waitFor?.text !== undefined ? `等页面出现「${step.waitFor.text}」` : step.waitFor?.url !== undefined ? `等地址变成 ${step.waitFor.url}` : step.waitFor ? '等页面加载完' : `等 ${Math.round(step.waitMs / 100) / 10} 秒`,
    text: () => `读${t ? `${t}的` : '页面的'}文字`, value: () => `读${t}的值`, back: () => '后退', forward: () => '前进', reload: () => '刷新页面', focus: () => `把光标放到${t}`,
    drag: () => `把${t}拖到${label(step.toTarget)}`,
  }[step.action]
  const warning = step.irreversible === 'payment' ? '（付款，每次都问）' : step.irreversible ? '（不可逆，回放前先问你）' : ''
  return `${said ? said() : step.action}${warning}${step.optional ? '（找不到就跳过）' : ''}${step.note ? `（${step.note}）` : ''}${step.expect ? `。做完应看到：${describeExpect(step.expect)}` : ''}`
}
