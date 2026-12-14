import { parse } from 'acorn'
import { checkLibraryFlow } from './flows.js'

const fail = message => Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' })
const AWAIT = node => node?.type === 'AwaitExpression' ? node.argument : node
const method = node => node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed ?
  { name: node.callee.property.name, receiver: node.callee.object, args: node.arguments } : undefined
const ident = (node, name) => node?.type === 'Identifier' && node.name === name
const text = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined
const kinds = new Map([['click', 'click'], ['fill', 'fill'], ['pressSequentially', 'type'], ['press', 'press'],
  ['hover', 'hover'], ['check', 'check'], ['uncheck', 'uncheck'], ['focus', 'focus'], ['selectOption', 'select']])
const sensitive = /密码|验证码|动态码|卡号|password|passcode|one[ -]?time[ -]?code|verification[ -]?code|\botp\b|cc-(?:number|csc)/i

function opt(node, allowed) {
  if (!node) return {}
  if (node.type !== 'ObjectExpression') return undefined
  const value = {}
  for (const property of node.properties) {
    const key = property.key?.name ?? text(property.key)
    if (property.type !== 'Property' || property.computed || property.method || property.kind !== 'init' ||
      !allowed.includes(key) || property.value.type !== 'Literal' || !['string', 'boolean', 'number'].includes(typeof property.value.value)) return undefined
    value[key] = property.value.value
  }
  return value
}

function target(node) {
  const call = method(node)
  if (!call) return undefined
  if (call.name === 'nth' && call.args.length === 1) {
    const index = call.args[0].value, parent = target(call.receiver)
    return parent && Number.isInteger(index) && index >= 0 && index < 20 ? { ...parent, nth: index + 1 } : undefined
  }
  if (!ident(call.receiver, 'page') || call.args.length > 2) return undefined
  const label = text(call.args[0])
  if (!label) return undefined
  const opts = opt(call.args[1], call.name === 'getByRole' ? ['name', 'exact'] : ['exact'])
  if (!opts || opts.exact !== undefined && typeof opts.exact !== 'boolean') return undefined
  const exact = opts.exact === undefined ? {} : { exact: opts.exact }
  if (call.name === 'getByRole' && typeof opts.name === 'string' && opts.name) return { role: label, name: opts.name, ...exact }
  if (call.name === 'getByText') return { text: label, ...exact }
  if (call.name === 'getByLabel') return { name: label, ...exact }
  return undefined
}

function value(node, params) {
  const fixed = text(node)
  if (fixed !== undefined) return fixed
  if (node?.type === 'MemberExpression' && !node.computed && ident(node.object, 'params') && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(node.property.name ?? '')) {
    params.add(node.property.name)
    return '{{' + node.property.name + '}}'
  }
}

function action(node, params) {
  const call = method(AWAIT(node))
  if (!call) return
  const { receiver, args, name } = call
  if (ident(receiver, 'page')) {
    const url = text(args[0])
    if (name === 'goto' && args.length === 1 && /^https?:\/\//i.test(url ?? '')) return { action: 'open', url }
    if (name === 'waitForURL' && args.length === 1 && url && !url.includes('*')) return { action: 'wait', waitFor: { url } }
    if (name === 'waitForLoadState' && (!args.length || args.length === 1 && url === 'load')) return { action: 'wait', waitFor: { load: true } }
    if (name === 'waitForTimeout' && args.length === 1 && Number.isInteger(args[0].value) && args[0].value >= 0 && args[0].value <= 30_000) {
      return { action: 'wait', waitMs: args[0].value }
    }
    if (!args.length && ['goBack', 'goForward', 'reload'].includes(name)) return { action: { goBack: 'back', goForward: 'forward', reload: 'reload' }[name] }
  }
  if (receiver?.type === 'CallExpression' && ident(receiver.callee, 'expect') && receiver.arguments.length === 1) {
    const found = target(receiver.arguments[0])
    if (name === 'toBeVisible' && found?.text && !found.nth && !found.exact && !args.length) {
      return { action: 'wait', waitFor: { text: found.text } }
    }
    if (name === 'toBeHidden' && found?.text && !found.nth && !found.exact && !args.length) {
      return { action: 'wait', waitMs: 0, expect: { gone: found.text } }
    }
  }
  const found = target(receiver), verb = kinds.get(name)
  if (!found || !verb) return
  const label = found.name ?? found.text
  if (sensitive.test(label)) throw fail('登录、验证码或敏感字段请改用本人接手')
  const mode = /付款|支付|转账|\b(?:pay|transfer)\b/i.test(label) ? 'payment' : /提交|发送|删除|\b(?:submit|send|delete)\b/i.test(label) ? true : undefined
  const part = { action: verb, target: found, ...(mode ? { irreversible: mode } : {}) }
  if (name === 'click' && args.length <= 1) {
    const opts = opt(args[0], ['button', 'clickCount', 'timeout'])
    if (!opts) return
    const { timeout, ...rest } = opts
    return { ...part, ...rest, ...(timeout === undefined ? {} : { timeoutMs: timeout }) }
  }
  if (['fill', 'pressSequentially', 'press', 'selectOption'].includes(name) && args.length === 1) {
    const body = value(args[0], params)
    if (body !== undefined) return { ...part, [name === 'press' ? 'key' : 'text']: body }
  }
  if (!args.length && ['hover', 'check', 'uncheck', 'focus'].includes(name)) return part
}

function programOf(input) {
  const prepared = input.trim().replace(/^\x60\x60\x60(?:javascript|js|typescript|ts)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i, '$1')
  const flags = { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true }
  let statements
  try { statements = parse(prepared, flags).body } catch { /* A standalone function expression is checked below. */ }
  const wrapped = '(' + prepared + ')'
  try {
    const [statement, extra] = parse(wrapped, flags).body
    const expression = statement?.expression
    if (!extra && expression?.async && expression.body?.type === 'BlockStatement') {
      return { source: wrapped, statements: expression.body.body }
    }
  } catch { /* Plain session snippets do not need parentheses. */ }
  if (!statements) throw fail('无法解析 Playwright 会话代码')
  return { source: prepared, statements }
}

/** Parse the session without opening pages, creating contexts, or running any source. */
export function importPlaywrightFlow({ code, name, sites, startUrl, guide }) {
  if (typeof code !== 'string' || !code.trim() || code.length > 16_000) throw fail('Playwright 会话代码应为 1–16000 字')
  if (sensitive.test(code)) throw fail('登录、验证码或敏感字段请改用本人接手')
  const { source, statements } = programOf(code)
  const params = new Set(), steps = [], defaults = new Set(), pending = []
  let keepTail = false, converted = 0, scripts = 0
  const addOpen = url => {
    let parsed
    try { parsed = new URL(url) } catch { throw fail('导入需要有效的起始网址') }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw fail('导入的网址只接受不带凭据的 HTTP 或 HTTPS')
    defaults.add(parsed.hostname)
    steps.push({ action: 'open', url })
  }
  if (startUrl !== undefined) addOpen(startUrl)
  const flush = () => {
    if (!pending.length) return
    if (!steps.length) throw fail('这段代码需要 startUrl，先给出脚本运行的网站')
    const body = pending.splice(0).join('\n')
    for (const match of body.matchAll(/\bparams\.([A-Za-z][A-Za-z0-9_]{0,31})\b/g)) params.add(match[1])
    steps.push({ action: 'script', engine: 'playwright', code: 'async ({ page, params }) => {\n' + body + '\n}' })
    scripts++
  }
  for (const statement of statements) {
    if (statement.type === 'EmptyStatement') continue
    if (statement.type === 'VariableDeclaration' || statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') keepTail = true
    const step = !keepTail && statement.type === 'ExpressionStatement' ? action(statement.expression, params) : undefined
    if (!step) { pending.push(source.slice(statement.start, statement.end)); continue }
    flush()
    if (step.action === 'open') {
      if (steps.length !== 1 || steps[0].url !== step.url || startUrl === undefined) addOpen(step.url)
    } else steps.push(step)
    converted++
  }
  flush()
  if (steps[0]?.action !== 'open') throw fail('导入需要先打开页面，或提供 startUrl')
  const flow = checkLibraryFlow({ name, sites: sites ?? [...defaults], ...(guide !== undefined ? { guide } : {}),
    params: [...params].map(name => ({ name })), steps })
  return { flow, converted, scripts }
}
