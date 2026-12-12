import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { isAbsolute, win32 } from 'node:path'

const MAX_BODY = 1024 * 1024
const MAX_BINDINGS = 512
const queries = new Set(['status', 'catalog', 'peers', 'resources'])
const labels = {
  install: '安装插件', installCatalog: '安装插件', bind: '保存会话', enable: '启用插件', disable: '停用插件', remove: '移除插件', rollback: '回滚插件',
  grant: '保存授权', revoke: '撤销授权', route: '保存规则', unroute: '删除规则', approve: '批准操作', reject: '拒绝操作',
  target: '新增主控端', untarget: '删除主控端',
}
const safetyHeaders = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin', 'x-frame-options': 'DENY',
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const boundedText = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''
const id = value => typeof value === 'string' && value.length <= 256 && /^[^\s\p{C}]{1,256}$/u.test(value)
const pluginId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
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
      title: boundedText(value.title, 128), resources: value.resources === true,
      ...(Number.isSafeInteger(value.manifestVersion) && value.manifestVersion > 0 && { manifestVersion: value.manifestVersion }),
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

function safeCatalog(result) {
  return { items: projection(result?.items, item => ({
    id: item.id, title: boundedText(item.title, 128), version: boundedText(item.version, 96),
    description: boundedText(item.description, 600), installed: item.installed === true, available: item.available === true,
    ...(typeof item.reason === 'string' && { reason: boundedText(item.reason, 200) }),
  }), 128).filter(item => pluginId(item.id)) }
}

function safePeers(result) {
  return { items: projection(result?.items, item => ({ id: item.id, name: boundedText(item.name, 128) }), 256)
    .filter(item => id(item.id)) }
}

function safeResources(result) {
  let remaining = MAX_BINDINGS
  const accounts = projection(result?.accounts, account => {
    const resources = projection(account.resources, resource => ({ id: resource.id, label: boundedText(resource.label, 160),
      kind: boundedText(resource.kind, 48) }), remaining).filter(resource => id(resource.id))
    remaining -= resources.length
    return { id: account.id, label: boundedText(account.label, 160), status: boundedText(account.status, 48), resources }
  }, 64).filter(account => id(account.id))
  return {
    accounts,
    diagnostics: Array.isArray(result?.diagnostics) ? result.diagnostics.filter(value => typeof value === 'string').slice(0, 32)
      .map(value => boundedText(value, 240)) : [],
    bindings: projection(result?.bindings, binding => ({ accountId: binding.accountId, resourceId: binding.resourceId,
      receiveEvents: binding.receiveEvents === true }), MAX_BINDINGS).filter(binding => id(binding.accountId) && id(binding.resourceId)),
  }
}

function validParams(action, value) {
  if (!isObject(value)) return false
  const sameFields = fields => Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
  if (action === 'status' || action === 'catalog' || action === 'peers') return sameFields([])
  if (action === 'resources' || action === 'installCatalog') return sameFields(['id']) && pluginId(value.id)
  if (action === 'bind') {
    if (!sameFields(['id', 'resources']) || !pluginId(value.id) || !Array.isArray(value.resources) || value.resources.length > MAX_BINDINGS) return false
    const distinct = new Set()
    return value.resources.every(binding => {
      if (!isObject(binding) || Object.keys(binding).length !== 3 || !id(binding.accountId) || !id(binding.resourceId) ||
          typeof binding.receiveEvents !== 'boolean') return false
      const key = JSON.stringify([binding.accountId, binding.resourceId])
      if (distinct.has(key)) return false
      distinct.add(key)
      return true
    })
  }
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
    if (!isObject(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'params') || typeof input.action !== 'string' ||
        (!queries.has(input.action) && !Object.hasOwn(labels, input.action)) ||
        !validParams(input.action, input.params)) return reject(400, '请求内容无效。')
    const { action, params } = input
    try {
      const result = await invoke(action, params)
      if (result?.ok === false || result?.isError === true) throw new Error('Plugin management operation failed')
      const project = { status: safeStatus, catalog: safeCatalog, peers: safePeers, resources: safeResources }
      reply(res, 200, Object.hasOwn(project, action) ? project[action](result) : { ok: true })
    } catch {
      const messages = { status: '暂时无法读取状态，请检查本机灵栖服务。', install: '安装失败，请检查路径、签名和本机受信公钥。',
        catalog: '暂时无法读取插件列表，请重试。', peers: '暂时无法读取主控列表。',
        resources: '暂时无法检测账号和会话。请检查插件是否就绪后重试。',
        installCatalog: '未能安装插件，请检查本机服务并重试。', bind: '未能保存会话。请重新检测账号和会话后重试。',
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
  const actionNames = { install: '安装插件', installCatalog: '安装插件', bind: '保存会话', enable: '启用插件', disable: '停用插件',
    remove: '移除插件', rollback: '回滚插件', grant: '保存授权', revoke: '撤销授权', route: '保存规则', unroute: '删除规则',
    approve: '批准操作', reject: '拒绝操作', target: '新增主控端', untarget: '删除主控端' }
  const confirms = { install: '安装受信签名包？若已安装同名插件，本机会停用插件并清除旧授权和路由。',
    disable: '停用后，该插件的工具和事件会暂时不可用。', remove: '移除后，本机会清除该插件的授权和路由。',
    rollback: '回滚后，本机会停用插件并清除旧授权和路由。', grant: '保存该主控对所选会话的权限？',
    revoke: '撤销该主控对所选会话的全部权限？', unroute: '删除后，匹配的来信会停止转发。',
    approve: '批准执行所预览的操作？请在本机验证时再次确认。', reject: '拒绝并关闭此待审批操作？' }
  const stateNames = { ready: '已就绪', starting: '启动中', backoff: '等待重启', failed: '启动失败', disabled: '已停用', closed: '已关闭' }
  const targetNames = { codex: 'Codex', 'mcp-events': 'MCP 事件', 'workspace-agent': '工作区 Agent', webhook: 'Webhook', dsh: 'DSH' }
  const scopeNames = { 'history.read': '读取会话历史', 'message.send': '发送消息', 'contacts.read': '读取联系人' }
  const resourceNames = { direct: '单聊', group: '群聊', chat: '会话', channel: '频道', contact: '联系人' }
  const accountNames = { ready: '已连接', active: '已连接', online: '已连接', connected: '已连接', offline: '未连接',
    locked: '需要登录', expired: '登录已失效', unknown: '未检测到' }
  const diagnosticsNames = { pending: '排队', inFlight: '发送中', delivered: '已接纳', expired: '已过期', unknown: '结果未知' }
  const manual = '__manual__'
  const forms = [$('grantForm'), $('routeForm')]
  const cached = new Map()
  const detecting = new Map()
  let status = { plugins: [], grants: [], targets: [], rules: [], pending: [], diagnostics: {} }
  let catalog, peers = [], peersUnavailable = false, editingRule, wizard, refreshing = 0, busy = false

  function node(tag, className, text) {
    const value = document.createElement(tag)
    if (className) value.className = className
    if (text !== undefined) value.textContent = text
    return value
  }
  function reportAt(element, message, error = false) {
    element.textContent = message
    element.classList.toggle('error', error)
  }
  const report = (message, error) => reportAt($('feedback'), message, error)
  const wizardReport = (message, error) => reportAt($('wizardFeedback'), message, error)
  const recordKey = (account, resource) => JSON.stringify([account, resource])
  const pluginById = id => status.plugins.find(plugin => plugin.id === id)
  const pluginTitle = id => pluginById(id)?.title || catalog?.find(item => item.id === id)?.title || id
  const peerTitle = id => peers.find(peer => peer.id === id)?.name || id
  const choice = (value, label) => ({ value, label })

  async function call(action, params = {}) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('请在终端运行 linxiq plugin ui，重新打开本机管理会话。')
    const response = await fetch('/api', { method: 'POST', mode: 'same-origin', referrerPolicy: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Linxiq-Console-Token': token }, body: JSON.stringify({ action, params }) })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error)
    return data
  }

  async function refresh(message = '', quiet = false) {
    const current = ++refreshing
    void call('peers').then(result => {
      if (current !== refreshing) return
      peers = result.items
      peersUnavailable = false
      render()
    }).catch(() => {
      if (current !== refreshing) return
      peers = []
      peersUnavailable = true
      render()
    })
    const [host, listings] = await Promise.allSettled([call('status'), call('catalog')])
    if (current !== refreshing) return
    if (host.status === 'fulfilled') status = host.value
    catalog = listings.status === 'fulfilled' ? listings.value.items : undefined
    render()
    if (host.status !== 'fulfilled') report(host.reason.message, true)
    else if (status.running && !quiet) report(message)
  }

  async function apply(action, params, { confirmation = confirms[action], feedback = report, update } = {}) {
    if (busy || (confirmation && !confirm(confirmation))) return false
    busy = true
    document.querySelector('main').setAttribute('aria-busy', 'true')
    feedback(`正在${actionNames[action]}…`)
    try {
      await call(action, params)
      if (['enable', 'disable', 'remove', 'rollback', 'installCatalog'].includes(action)) cached.delete(params.id)
      update?.()
      await refresh(`已${actionNames[action]}。`)
      return true
    } catch (error) {
      feedback(error.message, true)
      return false
    } finally {
      busy = false
      document.querySelector('main').setAttribute('aria-busy', 'false')
    }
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
  function line(...children) {
    const result = node('div', 'actions')
    result.append(...children)
    return result
  }
  function record(label, details, children = []) {
    const item = node('article', 'record')
    item.append(node('h3', '', label), node('p', 'subtle', details), ...children)
    return item
  }
  function collection(element, records, empty, create) {
    $(element).replaceChildren(...(records.length ? records.map(create) : [node('p', 'empty', empty)]))
  }
  function options(select, records, placeholder, selected = select.value) {
    select.replaceChildren(...[choice('', placeholder), ...records].map(({ value, label }) => {
      const item = node('option', '', label)
      item.value = value
      return item
    }))
    select.value = records.some(record => record.value === selected) ? selected : ''
  }
  function visible(input, state, required = true) {
    input.closest('label').hidden = !state
    input.disabled = !state
    input.required = state && required
  }

  function targetFields() {
    const form = $('targetForm')
    const type = form.elements.type.value
    visible(form.elements.threadId, type === 'codex', false)
    visible(form.elements.port, type === 'mcp-events')
    visible(form.elements.agentId, type === 'workspace-agent')
    visible(form.elements.tokenEnv, type !== 'codex')
  }

  async function resourceData(pluginId, reload = false) {
    if (!reload && cached.has(pluginId)) return cached.get(pluginId)
    if (!detecting.has(pluginId)) {
      const pending = call('resources', { id: pluginId }).then(result => {
        cached.set(pluginId, result)
        return result
      }).finally(() => detecting.delete(pluginId))
      detecting.set(pluginId, pending)
    }
    return detecting.get(pluginId)
  }

  function boundAccounts(pluginId, forRoute) {
    const data = cached.get(pluginId)
    if (!data) return []
    const accounts = new Map()
    for (const binding of data.bindings) {
      if (forRoute && !binding.receiveEvents) continue
      const found = data.accounts.find(item => item.id === binding.accountId)
      const available = found?.resources.find(item => item.id === binding.resourceId)
      if (!accounts.has(binding.accountId)) accounts.set(binding.accountId, { label: found?.label || binding.accountId, resources: [] })
      accounts.get(binding.accountId).resources.push({ id: binding.resourceId, label: available?.label || binding.resourceId })
    }
    return [...accounts].map(([id, details]) => ({ id, ...details }))
  }

  function area(pluginId, accountId, resourceId) {
    const account = cached.get(pluginId)?.accounts.find(item => item.id === accountId)
    const resource = account?.resources.find(item => item.id === resourceId)
    return `${account?.label || accountId} / ${resource?.label || resourceId}`
  }

  function renderForm(form, defaults = {}) {
    const fields = form.elements
    const route = form.id === 'routeForm'
    const previousPlugin = defaults.pluginId ?? fields.pluginId.value
    options(fields.pluginId, status.plugins.map(plugin => choice(plugin.id, pluginTitle(plugin.id))), '选择插件', previousPlugin)
    const plugin = pluginById(fields.pluginId.value)
    const agentOptions = peers.map(peer => choice(route ? `peer:${peer.id}` : peer.id, peer.name || peer.id))
    const destinationOptions = route ? status.targets.map(target => choice(target.id, `${target.id} · ${targetNames[target.type] ?? target.type}`)) : []
    const requested = defaults[route ? 'targetId' : 'peerId']
    const targetValues = [...destinationOptions, ...agentOptions]
    if (requested && !targetValues.some(item => item.value === requested)) fields.manualDevice.value = requested.replace(/^peer:/, '')
    options(fields.device, [...targetValues, choice(manual, '粘贴主控设备 ID')], route ? '选择主控或目标' : '选择主控',
      requested ? targetValues.some(item => item.value === requested) ? requested : manual : fields.device.value)
    visible(fields.manualDevice, fields.device.value === manual)
    if (route) options(fields.name, (plugin?.events ?? []).map(name => choice(name, name)), '选择事件', defaults.name ?? fields.name.value)

    const legacy = !!plugin && !plugin.resources
    const useBindings = plugin?.resources === true
    visible(fields.legacyAccount, legacy)
    visible(fields.legacyChat, legacy)
    visible(fields.accountId, useBindings)
    visible(fields.chatId, useBindings)
    if (legacy && defaults.accountId !== undefined) fields.legacyAccount.value = defaults.accountId
    if (legacy && defaults.chatId !== undefined) fields.legacyChat.value = defaults.chatId
    const hint = form.querySelector('.picker-hint')
    const wizardLink = form.querySelector('.configure-resource')
    wizardLink.hidden = !useBindings || !plugin.enabled
    hint.textContent = ''
    if (useBindings) {
      const accounts = boundAccounts(plugin.id, route)
      const wantedAccount = defaults.accountId ?? (fields.accountId.value || (accounts.length === 1 ? accounts[0].id : ''))
      options(fields.accountId, accounts.map(item => choice(item.id, item.label)), '选择账号', wantedAccount)
      const account = accounts.find(item => item.id === fields.accountId.value)
      options(fields.chatId, (account?.resources ?? []).map(item => choice(item.id, item.label)), '选择已绑定的会话', defaults.chatId ?? fields.chatId.value)
      hint.textContent = !plugin.enabled ? '启用插件后可绑定会话。' : accounts.length ? '' :
        route ? '请先绑定会话，并为该会话开启接收事件。' : '请先连接账号并绑定要授权的会话。'
    }
    form.querySelector('.peer-hint').textContent = peersUnavailable ? '主控列表离线时，可粘贴已知设备 ID。' : ''
    if (!route) {
      const scopeList = $('scopeList')
      const scopes = new Set(form.dataset.plugin === plugin?.id ? [...scopeList.querySelectorAll('input:checked')].map(input => input.value) : [])
      const availableScopes = [...new Set((plugin?.tools ?? []).map(tool => tool.scope).filter(Boolean))]
      scopeList.replaceChildren(...availableScopes.map(scope => {
        const label = node('label', 'check scope-option')
        const input = node('input')
        input.type = 'checkbox'
        input.name = 'scopes'
        input.value = scope
        input.checked = scopes.has(scope)
        label.append(input, node('span', '', scopeNames[scope] ?? scope))
        return label
      }))
      $('scopeFieldset').hidden = !availableScopes.length
    }
    form.dataset.plugin = plugin?.id ?? ''
  }

  async function prepareForm(form, defaults = {}) {
    renderForm(form, defaults)
    const plugin = pluginById(form.elements.pluginId.value)
    if (!plugin?.resources || !plugin.enabled || cached.has(plugin.id)) return
    const hint = form.querySelector('.picker-hint')
    hint.textContent = '正在读取已绑定的会话…'
    try {
      await resourceData(plugin.id)
      if (form.elements.pluginId.value === plugin.id) renderForm(form, defaults)
    } catch {
      if (form.elements.pluginId.value === plugin.id) hint.textContent = '暂时无法读取已绑定的会话。可打开连接账号重新检测。'
    }
  }

  function editRule(rule) {
    const form = $('routeForm')
    editingRule = rule?.id
    if (!rule) form.reset()
    form.elements.includeText.checked = rule?.includeText === true
    $('routeSubmit').textContent = rule ? '更新规则' : '添加规则'
    $('routeCancel').hidden = !rule
    void prepareForm(form, rule ?? {})
    if (rule) form.elements.pluginId.focus()
  }

  function renderCatalog() {
    if (!catalog) {
      $('catalog').replaceChildren(node('p', 'empty', '插件目录暂不可用。可以刷新，或从下方安装本机签名包。'))
      return
    }
    collection('catalog', catalog, '当前没有可安装的目录插件。', plugin => {
      const item = node('article', 'catalog-card')
      const glyph = node('div', 'plugin-glyph', (plugin.title || plugin.id).slice(0, 1).toUpperCase())
      glyph.setAttribute('aria-hidden', 'true')
      const text = node('div', 'catalog-summary')
      const heading = node('div', 'catalog-heading')
      heading.append(node('h3', '', plugin.title || plugin.id))
      if (plugin.version) heading.append(node('span', 'version', `v${plugin.version}`))
      text.append(heading, node('p', 'subtle', plugin.description))
      const installed = plugin.installed || !!pluginById(plugin.id)
      if (!plugin.available && !installed) text.append(node('p', 'availability', plugin.reason || '当前版本暂不可用'))
      item.append(glyph, text)
      if (installed) item.append(node('span', 'pill done', '已安装'))
      else {
        const install = button('一键安装', 'installCatalog', { id: plugin.id }, 'primary')
        install.disabled = !plugin.available
        item.append(install)
      }
      return item
    })
  }

  function render() {
    $('running').textContent = status.running ? '管理服务在线' : '管理服务未就绪'
    $('running').classList.toggle('offline', !status.running)
    renderCatalog()
    collection('plugins', status.plugins, '还没有安装插件。安装后可以在这里启用并连接账号。', plugin => {
      const cap = node('details', 'caps')
      const toolList = node('ul')
      toolList.append(...plugin.tools.map(tool => node('li', '', `${tool.name} · ${tool.scope} · ${tool.effect === 'write' ? '写入' : '读取'}`)),
        ...plugin.events.map(event => node('li', '', `${event} · 事件`)))
      cap.append(node('summary', '', `${plugin.tools.length} 个工具 · ${plugin.events.length} 类事件`), toolList)
      const { id } = plugin
      const controls = line()
      if (plugin.enabled && plugin.resources) controls.append(button('连接账号', () => openWizard(plugin), {}, 'primary'))
      controls.append(plugin.enabled ? button('停用', 'disable', { id }) : button('启用', 'enable', { id }, 'primary'),
        button('回滚', 'rollback', { id }), button('移除', 'remove', { id }, 'danger'))
      return record(pluginTitle(id), `${plugin.version ? `v${plugin.version} · ` : ''}${stateNames[plugin.state] ?? (plugin.enabled ? '已启用' : '已停用')}`, [cap, controls])
    })
    collection('grants', status.grants, '暂无会话授权。', grant => record(pluginTitle(grant.pluginId),
      `${peerTitle(grant.peerId)} · ${area(grant.pluginId, grant.accountId, grant.chatId)}`, [
        node('p', 'subtle scopes', grant.scopes.map(scope => scopeNames[scope] ?? scope).join(' · ')), line(button('撤销授权', 'revoke', grant, 'danger')),
      ]))
    collection('rules', status.rules, '暂无事件转发规则。', rule => record(rule.name,
      `${pluginTitle(rule.pluginId)} · ${area(rule.pluginId, rule.accountId, rule.chatId)} → ${rule.targetId.startsWith('peer:') ? peerTitle(rule.targetId.slice(5)) : rule.targetId}`, [
        node('p', 'subtle', `${rule.includeText ? '转发正文' : '仅转发事件信息'}${rule.hasFilter ? ' · 含本机过滤条件' : ''}`),
        line(...(rule.hasFilter ? [] : [button('编辑', () => editRule(rule))]), button('删除规则', 'unroute', { id: rule.id }, 'danger')),
      ]))
    collection('pending', status.pending, '暂无待审批操作。', item => {
      const expiration = new Date(item.expiresAt)
      const expires = Number.isFinite(expiration.getTime()) ? expiration.toLocaleString('zh-CN') : item.expiresAt
      return record(pluginTitle(item.pluginId), `${peerTitle(item.peerId)} · ${area(item.pluginId, item.accountId, item.chatId)} · 到期 ${expires}`, [
        node('pre', 'preview', item.text || '此操作没有附带正文。'), line(button('批准', 'approve', { id: item.id }, 'primary'),
          button('拒绝', 'reject', { id: item.id }, 'danger')),
      ])
    })
    collection('controllers', status.targets, '还没有本机投递目标。', target => {
      const linked = status.rules.filter(rule => rule.targetId === target.id).length
      return record(target.id, targetNames[target.type] ?? target.type, [line(button('删除主控端', () => {
        const confirmation = `删除主控端 ${target.id}？${linked ? `同时删除关联的 ${linked} 条规则。` : ''}`
        void apply('untarget', { id: target.id }, { confirmation })
      }, {}, 'danger'))])
    })
    for (const form of forms) renderForm(form)
    const diagnostics = status.diagnostics.events ?? {}
    const counts = Object.entries(diagnosticsNames).flatMap(([key, label]) => Object.hasOwn(diagnostics, key) ? [node('li', '', `${label} ${diagnostics[key]}`)] : [])
    $('diagnostics').replaceChildren(...(counts.length ? counts : [node('li', '', '暂无路由统计')]))
    $('diagnosticIssue').textContent = status.diagnostics.configurationError ? '插件配置有误，请检查本机配置。' :
      diagnostics.storageError ? '路由存储不可用，请检查本机服务。' : ''
  }

  function wizardCounts(view) {
    const entries = [...view.draft.values()]
    const listening = entries.filter(binding => binding.receiveEvents).length
    $('bindingCount').textContent = `已选 ${entries.length} 个会话 · ${listening} 个接收事件`
    $('wizardSave').disabled = view.loading || !view.data || entries.length > 512
  }

  function resourceRow(view, account, resource) {
    const key = recordKey(account.id, resource.id)
    const selected = view.draft.get(key)
    const row = node('div', 'resource-row')
    const left = node('label', 'check resource-name')
    const checkbox = node('input')
    checkbox.type = 'checkbox'
    checkbox.checked = !!selected
    const details = node('span', 'resource-label')
    details.append(node('strong', '', resource.label || resource.id))
    if (resource.kind) details.append(node('small', '', resourceNames[resource.kind] ?? resource.kind))
    left.append(checkbox, details)
    const right = node('label', 'check toggle')
    const events = node('input')
    events.type = 'checkbox'
    events.checked = selected?.receiveEvents === true
    events.disabled = !selected
    events.setAttribute('aria-label', `接收事件 · ${resource.label || resource.id}`)
    right.append(events, node('span', '', '接收事件'))
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) view.draft.set(key, { accountId: account.id, resourceId: resource.id, receiveEvents: false })
      else view.draft.delete(key)
      events.checked = false
      events.disabled = !checkbox.checked
      row.classList.toggle('selected', checkbox.checked)
      wizardCounts(view)
    })
    events.addEventListener('change', () => {
      const binding = view.draft.get(key)
      if (binding) binding.receiveEvents = events.checked
      wizardCounts(view)
    })
    row.classList.toggle('selected', !!selected)
    row.append(left, right)
    return row
  }

  function renderWizard(view) {
    const groups = new Map(view.data.accounts.map(account => [account.id, { ...account, resources: [...account.resources] }]))
    for (const binding of view.draft.values()) {
      if (!groups.has(binding.accountId)) groups.set(binding.accountId, { id: binding.accountId, label: binding.accountId, status: 'unknown', resources: [] })
      const group = groups.get(binding.accountId)
      if (!group.resources.some(resource => resource.id === binding.resourceId)) {
        group.resources.push({ id: binding.resourceId, label: binding.resourceId, kind: '未检测到' })
      }
    }
    const sections = [...groups.values()].map(account => {
      const group = node('section', 'account-group')
      const heading = node('div', 'account-heading')
      heading.append(node('h3', '', account.label || account.id), node('span', 'pill done', accountNames[account.status] ?? (account.status || '已检测')))
      group.append(heading, ...(account.resources.length ? account.resources.map(resource => resourceRow(view, account, resource)) :
        [node('p', 'empty', '这个账号暂时没有可选的会话。')]))
      return group
    })
    const empty = node('p', 'empty', '还没有检测到账号。请先在对应的本机应用登录，再点击“重新检测”。')
    $('accounts').replaceChildren(...(sections.length ? sections : [empty]))
    $('wizardDiagnostics').replaceChildren(...view.data.diagnostics.map(message => node('li', '', message)))
    wizardCounts(view)
  }

  async function detectWizard(view) {
    if (view.loading) return
    view.loading = true
    $('wizardRetry').disabled = true
    wizardCounts(view)
    wizardReport('正在检测本机账号和会话…')
    try {
      const data = await resourceData(view.id, true)
      if (wizard !== view) return
      if (!view.data) view.draft = new Map(data.bindings.map(item => [recordKey(item.accountId, item.resourceId), { ...item }]))
      view.data = data
      renderWizard(view)
      wizardReport('')
    } catch (error) { if (wizard === view) wizardReport(error.message, true) }
    finally {
      view.loading = false
      if (wizard === view) { $('wizardRetry').disabled = false; wizardCounts(view) }
    }
  }

  function openWizard(plugin) {
    if (!plugin?.enabled || !plugin.resources || $('bindingsDialog').open) return
    wizard = { id: plugin.id, draft: new Map(), data: null, loading: false }
    $('wizardPlugin').textContent = pluginTitle(plugin.id)
    $('wizardDiagnostics').replaceChildren()
    $('accounts').replaceChildren(node('p', 'empty', '等候本机账号列表。'))
    $('bindingsDialog').showModal()
    void detectWizard(wizard)
  }

  function values(form) {
    return Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]))
  }
  function selection(form) {
    const fields = form.elements
    const legacy = !pluginById(fields.pluginId.value)?.resources
    const accountId = (legacy ? fields.legacyAccount : fields.accountId).value.trim()
    const chatId = (legacy ? fields.legacyChat : fields.chatId).value.trim()
    const rawDevice = fields.device.value === manual ? fields.manualDevice.value.trim().replace(/^peer:/, '') : fields.device.value
    const targetId = form.id === 'routeForm' && fields.device.value === manual ? `peer:${rawDevice}` : rawDevice
    return { pluginId: fields.pluginId.value, accountId, chatId, targetId }
  }

  $('refresh').addEventListener('click', () => { if (!busy) void refresh('已更新本机状态。') })
  $('installForm').addEventListener('submit', async event => {
    event.preventDefault()
    if (await apply('install', values(event.currentTarget))) $('installForm').reset()
  })
  for (const form of forms) {
    form.elements.pluginId.addEventListener('change', () => {
      for (const name of ['accountId', 'chatId', 'legacyAccount', 'legacyChat']) form.elements[name].value = ''
      void prepareForm(form)
    })
    form.elements.accountId.addEventListener('change', () => { form.elements.chatId.value = ''; renderForm(form) })
    form.elements.device.addEventListener('change', () => visible(form.elements.manualDevice, form.elements.device.value === manual))
    form.querySelector('.configure-resource').addEventListener('click', () => openWizard(pluginById(form.elements.pluginId.value)))
  }
  $('grantForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    const { targetId: peerId, ...fields } = selection(form)
    const scopes = new FormData(form).getAll('scopes')
    if (!scopes.length) { report('请选择至少一项权限。', true); return }
    if (await apply('grant', { ...fields, peerId, scopes })) { form.reset(); renderForm(form) }
  })
  $('routeForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    const includeText = form.elements.includeText.checked
    const rule = { ...selection(form), name: form.elements.name.value, id: editingRule ?? crypto.randomUUID(), includeText }
    if (await apply('route', rule, { confirmation: includeText ? '允许该目标收到来信正文和发送者 ID？' : '' })) editRule()
  })
  $('routeCancel').addEventListener('click', () => editRule())
  $('targetForm').elements.type.addEventListener('change', targetFields)
  $('targetForm').addEventListener('submit', async event => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = values(form)
    if (status.targets.some(target => target.id === fields.id)) { report('该主控端标识已存在，请使用新标识。', true); return }
    if (fields.type === 'codex' && !fields.threadId) delete fields.threadId
    if (fields.type === 'mcp-events') fields.port = Number(fields.port)
    if (await apply('target', fields)) { form.reset(); targetFields() }
  })
  $('wizardRetry').addEventListener('click', () => { if (wizard) void detectWizard(wizard) })
  $('wizardCancel').addEventListener('click', () => $('bindingsDialog').close())
  $('wizardDismiss').addEventListener('click', () => $('bindingsDialog').close())
  $('bindingsDialog').addEventListener('close', () => { wizard = undefined })
  $('wizardSave').addEventListener('click', async () => {
    const view = wizard
    if (!view?.data || view.loading || busy) return
    const resources = [...view.draft.values()].map(binding => ({ ...binding }))
    $('wizardSave').disabled = true
    const saved = await apply('bind', { id: view.id, resources }, { feedback: wizardReport, update() {
      cached.set(view.id, { ...view.data, bindings: resources })
    } })
    if (wizard !== view) return
    if (saved) $('bindingsDialog').close()
    else wizardCounts(view)
  })
  targetFields()
  void refresh('', true)
}

function page(nonce) {
  const pickerFields = `<label>设备插件<select name="pluginId" aria-label="设备插件" required><option value="">请选择插件</option></select></label>
      <label>主控设备<select name="device" aria-label="主控设备" required><option value="">请选择主控</option></select></label>
      <label hidden class="wide">主控设备 ID<input name="manualDevice" autocomplete="off" maxlength="256" placeholder="粘贴完整的设备 ID" disabled></label>
      <label hidden>账号<select name="accountId" aria-label="账号" disabled></select></label><label hidden>会话<select name="chatId" aria-label="会话" disabled></select></label>
      <label hidden>账号 ID<input name="legacyAccount" maxlength="256" autocomplete="off" disabled></label>
      <label hidden>会话 ID<input name="legacyChat" maxlength="256" autocomplete="off" disabled></label>`
  const pickerHelp = `<div class="picker-help"><p class="picker-hint"></p><button type="button" class="link-button configure-resource" hidden>连接账号</button><p class="peer-hint"></p></div>`
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>插件中心 · 灵栖</title><style nonce="${nonce}">
:root{color-scheme:light;--ink:#19332b;--muted:#51655d;--forest:#143e34;--green:#226449;--line:#dce5dc;--paper:#fffefa;--wash:#f3f5ef;--lime:#d9f1af;--danger:#9a3d33;scroll-behavior:smooth}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:var(--wash);color:var(--ink);font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif}
button,input,select{font:inherit}button,summary,select{cursor:pointer}button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid #7caf6e;outline-offset:3px}
button{border:1px solid #c5d4c7;background:var(--paper);border-radius:9px;padding:8px 13px;color:#215140;font-weight:650;white-space:nowrap}button:hover{border-color:#81ab91;background:#edf6eb}
button:disabled{cursor:default;opacity:.53}button.primary{background:#216449;color:#fff;border-color:#216449}button.primary:hover:not(:disabled){background:#194f3a}button.danger{color:var(--danger)}
a{color:inherit;text-decoration:none}p,h1,h2,h3,ul{margin:0}h2{font-size:22px;line-height:1.35;letter-spacing:-.025em}h3{font-size:16px;line-height:1.4;overflow-wrap:anywhere}
.header{background:var(--paper);border-bottom:1px solid var(--line)}.bar,.shell{max-width:1470px;margin:auto;padding-inline:clamp(18px,3.5vw,58px)}
.bar{min-height:70px;display:flex;align-items:center;justify-content:space-between;gap:16px}.brand,.bar-end{display:flex;align-items:center;gap:12px}.brand strong{font-size:18px;letter-spacing:.06em}.brand small{display:block;line-height:1.1;color:var(--muted);font-size:12px}
.mark{width:35px;aspect-ratio:1;display:grid;place-items:center;background:#1d5342;color:#edf8d8;border-radius:11px;font-size:19px;font-weight:700}.pill{border-radius:999px;white-space:nowrap;padding:4px 10px;font-size:12px;font-weight:650;display:inline-flex;align-items:center;gap:6px}
.pill.running{background:#e5f0e0;color:#2d694b}.pill.running::before{content:"";width:7px;height:7px;border-radius:50%;background:#3c8857}.pill.offline{background:#f8f0dd;color:#765825}.pill.offline::before{background:#956928}.pill.done{color:#345645;background:#e8f1e5}
.shell{display:grid;grid-template-columns:180px minmax(0,1fr);gap:38px}.sidebar{position:sticky;top:0;align-self:start;padding-top:38px}.sidebar p{font-size:12px;font-weight:700;color:#5b6c63;margin-bottom:10px;padding:0 10px}.sidebar nav{display:grid;gap:5px}.sidebar a{display:block;border-radius:8px;padding:9px 10px;color:#354e44;font-weight:600;font-size:14px}.sidebar a:hover{background:#e8efe6}.sidebar a:first-child{background:#dfeee1;color:#174d33}
.local-note{margin-top:30px;padding:15px 12px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}.local-note strong{display:block;color:#315549;margin-bottom:4px}.mobile-nav{display:none}
main{min-width:0;padding-block:30px 56px}.hero{position:relative;isolation:isolate;overflow:hidden;border-radius:23px;background:#123b34;color:#f7fff5;padding:31px 34px 26px;min-height:218px;display:grid;align-content:center;gap:11px}
.hero::after{content:"";position:absolute;z-index:-1;inset:0;background:radial-gradient(ellipse at 95% 32%,#34765b 0%,transparent 53%),repeating-radial-gradient(ellipse at 91% 67%,#adce941e 0px,#adce941e 1px,transparent 2px,transparent 22px);pointer-events:none}
.hero h1{font-size:clamp(36px,5vw,58px);line-height:1.1;font-weight:770;letter-spacing:-.055em}.hero p{font-size:15px;color:#d3e7d7;max-width:38em}.steps{padding:0;margin-top:5px;list-style:none;display:flex;flex-wrap:wrap;gap:7px;align-items:center;color:#f5fbe7;font-weight:650;font-size:12px}.steps li{display:flex;align-items:center;gap:7px;padding:4px 10px;border:1px solid #c7e1ca42;border-radius:6px}.steps li+li::before{content:"→";color:#c6e7ae}.steps li:first-child{color:#244935;background:var(--lime);border-color:var(--lime)}
.feedback:empty,.picker-help p:empty,.wizard-feedback:empty,.diagnostics-issue:empty{display:none}.feedback{margin-top:13px;min-height:25px;color:var(--green);font-weight:600}.error{color:var(--danger)!important}
.section{margin-top:24px;scroll-margin-top:19px}.section-head{display:flex;align-items:baseline;justify-content:space-between;gap:14px;margin-bottom:12px}.section-head p,.subtle{color:var(--muted);font-size:13px;overflow-wrap:anywhere}
.catalog{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,370px),1fr));gap:12px}.catalog-card{display:grid;grid-template-columns:48px minmax(0,1fr) auto;align-items:center;gap:14px;background:var(--paper);border:1px solid var(--line);border-radius:15px;padding:15px}.plugin-glyph{width:48px;height:48px;display:grid;place-items:center;color:#23563d;background:#e4f2d9;border:1px solid #d7e9cc;border-radius:13px;font-size:23px;font-weight:780}.catalog-heading{display:flex;align-items:center;flex-wrap:wrap;gap:7px}.version{color:#60716a;font-size:12px}.availability{color:#795a26;font-size:12px;margin-top:3px}
.panel{min-width:0;background:var(--paper);border:1px solid var(--line);border-radius:15px;padding:17px 19px}.panel>h3{font-size:17px}.panel-lead{margin:3px 0 12px}.paired{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:start}.record{border-top:1px solid #e7ebe5;padding:12px 0;overflow-wrap:anywhere}.record:first-child{border-top:0}.record:last-child{padding-bottom:3px}.record .subtle{margin-top:3px}.empty{color:var(--muted);padding:10px 13px;background:#f0f3ec;border-radius:8px;font-size:13px}.catalog>.empty{grid-column:1/-1}.compact-empty .empty{margin-bottom:10px}.actions{display:flex;flex-wrap:wrap;align-items:center;gap:7px;margin-top:9px}.actions button{padding:6px 11px;font-size:13px}
.caps{margin-top:6px}.caps,.advanced,.diagnostics{font-size:13px;color:var(--muted);overflow-wrap:anywhere}.caps ul{padding-left:17px}.advanced{border-top:1px solid #e7ebe5;margin-top:13px;padding-top:10px}.advanced summary{color:#426458;font-weight:650}.advanced form{margin-top:12px}.preview{background:#f1f4ed;white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto;padding:8px 10px;border-radius:8px;font:inherit}
.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px}.wide{grid-column:1/-1}form{margin-top:12px}label{display:block;font-size:13px;color:#325145;font-weight:650}input:not([type=checkbox]),select{width:100%;min-width:0;height:39px;border:1px solid #bfcec3;border-radius:8px;padding:6px 9px;display:block;margin-top:4px;color:var(--ink);background:#fff;font-weight:400}
input[type=checkbox]{width:16px;height:16px;flex:none;accent-color:#286e50;margin:0}.check{display:flex;align-items:center;gap:8px}.form-actions{display:flex;align-items:center;flex-wrap:wrap;gap:9px;margin-top:12px}.form-actions .check{margin-right:auto}.picker-help{margin-top:5px}.picker-help p,.scopes{color:var(--muted);font-size:12px}.link-button{padding:2px 0;border:0;background:transparent;color:var(--green);text-decoration:underline;text-underline-offset:3px;font-size:13px}.link-button:hover{background:transparent}
fieldset{border:0;padding:0;margin:9px 0 0;min-width:0}legend{padding:0;color:#325145;font-size:13px;font-weight:650}.scope-list{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}.scope-option{border:1px solid #d9e3d9;border-radius:8px;padding:6px 9px;font-weight:550}
.diagnostics{display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;border-top:1px solid var(--line);padding-top:14px;margin-top:23px}.diagnostics ul{padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:12px}.diagnostics-issue{color:var(--danger)}
dialog{border:1px solid #c8d9ca;border-radius:20px;width:min(660px,calc(100% - 32px));max-height:min(760px,calc(100dvh - 40px));padding:0;background:var(--paper);color:var(--ink);box-shadow:0 24px 90px #142b21a0;overflow:hidden}
dialog::backdrop{background:#142e28a0;backdrop-filter:blur(2px)}.dialog-layout{display:grid;grid-template-rows:auto minmax(0,1fr) auto;max-height:min(760px,calc(100dvh - 40px))}.dialog-head{padding:21px 24px 15px;border-bottom:1px solid var(--line)}.dialog-head p{margin-top:6px}.wizard-kicker{display:flex;align-items:center;justify-content:space-between;color:var(--green);font-size:13px;font-weight:750;gap:12px}.icon-button{padding:0;display:grid;place-items:center;font-size:23px;font-weight:400;width:31px;height:31px;color:var(--muted)}.dialog-head h2{font-size:29px;line-height:1.2;margin-top:3px;letter-spacing:-.04em}.dialog-content{overflow:auto;padding:15px 24px 18px;min-height:0;overscroll-behavior:contain}.detect-row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}.detect-row h3{font-size:15px}.detect-row button{font-size:12px;padding:6px 10px}.wizard-feedback{margin-bottom:8px;color:var(--green);font-size:13px}.wizard-diagnostics{margin-top:9px;padding-left:18px;color:var(--muted);font-size:12px}.wizard-diagnostics:empty{display:none}.account-group{border:1px solid var(--line);border-radius:12px;overflow:hidden}.account-group+.account-group{margin-top:10px}.account-heading{display:flex;align-items:center;justify-content:space-between;gap:9px;padding:10px 12px;background:#f0f5eb}.account-heading .pill{padding:2px 8px}.account-heading h3{font-size:14px}.resource-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border-top:1px solid #e4ebe0}.resource-row.selected{background:#f5faf1}.resource-name{min-width:0}.resource-label{display:flex;flex-direction:column;overflow-wrap:anywhere}.resource-label small{color:var(--muted);font-size:11px;font-weight:500}.toggle{white-space:nowrap;font-size:12px;color:#345b4b}.toggle:has(input:disabled){color:#697a70}.dialog-foot{padding:13px 24px;border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:10px;background:#fafbf6}.dialog-foot .actions{margin:0;flex-wrap:nowrap}.dialog-foot button{padding:8px 13px}.count{font-size:13px;color:var(--muted)}
@media(max-width:1060px){.shell{grid-template-columns:145px minmax(0,1fr);gap:23px}}
@media(max-width:790px){.shell{display:block}.sidebar{display:none}.mobile-nav{display:flex;flex-wrap:wrap;gap:7px 13px;padding-top:12px;font-size:13px;line-height:1.3;font-weight:650;color:#3b5c4e}.mobile-nav a{padding:2px 0}main{padding-top:15px}}
@media(max-width:620px){.paired{grid-template-columns:1fr}.bar{min-height:62px}.bar-end{gap:7px}.bar-end button{font-size:12px;padding:5px 8px}.pill.running{padding:3px 7px}.brand{gap:8px}.mark{width:31px}.hero{border-radius:17px;padding:22px 18px;min-height:180px}.hero p{font-size:13px}.steps li{padding:3px 6px}.section{margin-top:19px}.section-head{margin-bottom:9px}.section-head p{display:none}.catalog-card{grid-template-columns:38px minmax(0,1fr) auto;gap:9px;padding:11px}.catalog-card button{font-size:12px;padding:6px 8px}.plugin-glyph{width:38px;height:38px;font-size:19px;border-radius:10px}.panel{padding:13px}.dialog-head,.dialog-content,.dialog-foot{padding-inline:15px}.dialog-foot button{padding:6px 9px}.count{font-size:12px}.dialog-head h2{font-size:25px}}
@media(max-width:395px){.bar,.shell{padding-inline:12px}.brand strong{font-size:16px}.brand small{font-size:11px}.dialog-foot{flex-wrap:wrap}.dialog-foot .actions{margin-left:auto}.resource-row{gap:6px}.toggle{gap:5px}}
@media(prefers-reduced-motion:reduce){:root{scroll-behavior:auto}}
</style></head><body>
<header class="header"><div class="bar"><div class="brand"><span class="mark" aria-hidden="true">灵</span><div><strong>灵栖</strong><small>本机管理</small></div></div>
  <div class="bar-end"><span id="running" class="pill running offline">正在读取状态</span><button id="refresh" type="button">刷新状态</button></div></div></header>
<div class="shell"><aside class="sidebar"><p>设备插件</p><nav aria-label="插件中心导航"><a href="#discover">可用插件</a><a href="#installed">已安装</a><a href="#permissions">会话授权与转发</a><a href="#management">审批与主控端</a></nav>
  <div class="local-note"><strong>本机管理会话</strong>关闭启动命令会结束当前会话。</div></aside>
<nav class="mobile-nav" aria-label="插件中心导航"><a href="#discover">可用插件</a><a href="#installed">已安装</a><a href="#permissions">会话授权与转发</a><a href="#management">审批与主控端</a></nav>
<main><header class="hero"><h1>插件中心</h1><p>安装设备插件，连接本机账号，再为指定会话配置主控权限和事件转发。</p>
  <ol class="steps" aria-label="接入流程"><li>安装插件</li><li>连接账号</li><li>配置授权与转发</li></ol></header>
<div id="feedback" class="feedback" role="status" aria-live="polite"></div>
<section class="section" id="discover" aria-labelledby="catalogHeading"><div class="section-head"><h2 id="catalogHeading">可用插件</h2><p>安装灵栖提供的签名插件</p></div>
  <div id="catalog" class="catalog"><p class="empty">正在读取插件目录…</p></div></section>
<section class="section" id="installed" aria-labelledby="pluginHeading"><div class="section-head"><h2 id="pluginHeading">已安装</h2></div>
  <div class="panel"><div id="plugins"><p class="empty">正在读取已安装插件…</p></div>
  <details class="advanced"><summary>从本机文件安装</summary><form id="installForm"><label>签名包路径<input name="sourceDir" required maxlength="8192" autocomplete="off" placeholder="输入 .lxp 文件或包目录的绝对路径"></label>
  <div class="form-actions"><button type="submit">安装本机签名包</button></div></form></details></div></section>
<section class="section" id="permissions" aria-labelledby="permissionsHeading"><div class="section-head"><h2 id="permissionsHeading">会话授权与转发</h2></div><div class="paired">
  <section class="panel" aria-labelledby="grantHeading"><h3 id="grantHeading">会话授权</h3><p class="subtle panel-lead">给指定主控授予某个会话的工具权限。</p><div id="grants" class="compact-empty"><p class="empty">正在读取授权…</p></div>
    <form id="grantForm" aria-label="配置会话授权"><div class="form-grid">${pickerFields}</div>${pickerHelp}
      <fieldset id="scopeFieldset" hidden><legend>允许的操作</legend><div id="scopeList" class="scope-list"></div></fieldset>
      <div class="form-actions"><button type="submit" class="primary">保存授权</button></div></form></section>
  <section class="panel" aria-labelledby="routeHeading"><h3 id="routeHeading">事件转发</h3><p class="subtle panel-lead">选择要接收会话事件的主控或本机目标。</p><div id="rules" class="compact-empty"><p class="empty">正在读取路由规则…</p></div>
    <form id="routeForm" aria-label="配置事件转发"><div class="form-grid">${pickerFields}<label class="wide">事件类型<select name="name" required></select></label></div>${pickerHelp}
      <div class="form-actions"><label class="check"><input name="includeText" type="checkbox">转发正文</label><button id="routeSubmit" type="submit" class="primary">添加规则</button><button id="routeCancel" hidden type="button">取消编辑</button></div></form></section>
</div></section>
<section class="section" id="management" aria-labelledby="manageHeading"><div class="section-head"><h2 id="manageHeading">审批与主控端</h2></div><div class="paired">
  <section class="panel" aria-labelledby="pendingHeading"><h3 id="pendingHeading">待审批操作</h3><div id="pending"><p class="empty">正在读取审批队列…</p></div></section>
  <section class="panel" aria-labelledby="controllerHeading"><h3 id="controllerHeading">本机主控端</h3><div id="controllers"><p class="empty">正在读取主控端…</p></div>
  <details class="advanced"><summary>新增主控端</summary><form id="targetForm" autocomplete="off"><div class="form-grid">
    <label>目标标识<input name="id" required maxlength="64" pattern="[A-Za-z0-9_\\-]{1,64}" placeholder="例如 codex-local"></label>
    <label>主控类型<select name="type"><option value="codex">Codex</option><option value="mcp-events">MCP 事件</option><option value="workspace-agent">工作区 Agent</option></select></label>
    <label class="wide">Codex 线程 ID（可选）<input name="threadId" maxlength="256" placeholder="留空时自动创建专用线程"></label>
    <label class="wide" hidden>本机监听端口<input name="port" type="number" min="1024" max="65535" step="1" placeholder="例如 8920" disabled></label>
    <label class="wide" hidden>工作区 Agent ID<input name="agentId" maxlength="206" pattern="agtch_[A-Za-z0-9_\\-]{1,200}" placeholder="agtch_…" disabled></label>
    <label class="wide" hidden>密钥环境变量名<input name="tokenEnv" maxlength="93" pattern="LINXIQ_[A-Z0-9_]{1,86}" placeholder="LINXIQ_WORK_TOKEN" disabled></label>
    </div><div class="form-actions"><button type="submit">新增主控端</button></div></form></details></section>
</div></section>
<footer class="diagnostics"><p>受信公钥和目标密钥在本机配置文件中管理。</p><div><ul id="diagnostics"></ul><p id="diagnosticIssue" class="diagnostics-issue"></p></div></footer>
</main></div>
<dialog id="bindingsDialog" aria-labelledby="wizardHeading" aria-describedby="wizardIntro"><div class="dialog-layout">
  <header class="dialog-head"><div class="wizard-kicker"><span id="wizardPlugin"></span><button id="wizardDismiss" class="icon-button" type="button" aria-label="关闭连接账号">×</button></div>
    <h2 id="wizardHeading">连接账号</h2><p id="wizardIntro" class="subtle">先在对应的本机应用登录，再选择此插件可以访问的会话。需要转发时，再为该会话开启接收事件。</p></header>
  <div class="dialog-content"><div class="detect-row"><h3>账号和会话</h3><button type="button" id="wizardRetry">重新检测</button></div><p id="wizardFeedback" class="wizard-feedback" role="status" aria-live="polite"></p>
    <div id="accounts"></div><ul id="wizardDiagnostics" class="wizard-diagnostics"></ul></div>
  <footer class="dialog-foot"><p id="bindingCount" class="count" aria-live="polite"></p><div class="actions"><button id="wizardCancel" type="button">取消</button><button id="wizardSave" class="primary" type="button" disabled>保存会话</button></div></footer>
</div></dialog>
<script nonce="${nonce}">(${browserConsole.toString()})();</script></body></html>`
}
