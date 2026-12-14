import { isAbsolute, win32 } from 'node:path'
import { pluginOwnerHint, pluginResourceDiagnostics } from './host.js'

const MAX_BINDINGS = 512
const labels = {
  install: '安装插件', installCatalog: '安装插件', bind: '保存会话', enable: '启用插件', disable: '停用插件', remove: '移除插件', rollback: '回滚插件',
  grant: '保存授权', revoke: '撤销授权', route: '保存规则', unroute: '删除规则', approve: '批准操作', reject: '拒绝操作',
  target: '新增主控端', untarget: '删除主控端', settingsGet: '读取插件设置', settingsSet: '保存插件设置',
}
const messages = {
  status: '暂时无法读取状态，请检查本机灵栖服务。', catalog: '暂时无法读取插件列表，请重试。', peers: '暂时无法读取主控列表。',
  resources: '暂时无法检测账号和会话。请检查插件是否就绪后重试。', install: '安装失败，请检查路径、签名和本机受信公钥。',
  installCatalog: '未能安装插件，请检查本机服务并重试。', bind: '未能保存会话。请重新检测账号和会话后重试。',
  target: '未能新增主控端。请确认标识没有重复，并核对本机设置。',
  approve: '未能确认执行结果。请凭原操作编号核对，勿重复提交。',
  settingsGet: '暂时无法读取插件设置，请确认插件已就绪后重试。',
  settingsSet: '保存插件设置失败，请重试。',
}
const invalidRequest = '请求内容无效。'
const unavailableScope = Symbol('unavailable plugin account scope')
const changesPlugin = new Set(['enable', 'disable', 'remove', 'rollback', 'installCatalog'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const boundedText = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''
const id = value => typeof value === 'string' && value.length <= 256 && /^[^\s\p{C}]{1,256}$/u.test(value)
const pluginId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
const targetId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const tokenEnv = value => typeof value === 'string' && /^LINXIQ_[A-Z0-9_]{1,86}$/.test(value)
const projection = (value, fields, max = 512) => Array.isArray(value) ? value.filter(isObject).slice(0, max).map(fields) : []
const names = value => Array.isArray(value) ? value.filter(id).slice(0, 256) : []
const idFields = (value, fields) => Object.fromEntries(fields.map(key => [key, id(value[key]) ? value[key] : '']))
const toolName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
const ownerHintText = value => pluginResourceDiagnostics([value])[0]
const timestamp = value => typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined
const SETTINGS_TONES = new Set(['neutral', 'accent', 'success', 'warning', 'primary', 'secondary', 'destructive'])
const SETTINGS_KINDS = new Set(['toggle', 'select', 'status', 'button', 'text', 'number'])

const approvalErrors = {
  not_executed: '操作未执行。发起新操作前，请打开目标应用中的获批会话。确认后切回该会话，并暂时停止输入。',
  unknown: '无法确认操作结果。请在目标应用手动核对，或通过原操作编号查询。请勿重试原操作。',
}
const approvalNotices = {
  verified: '已核验该操作成功。',
  local_echo: '已在本机看到相符文字。对方是否收到尚未确认。',
  owner_action_required: '请在目标应用核对会话和草稿，并由本人完成发送。',
}
const unexecutedHints = {
  owner_focus_timeout: '等待点击输入框超时，未填写文字。批准后请在 60 秒内点一下目标会话的空输入框。',
  owner_action_cancelled: '检测到操作变化，未填写文字。请先核对目标会话和草稿。',
  owner_composer_unavailable: '无法核实目标会话或空输入框。请在目标应用核对后重新检测。',
  draft_already_present: '输入框已有草稿，插件没有覆盖它。请先在目标应用中处理原草稿。',
  draft_changed: '输入框内容发生变化，未执行发送。请到目标应用核对当前草稿。',
  user_input_detected: '检测到键盘或鼠标操作，已停止发送。请先在目标应用核对当前草稿。',
  target_not_verified: '无法核验账号或会话，操作未执行。请重新连接目标会话。',
  interactive_desktop_unavailable: '当前桌面不可用，操作未执行。请解锁本机并核对目标应用。',
  send_target_changed: '账号或目标会话已改变，未执行发送。请在应用内核对目标。',
  send_surface_busy: '另一个发送操作正在进行，本次操作未执行。',
  send_cancelled: '操作已取消，未执行发送。请在目标应用核对草稿。',
}

function safeStatus(status) {
  const diagnostics = status?.diagnostics
  const events = diagnostics?.events
  return {
    running: status?.running === true,
    ...(ownerHintText(status?.availabilityMessage) && { availabilityMessage: ownerHintText(status.availabilityMessage) }),
    plugins: projection(status?.plugins, value => ({
      id: boundedText(value.id, 64), version: boundedText(value.version, 100), enabled: value.enabled === true,
      title: boundedText(value.title, 128), resources: value.resources === true,
      ...(value.settings === true && { settings: true }),
      ...(Number.isSafeInteger(value.manifestVersion) && value.manifestVersion > 0 && { manifestVersion: value.manifestVersion }),
      state: boundedText(value.state, 32), events: names(value.events), canRollback: value.canRollback === true,
      ...(ownerHintText(value.problem) && { problem: ownerHintText(value.problem) }),
      tools: projection(value.tools, tool => ({ name: boundedText(tool.name, 128), scope: boundedText(tool.scope, 128),
        effect: tool.effect === 'write' ? 'write' : 'read', ...(toolName(tool.prepares) && { prepares: tool.prepares }) }), 256),
    })),
    grants: projection(status?.grants, value => ({ ...idFields(value, ['pluginId', 'peerId', 'accountId', 'chatId']), scopes: names(value.scopes),
      ...(timestamp(value.expiresAt) && { expiresAt: timestamp(value.expiresAt) }) })),
    rules: projection(status?.rules, value => ({ ...idFields(value, ['id', 'pluginId', 'name', 'accountId', 'chatId', 'targetId']),
      includeText: value.includeText === true, ...(value.fallback === true && { fallback: true }),
      hasFilter: Object.hasOwn(value, 'contains') || Object.hasOwn(value, 'senderId') })),
    targets: projection(status?.targets, value => ({ id: boundedText(value.id, 64), type: boundedText(value.type, 32) })),
    pending: projection(status?.pending, value => ({ ...idFields(value, ['id', 'pluginId', 'peerId', 'accountId', 'chatId']),
      ...(toolName(value.tool) && { tool: value.tool }),
      ...(toolName(value.operation) && { operation: value.operation }),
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

function safeResources(result, key) {
  let remaining = MAX_BINDINGS
  const accounts = projection(result?.accounts, account => {
    const resources = projection(account.resources, resource => ({ id: resource.id, label: boundedText(resource.label, 160),
      kind: boundedText(resource.kind, 48) }), remaining).filter(resource => id(resource.id))
    remaining -= resources.length
    return { id: account.id, label: boundedText(account.label, 160), status: boundedText(account.status, 48), resources }
  }, 64).filter(account => id(account.id))
  const diagnostics = pluginResourceDiagnostics(result?.diagnostics)
  return {
    accounts, diagnostics,
    ...(key === 'wechat' && diagnostics.includes(pluginOwnerHint('APP_HIDDEN')) && { wakeAvailable:true }),
    bindings: projection(result?.bindings, binding => ({ accountId: binding.accountId, resourceId: binding.resourceId,
      receiveEvents: binding.receiveEvents === true }), MAX_BINDINGS).filter(binding => id(binding.accountId) && id(binding.resourceId)),
  }
}

function safeSettingsPage(result) {
  if (!isObject(result)) return { title: '', actions: [], sections: [] }
  const toneOf = value => typeof value === 'string' && SETTINGS_TONES.has(value) ? value : undefined
  const actions = projection(result.actions, item => ({
    id: boundedText(item.id, 64),
    label: boundedText(item.label, 64),
    ...(toneOf(item.tone) && { tone: toneOf(item.tone) }),
    ...(item.disabled === true && { disabled: true }),
  }), 12).filter(item => id(item.id) && item.label)
  const sections = projection(result.sections, section => {
    const items = projection(section.items, item => {
      if (!SETTINGS_KINDS.has(item.kind)) return null
      const base = {
        kind: item.kind,
        ...(id(item.key) && { key: item.key }),
        label: boundedText(item.label, 160),
        ...(typeof item.description === 'string' && item.description && { description: boundedText(item.description, 320) }),
        ...(typeof item.badge === 'string' && item.badge && { badge: boundedText(item.badge, 48) }),
        ...(toneOf(item.badgeTone) && { badgeTone: toneOf(item.badgeTone) }),
        ...(item.disabled === true && { disabled: true }),
      }
      if (item.kind === 'toggle') return { ...base, value: item.value === true }
      if (item.kind === 'select') {
        const options = projection(item.options, opt => ({
          value: boundedText(opt.value, 256),
          label: boundedText(opt.label, 160),
        }), 256).filter(opt => opt.label)
        return { ...base, value: boundedText(item.value, 256), options }
      }
      if (item.kind === 'button') {
        return { ...base, action: boundedText(item.action, 64), ...(toneOf(item.tone) && { tone: toneOf(item.tone) }) }
      }
      if (item.kind === 'text' || item.kind === 'number') {
        return { ...base, value: boundedText(String(item.value ?? ''), 256), ...(typeof item.placeholder === 'string' && { placeholder: boundedText(item.placeholder, 128) }) }
      }
      return base
    }, 128).filter(Boolean)
    return {
      id: boundedText(section.id, 64),
      title: boundedText(section.title, 128),
      ...(typeof section.description === 'string' && section.description && { description: boundedText(section.description, 320) }),
      ...(typeof section.empty === 'string' && section.empty && { empty: boundedText(section.empty, 240) }),
      items,
    }
  }, 16).filter(section => section.title)
  return {
    title: boundedText(result.title, 128),
    ...(typeof result.subtitle === 'string' && result.subtitle && { subtitle: boundedText(result.subtitle, 320) }),
    ...(typeof result.notice === 'string' && result.notice && { notice: boundedText(result.notice, 240) }),
    ...(typeof result.warning === 'string' && result.warning && { warning: boundedText(result.warning, 320) }),
    actions,
    sections,
  }
}

function validParams(action, value) {
  if (!isObject(value)) return false
  const sameFields = fields => Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
  if (action === 'refresh') return sameFields([])
  if (action === 'resources') return pluginId(value.id) && (sameFields(['id']) ||
    sameFields(['id', 'wake']) && value.id === 'wechat' && value.wake === true)
  if (action === 'settingsGet') return sameFields(['id']) && pluginId(value.id)
  if (action === 'settingsSet') {
    if (!sameFields(['id', 'change']) || !pluginId(value.id) || !isObject(value.change)) return false
    const c = value.change
    const keys = Object.keys(c)
    if (!keys.length || keys.length > 3 || !keys.every(k => ['key', 'value', 'action'].includes(k))) return false
    if (Object.hasOwn(c, 'key') && !id(c.key)) return false
    if (Object.hasOwn(c, 'action') && !id(c.action)) return false
    if (Object.hasOwn(c, 'value') && !['boolean', 'string', 'number'].includes(typeof c.value)) return false
    if (typeof c.value === 'string' && c.value.length > 512) return false
    return Object.hasOwn(c, 'key') || Object.hasOwn(c, 'action')
  }
  if (action === 'installCatalog') return sameFields(['id']) && pluginId(value.id)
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
    const expires = action === 'grant' && Object.hasOwn(value, 'expiresAt')
    return sameFields([...fields, 'scopes', ...(expires ? ['expiresAt'] : [])]) && (!expires || !!timestamp(value.expiresAt)) && fields.every(key => id(value[key])) &&
      Array.isArray(value.scopes) && value.scopes.length > 0 && value.scopes.length <= 256 && value.scopes.every(id)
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

function emptyData(scope) {
  return { status: safeStatus(scope === unavailableScope ? { availabilityMessage:pluginOwnerHint('PLUGIN_SIGN_IN') } : undefined),
    catalog: safeCatalog(), peers: safePeers(), resources: {}, settings: {} }
}

const project = { status: safeStatus, catalog: safeCatalog, peers: safePeers }
const allQueries = Object.keys(project)

/** Plug-in settings for the owner's native desktop window. */
export function createPluginsPage({ invoke, scope = () => undefined }) {
  if (typeof invoke !== 'function' || typeof scope !== 'function') throw new TypeError('Plugins page requires a local invoke function')

  function readScope() {
    try { return scope() } catch { return unavailableScope }
  }

  async function run(action, params) {
    const result = await invoke(action, params)
    if (!isObject(result) || result.ok === false || result.isError === true) throw new Error('Plugin management operation failed')
    return result
  }

  function open(send) {
    let account = readScope(), data = emptyData(account), generation = 0, closed = false
    let readGeneration = 0, reading, needsFullRefresh = true
    let active, selectedPlugin, notice, error, last, readErrors = {}

    function publish(completed) {
      if (closed) return
      const message = {
        type: 'state', ...data, busy: active?.title ?? null, scopeEpoch: generation,
        ...(notice && { notice }), ...((error || readErrors.status || readErrors.catalog) &&
          { error: error || readErrors.status || readErrors.catalog }),
        ...(readErrors.peers && { peersError: readErrors.peers }), ...(completed && { completed }),
      }
      const key = JSON.stringify(message)
      if (key !== last) {
        last = key
        send(message)
      }
    }

    function forgetResources() {
      selectedPlugin = undefined
      data.resources = {}
      data.settings = {}
    }

    function scopeChanged() {
      const next = readScope()
      if (Object.is(next, account)) return false
      account = next
      generation++
      reading = active = selectedPlugin = notice = error = undefined
      needsFullRefresh = true
      readErrors = {}
      data = emptyData(account)
      publish()
      return true
    }

    function current(expected) {
      return !closed && !scopeChanged() && account !== unavailableScope && generation === expected
    }

    function refreshPage({ full = false, force = false } = {}) {
      if (closed) return Promise.resolve(false)
      scopeChanged()
      if (account === unavailableScope) return Promise.resolve(false)
      if (reading && !force) return reading
      const expected = generation, revision = ++readGeneration
      const queries = full || needsFullRefresh ? allQueries : ['status']
      needsFullRefresh = false
      const isLatest = () => current(expected) && revision === readGeneration
      const jobs = queries.map(async key => {
        try {
          const result = await run(key, {})
          if (!isLatest()) return false
          const previousVersion = key === 'status' && data.status.plugins.find(plugin => plugin.id === selectedPlugin)?.version
          data[key] = project[key](result)
          delete readErrors[key]
          if (key === 'status' && selectedPlugin && !data.status.plugins.some(plugin =>
            plugin.id === selectedPlugin && plugin.enabled && (plugin.resources || plugin.settings) && (!previousVersion || plugin.version === previousVersion))) {
            forgetResources()
          }
          publish()
          return true
        } catch {
          if (!isLatest()) return false
          data[key] = project[key]()
          if (key === 'status') forgetResources()
          readErrors[key] = messages[key]
          publish()
          return false
        }
      })
      const waiting = Promise.all(jobs).then(results => results.every(Boolean)).finally(() => {
        if (reading === waiting) reading = undefined
      })
      reading = waiting
      return waiting
    }

    async function handle(request) {
      if (closed) return
      const switched = scopeChanged()
      if (!isObject(request) || !Number.isSafeInteger(request.seq) || request.seq < 0) return
      const { action, params, seq } = request
      const known = typeof action === 'string' && (action === 'refresh' || action === 'resources' || Object.hasOwn(labels, action))
      const requestId = id(params?.id) ? params.id : id(params?.pluginId) ? params.pluginId : ''
      const completed = (ok, item = requestId) => ({ action, id: item, seq, ok })
      if (!known) { error = invalidRequest; publish(); return }
      if (Object.keys(request).length !== 3 || !Object.hasOwn(request, 'params') || !validParams(action, params)) {
        error = invalidRequest
        publish(completed(false))
        return
      }
      const expected = generation
      if (account === unavailableScope || (switched && action !== 'refresh')) {
        error = '账号状态已变更，请刷新后重试。'
        publish(completed(false))
        void refreshPage()
        return
      }
      if (action === 'refresh') {
        error = notice = undefined
        const request = refreshPage({ full: true, force: true })
        const revision = readGeneration
        const ok = await request
        if (current(expected) && revision === readGeneration) publish(completed(ok))
        return
      }
      if (active && !((active.action === 'resources' && action === 'resources') || (active.action === 'settingsGet' && action === 'settingsGet'))) {
        error = '已有插件操作正在进行，请稍后重试。'
        publish(completed(false))
        return
      }
      const waking = action === 'resources' && Object.hasOwn(params, 'wake')
      if (waking && !data.resources[params.id]?.wakeAvailable) {
        error = '请先检测目标应用的窗口状态，再使用唤醒。'
        publish(completed(false))
        return
      }

      const operation = { action, title: action === 'resources'
        ? (waking ? '正在唤醒并重新检测…' : '正在检测账号和会话…') : '正在' + labels[action] + '…' }
      const isLatest = () => current(expected) && active === operation
      const inspecting = action === 'resources' || action === 'bind' || action === 'settingsGet' || action === 'settingsSet'
      active = operation
      notice = error = undefined
      if (inspecting) {
        if (selectedPlugin !== params.id) {
          data.resources = {}
          data.settings = {}
        }
        selectedPlugin = params.id
      }
      publish()
      let result
      try {
        const invokeParams = (action === 'settingsGet' || action === 'settingsSet')
          ? { ...params, context: { peers: data.peers.items, targets: data.status.targets } }
          : params
        result = await run(action, invokeParams)
        if (!isLatest()) return
        if (action === 'resources' && selectedPlugin === params.id) data.resources = { [params.id]: safeResources(result, params.id) }
        if ((action === 'settingsGet' || action === 'settingsSet') && selectedPlugin === params.id) {
          data.settings = { [params.id]: safeSettingsPage(result) }
        }
      } catch (cause) {
        if (!isLatest()) return
        active = undefined
        error = pluginOwnerHint(cause?.code) ?? messages[action] ?? ('未能' + labels[action] + '。请核对填写的信息和本机设置。')
        if (action === 'resources' && selectedPlugin === params.id) {
          data.resources = { [params.id]: safeResources({ bindings:data.resources[params.id]?.bindings, diagnostics:[error] }) }
        }
        publish(completed(false))
        if (['approve','reject','bind','remove','rollback'].includes(action)) await refreshPage({ force:true })
        return
      }

      if (action === 'bind' && selectedPlugin === params.id) {
        try {
          const refreshed = await run('resources', { id: params.id })
          if (!isLatest()) return
          if (selectedPlugin === params.id) data.resources = { [params.id]: safeResources(refreshed, params.id) }
        } catch {
          if (!isLatest()) return
          if (selectedPlugin === params.id) data.resources = { [params.id]: safeResources({ bindings:params.resources }) }
          error = messages.resources
        }
      }
      if (action === 'approve' && Object.hasOwn(approvalErrors, result.approvalStatus)) {
        active = undefined
        error = result.approvalStatus === 'not_executed' && Object.hasOwn(unexecutedHints, result.approvalReason)
          ? unexecutedHints[result.approvalReason] : approvalErrors[result.approvalStatus]
        publish(completed(false))
        await refreshPage({ force:true })
        return
      }
      const item = requestId || (action === 'install' && pluginId(result?.id) ? result.id : '')
      if ((changesPlugin.has(action) && selectedPlugin === item) || (action === 'install' && (!item || selectedPlugin === item))) forgetResources()
      active = undefined
      if (action !== 'resources' && action !== 'settingsGet' && action !== 'settingsSet') {
        notice = action === 'approve' && Object.hasOwn(approvalNotices, result.approvalStatus)
          ? approvalNotices[result.approvalStatus] : '已' + labels[action] + '。'
      }
      publish(completed(true, item))
      if (action !== 'resources' && action !== 'settingsGet') await refreshPage({ full: true, force: true })
    }

    publish()
    void refreshPage()
    return {
      handle,
      refresh: () => refreshPage(),
      close() {
        closed = true
        generation++
        data = emptyData()
        reading = active = selectedPlugin = notice = error = last = undefined
      },
    }
  }

  return { open }
}
