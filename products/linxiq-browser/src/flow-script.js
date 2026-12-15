import { parse } from 'acorn'

const invalid = () => Object.assign(new Error('脚本只能读取页面并处理返回的基础数据'), { code: 'INVALID_ARGUMENT' })
const member = (node, name) => node?.type === 'MemberExpression' && !node.computed && node.property.name === name
const identifier = (node, name) => node?.type === 'Identifier' && node.name === name
const text = node => {
  if (node?.type !== 'Literal' || typeof node.value !== 'string' || !node.value || node.value.length > 250) throw invalid()
  return node.value
}

function roleOptions(node) {
  if (node === undefined) return {}
  if (node.type !== 'ObjectExpression') throw invalid()
  const entries = []
  for (const property of node.properties) {
    const name = property.key?.name
    if (property.type !== 'Property' || property.computed || property.method ||
      !['name', 'exact'].includes(name) || (name === 'exact' && typeof property.value?.value !== 'boolean')) throw invalid()
    entries.push([name, name === 'name' ? text(property.value) : property.value.value])
  }
  return Object.fromEntries(entries)
}

function playwrightRead(node) {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed || node.arguments.length) throw invalid()
  const { object, property } = node.callee
  const method = property.name
  if (identifier(object, 'page') && ['title', 'url'].includes(method)) return { op: 'page', method }
  if (!['innerText', 'textContent', 'allTextContents', 'count', 'isVisible'].includes(method)) throw invalid()
  let call = object, nth
  if (call.type === 'CallExpression' && member(call.callee, 'nth') && call.arguments.length === 1) {
    nth = call.arguments[0].value
    if (!Number.isSafeInteger(nth) || nth < 0 || nth > 99) throw invalid()
    call = call.callee.object
  }
  if (call.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed ||
    !identifier(call.callee.object, 'page')) throw invalid()
  const kind = call.callee.property.name, [label, options] = call.arguments
  if (kind === 'getByRole' && call.arguments.length >= 1 && call.arguments.length <= 2) {
    return { op: 'locator', kind, query: text(label), options: roleOptions(options), method, nth }
  }
  if (['getByText', 'getByLabel', 'locator'].includes(kind) && call.arguments.length === 1) {
    return { op: 'locator', kind, query: text(label), method, nth }
  }
  throw invalid()
}

function pageRead(node) {
  if (member(node, 'title') && identifier(node.object, 'document')) return { op: 'title' }
  if (node.type !== 'MemberExpression' || node.computed || !['textContent', 'innerText', 'length'].includes(node.property.name)) throw invalid()
  const call = node.object
  if (call.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed ||
    !identifier(call.callee.object, 'document') || call.arguments.length !== 1) throw invalid()
  const method = call.callee.property.name, property = node.property.name
  if ((property === 'length' ? 'querySelectorAll' : 'querySelector') !== method) throw invalid()
  return { op: 'dom', selector: text(call.arguments[0]), property, method }
}

function plan(node, engine, depth = 0) {
  if (!node || depth > 8) throw invalid()
  const sub = child => plan(child, engine, depth + 1)
  if (node.type === 'ChainExpression') return sub(node.expression)
  if (node.type === 'AwaitExpression' && engine === 'playwright') return sub(node.argument)
  if (node.type === 'ArrayExpression' && node.elements.length <= 20) return { op: 'array', values: node.elements.map(sub) }
  if (node.type === 'Literal' && (typeof node.value === 'number' && Number.isFinite(node.value) || typeof node.value === 'string' ||
    node.value === null || typeof node.value === 'boolean')) return { op: 'literal', value: node.value }
  if (node.type === 'BinaryExpression' && ['+', '-', '*'].includes(node.operator)) {
    return { op: 'math', operator: node.operator, left: sub(node.left), right: sub(node.right) }
  }
  return engine === 'playwright' ? playwrightRead(node) : pageRead(node)
}

/** Parse a read-only subset, so no JavaScript supplied by an Agent runs with Node or unrestricted page privileges. */
export function flowScriptPlan(engine, code) {
  if (!['playwright', 'page'].includes(engine) || typeof code !== 'string' || !code.trim() || code.length > 2000) throw invalid()
  let parsed
  try { parsed = parse(code, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true }) }
  catch { throw invalid() }
  if (parsed.body.length !== 1 || parsed.body[0].type !== 'ReturnStatement') throw invalid()
  return plan(parsed.body[0].argument, engine)
}

const scriptWrites = new Set(['goto', 'goBack', 'goForward', 'reload', 'click', 'fill', 'press', 'check', 'uncheck', 'hover', 'selectOption', 'dragTo', 'scrollIntoViewIfNeeded'])

export function approvedScriptShape(engine, code) {
  if (!['playwright', 'page'].includes(engine) || typeof code !== 'string' || !code.trim() || code.length > 16_000) throw invalid()
  const expression = source => {
    const statements = parse('(' + source + ')', { ecmaVersion: 'latest' }).body
    if (statements.length !== 1 || statements[0].type !== 'ExpressionStatement') throw invalid()
    return statements[0].expression
  }
  if (engine === 'page') {
    try { flowScriptPlan(engine, code); return { code, readonly: true } } catch { /* Full page snippets are checked below. */ }
    try { if (expression('async () => {\n' + code + '\n}').type !== 'ArrowFunctionExpression') throw invalid() } catch { throw invalid() }
    return { code, readonly: false }
  }
  let source = code, tree
  try {
    tree = expression(source)
  } catch {
    try { flowScriptPlan('playwright', code) } catch { throw invalid() }
    source = 'async ({ page, params }) => {\n' + code + '\n}'
    tree = expression(source)
  }
  if (!tree?.async || !['ArrowFunctionExpression', 'FunctionExpression'].includes(tree.type)) throw invalid()
  const remains = [tree]
  let readonly = true
  for (let count = 0; remains.length; count++) {
    if (count > 8000) throw invalid()
    const node = remains.pop()
    if (node.type === 'ImportExpression') throw invalid()
    if (node.type === 'MemberExpression' && (node.computed || scriptWrites.has(node.property.name))) readonly = false
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) remains.push(...child.filter(value => value?.type))
      else if (child?.type) remains.push(child)
    }
  }
  return { code: source, readonly }
}

/** Executed in the controlled document only. */
export function paymentOrSensitiveDocument() {
  if (/(?:^|\/)(?:checkout|billing|payment|pay|transfer)(?:[-/_.]|$)/i.test(location.pathname)) return true
  if (document.querySelector('[data-linxiq-vault-filled="true"], [autocomplete^="cc-"], input[type="password"]')) return true
  return Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]')).some(element =>
    /付款|立即支付|确认支付|转账|\b(?:pay now|make payment|transfer funds|place order)\b/i.test(
      [element.getAttribute('aria-label'), element.getAttribute('value'), element.textContent].join(' ')))
}

function math(op, left, right) {
  if (op === '+' && typeof left === 'string' && typeof right === 'string') return (left + right).slice(0, 3000)
  if (!Number.isFinite(left) || !Number.isFinite(right)) throw new Error('脚本计算无效')
  const result = op === '+' ? left + right : op === '-' ? left - right : left * right
  if (!Number.isFinite(result)) throw new Error('脚本计算无效')
  return result
}

export async function runPlaywrightScript(page, ast, policy, timeout) {
  const deadline = Date.now() + timeout
  async function run(node) {
    if (node.op === 'literal') return node.value
    if (node.op === 'array') { const results = []; for (const part of node.values) results.push(await run(part)); return results }
    if (node.op === 'math') return math(node.operator, await run(node.left), await run(node.right))
    policy(page.url())
    if (Date.now() >= deadline) throw new Error('脚本读取超时')
    if (node.op === 'page') {
      if (node.method === 'title') return (await page.title()).slice(0, 3000)
      const url = new URL(page.url())
      return url.origin + url.pathname
    }
    const selected = page[node.kind](node.query, node.options)
    const target = node.nth === undefined ? selected : selected.nth(node.nth)
    const value = await target[node.method]({ timeout: Math.max(1, deadline - Date.now()) })
    policy(page.url())
    if (Array.isArray(value)) return value.slice(0, 80).map(text => text.slice(0, 300))
    return typeof value === 'string' ? value.slice(0, 3000) : value
  }
  return run(ast)
}

/** Render only trusted templates with encoded literals, to run in the extension's isolated world. */
export function pageScriptSource(ast) {
  const emit = node => {
    if (node.op === 'title') return 'document.title.slice(0, 3000)'
    if (node.op === 'literal') return JSON.stringify(node.value)
    if (node.op === 'array') return '[' + node.values.map(emit).join(', ') + ']'
    if (node.op === 'math') return `number(${JSON.stringify(node.operator)}, ${emit(node.left)}, ${emit(node.right)})`
    const call = `document.${node.method}(${JSON.stringify(node.selector)})`
    return node.property === 'length' ? `${call}.length` : `(${call}?.${node.property} ?? '').slice(0, 3000)`
  }
  return `const number = ${math.toString()}; return ${emit(ast)};`
}
