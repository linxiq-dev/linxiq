import { isAbsolute, win32 } from 'node:path'
import { pluginOwnerHint, pluginResourceDiagnostics } from './hints.js'

const labels = {
  install: '安装插件', installCatalog: '安装插件', enable: '启用插件', disable: '停用插件', remove: '移除插件', rollback: '回滚插件',
  settingsGet: '读取插件设置', settingsPoll: '更新实例状态', settingsSet: '保存插件设置', logs: '读取运行日志',
}
const messages = {
  status: '暂时无法读取状态，请检查本机灵栖服务。', catalog: '暂时无法读取插件列表，请重试。', peers: '暂时无法读取主控列表。',
  install: '安装失败，请检查路径、签名和本机受信公钥。',
  installCatalog: '未能安装插件，请检查网络和本机服务后重试。',
  settingsGet: '暂时无法读取插件设置，请确认插件已就绪后重试。',
  settingsPoll: '暂时无法更新插件状态，请刷新后重试。',
  settingsSet: '保存插件设置失败，请重试。', logs: '暂时无法读取运行日志。',
}
const invalidRequest = '请求内容无效。'
const unavailableScope = Symbol('unavailable plugin account scope')
const changesPlugin = new Set(['enable', 'disable', 'remove', 'rollback', 'installCatalog', 'install'])
const settingsActions = new Set(['settingsGet', 'settingsPoll', 'settingsSet'])
const readOnly = new Set([...settingsActions, 'logs'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const boundedText = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''
const id = value => typeof value === 'string' && value.length <= 256 && /^[^\s\p{C}]{1,256}$/u.test(value)
const pluginId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
const projection = (value, fields, max = 512) => Array.isArray(value) ? value.filter(isObject).slice(0, max).map(fields) : []
const names = value => Array.isArray(value) ? value.filter(id).slice(0, 256) : []
const ownerHintText = value => pluginResourceDiagnostics([value])[0]
/** How long one section of a settings page may be. A plugin with more has to page it. */
const MAX_ITEMS = 128
const SETTINGS_TONES = new Set(['neutral', 'accent', 'success', 'warning', 'primary', 'secondary', 'destructive'])
const SETTINGS_KINDS = new Set(['toggle', 'select', 'status', 'button', 'text', 'number'])

function safeStatus(status) {
  const diagnostics = status?.diagnostics
  const events = diagnostics?.events
  return {
    running: status?.running === true,
    ...(ownerHintText(status?.availabilityMessage) && { availabilityMessage: ownerHintText(status.availabilityMessage) }),
    plugins: projection(status?.plugins, value => ({
      id: boundedText(value.id, 64), version: boundedText(value.version, 100), enabled: value.enabled === true,
      title: boundedText(value.title, 128), settings: value.settings === true,
      state: boundedText(value.state, 32), events: names(value.events), canRollback: value.canRollback === true,
      ...(ownerHintText(value.problem) && { problem: ownerHintText(value.problem) }),
    })),
    targets: projection(status?.targets, value => ({ id: boundedText(value.id, 64), type: boundedText(value.type, 32) })),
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
    ...(item.update === true && { update: true }),
    ...(typeof item.reason === 'string' && { reason: boundedText(item.reason, 200) }),
  }), 256).filter(item => pluginId(item.id)), ...(ownerHintText(result?.notice) && { notice: ownerHintText(result.notice) }) }
}

function safePeers(result) {
  return { items: projection(result?.items, item => ({ id: item.id, name: boundedText(item.name, 128) }), 256)
    .filter(item => id(item.id)) }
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
    }, MAX_ITEMS).filter(Boolean)
    const more = Array.isArray(section.items) ? section.items.length - MAX_ITEMS : 0
    if (more > 0) items.push({ kind: 'status', label: `还有 ${more} 项没有显示`, description: `这一节太长，灵栖只显示前 ${MAX_ITEMS} 项。` })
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
    ...(result.refreshPending === true && { refreshPending: true }),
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
  if (action === 'install') return sameFields(['sourceDir']) && typeof value.sourceDir === 'string' &&
    value.sourceDir.length <= 8192 && (isAbsolute(value.sourceDir) || win32.isAbsolute(value.sourceDir)) && !/[\0\r\n]/.test(value.sourceDir)
  return sameFields(['id']) && pluginId(value.id)
}

function emptyData(scope) {
  return { status: safeStatus(scope === unavailableScope ? { availabilityMessage:pluginOwnerHint('PLUGIN_SIGN_IN') } : undefined),
    catalog: safeCatalog(), peers: safePeers(), settings: {}, logs: {} }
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

    function forgetSettings() {
      selectedPlugin = undefined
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
            plugin.id === selectedPlugin && plugin.enabled && plugin.settings && (!previousVersion || plugin.version === previousVersion))) {
            forgetSettings()
          }
          publish()
          return true
        } catch {
          if (!isLatest()) return false
          data[key] = project[key]()
          if (key === 'status') forgetSettings()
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
      const known = typeof action === 'string' && (action === 'refresh' || Object.hasOwn(labels, action))
      const requestId = id(params?.id) ? params.id : ''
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
      if (active && !(active.action === 'settingsGet' && action === 'settingsGet')) {
        error = '已有插件操作正在进行，请稍后重试。'
        publish(completed(false))
        return
      }
      if (action === 'settingsPoll' && (selectedPlugin !== params.id || data.settings[params.id]?.refreshPending !== true)) {
        publish(completed(false))
        return
      }

      const operation = { action, title: '正在' + labels[action] + '…' }
      const isLatest = () => current(expected) && active === operation
      active = operation
      notice = error = undefined
      if (settingsActions.has(action)) {
        if (selectedPlugin !== params.id) data.settings = {}
        selectedPlugin = params.id
      }
      publish()
      let result
      try {
        result = await run(action === 'settingsPoll' ? 'settingsGet' : action, settingsActions.has(action)
          ? { ...params, context: { peers: data.peers.items, targets: data.status.targets } } : params)
        if (!isLatest()) return
        if (settingsActions.has(action) && selectedPlugin === params.id) data.settings = { [params.id]: safeSettingsPage(result) }
        // Read for the person at this computer; one plugin's at a time.
        if (action === 'logs') data.logs = { [params.id]: boundedText(result.text, 65_536) }
      } catch (cause) {
        if (!isLatest()) return
        active = undefined
        error = settingsActions.has(action) && cause?.code === 'PLUGIN_TIMEOUT'
          ? labels[action] + '超时，请稍后重试。'
          : pluginOwnerHint(cause?.code) ?? messages[action] ?? ('未能' + labels[action] + '。请核对本机设置后重试。')
        publish(completed(false))
        if (changesPlugin.has(action)) await refreshPage({ force:true })
        return
      }
      const item = requestId || (pluginId(result?.id) ? result.id : '')
      if (changesPlugin.has(action) && (!item || selectedPlugin === item)) forgetSettings()
      active = undefined
      if (!readOnly.has(action)) notice = (action === 'installCatalog' || action === 'install') && result.kept === true ? '已更新插件，原来的设置和授权都保留。' : '已' + labels[action] + '。'
      publish(completed(true, item))
      if (action === 'settingsSet' || !readOnly.has(action)) await refreshPage({ full: true, force: true })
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
