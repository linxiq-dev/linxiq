import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { isAbsolute, win32 } from 'node:path'

const MAX_BODY = 24 * 1024
const labels = {
  install: '安装插件', enable: '启用插件', disable: '停用插件', remove: '移除插件', rollback: '回滚插件',
  grant: '保存授权', revoke: '撤销授权', route: '保存规则', unroute: '删除规则', approve: '批准操作', reject: '拒绝操作',
  target: '新增主控端', untarget: '删除主控端',
}
const safetyHeaders = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin', 'x-frame-options': 'DENY',
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const boundedText = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''
const id = value => typeof value === 'string' && /^[^\s\p{C}]{1,256}$/u.test(value)
const targetId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const tokenEnv = value => typeof value === 'string' && /^LINXIQ_[A-Z0-9_]{1,86}$/.test(value)
const projection = (value, fields, max = 512) => Array.isArray(value) ? value.filter(isObject).slice(0, max).map(fields) : []
const names = value => Array.isArray(value) ? value.filter(id).slice(0, 128) : []
const idFields = (value, fields) => Object.fromEntries(fields.map(key => [key, id(value[key]) ? value[key] : '']))

function safeStatus(status) {
  const diagnostics = status?.diagnostics
  const events = diagnostics?.events
  return {
    running: status?.running === true,
    plugins: projection(status?.plugins, value => ({
      id: boundedText(value.id, 64), version: boundedText(value.version, 100), enabled: value.enabled === true,
      state: boundedText(value.state, 32), events: names(value.events),
      tools: projection(value.tools, tool => ({ name: boundedText(tool.name, 128), scope: boundedText(tool.scope, 128),
        effect: tool.effect === 'write' ? 'write' : 'read' }), 128),
    })),
    grants: projection(status?.grants, value => ({ ...idFields(value, ['pluginId', 'peerId', 'accountId', 'chatId']), scopes: names(value.scopes) })),
    rules: projection(status?.rules, value => ({ ...idFields(value, ['id', 'pluginId', 'name', 'accountId', 'chatId', 'targetId']),
      includeText: value.includeText === true, hasFilter: Object.hasOwn(value, 'contains') || Object.hasOwn(value, 'senderId') })),
    targets: projection(status?.targets, value => ({ id: boundedText(value.id, 64), type: boundedText(value.type, 32) })),
    pending: projection(status?.pending, value => ({ ...idFields(value, ['id', 'pluginId', 'peerId', 'accountId', 'chatId']),
      text: boundedText(value.text, 4096), expiresAt: boundedText(value.expiresAt, 48) })),
    diagnostics: {
      configurationError: !!diagnostics?.error,
      ...(isObject(events) && { events: {
        storageError: events.storageError === true,
        ...Object.fromEntries(['pending', 'inFlight', 'delivered', 'expired', 'unknown'].flatMap(key =>
          Number.isSafeInteger(events[key]) && events[key] >= 0 ? [[key, events[key]]] : [])),
      } }),
    },
  }
}

function validParams(action, value) {
  if (!isObject(value)) return false
  const sameFields = fields => Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
  if (action === 'status') return sameFields([])
  if (action === 'install') return sameFields(['sourceDir']) && typeof value.sourceDir === 'string' &&
    value.sourceDir.length <= 8192 && (isAbsolute(value.sourceDir) || win32.isAbsolute(value.sourceDir)) && !/[\0\r\n]/.test(value.sourceDir)
  if (action === 'grant' || action === 'revoke') {
    const fields = ['pluginId', 'peerId', 'accountId', 'chatId']
    return sameFields([...fields, 'scopes']) && fields.every(key => id(value[key])) &&
      Array.isArray(value.scopes) && value.scopes.length > 0 && value.scopes.length <= 128 && value.scopes.every(id)
  }
  if (action === 'route') {
    const fields = ['id', 'pluginId', 'name', 'accountId', 'chatId', 'targetId']
    return sameFields([...fields, 'includeText']) && fields.every(key => id(value[key])) && typeof value.includeText === 'boolean'
  }
  if (action === 'target') {
    if (!targetId(value.id)) return false
    if (value.type === 'codex') {
      return sameFields(['id', 'type']) || (sameFields(['id', 'type', 'threadId']) && id(value.threadId))
    }
    if (value.type === 'mcp-events') {
      return sameFields(['id', 'type', 'port', 'tokenEnv']) && Number.isInteger(value.port) &&
        value.port >= 1024 && value.port <= 65535 && tokenEnv(value.tokenEnv)
    }
    return value.type === 'workspace-agent' && sameFields(['id', 'type', 'agentId', 'tokenEnv']) &&
      typeof value.agentId === 'string' && /^agtch_[A-Za-z0-9_-]{1,200}$/.test(value.agentId) && tokenEnv(value.tokenEnv)
  }
  if (action === 'untarget') return sameFields(['id']) && targetId(value.id)
  return sameFields(['id']) && id(value.id)
}

function reply(res, status, body, headers = {}) {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  res.writeHead(status, { ...safetyHeaders, 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length, ...headers })
  res.end(bytes)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const parts = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) { parts.length = 0; reject(413); return }
      parts.push(chunk)
    })
    req.once('end', () => {
      if (size > MAX_BODY) return
      try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))) } catch { reject(400) }
    })
    req.once('error', () => reject(400))
    req.once('aborted', () => reject(400))
  })
}

export async function startPluginConsole({ invoke }) {
  if (typeof invoke !== 'function') throw new TypeError('Plugin console needs an invoke function')
  const token = randomBytes(32).toString('base64url')
  const tokenBytes = Buffer.from(token)
  let host, origin
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 15_000, maxHeaderSize: 8192 }, async (req, res) => {
    const { headersDistinct: headers } = req
    function reject(status, error) {
      req.resume()
      reply(res, status, { error })
    }
    if (headers.host?.length !== 1 || headers.host[0] !== host ||
        (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== origin))) {
      return reject(403, '此请求来自其他网站。')
    }
    if (req.method === 'GET' && req.url === '/') {
      const nonce = randomBytes(18).toString('base64')
      reply(res, 200, page(nonce), {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      })
      return
    }
    if (req.method !== 'POST' || req.url !== '/api') return reject(404, '页面不存在。')
    if (headers.origin?.[0] !== origin || (headers['sec-fetch-site'] && headers['sec-fetch-site'][0] !== 'same-origin')) {
      return reject(403, '此请求来自其他网站。')
    }
    const given = headers['x-linxiq-console-token']
    const givenBytes = Buffer.from(given?.[0] ?? '')
    if (given?.length !== 1 || givenBytes.length !== tokenBytes.length || !timingSafeEqual(givenBytes, tokenBytes)) {
      return reject(401, '本机管理会话已失效。请在终端重新打开插件中心。')
    }
    if (headers['content-type']?.length !== 1 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'][0])) {
      return reject(415, '此请求必须使用 JSON。')
    }
    if (Number(headers['content-length']?.[0]) > MAX_BODY) return reject(413, '请求内容过长。')
    let input
    try { input = await readBody(req) } catch (status) {
      return reject(status, status === 413 ? '请求内容过长。' : '请求内容无效。')
    }
    if (!isObject(input) || !Object.hasOwn(input, 'params') || typeof input.action !== 'string' ||
        (input.action !== 'status' && !Object.hasOwn(labels, input.action)) ||
        !validParams(input.action, input.params)) return reject(400, '请求内容无效。')
    const { action, params } = input
    try {
      const result = await invoke(action, params)
      if (result?.ok === false || result?.isError === true) throw new Error('Plugin management operation failed')
      reply(res, 200, action === 'status' ? safeStatus(result) : { ok: true })
    } catch {
      const messages = { status: '暂时无法读取状态，请检查本机灵栖服务。', install: '安装失败，请检查目录、签名和本机受信公钥。',
        target: '未能新增主控端。请确认标识没有重复，并核对本机设置。' }
      const message = messages[action] ?? `未能${labels[action]}。请核对填写的信息和本机设置。`
      reply(res, 400, { error: message })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  host = `127.0.0.1:${server.address().port}`
  origin = `http://${host}`
  let closing
  return {
    url: `${origin}/#${token}`,
    close() {
      closing ??= new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
      return closing
    },
  }
}

function browserConsole() {
  const token = location.hash.slice(1)
  history.replaceState(null, '', '/')
  const $ = id => document.getElementById(id)
  const title = { install: '安装插件', enable: '启用插件', disable: '停用插件', remove: '移除插件', rollback: '回滚插件',
    grant: '保存授权', revoke: '撤销授权', route: '保存规则', unroute: '删除规则', approve: '批准操作', reject: '拒绝操作',
    target: '新增主控端', untarget: '删除主控端' }
  const confirms = { install: '安装受信签名包？若已安装同名插件，本机将停用该插件并清除旧授权与路由。',
    disable: '停用后，这个插件的工具和事件将暂不可用。', remove: '移除后，本机将清除这个插件的授权和路由。',
    rollback: '回滚后，本机将停用该插件并清除旧授权与路由。', grant: '保存此主控对指定会话的权限？',
    revoke: '撤销此主控对指定会话的全部权限？', unroute: '删除后，匹配的来信将停止转发。',
    approve: '批准执行预览中的操作？请在本机验证时再次确认。', reject: '拒绝并关闭此待审批操作？' }
  const stateNames = { ready: '已就绪', starting: '启动中', backoff: '等待重启', failed: '启动失败', disabled: '已停用', closed: '已关闭' }
  const targetNames = { codex: 'Codex', 'mcp-events': 'MCP 事件', 'workspace-agent': '工作区 Agent', webhook: 'Webhook', dsh: 'DSH' }
  const diagnosticsNames = { pending: '排队', inFlight: '发送中', delivered: '已接纳', expired: '已过期', unknown: '结果未知' }
  let busy = false
  let editingRule
  let knownTargets = new Set()

  function node(tag, className, text) {
    const value = document.createElement(tag)
    if (className) value.className = className
    if (text !== undefined) value.textContent = text
    return value
  }
  function report(message, error = false) {
    $('feedback').textContent = message
    $('feedback').classList.toggle('error', error)
  }
  async function call(action, params = {}) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('请在终端运行 linxiq plugin ui，重新打开本机管理会话。')
    const response = await fetch('/api', { method: 'POST', mode: 'same-origin', referrerPolicy: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Linxiq-Console-Token': token }, body: JSON.stringify({ action, params }) })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error)
    return data
  }
  async function refresh(message = '') {
    try { render(await call('status')); report(message || '已更新本机状态。') } catch (error) { report(error.message, true) }
  }
  async function apply(action, params, confirmation = confirms[action]) {
    if (busy || (confirmation && !confirm(confirmation))) return false
    busy = true
    document.querySelector('main').setAttribute('aria-busy', 'true')
    report(`正在${title[action]}…`)
    let succeeded = false
    try {
      await call(action, params)
      succeeded = true
      await refresh(`已${title[action]}。`)
    } catch (error) { report(error.message, true) }
    finally {
      busy = false
      document.querySelector('main').setAttribute('aria-busy', 'false')
    }
    return succeeded
  }
  function button(text, action, params, kind = '') {
    const result = node('button', kind, text)
    result.type = 'button'
    result.addEventListener('click', () => {
      if (typeof action === 'function') action()
      else void apply(action, params)
    })
    return result
  }
  function card(titleText, details, children = []) {
    const result = node('article', 'record')
    result.append(node('h3', '', titleText), node('p', 'muted detail', details), ...children)
    return result
  }
  function row(...children) {
    const actions = node('div', 'actions')
    actions.append(...children)
    return actions
  }
  function collection(elementId, records, empty, create) {
    $(elementId).replaceChildren(...(records.length ? records.map(create) : [node('p', 'empty', empty)]))
  }
  function options(list, items) {
    $(list).replaceChildren(...items.map(item => {
      const option = node('option', '', item.label)
      option.value = item.id
      return option
    }))
  }
  function editRule(rule) {
    editingRule = rule?.id
    for (const key of ['pluginId', 'name', 'accountId', 'chatId', 'targetId']) $('routeForm').elements[key].value = rule?.[key] ?? ''
    $('routeForm').elements.includeText.checked = rule?.includeText === true
    $('routeSubmit').textContent = rule ? '更新规则' : '添加规则'
    $('routeCancel').hidden = !rule
    if (rule) $('routeForm').elements.pluginId.focus()
  }
  function targetFields() {
    const form = $('targetForm')
    const type = form.elements.type.value
    for (const [name, visible, required] of [
      ['threadId', type === 'codex', false], ['port', type === 'mcp-events', true],
      ['agentId', type === 'workspace-agent', true], ['tokenEnv', type !== 'codex', true],
    ]) {
      const input = form.elements[name]
      input.closest('label').hidden = !visible
      input.disabled = !visible
      input.required = visible && required
    }
  }
  function render(status) {
    $('running').textContent = status.running ? '管理服务在线' : '管理服务未就绪'
    $('running').classList.toggle('offline', !status.running)
    collection('plugins', status.plugins, '还没有安装插件。选择下方的本机签名包目录。', plugin => {
      const tools = plugin.tools.map(tool => node('li', '', `${tool.name} · ${tool.scope} · ${tool.effect === 'write' ? '写入' : '读取'}`))
      const capabilities = node('details', 'caps')
      const list = node('ul')
      list.append(...tools, ...plugin.events.map(event => node('li', '', `${event} · 事件`)))
      capabilities.append(node('summary', '', `${plugin.tools.length} 个工具 · ${plugin.events.length} 类事件`), list)
      const { id } = plugin
      return card(id, `${plugin.version} · ${stateNames[plugin.state] ?? (plugin.enabled ? '已启用' : '已停用')}`, [capabilities,
        row(plugin.enabled ? button('停用', 'disable', { id }) : button('启用', 'enable', { id }),
          button('回滚', 'rollback', { id }), button('移除', 'remove', { id }, 'danger'))])
    })
    collection('grants', status.grants, '暂无会话授权。按主控、账号、会话和权限范围配置。', grant =>
      card(grant.pluginId, `${grant.peerId} · ${grant.accountId} / ${grant.chatId}`, [
        node('p', 'scope', grant.scopes.join(' · ')), row(button('撤销授权', 'revoke', grant, 'danger')),
      ]))
    collection('pending', status.pending, '暂无待审批操作。', item => {
      const expiration = new Date(item.expiresAt)
      const expires = Number.isFinite(expiration.getTime()) ? expiration.toLocaleString('zh-CN') : item.expiresAt
      return card(item.pluginId, `${item.peerId} · ${item.accountId} / ${item.chatId} · 到期 ${expires}`,
        [node('pre', 'preview', item.text || '此操作没有附带正文。'), row(button('批准', 'approve', { id: item.id }, 'primary'),
          button('拒绝', 'reject', { id: item.id }, 'danger'))])
    })
    knownTargets = new Set(status.targets.map(target => target.id))
    collection('controllers', status.targets, '还没有主控端。可从下方添加一个目标。', target => {
      const linked = status.rules.filter(rule => rule.targetId === target.id).length
      const confirmRemoval = () => {
        const message = linked ? `删除主控端 ${target.id}？将同时删除关联的 ${linked} 条路由。` :
          `删除主控端 ${target.id}？删除时也会清理指向此主控端的路由。`
        void apply('untarget', { id: target.id }, message)
      }
      return card(target.id, targetNames[target.type] ?? target.type,
        [row(button('删除主控端', confirmRemoval, {}, 'danger'))])
    })
    collection('rules', status.rules, '还没有路由规则。选择已有目标，或填写 peer:主控ID。', rule =>
      card(rule.name, `${rule.pluginId} · ${rule.accountId} / ${rule.chatId} → ${rule.targetId}`, [
        node('p', 'scope', `${rule.includeText ? '转发正文' : '隐藏正文'}${rule.hasFilter ? ' · 含本机过滤条件' : ''}`),
        row(...(rule.hasFilter ? [] : [button('编辑', () => editRule(rule))]),
          button('删除规则', 'unroute', { id: rule.id }, 'danger')),
      ]))
    options('pluginNames', status.plugins.map(plugin => ({ id: plugin.id })))
    options('events', [...new Set(status.plugins.flatMap(plugin => plugin.events))].map(id => ({ id })))
    options('targets', status.targets.map(target => ({ id: target.id, label: targetNames[target.type] ?? target.type })))
    const diagnostics = status.diagnostics.events ?? {}
    const counts = Object.entries(diagnosticsNames).flatMap(([key, label]) => Object.hasOwn(diagnostics, key) ? [node('li', '', `${label} ${diagnostics[key]}`)] : [])
    $('diagnostics').replaceChildren(...(counts.length ? counts : [node('li', '', '暂无路由统计')]))
    $('diagnosticIssue').textContent = status.diagnostics.configurationError ? '插件配置有误，请检查本机配置。' :
      diagnostics.storageError ? '路由存储不可用，请检查本机服务。' : ''
  }
  function values(form) {
    return Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]))
  }
  $('refresh').addEventListener('click', () => { if (!busy) void refresh() })
  $('installForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    if (await apply('install', values(form))) form.reset()
  })
  $('grantForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = values(form)
    fields.scopes = fields.scopes.split(/[,，\s]+/).filter(Boolean)
    if (await apply('grant', fields)) form.reset()
  })
  $('targetForm').elements.type.addEventListener('change', targetFields)
  $('targetForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = values(form)
    if (knownTargets.has(fields.id)) { report('该主控端标识已存在，请使用新标识。', true); return }
    if (fields.type === 'codex' && !fields.threadId) delete fields.threadId
    if (fields.type === 'mcp-events') fields.port = Number(fields.port)
    if (await apply('target', fields)) { form.reset(); targetFields() }
  })
  $('routeForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    const rule = { ...values(form), id: editingRule ?? crypto.randomUUID(), includeText: form.elements.includeText.checked }
    const warning = rule.includeText ? '允许该目标收到来信正文和发送者 ID？' : ''
    if (await apply('route', rule, warning)) editRule()
  })
  $('routeCancel').addEventListener('click', () => editRule())
  targetFields()
  void refresh()
}

function page(nonce) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>插件中心 · 灵栖</title><style nonce="${nonce}">
:root{color-scheme:light;--ink:#162b25;--muted:#4e655b;--green:#176445;--paper:#fffef9;--line:#d7ded2;--wash:#f1f5ec;--danger:#9a392c}
*{box-sizing:border-box}body{margin:0;background:var(--wash);color:var(--ink);font:15px/1.55 system-ui,"Microsoft YaHei",sans-serif}
button,input,select{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid #80a987;outline-offset:2px}[hidden]{display:none!important}
.top{border-bottom:1px solid #275745;background:#143d31;color:#f9f9ec}.wrap{max-width:1170px;margin:auto;padding-inline:clamp(17px,4vw,48px)}
.masthead{padding-block:18px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.product{font-size:14px;letter-spacing:.09em;font-weight:700}.badge{padding:4px 10px;border:1px solid #7ac098;border-radius:999px;color:#cef1d8;font-size:13px}.badge.offline{color:#ffdd9f;border-color:#deb572}
main{padding-block:clamp(24px,5vw,58px) 60px}.heading{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;flex-wrap:wrap;margin-bottom:20px}
h1{font-size:clamp(32px,6vw,50px);line-height:1.15;margin:0;font-weight:720;letter-spacing:-.065em}h2{font-size:20px;line-height:1.35;margin:0 0 14px}h3{font-size:15px;line-height:1.4;margin:0 0 4px;overflow-wrap:anywhere}
p{margin:0}.muted,.detail,.scope{color:var(--muted);font-size:13px;overflow-wrap:anywhere}.feedback{min-height:34px;font-size:14px;color:var(--green);margin-bottom:8px}.feedback.error,.error{color:var(--danger)}
.layout{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start}.panel{background:var(--paper);border:1px solid var(--line);border-radius:18px;padding:clamp(16px,3vw,25px)}
.record{padding-block:12px;border-top:1px solid var(--line)}.empty{background:var(--wash);border-radius:10px;padding:14px;color:var(--muted);font-size:14px}
.actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:8px}.caps{color:var(--muted);font-size:13px;margin:8px 0}.caps ul{margin:5px 0;overflow-wrap:anywhere}
button{background:var(--paper);border:1px solid #aebfb1;border-radius:8px;padding:6px 13px;color:var(--green);font-size:14px;font-weight:650}button:hover{background:#e7f0e5}.primary{background:var(--green);color:white;border-color:var(--green)}.primary:hover{background:#0d4930}.danger{color:var(--danger)}
form{border-top:1px solid var(--line);margin-top:14px;padding-top:12px}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px 13px}.wide{grid-column:1/-1}
label{display:block;font-size:13px;font-weight:650}input:not([type=checkbox]),select{width:100%;border:1px solid #b5c6b7;border-radius:8px;padding:6px 8px;display:block;margin-top:4px;background:white;color:var(--ink);font-weight:400}
.form-buttons{margin-top:10px;display:flex;align-items:center;flex-wrap:wrap;gap:8px}.check{display:flex;align-items:center;gap:6px;font-weight:500}.check input{accent-color:var(--green)}
.preview{background:#f2f5ee;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto;border-radius:8px;padding:10px;margin:8px 0;font:inherit;font-size:13px}
.footer{margin-top:18px;padding:14px 2px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:10px}
.footer ul{display:flex;flex-wrap:wrap;gap:10px;list-style:none;margin:0;padding:0}summary{cursor:pointer}
@media(max-width:700px){.layout{grid-template-columns:1fr}.heading{align-items:center}}
</style></head><body>
<div class="top"><div class="wrap masthead"><span class="product">灵栖 · 本机管理</span><span id="running" class="badge offline">正在读取状态</span></div></div>
<main class="wrap"><div class="heading"><h1>插件中心</h1><button id="refresh" type="button">刷新状态</button></div>
<div id="feedback" class="feedback" role="status" aria-live="polite"></div><div class="layout">
<section class="panel" aria-labelledby="pluginHeading"><h2 id="pluginHeading">设备插件</h2><div id="plugins"><p class="empty">正在读取已安装插件…</p></div>
<form id="installForm"><label>签名包目录<input name="sourceDir" required maxlength="8192" autocomplete="off" placeholder="输入本机绝对路径"></label><div class="form-buttons"><button class="primary">安装插件</button></div></form></section>
<section class="panel" aria-labelledby="pendingHeading"><h2 id="pendingHeading">待审批操作</h2><div id="pending"><p class="empty">正在读取审批队列…</p></div></section>
<section class="panel" aria-labelledby="controllerHeading"><h2 id="controllerHeading">主控端</h2><div id="controllers"><p class="empty">正在读取主控端…</p></div>
<form id="targetForm" autocomplete="off"><div class="form-grid"><label>目标标识<input name="id" required maxlength="64" pattern="[A-Za-z0-9_\\-]{1,64}" placeholder="例如 codex-local"></label>
<label>主控类型<select name="type"><option value="codex">Codex</option><option value="mcp-events">MCP 事件</option><option value="workspace-agent">工作区 Agent</option></select></label>
<label class="wide">Codex 线程 ID（可选）<input name="threadId" maxlength="256" placeholder="留空时自动创建专用线程"></label>
<label class="wide" hidden>本机监听端口<input name="port" type="number" min="1024" max="65535" step="1" placeholder="例如 8920"></label>
<label class="wide" hidden>工作区 Agent ID<input name="agentId" maxlength="206" pattern="agtch_[A-Za-z0-9_\\-]{1,200}" placeholder="agtch_…"></label>
<label class="wide" hidden>密钥环境变量名<input name="tokenEnv" maxlength="93" pattern="LINXIQ_[A-Z0-9_]{1,86}" placeholder="LINXIQ_WORK_TOKEN"></label>
</div><div class="form-buttons"><button>新增主控端</button></div></form></section>
<section class="panel" aria-labelledby="routeHeading"><h2 id="routeHeading">来信路由</h2><div id="rules"><p class="empty">正在读取路由规则…</p></div>
<form id="routeForm"><div class="form-grid"><label>插件 ID<input name="pluginId" required list="pluginNames"></label>
<label>事件名<input name="name" required list="events" placeholder="message.received"></label><label>账号 ID<input name="accountId" required></label><label>会话 ID<input name="chatId" required></label>
<label class="wide">投递目标<input name="targetId" required list="targets" placeholder="选择已有目标或输入 peer:主控ID"></label></div>
<div class="form-buttons"><label class="check"><input name="includeText" type="checkbox">转发正文</label><button id="routeSubmit">添加规则</button><button id="routeCancel" hidden type="button">取消编辑</button></div></form></section>
<section class="panel" aria-labelledby="grantHeading"><h2 id="grantHeading">会话授权</h2><div id="grants"><p class="empty">正在读取授权…</p></div>
<form id="grantForm"><div class="form-grid"><label>插件 ID<input name="pluginId" required list="pluginNames"></label><label>主控 ID<input name="peerId" required></label>
<label>账号 ID<input name="accountId" required></label><label>会话 ID<input name="chatId" required></label>
<label class="wide">权限范围<input name="scopes" required placeholder="history.read，message.send"></label></div><div class="form-buttons"><button>保存授权</button></div></form></section>
</div><div class="footer muted"><p>受信公钥、目标密钥和插件配置路径在本机配置文件中管理。</p>
<div><ul id="diagnostics"></ul><p id="diagnosticIssue" class="error"></p></div></div>
<datalist id="pluginNames"></datalist><datalist id="events"></datalist><datalist id="targets"></datalist></main>
<script nonce="${nonce}">(${browserConsole.toString()})();</script></body></html>`
}
