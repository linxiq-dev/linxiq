/**
 * The signed plugin runtime runs in the interactive user's session, including on a service install.
 * It has no control-pipe endpoint of its own. Events leave through explicit, exact local routes.
 */
import { mkdirSync, readFileSync, existsSync, appendFileSync, statSync, lstatSync, renameSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createPluginStore, createPluginRunner } from './runner.js'
import { createDestinations } from './destinations.js'
import { normalizeRule } from './event-router.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

const id = value => typeof value === 'string' && /^[^\s\p{C}]{1,256}$/u.test(value)
const pluginId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) &&
  !['events', 'computer', 'browser', 'command', 'files', 'services', 'devices', 'assist', 'conventions', 'preview', 'feedback', 'show'].includes(value)
const obj = v => !!v && typeof v === 'object' && !Array.isArray(v)
const check = (ok, reason = '插件配置或请求无效') => { if (!ok) throw new Error(reason) }
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const same = (a, b) => a.pluginId === b.pluginId && a.peerId === b.peerId && a.accountId === b.accountId && a.chatId === b.chatId
const toolText = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const neutral = () => ({ trustedKeys: {}, configs: {}, bindings: {}, targets: [], rules: [], grants: [], enabled: [] })
const denied = '未获授权、授权已过期或插件不可用'
const routeScope = r => [r.pluginId, r.name, r.accountId, r.chatId, r.targetId]
const response = (id, result) => ({ jsonrpc: '2.0', id, result })

function pluginStorage(directory, key, { publisher, usesLegacyPaths }, explicitConfig) {
  if (typeof publisher !== 'string' || !/^[0-9a-f]{64}$/.test(publisher) || typeof usesLegacyPaths !== 'boolean') {
    throw pluginOwnerError('PLUGIN_INTEGRITY')
  }
  if (usesLegacyPaths) return { home: join(directory, 'data', key), configFile: explicitConfig ?? join(directory, 'config', key + '.json') }

  let profile = directory
  for (const part of ['publishers', publisher, key]) {
    profile = join(profile, part)
    try { mkdirSync(profile, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    if (!lstatSync(profile).isDirectory()) throw pluginOwnerError('PLUGIN_INTEGRITY')
  }
  const home = join(profile, 'data'), configFile = explicitConfig ?? join(profile, 'config.json')
  try {
    if (!lstatSync(home).isDirectory()) throw pluginOwnerError('PLUGIN_INTEGRITY')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!explicitConfig) {
    try {
      const config = lstatSync(configFile)
      if (!config.isFile() || config.nlink !== 1) throw pluginOwnerError('PLUGIN_INTEGRITY')
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return { home, configFile }
}

const isV2 = manifest => manifest?.manifestVersion === 2
const hasResources = manifest => isV2(manifest) && manifest.resources === true
const hasSettings = manifest => isV2(manifest) && manifest.settings === true
const resourcesOf = (policy, key) => Object.hasOwn(policy.bindings, key) ? policy.bindings[key] : []
const resourceKey = ({ accountId, resourceId }) => JSON.stringify([accountId, resourceId])
const bindingFor = (policy, key, accountId, resourceId) => resourcesOf(policy, key).find(binding =>
  binding.accountId === accountId && binding.resourceId === resourceId)
const visibleBindings = bindings => bindings.map(({ accountId, resourceId, receiveEvents }) => ({ accountId, resourceId, receiveEvents }))
const listenerEvents = Object.freeze({ visible_commands: 'conversation.command', visible_incoming: 'conversation.new_text' })
const listenerKind = kind => typeof kind === 'string' && Object.hasOwn(listenerEvents, kind)
const composerKind = 'owner_composer'
const restrictedKind = kind => kind === composerKind || listenerKind(kind)
const listenerScope = 'chats.read'
const chatStateTools = new Set(['get_capabilities', 'list_chats', 'get_conversation_state'])
const composerTools = Object.freeze({
  prepare_text: { scope:'message.prepare', effect:'read', prepares:'send_message' },
  send_text_to: { scope:'message.prepare', effect:'read', prepares:'send_message' },
  send_message: { scope:'message.send', effect:'write', approval:'draft' },
  get_command_status: { scope:'message.status', effect:'read' },
})
const composerFields = Object.freeze({ 'message.prepare': 'text', 'message.send': 'operation_id', 'message.status': 'operation_id' })
const addressFields = new Set(['account_id', 'resource_id', 'chat_id'])
const driverPrefix = 'driver.'
const executeScope = 'driver.execute'
const executeTool = key => `${key}_execute_operation`
const captureScope = 'driver.screen.capture'
const snapshotDriverScopes = new Set(['driver.chat.current', 'driver.chat.sessions', 'driver.chat.info',
  'driver.chat.message_by_hash', 'driver.history.list', 'driver.history.search_text',
  'driver.db.messages', 'driver.db.message_get', 'driver.db.message_last', 'driver.db.chats'])
const ocrAccount = accountId => accountId.startsWith('wechat-window:ocr-')
const ocrResource = resourceId => resourceId.startsWith('wechat-visible-chat:ocr-')
const ocrSnapshot = binding => binding?.readOnly === true && ocrAccount(binding.accountId) && ocrResource(binding.resourceId)
const bindingReceives = (binding, name) => binding?.receiveEvents === true &&
  binding.kind !== composerKind && (!listenerKind(binding.kind) || listenerEvents[binding.kind] === name)

const operationName = value => typeof value === 'string' && value.length <= 128 &&
  /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)*$/.test(value)

function driverOperation(key, tool) {
  if (tool?.effect !== 'read' || tool.prepares !== executeTool(key) || !tool.scope.startsWith(driverPrefix) || tool.scope === executeScope) return undefined
  const operation = tool.scope.slice(driverPrefix.length)
  return operationName(operation) &&
    tool.name === `${key}_${operation.replaceAll('.', '_')}` ? operation : undefined
}

const approvalSummary = value => typeof value === 'string' && !!value.trim() && value.length <= 600 &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/\n/g, ''))

const ownerHints = Object.freeze({
  PLUGIN_SIGN_IN: '请先登录灵栖，再打开插件设置。',
  PLUGIN_PAUSED: '插件当前不可用。请恢复灵栖接入、网络连接或结束本人接管，然后重试。',
  PLUGIN_SCOPE_CHANGED: '账号或插件权限已变更，请刷新后重试。',
  PLUGIN_ENABLE_FIRST: '请先启用插件，再检测账号和会话。',
  PLUGIN_STARTING: '插件正在启动。请稍候，再次检测账号和会话。',
  PLUGIN_BACKOFF: '插件进程中断，灵栖正在重试。若持续失败，请更新或重新安装插件。',
  PLUGIN_UNAVAILABLE: '插件未能启动。请确认本机桌面已登录，再更新或重新安装插件。',
  PLUGIN_TIMEOUT: '插件应答超时。请确认目标应用可见，稍后重试。',
  PLUGIN_PLATFORM_UNSUPPORTED: '此插件不支持当前系统。请在支持的设备上安装。',
  PLUGIN_PROTOCOL: '插件返回的格式不受支持，请更新插件后重试。',
  PLUGIN_INTEGRITY: '插件文件未通过完整性校验，请从插件中心重新安装。',
  PLUGIN_UNTRUSTED_SIGNER: '旧版插件签名不再受信。请从插件中心重新安装，然后重新绑定和授权。',
  PLUGIN_INVALID_REVISION: '已安装的插件未通过校验。请从插件中心重新安装，然后重新绑定和授权。',
  PLUGIN_RESOURCE_BIND: '插件拒绝了会话绑定。请打开目标会话，重新检测后保存。',
  PLUGIN_RESOURCE_UNAVAILABLE: '暂时无法读取插件账号和会话，请打开对应应用后重新检测。',
  PLUGIN_SETTINGS_UNAVAILABLE: '此插件不提供独立的配置页面，或当前尚未就绪。',
  PLUGIN_RESOURCE_STALE: '只能绑定当前插件发现的会话。请打开目标会话，重新检测后保存。',
  PLUGIN_BIND_FIRST: '请先绑定该账号的会话，再配置授权。',
  PLUGIN_RECEIVE_FIRST: '请先在「连接账号」中为目标会话勾选「接收事件」，再保存转发规则。',
  PLUGIN_VISUAL_SCOPE: '临时监听仅可授权读取会话状态。',
  PLUGIN_VISUAL_EVENT: '此临时监听不支持所选事件。请为对应的监听资源选择匹配的事件类型。',
  PLUGIN_VISUAL_RESELECT: '临时监听绑定已变化。请重新检测，并勾选要使用的监听资源。',
  PLUGIN_COMPOSER_SCOPE: '本人复核发送只可授权读取会话状态、准备草稿、申请发送和查询操作状态。',
  PLUGIN_COMPOSER_EVENTS: '本人复核发送资源不接收事件。请在临时监听资源上配置转发。',
  PLUGIN_COMPOSER_RESELECT: '本人复核发送资源已变化。请重新检测，并勾选当前会话的发送资源。',
  PLUGIN_DRIVER_RESOURCE: '此能力需要符合权限要求的会话绑定。请打开目标会话并重新检测。',
  PLUGIN_CAPTURE_REQUIRED: '快照的批准后执行权限须与截图权限一并授予。',
  PLUGIN_NO_ROLLBACK: '没有受信的历史版本可供回滚。请安装所需的已签名版本。',
  PLUGIN_SOURCE_CHANGED: '插件包在安装过程中发生变化。请重新选择并安装已签名的插件包。',
  PLUGIN_APPROVAL_STALE: '待审批操作已失效或权限已撤销。请刷新列表。',
  PLUGIN_WRITE_UNKNOWN: '已提交审批，执行结果尚未确认。请在目标应用核对或查询原操作编号，请勿重复提交。',
  PLUGIN_APPROVAL_TEXT: '无法安全显示完整待批准内容，请在目标应用手动核对并执行。',
  NOT_CONFIRMED: '本人取消了确认或确认超时，操作未提交。',
  APPROVAL_UNAVAILABLE: '无法打开 Windows Hello 确认。请在本机启用 PIN、指纹或人脸识别后重试。',
  TARGET_NOT_VISIBLE: '目标会话当前不可见。请打开获批的会话后再发起操作。',
  BINDING_REQUIRED: '会话绑定已失效。请重新检测并绑定目标会话。',
  OPERATION_UNAVAILABLE: '该操作已失效或已处理。请使用原操作编号核对结果。',
  APP_NOT_VISIBLE: '未检测到目标应用。请打开它的主窗口，再点「重新检测」。',
  APP_HIDDEN: '目标应用正在运行，但窗口不可见。请从托盘打开或还原主窗口，再重新检测。',
  APP_WINDOW_RESTORED: '已恢复最小化的主窗口，请核对当前会话。',
  APP_SIGN_IN: '目标应用尚未登录。请在这台电脑本人登录，再重新检测。',
  APP_IDENTITY_UNAVAILABLE: '目标应用未提供可核验的账号身份。请确认已登录，打开本人资料后重新检测。',
  APP_NO_VERIFIABLE_RESOURCE: '当前界面没有可验证的会话。请打开要绑定的会话，让完整会话面板可见，再重新检测。',
  APP_SIGNATURE_INVALID: '目标应用未通过签名验证。请启动官方客户端，再重新检测。',
  APP_MULTIPLE_WINDOWS: '发现同一账号的多个主窗口。请关闭多余窗口，再重新检测。',
  APP_WINDOW_CHANGED: '目标窗口在检测时发生变化。请保持主窗口可见，稍后重新检测。',
  APP_DESKTOP_UNAVAILABLE: '无法读取当前桌面。请解锁系统，在实际运行目标应用的桌面打开灵栖后重试。',
  APP_ACCESSIBILITY_UNAVAILABLE: '目标应用的可访问性信息不可用。请使用受支持的桌面客户端，在主窗口重新检测。',
  APP_ACCESSIBILITY_RECHECKED: '已通过 Windows 无障碍接口重新检测，目标应用仍仅提供窗口，无法核验原生账号。',
  APP_ACCESSIBILITY_RECOVERED: '已重新检测到原生控件，请核对账号和会话后保存。',
  APP_WINDOW_READ_ONLY: '只检测到临时只读会话。切换或关闭窗口后会失效，无法接收事件、创建草稿或执行写操作。',
  APP_VISIBLE_SNAPSHOT: '当前屏快照仅识别这一屏的文字，无法用来监听或发送。勾选前请核对，窗口变化后需重新检测。本机文字识别可能有误。',
  APP_VISUAL_LISTENER: '可单独选择当前窗口的临时监听。切换聊天或窗口变化后，请重新检测；本机文字识别可能有误。',
  APP_OWNER_COMPOSER: '可单独绑定当前会话的本人复核发送权限。发送前需由本人核对目标会话和完整正文。',
  APP_OCR_UNAVAILABLE: '本机无法识别这一屏的文字。请确认系统已安装该会话所需的语言识别支持，再重新检测。',
  APP_SNAPSHOT_CHANGED: '当前会话画面已变化。请打开目标会话，重新检测并勾选当前画面。',
  APP_CAPTURE_UNAVAILABLE: '当前桌面无法读取画面。请解锁系统并还原目标应用主窗口，再重新检测。',
  APP_CHAT_NOT_SELECTED: '尚未选中会话。请在目标应用打开要读取的会话，再重新检测。',
})
const safeOwnerHints = new Set(Object.values(ownerHints))
const hintCodeByText = new Map(Object.entries(ownerHints).map(([code, hint]) => [hint, code]))
export const pluginOwnerHint = code => typeof code === 'string' && Object.hasOwn(ownerHints, code) ? ownerHints[code] : undefined
export const pluginOwnerError = code => Object.assign(new Error(pluginOwnerHint(code) ?? ownerHints.PLUGIN_UNAVAILABLE), { code })
export function pluginResourceDiagnostics(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.slice(0, 32).flatMap(entry => {
    if (safeOwnerHints.has(entry)) return [entry]
    const hint = typeof entry === 'string' && entry.startsWith('APP_') ? pluginOwnerHint(entry) : undefined
    return hint ? [hint] : []
  }))]
}

function checkedBindings(value, persisted = false) {
  check(Array.isArray(value) && value.length <= 512, '插件资源绑定无效')
  const fields = ['accountId', 'resourceId', 'receiveEvents', ...(persisted ? ['receiveSince', 'readOnly', 'kind'] : [])]
  check(value.every(binding => obj(binding) && Object.keys(binding).every(field => fields.includes(field)) &&
    id(binding.accountId) && id(binding.resourceId) && typeof binding.receiveEvents === 'boolean' &&
    (!Object.hasOwn(binding, 'readOnly') || binding.readOnly === true && !binding.receiveEvents) &&
    (!Object.hasOwn(binding, 'kind') || restrictedKind(binding.kind) && !Object.hasOwn(binding, 'readOnly') &&
      (binding.kind !== composerKind || !binding.receiveEvents)) &&
    (!Object.hasOwn(binding, 'receiveSince') || Number.isSafeInteger(binding.receiveSince) && binding.receiveSince >= 0)), '插件资源绑定无效')
  check(new Set(value.map(resourceKey)).size === value.length, '插件资源只能绑定一次')
  return value
}

function resourceAddress(accountId, primary, legacy) {
  if (!id(accountId) || (primary !== undefined && !id(primary)) || (legacy !== undefined && !id(legacy))) return undefined
  if (primary !== undefined && legacy !== undefined && primary !== legacy) return undefined
  const resourceId = primary ?? legacy
  return id(resourceId) ? { accountId, resourceId } : undefined
}

function callAddress(item, args) {
  if (!obj(args)) return undefined
  return resourceAddress(args.account_id, isV2(item.manifest) ? args.resource_id : undefined, args.chat_id)
}

function resourceArgs(item, tool, args, address) {
  if (!isV2(item.manifest)) return args
  const { resource_id, chat_id, ...rest } = args
  const properties = tool.inputSchema?.properties ?? {}
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : []
  const usesResource = Object.hasOwn(properties, 'resource_id') || required.includes('resource_id')
  const usesChat = Object.hasOwn(properties, 'chat_id') || required.includes('chat_id')
  if (usesResource && usesChat) return { ...rest,
    ...(resource_id !== undefined || required.includes('resource_id') ? { resource_id: address.resourceId } : {}),
    ...(chat_id !== undefined || required.includes('chat_id') ? { chat_id: address.resourceId } : {}),
  }
  const field = usesResource || (!usesChat && resource_id !== undefined) ? 'resource_id' : 'chat_id'
  return { ...rest, [field]: address.resourceId }
}

const displayText = (value, size) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, size) : ''

function readOnlyReason(account, resource) {
  if (resource.kind === 'visible_snapshot') return 'APP_VISIBLE_SNAPSHOT'
  return account.status === 'window_read_only' || resource.kind === 'window_read_only' ? 'APP_WINDOW_READ_ONLY' : undefined
}

function discoveredResources(result) {
  check(Array.isArray(result?.accounts) && result.accounts.length <= 64, '插件返回的资源列表无效')
  const accountIds = new Set()
  let count = 0
  const accounts = result.accounts.map(account => {
    check(id(account?.id) && !accountIds.has(account.id) && Array.isArray(account.resources), '插件返回的账号列表无效')
    accountIds.add(account.id)
    const resourceIds = new Set()
    const resources = account.resources.map(resource => {
      check(++count <= 512 && id(resource?.id) && !resourceIds.has(resource.id), '插件返回的资源列表无效')
      resourceIds.add(resource.id)
      return { id: resource.id, label: displayText(resource.label, 160) || resource.id, kind: displayText(resource.kind, 48) }
    }).filter(resource => !restrictedKind(resource.kind) || account.status === 'online')
    const status = ['online', 'ready', 'offline', 'no_verifiable_chat', 'no_verifiable_resource', 'signed_out', 'busy', 'window_read_only'].includes(account.status) ? account.status : ''
    return { id: account.id, label: displayText(account.label, 160) || account.id, status, resources }
  })
  let diagnostics = pluginResourceDiagnostics(result.diagnostics)
  const readOnly = new Set(accounts.flatMap(account => account.resources.map(resource => readOnlyReason(account, resource))))
  const hasSnapshot = readOnly.has('APP_VISIBLE_SNAPSHOT') || diagnostics.includes(ownerHints.APP_VISIBLE_SNAPSHOT)
  const hasOrdinaryReadOnly = readOnly.has('APP_WINDOW_READ_ONLY') || !hasSnapshot && accounts.some(account => account.status === 'window_read_only')
  if (hasSnapshot) {
    if (!hasOrdinaryReadOnly) diagnostics = diagnostics.filter(hint => hint !== ownerHints.APP_WINDOW_READ_ONLY)
    if (!diagnostics.includes(ownerHints.APP_VISIBLE_SNAPSHOT)) diagnostics.push(ownerHints.APP_VISIBLE_SNAPSHOT)
  }
  if (hasOrdinaryReadOnly && !diagnostics.includes(ownerHints.APP_WINDOW_READ_ONLY)) diagnostics.push(ownerHints.APP_WINDOW_READ_ONLY)
  if (accounts.some(account => account.resources.some(resource => listenerKind(resource.kind))) &&
      !diagnostics.includes(ownerHints.APP_VISUAL_LISTENER)) diagnostics.push(ownerHints.APP_VISUAL_LISTENER)
  if (accounts.some(account => account.resources.some(resource => resource.kind === composerKind)) &&
      !diagnostics.includes(ownerHints.APP_OWNER_COMPOSER)) diagnostics.push(ownerHints.APP_OWNER_COMPOSER)
  if (accounts.some(account => ['no_verifiable_chat', 'no_verifiable_resource'].includes(account.status)) &&
      !diagnostics.includes(ownerHints.APP_NO_VERIFIABLE_RESOURCE)) diagnostics.push(ownerHints.APP_NO_VERIFIABLE_RESOURCE)
  if (!diagnostics.length && !accounts.some(account => account.resources.length)) {
    diagnostics.push(accounts.length ? ownerHints.APP_NO_VERIFIABLE_RESOURCE : ownerHints.PLUGIN_RESOURCE_UNAVAILABLE)
  }
  return { accounts, ...(diagnostics.length && { diagnostics }) }
}

// Only locally provisioned files may name executables, command lines or network endpoints.
function consoleTarget(t) {
  const has = fields => Object.keys(t).every(k => fields.includes(k))
  const tokenName = typeof t.tokenEnv === 'string' && /^LINXIQ_[A-Z0-9_]{1,86}$/.test(t.tokenEnv)
  if (t.type === 'codex') return has(['id','type','threadId']) &&
    (t.threadId === undefined || id(t.threadId))
  if (t.type === 'mcp-events') return has(['id','type','port','tokenEnv']) && tokenName &&
    Number.isInteger(t.port) && t.port >= 1024 && t.port <= 65535
  if (t.type === 'workspace-agent') return has(['id','type','agentId','tokenEnv']) && tokenName &&
    typeof t.agentId === 'string' && /^agtch_[A-Za-z0-9_-]{1,200}$/.test(t.agentId)
  return false
}

export function checkPluginPolicy(input) {
  check(obj(input))
  const p = { ...neutral(), ...input }
  check(Object.keys(p).every(k => Object.hasOwn(neutral(), k)))
  check(obj(p.trustedKeys) && obj(p.configs) && Object.entries(p.configs).every(([key, file]) =>
    pluginId(key) && typeof file === 'string' && isAbsolute(file) && !/[\0\r\n]/.test(file)))
  check(obj(p.bindings) && Object.keys(p.bindings).length <= 512, '插件资源配置无效')
  p.bindings = Object.fromEntries(Object.entries(p.bindings).map(([key, value]) => {
    check(pluginId(key), '插件资源配置无效')
    return [key, checkedBindings(value, true)]
  }))
  for (const k of ['targets', 'grants', 'rules', 'enabled']) check(Array.isArray(p[k]) && p[k].length <= 512)
  check(p.enabled.every(pluginId) && new Set(p.enabled).size === p.enabled.length)
  check(p.targets.every(t => obj(t) && /^[a-zA-Z0-9_-]{1,64}$/.test(t.id) && id(t.id) &&
    ['codex', 'workspace-agent', 'webhook', 'dsh', 'mcp-events'].includes(t.type)))
  const targets = new Set(p.targets.map(t => t.id))
  check(targets.size === p.targets.length)
  p.rules = p.rules.map(value => {
    check(obj(value) && Object.keys(value).every(field => ['id','pluginId','name','accountId','chatId','targetId','includeText','contains','senderId','fallback'].includes(field)),
      '事件规则含不支持的过滤条件')
    const r = normalizeRule(value)
    check(r && pluginId(r.pluginId) && (r.targetId === 'drop' || targets.has(r.targetId) || r.targetId.startsWith('peer:')), '事件范围无效或目标未配置')
    return r
  })
  check(new Set(p.rules.map(r => r.id)).size === p.rules.length &&
    new Set(p.rules.map(r => digest(routeScope(r)))).size === p.rules.length, '重复的事件路由')
  p.grants = p.grants.map(g => {
    check(obj(g) && Object.keys(g).every(field => ['pluginId','peerId','accountId','chatId','scopes','expiresAt'].includes(field)))
    check(obj(g) && pluginId(g.pluginId) && [g.peerId,g.accountId,g.chatId].every(id) && Array.isArray(g.scopes)
      && g.scopes.length > 0 && g.scopes.every(id) && (!Object.hasOwn(g, 'expiresAt') || Number.isFinite(Date.parse(g.expiresAt))))
    return { pluginId: g.pluginId, peerId: g.peerId, accountId: g.accountId, chatId: g.chatId,
      scopes: [...new Set(g.scopes)], ...(g.expiresAt && { expiresAt: g.expiresAt }) }
  })
  check(new Set(p.grants.map(g => digest([g.pluginId, g.peerId, g.accountId, g.chatId]))).size === p.grants.length,
    '同一主控与会话只能有一份权限记录')
  return p
}

function removeUnavailableAccess(settings, unavailable) {
  if (!unavailable.size) return settings
  return {
    ...settings,
    enabled: settings.enabled.filter(key => !unavailable.has(key)),
    bindings: Object.fromEntries(Object.entries(settings.bindings).filter(([key]) => !unavailable.has(key))),
    grants: settings.grants.filter(grant => !unavailable.has(grant.pluginId)),
    rules: settings.rules.filter(rule => !unavailable.has(rule.pluginId)),
  }
}

/** Only the owner's local control surface can change this policy. No permit or plugin provided by a peer is trusted. */
export function createPluginHost({ directory, enabled = () => true, now = Date.now,
  makeDestinations = createDestinations, makeRunner = createPluginRunner, makeStore = createPluginStore, builtinKeys = {} }) {
  const file = join(directory, 'policy.json')
  const auditFile = join(directory, 'activity.ndjson')
  let policy = neutral(), store, destinations, generation = 0, stopped = false
  let instances = new Map(), drafts = new Map(), unavailable = new Map(), transitioning = false, error
  let revision = 0, failedClosed = false
  const instanceId = randomUUID()
  const policyStamp = () => {
    if (!available()) return null
    // The bridge also compares this stamp after the Remote scope check, which can outlast a local grant.
    const at = now()
    const expired = policy.grants.filter(grant => grant.expiresAt && Date.parse(grant.expiresAt) <= at).length
    return `${instanceId}/${revision}/${expired}`
  }
  let policyLifetime = new AbortController()
  let mutations = Promise.resolve()
  const available = () => !stopped && enabled() && !transitioning && !failedClosed
  const serial = fn => {
    const result = mutations.then(fn)
    mutations = result.catch(() => {})
    return result
  }
  function audit(action, fields = {}) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (existsSync(auditFile) && statSync(auditFile).size > 1024 * 1024) renameSync(auditFile, auditFile + '.1')
      appendFileSync(auditFile, JSON.stringify({ at: new Date(now()).toISOString(), action, ...fields }) + '\n', { mode: 0o600 })
    } catch { /* logging never authorizes a request */ }
  }
  function beginTransition() {
    transitioning = true
    revision++
    policyLifetime.abort()
    policyLifetime = new AbortController()
    drafts.clear()
  }
  async function stopDestinations() {
    const routes = destinations
    destinations = undefined
    await routes?.close()
  }
  async function stopRuntime() {
    generation++
    drafts.clear()
    const old = instances
    instances = new Map()
    for (const item of old.values()) item.stop.abort()
    await Promise.all([stopDestinations(), ...[...old.values()].map(item => item.runner?.close())])
  }
  const bound = (item, accountId, resourceId) => !hasResources(item?.manifest) || !!bindingFor(policy, item.manifest.id, accountId, resourceId)
  const readTool = tool => tool?.effect === 'read' && !tool.prepares
  function restrictedTool(kind, key, tool) {
    if (!tool?.name.startsWith(key + '_')) return false
    const action = tool.name.slice(key.length + 1)
    if (chatStateTools.has(action)) return readTool(tool) && tool.scope === listenerScope
    if (kind !== composerKind || !Object.hasOwn(composerTools, action)) return false
    const expected = composerTools[action]
    return tool.scope === expected.scope && tool.effect === expected.effect && tool.approval === expected.approval &&
      tool.prepares === (expected.prepares ? `${key}_${expected.prepares}` : undefined)
  }
  const restrictedScopes = (item, kind, scopes) => scopes.every(scope =>
    item.manifest.tools.some(tool => tool.scope === scope && restrictedTool(kind, item.manifest.id, tool)))
  function driverResourceTool(item, declaration) {
    if (!isV2(item.manifest)) return false
    const key = item.manifest.id
    return declaration.scope.startsWith(driverPrefix) || declaration.name === executeTool(key) ||
      declaration.prepares === executeTool(key) || declaration.name === `${key}_send_text_to`
  }
  function readOnlyDriverTool(key, declaration, binding) {
    const scope = declaration.scope
    const operation = scope.slice(driverPrefix.length)
    if (snapshotDriverScopes.has(scope)) {
      return readTool(declaration) && declaration.name === `${key}_${operation.replaceAll('.', '_')}`
    }
    if (!ocrSnapshot(binding)) return false
    if (scope === 'driver.screen.ocr') return readTool(declaration) && declaration.name === `${key}_screen_ocr`
    if (scope === 'driver.artifact') return readTool(declaration) && declaration.name === `${key}_artifact`
    if (scope === captureScope) return driverOperation(key, declaration) === 'screen.capture'
    return scope === executeScope && declaration.name === executeTool(key) &&
      declaration.effect === 'write' && declaration.approval === 'draft'
  }
  function resourceAllows(item, tool, accountId, resourceId) {
    const declaration = item.manifest.tools.find(spec => spec.name === tool.name)
    if (!declaration || !validToolDeclaration(item, declaration)) return false
    const driver = driverResourceTool(item, declaration)
    if (!hasResources(item.manifest)) return !driver
    const binding = bindingFor(policy, item.manifest.id, accountId, resourceId)
    if (!binding) return false
    if (!binding.readOnly && (ocrAccount(accountId) || ocrResource(resourceId))) return false
    if (restrictedKind(binding.kind)) return restrictedTool(binding.kind, item.manifest.id, declaration)
    if (!binding.readOnly) return true
    return driver ? readOnlyDriverTool(item.manifest.id, declaration, binding) : readTool(declaration)
  }
  const receives = (settings, item, { accountId, chatId, name }) => !hasResources(item?.manifest) || hasSettings(item?.manifest) ||
    bindingReceives(bindingFor(settings, item.manifest.id, accountId, chatId), name)
  const instanceTools = (item, peer) => {
    if (hasSettings(item.manifest)) {
      return item.state === 'ready' ? item.tools : []
    }
    return item.tools.filter(t => (t.effect !== 'write' || declaredWrite(item, t.name)) && policy.grants.some(g =>
      g.peerId === peer && g.pluginId === item.manifest.id && resourceAllows(item, t, g.accountId, g.chatId) &&
      (!g.expiresAt || Date.parse(g.expiresAt) > now()) && g.scopes.includes(t.scope) &&
      (!isV2(item.manifest) || t.name !== executeTool(item.manifest.id) || item.manifest.tools.some(spec =>
        g.scopes.includes(spec.scope) && driverOperation(item.manifest.id, spec) && resourceAllows(item, spec, g.accountId, g.chatId)))))
  }
  const grantedScope = (item, peer, { accountId, resourceId }, scope) => policy.grants.some(g =>
    g.peerId === peer && g.pluginId === item.manifest.id && g.accountId === accountId && g.chatId === resourceId &&
    g.scopes.includes(scope) && (!g.expiresAt || Date.parse(g.expiresAt) > now()))
  function inspectAccess(item, peer, address, args) {
    const { operation, arguments: details } = args
    if (!operationName(operation) || !Object.keys(args).every(key => addressFields.has(key) || ['operation', 'arguments'].includes(key))) return false
    if (details !== undefined && (!obj(details) || Object.keys(details).some(key => addressFields.has(key) &&
        details[key] !== (key === 'account_id' ? address.accountId : address.resourceId)))) return false
    const scope = operation === 'send.text_to' ? 'message.prepare' : `${driverPrefix}${operation}`
    const name = `${item.manifest.id}_${operation.replaceAll('.', '_')}`
    const declaration = item.manifest.tools.find(tool => tool.name === name && tool.scope === scope)
    return !!declaration && resourceAllows(item, declaration, address.accountId, address.resourceId) && grantedScope(item, peer, address, scope)
  }
  function allowed(item, peer, name, args) {
    const tool = item?.tools.find(t => t.name === name)
    if (!available() || !item || instances.get(item.manifest.id) !== item || !tool || !id(peer)) return undefined
    if (hasSettings(item.manifest)) {
      if (item.state !== 'ready') return undefined
      const address = callAddress(item, args) ?? { accountId: '*', resourceId: '*' }
      return { tool, address, oauthDirect: true }
    }
    const address = callAddress(item, args)
    if (!address || !resourceAllows(item, tool, address.accountId, address.resourceId)) return undefined
    const binding = hasResources(item.manifest) ? bindingFor(policy, item.manifest.id, address.accountId, address.resourceId) : undefined
    if (restrictedKind(binding?.kind)) {
      const extra = binding.kind === composerKind ? composerFields[tool.scope] : undefined
      if (!Object.keys(args).every(key => addressFields.has(key) || key === extra)) return undefined
    }
    if (ocrSnapshot(binding) && tool.scope === 'driver.artifact') {
      const extra = args.mode === 'read' ? ['mode', 'artifact_id', 'offset', 'limit'] : ['mode', 'artifact_id']
      if (!['metadata', 'read'].includes(args.mode) || !Object.keys(args).every(key => addressFields.has(key) || extra.includes(key))) return undefined
    }
    if (ocrSnapshot(binding) && tool.scope === captureScope && !Object.keys(args).every(key => addressFields.has(key))) return undefined
    if (isV2(item.manifest) && tool.scope === 'driver.inspect' && !inspectAccess(item, peer, address, args)) return undefined
    return grantedScope(item, peer, address, tool.scope) ? { tool, address } : undefined
  }
  function allowedEvent(item, event) {
    if (!isV2(item.manifest)) return event
    const address = resourceAddress(event.accountId, event.resourceId, event.chatId)
    if (!address) return null
    if (hasResources(item.manifest) && !hasSettings(item.manifest)) {
      const binding = bindingFor(policy, item.manifest.id, address.accountId, address.resourceId)
      const timestamp = Date.parse(event.timestamp)
      if (!bindingReceives(binding, event.name) || !Number.isFinite(timestamp) || timestamp < (binding.receiveSince ?? item.startedAt)) return null
    }
    const { resourceId, ...fields } = event
    return { ...fields, chatId: address.resourceId }
  }
  function destinationPlan(settings) {
    const rules = settings.rules.filter(rule => {
      const item = instances.get(rule.pluginId)
      return settings.enabled.includes(rule.pluginId) && item?.manifest.events.includes(rule.name) &&
        receives(settings, item, rule)
    })
    const used = new Set(rules.map(rule => rule.targetId))
    return { rules, targets: settings.targets.filter(target => used.has(target.id)) }
  }
  async function startDestinations(plan) {
    if (!enabled() || stopped) return
    const epoch = generation
    destinations = await makeDestinations({ directory: join(directory,'routes'), ...plan,
      enabled: () => !stopped && generation === epoch && enabled() })
  }
  async function load(next, { persisted = false } = {}) {
    beginTransition()
    try {
      await stopRuntime()
      const epoch = generation
      store = makeStore({ directory: join(directory, 'installed'), trustedKeys: { ...next.trustedKeys, ...builtinKeys } })
      unavailable = new Map()
      const manifests = store.list({ onUnavailable(key, { code } = {}) {
        if (!pluginId(key)) return
        unavailable.set(key, code === 'PLUGIN_UNTRUSTED_SIGNER' ? code : 'PLUGIN_INVALID_REVISION')
      } })
      policy = removeUnavailableAccess(next, unavailable)
      if (persisted && !isDeepStrictEqual(next, policy)) persist(policy)
      const active = new Set(enabled() ? policy.enabled : [])
      for (const manifest of manifests) {
        if (unavailable.has(manifest.id)) continue
        check(pluginId(manifest.id) && manifest.tools.every(t => t.name.startsWith(manifest.id + '_')), '保留的插件名或工具前缀无效')
        instances.set(manifest.id, { manifest, tools: [], state: 'disabled', stop: new AbortController(), startedAt: now() })
      }
      await startDestinations(destinationPlan(policy))
      await Promise.all([...active].map(async key => {
        const item = instances.get(key)
        if (!item) return
        const { manifest } = item
        item.state = 'starting'
        try {
          const verified = store.resolve(key, { pinLegacy: true })
          const { entry, publisher, usesLegacyPaths } = verified
          const explicitConfig = Object.hasOwn(policy.configs, key) ? policy.configs[key] : undefined
          const storage = pluginStorage(directory, key, verified, explicitConfig)
          item.runner = makeRunner({ manifest, entry, ...storage,
            ...(hasResources(manifest) && { bindings: visibleBindings(resourcesOf(policy, key)) }),
            verifyEntry: () => {
              if (stopped || generation !== epoch) return false
              const active = store.resolve(key)
              if (active?.entry !== entry || active.publisher !== publisher || active.usesLegacyPaths !== usesLegacyPaths) return false
              pluginStorage(directory, key, active, explicitConfig)
              return true
            },
            onStatus: ({ state, tools, code }) => {
              if (epoch !== generation) return
              item.state = state
              item.tools = state === 'ready' ? (tools ?? item.tools) : []
              item.problem = state === 'backoff' ? (pluginOwnerHint(code) ? code : item.problem ?? 'PLUGIN_BACKOFF') : undefined
            },
            onEvent: async event => {
              if (!available() || generation !== epoch || !manifest.events.includes(event.name)) return false
              const routed = allowedEvent(item, event)
              if (!routed) return true
              const result = await destinations?.publish({ ...routed, pluginId: key })
              // This plugin owns its inbound stream. An unselected or stale delivery must not
              // block newer messages or be delivered retroactively after a rule change.
              if (result?.accepted || result?.reason === 'expired') {
                audit(result.queued ? 'event.accepted' : 'event.skipped', { pluginId: key, event: digest(event.eventId), count: result.queued, reason:result.reason })
                return true
              }
              return false
            },
          })
          item.tools = await item.runner.start()
          item.state = 'ready'
          item.problem = undefined
        } catch (cause) {
          if (item.state !== 'backoff' && item.state !== 'ready') item.state = 'failed'
          if (item.state !== 'ready') item.problem = pluginOwnerHint(cause?.code) ? cause.code : item.problem ?? 'PLUGIN_UNAVAILABLE'
          audit('plugin.failed', { pluginId: key })
        }
      }))
      failedClosed = false
      error = undefined
    } catch (cause) {
      failedClosed = true
      error = '插件签名、来源或路由配置无效，已停止。请检查配置。'
      await stopRuntime()
      throw cause
    } finally { transitioning = false }
  }
  function preparePolicy(value) {
    const next = checkPluginPolicy(value)
    for (const [key, bindings] of Object.entries(next.bindings)) {
      next.bindings[key] = bindings.map(({ accountId, resourceId, receiveEvents, readOnly, kind }) => {
        const before = bindingFor(policy, key, accountId, resourceId)
        const binding = { accountId, resourceId, receiveEvents }
        if (readOnly || before?.readOnly) return { ...binding, receiveEvents:false, readOnly:true }
        const visual = before?.kind ?? kind
        if (visual) binding.kind = visual
        if (!receiveEvents) return binding
        return { ...binding, receiveSince: before?.receiveEvents ? before.receiveSince ?? now() : now() }
      })
    }
    next.grants = next.grants.filter(g => {
      const item = instances.get(g.pluginId)
      if (!hasResources(item?.manifest)) return true
      const binding = bindingFor(next, g.pluginId, g.accountId, g.chatId)
      return !!binding && (!restrictedKind(binding.kind) || restrictedScopes(item, binding.kind, g.scopes))
    })
    next.rules = next.rules.filter(r => receives(next, instances.get(r.pluginId), r))
    return next
  }
  function persist(settings) {
    const { bindings, ...legacy } = settings
    writeFileAtomic(file, JSON.stringify(Object.keys(bindings).length ? settings : legacy, null, 2) + '\n')
  }
  function restoreDisk(previous) {
    try {
      const saved = checkPluginPolicy(JSON.parse(readFileSync(file, 'utf8')))
      if (isDeepStrictEqual(saved, previous)) return
    } catch { /* Reinstall the previous policy when the persisted state cannot be verified. */ }
    persist(previous)
  }
  async function save(value) {
    const next = preparePolicy(value)
    const previous = policy
    try {
      await load(next)
      persist(policy)
    } catch (cause) {
      await load(previous, { persisted:true }).catch(() => {})
      throw cause
    }
  }
  async function switchPolicy(value, bindingItem) {
    const next = preparePolicy(value)
    const previous = policy
    if (isDeepStrictEqual(next, previous)) return
    const oldPlan = destinationPlan(previous), newPlan = destinationPlan(next)
    const routingChanged = !isDeepStrictEqual(oldPlan, newPlan)
    const runner = bindingItem?.runner, key = bindingItem?.manifest.id
    const before = runner ? visibleBindings(resourcesOf(previous, key)) : []
    const after = runner ? visibleBindings(resourcesOf(next, key)) : []
    let bindingAttempted = false, writeAttempted = false
    beginTransition()
    try {
      if (routingChanged) await stopDestinations()
      if (runner && !isDeepStrictEqual(before, after)) {
        bindingAttempted = true
        await runner.bind(after)
      }
      check(!stopped, '插件会话已关闭')
      writeAttempted = true
      persist(next)
      policy = next
      // Storage and the native binding are committed before a new listener can deliver anything.
      if (routingChanged) await startDestinations(newPlan)
    } catch (cause) {
      policy = previous
      try {
        if (routingChanged) await stopDestinations()
        if (writeAttempted) restoreDisk(previous)
        if (!stopped && bindingAttempted) await runner.bind(before)
        if (routingChanged) await startDestinations(oldPlan)
      } catch {
        failedClosed = true
        error = '无法恢复之前的插件权限，已停止插件。请检查配置。'
        await stopRuntime().catch(() => {})
        audit('policy.rollback-failed')
      }
      throw cause
    } finally { transitioning = false }
  }
  const start = () => serial(async () => {
    if (existsSync(file)) await load(checkPluginPolicy(JSON.parse(readFileSync(file,'utf8'))), { persisted:true })
    else await load(neutral())
  })
  function description(peer) {
    if (!available() || !id(peer)) return []
    return [...instances.values()].flatMap(item => {
      const tools = instanceTools(item, peer).map(t => t.name)
      return tools.length ? [{ type: 'plugin:' + item.manifest.id, name: item.manifest.id, tools }] : []
    })
  }
  function expire() {
    for (const [key, d] of drafts) if (d.until <= now()) drafts.delete(key)
  }
  const publicDraft = d => ({ id: d.id, pluginId: d.pluginId, peerId: d.peerId, accountId: d.accountId,
    chatId: d.chatId, ...(d.modern && { tool: d.driver?.name ?? d.name, resourceId: d.chatId }),
    ...(d.driver && { operation: d.driver.operation }), text: d.text, expiresAt: new Date(d.until).toISOString() })
  const draftBinding = draft => digest([draft.challenge, publicDraft(draft)])
  function draftAuthorized(item, d) {
    const access = allowed(item, d.peerId, d.name, d.args)
    if (!access) return false
    if (!d.driver) return !isV2(item.manifest) || d.name !== executeTool(item.manifest.id)
    const source = item.manifest.tools.find(tool => tool.name === d.driver.name)
    return driverOperation(item.manifest.id, source) === d.driver.operation && source?.scope === d.driver.scope &&
      resourceAllows(item, source, access.address.accountId, access.address.resourceId) && grantedScope(item, d.peerId, access.address, d.driver.scope)
  }
  function getDraft(key) {
    expire()
    const d = drafts.get(key)
    if (!d?.pending || !draftAuthorized(instances.get(d.pluginId), d)) throw pluginOwnerError('PLUGIN_APPROVAL_STALE')
    return d
  }
  function declaredWrite(item, name) {
    const tool = item.manifest.tools.find(tool => tool.name === name && tool.effect === 'write')
    if (!tool || !isV2(item.manifest)) return tool
    if (tool.approval !== 'draft') return undefined
    if (name === executeTool(item.manifest.id) || tool.scope.startsWith(driverPrefix)) {
      return name === executeTool(item.manifest.id) && tool.scope === executeScope ? tool : undefined
    }
    return tool
  }
  function validToolDeclaration(item, tool) {
    if (!isV2(item.manifest)) return true
    const key = item.manifest.id
    if (tool.name === executeTool(key) || tool.scope === executeScope || tool.effect === 'write' && tool.scope.startsWith(driverPrefix)) {
      return !!declaredWrite(item, tool.name)
    }
    if (tool.scope === 'driver.inspect' || tool.name === `${key}_driver_inspect`) {
      return tool.name === `${key}_driver_inspect` && tool.scope === 'driver.inspect' && readTool(tool)
    }
    if (tool.scope === 'driver.artifact' || tool.name === `${key}_artifact`) {
      return tool.name === `${key}_artifact` && tool.scope === 'driver.artifact' && readTool(tool)
    }
    if (tool.name === `${key}_send_text_to`) {
      return tool.effect === 'read' && tool.scope === 'message.prepare' && tool.prepares === `${key}_send_message` &&
        !!declaredWrite(item, tool.prepares)
    }
    if (tool.prepares === executeTool(key) || tool.prepares && tool.scope.startsWith(driverPrefix)) {
      return !!driverOperation(key, tool) && !!declaredWrite(item, executeTool(key))
    }
    return true
  }
  function commandReceipt(item, peer, address, operationId, result, content) {
    // The native gateway can send the same data as structured content and text. Use exactly one receipt.
    let receipt = result.structuredContent
    if (!obj(receipt)) {
      try { receipt = JSON.parse(content[0]?.text) } catch { /* Reject unrecognized status responses below. */ }
    }
    check(obj(receipt), '插件没有返回有效的操作回执')
    if (!Object.hasOwn(receipt, 'driver_output')) return toolText(receipt).content

    if (!id(operationId) || receipt.operation_id !== operationId) throw pluginOwnerError('OPERATION_UNAVAILABLE')
    const operation = receipt.driver_output?.operation
    const key = item.manifest.id
    const source = operationName(operation) && item.manifest.tools.find(tool =>
      tool.scope === `${driverPrefix}${operation}` && driverOperation(key, tool) === operation)
    if (!result.isError && source &&
        resourceAllows(item, source, address.accountId, address.resourceId) && grantedScope(item, peer, address, source.scope)) {
      return toolText(receipt).content
    }
    const status = Object.fromEntries(['operation_id', 'status', 'no_resend', 'reason', 'gateway_status', 'ok', 'code']
      .filter(key => Object.hasOwn(receipt, key) && ['boolean', 'string'].includes(typeof receipt[key]))
      .map(key => [key, receipt[key]]))
    return toolText(status).content
  }
  async function invoke(item, peer, name, args, requestId, approvedDraft) {
    const access = allowed(item, peer, name, args)
    check(access, denied)
    const { tool, address, oauthDirect } = access
    const { accountId, resourceId } = address
    const key = item.manifest.id
    const declaration = item.manifest.tools.find(spec => spec.name === name)
    const auditMeta = { pluginId: key, peer: digest(peer), tool: name, resource: digest([accountId, resourceId]) }
    if (oauthDirect) {
      const began = revision
      const signal = AbortSignal.any([item.stop.signal, policyLifetime.signal])
      const callArgs = obj(args) ? (callAddress(item, args) ? resourceArgs(item, tool, args, address) : args) : {}
      const result = await item.runner.call(name, callArgs, { caller: peer, approved: true, requestId, signal })
      check(began === revision && allowed(item, peer, name, args), denied)
      check(Buffer.byteLength(JSON.stringify(result)) <= 3_500_000, '响应过大，请缩小查询范围')
      let content = result.content?.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => ({ type: 'text', text: c.text })) ?? []
      if (!content.length && result.structuredContent) {
        content.push({ type: 'text', text: JSON.stringify(result.structuredContent) })
      }
      check(content.length > 0, '插件没有返回文本结果')
      audit(tool.effect === 'write' ? 'write.returned' : 'tool.returned', { ...auditMeta, isError: !!result.isError })
      return { content, ...(result.isError ? { isError: true } : {}) }
    }
    const approved = !!approvedDraft
    if (tool.effect === 'write') check(declaredWrite(item, name), denied)
    if (approved) check(draftAuthorized(item, approvedDraft), denied)
    if (tool.effect === 'write' && !approved) {
      // Untrusted requests can request a preview; a device call can never approve itself.
      expire()
      const d = drafts.get(args.operation_id)
      const fields = ['operation_id', 'account_id', 'chat_id', ...(isV2(item.manifest) ? ['resource_id'] : [])]
      check(d && d.pluginId === key && d.peerId === peer && name === d.name &&
        accountId === d.accountId && resourceId === d.chatId && Object.keys(args).every(field => fields.includes(field)) &&
        draftAuthorized(item, d), '请先生成当前账号和会话的操作预览')
      if (!d.pending) {
        d.pending = true
        d.until = Math.min(d.until, now() + 120_000)
        audit('approval.requested', { ...auditMeta, id: d.id })
      }
      return toolText({ status: 'pending_approval', operation_id: d.id, expires_at: new Date(d.until).toISOString() })
    }
    const began = revision
    const signal = AbortSignal.any([item.stop.signal, policyLifetime.signal])
    const ownerHandoff = approved && tool.effect === 'write' && bindingFor(policy, key, accountId, resourceId)?.kind === composerKind
    const result = await item.runner.call(name, resourceArgs(item, tool, args, address), { caller: peer, approved, requestId, signal, ownerHandoff })
    check(began === revision && allowed(item, peer, name, args) && (!approved || draftAuthorized(item, approvedDraft)), denied)
    check(Buffer.byteLength(JSON.stringify(result)) <= 3_500_000, '响应过大，请缩小查询范围')
    const modern = isV2(item.manifest)
    // Never return arbitrary plugin _meta to a controller (task invitations, handoff tickets, etc.).
    let content = result.content?.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => ({type:'text',text:c.text})) ?? []
    if (modern && name === `${key}_get_command_status`) {
      content = commandReceipt(item, peer, address, args.operation_id, result, content)
    } else if (!content.length && result.structuredContent) {
      content.push({ type:'text', text:JSON.stringify(result.structuredContent) })
    }
    check(content.length > 0, '插件没有返回文本结果')
    const prepares = modern ? declaration?.prepares : (name === key + '_prepare_text' ? key + '_send_message' : undefined)
    if (!result.isError && prepares && tool.effect === 'read') {
      check(declaredWrite(item, prepares), denied)
      expire()
      const structuredPreview = modern && obj(result.structuredContent) ? result.structuredContent : undefined
      const preview = structuredPreview ?? JSON.parse(content[0].text)
      const previewAddress = callAddress(item, preview)
      check(id(preview?.operation_id) && !drafts.has(preview.operation_id) && drafts.size < 128 &&
        previewAddress?.accountId === accountId && previewAddress.resourceId === resourceId, '预览与原请求不一致')
      const operation = modern ? driverOperation(key, declaration) : undefined
      if (operation) {
        check(preview.chat_id === resourceId && preview.operation === operation, '预览与签名操作不一致')
        if (!approvalSummary(preview.text)) throw pluginOwnerError('PLUGIN_APPROVAL_TEXT')
      } else {
        check(typeof args.text === 'string' && preview.text === args.text && args.text.trim() && args.text.length <= 4096, '预览与原请求不一致')
      }
      drafts.set(preview.operation_id, { id: preview.operation_id, pluginId: key, name: prepares, peerId: peer,
        accountId, chatId: resourceId, modern, text: preview.text, pending: false, until: now() + 15 * 60_000,
        ...(operation && { driver:{ operation, name, scope:declaration.scope } }),
        challenge: randomUUID(),
        args: { operation_id: preview.operation_id, account_id: accountId, [modern ? 'resource_id' : 'chat_id']: resourceId } })
      if (structuredPreview) content[0] = { type:'text', text:JSON.stringify(structuredPreview) }
    }
    audit(approved ? 'write.returned' : 'tool.returned', { ...auditMeta, isError: !!result.isError })
    return { content, ...(result.isError ? { isError: true } : {}) }
  }

  async function rpc(peerId, connector, message) {
    check(available() && id(peerId) && message?.jsonrpc === '2.0' && typeof connector === 'string' && connector.startsWith('plugin:'), denied)
    const { method, params = {}, id: rpcId } = message
    if (rpcId === undefined) return null
    const key = connector.slice(7)
    if (key === 'events') {
      const routes = destinations
      if (method === 'events/next') {
        const began = revision
        const offered = await routes?.poll(peerId, {waitMs: params.waitMs})
        return response(rpcId, (available() && began === revision && routes === destinations && offered) || {idle:true})
      }
      if (method === 'events/ack') return response(rpcId, { accepted: !!(await routes?.ack(peerId, params.deliveryId)) })
      throw new Error(denied)
    }
    const item = instances.get(key)
    check(item && instanceTools(item, peerId).length, denied)
    if (method === 'tools/list') return response(rpcId, { tools: instanceTools(item, peerId).map(({name, description, inputSchema}) => ({name, description, inputSchema})) })
    if (method === 'initialize') return response(rpcId, { protocolVersion: '2025-06-18', capabilities:{tools:{}}, serverInfo:{name:key,version:item.manifest.version} })
    check(method === 'tools/call' && typeof params.name === 'string', denied)
    try {
      const requestId = params._meta?.['linxiq.com/requestId']
      return response(rpcId, await invoke(item, peerId, params.name, params.arguments, id(requestId) ? requestId : randomUUID()))
    } catch (e) {
      audit('tool.refused', { pluginId:key, peer:digest(peerId) })
      return response(rpcId, { isError:true, content:[{ type:'text', text: e.message === denied ? denied : '插件未完成操作。请检查目标和权限；发送状态不明时只能查询原操作。' }] })
    }
  }
  async function status() {
    expire()
    const plugins = [...instances.values()].map(({manifest,state,problem}) => ({
      id:manifest.id, version:manifest.version, enabled:policy.enabled.includes(manifest.id), state, canRollback:canRollback(manifest.id),
      ...(isV2(manifest) && { manifestVersion:2, title:displayText(manifest.title, 160) || manifest.id, resources:hasResources(manifest), ...(hasSettings(manifest) && { settings:true }) }),
      ...(problem && { problem:pluginOwnerHint(problem) }),
      tools:manifest.tools.map(({name,scope,effect,prepares}) => ({name,scope,effect,...(prepares && {prepares})})), events:manifest.events,
    }))
    for (const [id, reason] of unavailable) plugins.push({ id, enabled:false, state:'unavailable', canRollback:canRollback(id), problem:pluginOwnerHint(reason) })
    return { running:available(), plugins, grants:policy.grants, rules:policy.rules, targets:policy.targets.map(({id,type}) => ({id,type})),
      pending:[...drafts.values()].filter(d => d.pending && (!d.driver || draftAuthorized(instances.get(d.pluginId), d))).map(publicDraft),
    diagnostics:{ ...(error && { error }), events:await destinations?.status() } }
  }
  function canRollback(key) {
    try { return store?.canRollback?.(key) === true } catch { return false }
  }
  // Only the local service, after native user presence and a second live policy check, sends 'commit'.
  async function commit({ id, binding }) {
    const d = getDraft(id)
    if (draftBinding(d) !== binding) throw pluginOwnerError('PLUGIN_APPROVAL_STALE')
    const composer = bindingFor(policy, d.pluginId, d.accountId, d.chatId)?.kind === composerKind
    drafts.delete(id)
    audit('approval.accepted', { id, pluginId:d.pluginId })
    const result = await invoke(instances.get(d.pluginId),d.peerId,d.name,d.args,id,d)
    let status
    try { status = JSON.parse(result.content[0].text) } catch { /* A composer receipt must identify the original operation. */ }
    if (result.isError && ['TARGET_NOT_VISIBLE', 'BINDING_REQUIRED', 'OPERATION_UNAVAILABLE'].includes(status?.code)) throw pluginOwnerError(status.code)
    const outcomes = ['local_echo', 'owner_action_required', 'not_executed', 'unknown', ...(composer ? [] : ['verified'])]
    if (!result.isError && status?.operation_id === id && outcomes.includes(status.status)) {
      const reason = ['draft_already_present','draft_changed','user_input_detected','target_not_verified',
        'interactive_desktop_unavailable','send_target_changed','send_surface_busy','send_cancelled',
        'owner_composer_unavailable','owner_action_cancelled','owner_focus_timeout'].includes(status.reason)
      return { ...result, approvalStatus:status.status, ...(reason && { approvalReason:status.reason }) }
    }
    return composer || d.driver ? { ...result, approvalStatus:'unknown' } : result
  }
  function preview(key) {
    const draft = getDraft(key)
    return { ...publicDraft(draft), binding:draftBinding(draft) }
  }
  async function discover(key, wake = false) {
    const item = instances.get(key)
    if (unavailable.has(key)) throw pluginOwnerError(unavailable.get(key))
    check(hasResources(item?.manifest), '此插件没有可绑定的资源')
    const bindings = visibleBindings(resourcesOf(policy, key))
    if (!available() || item.state !== 'ready') {
      const state = !available() ? 'PLUGIN_PAUSED' : item.problem ?? (item.state === 'disabled' ? 'PLUGIN_ENABLE_FIRST' : 'PLUGIN_STARTING')
      return { accounts: [], bindings, diagnostics: [pluginOwnerHint(state)] }
    }
    const began = revision
    let result
    try { result = discoveredResources(await (wake ? item.runner.resources({ wake:true }) : item.runner.resources())) }
    catch (cause) { result = { accounts: [], diagnostics: [pluginOwnerHint(cause?.code) ?? ownerHints.PLUGIN_RESOURCE_UNAVAILABLE] } }
    if (!available() || began !== revision || instances.get(key) !== item) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
    return { ...result, bindings }
  }
  function needsDiscovery(key, binding) {
    const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
    return !before || binding.receiveEvents && !before.receiveEvents
  }
  async function verifyBindings(key, resources) {
    const changed = resources.filter(binding => needsDiscovery(key, binding))
    const offered = new Map()
    if (changed.length) {
      const { accounts, diagnostics } = await discover(key)
      for (const account of accounts) for (const resource of account.resources) {
        offered.set(resourceKey({ accountId: account.id, resourceId: resource.id }), {
          reason: readOnlyReason(account, resource), kind: restrictedKind(resource.kind) ? resource.kind : undefined,
        })
      }
      if (!changed.every(binding => offered.has(resourceKey(binding)))) {
        const failure = diagnostics?.map(hint => hintCodeByText.get(hint))
          .find(code => code && !['APP_VISIBLE_SNAPSHOT', 'APP_VISUAL_LISTENER', 'APP_WINDOW_READ_ONLY', 'APP_OWNER_COMPOSER',
            'APP_ACCESSIBILITY_RECHECKED', 'APP_ACCESSIBILITY_RECOVERED', 'APP_WINDOW_RESTORED'].includes(code))
        throw pluginOwnerError(failure ?? 'PLUGIN_RESOURCE_STALE')
      }
    }
    return resources.map(binding => {
      const previous = bindingFor(policy, key, binding.accountId, binding.resourceId)
      const live = offered.get(resourceKey(binding))
      if (previous && live && previous.kind !== live.kind) {
        throw pluginOwnerError([previous.kind, live.kind].includes(composerKind) ? 'PLUGIN_COMPOSER_RESELECT' : 'PLUGIN_VISUAL_RESELECT')
      }
      const reason = live?.reason ?? (previous?.readOnly || binding.readOnly ? 'APP_WINDOW_READ_ONLY' : undefined)
      if (reason && binding.receiveEvents) throw pluginOwnerError(reason)
      const kind = previous?.kind ?? live?.kind
      if (kind === composerKind && binding.receiveEvents) throw pluginOwnerError('PLUGIN_COMPOSER_EVENTS')
      return { accountId:binding.accountId, resourceId:binding.resourceId, receiveEvents:binding.receiveEvents,
        ...(reason && { readOnly:true }), ...(kind && { kind }) }
    })
  }
  function sanitizeSettingsContext(raw) {
    const peers = Array.isArray(raw?.peers)
      ? raw.peers.filter(p => obj(p) && id(p.id)).slice(0, 256).map(p => ({ id: p.id, name: displayText(p.name, 128) || p.id }))
      : []
    const targets = policy.targets.map(({ id: tid, type }) => ({ id: tid, type }))
    return { peers, targets }
  }
  async function applyPluginSettingsSync(item, result) {
    if (!obj(result?.sync)) return
    const key = item.manifest.id
    const next = structuredClone(policy)
    if (Array.isArray(result.sync.bindings)) {
      const bindings = checkedBindings(result.sync.bindings)
      if (bindings.length) next.bindings[key] = bindings
      else delete next.bindings[key]
    }
    if (Array.isArray(result.sync.routes)) {
      const targetIds = new Set(next.targets.map(t => t.id))
      next.rules = next.rules.filter(r => r.pluginId !== key)
      for (const route of result.sync.routes.slice(0, 512)) {
        if (!obj(route) || !id(route.id) || !item.manifest.events.includes(route.name)) continue
        if (!id(route.accountId) || !id(route.chatId) || !id(route.targetId)) continue
        if (route.targetId !== 'drop' && !route.targetId.startsWith('peer:') && !targetIds.has(route.targetId)) continue
        next.rules.push({
          id: route.id,
          pluginId: key,
          name: route.name,
          accountId: route.accountId,
          chatId: route.chatId,
          targetId: route.targetId,
          includeText: route.includeText === true,
          ...(route.fallback === true && { fallback: true }),
        })
      }
    }
    await switchPolicy(next)
  }
  async function settingsPage(action, params) {
    const key = params.id
    const item = instances.get(key)
    if (unavailable.has(key)) throw pluginOwnerError(unavailable.get(key))
    if (!item || !hasSettings(item.manifest)) throw pluginOwnerError('PLUGIN_SETTINGS_UNAVAILABLE')
    if (!available() || item.state !== 'ready') {
      const reason = !available() ? 'PLUGIN_PAUSED' : item.problem ?? (item.state === 'disabled' ? 'PLUGIN_ENABLE_FIRST' : 'PLUGIN_STARTING')
      throw pluginOwnerError(reason)
    }
    const context = sanitizeSettingsContext(params.context)
    const began = revision
    const result = action === 'settingsGet'
      ? await item.runner.settingsGet(context)
      : await item.runner.settingsSet(params.change, context)
    if (!available() || began !== revision || instances.get(key) !== item) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
    await applyPluginSettingsSync(item, result)
    if (action === 'settingsSet' && typeof item.runner?.refreshTools === 'function') {
      try {
        const refreshed = await item.runner.refreshTools()
        if (Array.isArray(refreshed) && instances.get(key) === item && item.state === 'ready') {
          item.tools = refreshed
        }
      } catch { /* Keep previous tool snapshot if refresh races with shutdown. */ }
    }
    const { sync, ...page } = result
    return page
  }
  async function admin(action, params = {}) {
    check(!stopped && obj(params))
    if (action === 'status') return status()
    if (action === 'resources') {
      const wake = Object.hasOwn(params, 'wake')
      if (wake) check(params.id === 'wechat' && params.wake === true, '唤醒请求无效')
      return discover(params.id, wake)
    }
    if (action === 'settingsGet' || action === 'settingsSet') {
      return serial(() => settingsPage(action, params))
    }
    if (action === 'reject') {
      check(drafts.delete(params.id),'草稿已失效')
      audit('approval.refused', { id:params.id })
      return {ok:true}
    }
    return serial(async () => {
      check(!stopped)
      const next = structuredClone(policy)
      let key = params.id, bindingItem
      switch (action) {
        case 'configure': {
          check(typeof params.file === 'string' && isAbsolute(params.file))
          const configured = checkPluginPolicy(JSON.parse(readFileSync(params.file, 'utf8').replace(/^\uFEFF/, '')))
          for (const [key, bindings] of Object.entries(configured.bindings)) {
            const retyped = bindings.find(binding => binding.kind && binding.kind !== bindingFor(policy, key, binding.accountId, binding.resourceId)?.kind)
            if (retyped) {
              throw pluginOwnerError(retyped.kind === composerKind ? 'PLUGIN_COMPOSER_RESELECT' : 'PLUGIN_VISUAL_RESELECT')
            }
            if (!hasResources(instances.get(key)?.manifest)) continue
            const verified = await verifyBindings(key, bindings)
            // A full reload can invalidate temporary IDs. New visual choices go through the live binding action.
            const fresh = verified.find(binding => binding.kind && needsDiscovery(key, binding))
            if (fresh) throw pluginOwnerError(fresh.kind === composerKind ? 'PLUGIN_COMPOSER_RESELECT' : 'PLUGIN_VISUAL_RESELECT')
            configured.bindings[key] = verified
          }
          await save(configured)
          audit('policy.changed')
          return { ok:true }
        }
        case 'install':
        case 'remove':
        case 'rollback': {
          let digest
          if (action !== 'install') check(pluginId(key))
          else check(typeof params.sourceDir === 'string' && isAbsolute(params.sourceDir))
          // Upgrades never inherit old grants, even when the plugin ID has not changed.
          if (action === 'install') {
            const inspected = store.inspect(params.sourceDir, { receipt:true })
            const pkg = inspected.manifest
            digest = inspected.digest
            key = pkg.id
            check(pluginId(key) && pkg.tools.every(t => t.name.startsWith(key + '_')), '插件名或工具前缀不合法')
            if (Object.hasOwn(next.configs, key) && (unavailable.has(key) || !store.samePublisher?.(key, params.sourceDir, digest))) delete next.configs[key]
          }
          if (action === 'rollback' && !canRollback(key)) throw pluginOwnerError('PLUGIN_NO_ROLLBACK')
          next.enabled = next.enabled.filter(k => k !== key)
          next.grants = next.grants.filter(g => g.pluginId !== key)
          next.rules = next.rules.filter(r => r.pluginId !== key)
          delete next.bindings[key]
          if (action === 'remove' || (action === 'rollback' && unavailable.has(key))) delete next.configs[key]
          // Persist deny-first so a crash between the package and policy writes cannot give
          // a changed binary its predecessor's authority. A failed upgrade stays disabled.
          await save(next)
          if (action === 'install') store.install(params.sourceDir,{expectedId:key,expectedDigest:digest})
          else if (action === 'rollback') store.rollback(key)
          else store.remove(key)
          await load(policy, { persisted:true })
          audit('plugin.' + action,{pluginId:key})
          return {ok:true,id:key}
        }
        case 'enable':
        case 'disable':
          if (action === 'enable' && unavailable.has(key)) throw pluginOwnerError(unavailable.get(key))
          check(instances.has(key), '未安装此插件')
          next.enabled = next.enabled.filter(k => k !== key)
          if (action === 'enable') next.enabled.push(key)
          break
        case 'bind': {
          const item = instances.get(key)
          check(available() && hasResources(item?.manifest), '此插件没有可绑定的资源')
          bindingItem = item
          const resources = checkedBindings(params.resources)
          if (resources.length) next.bindings[key] = await verifyBindings(key, resources)
          else delete next.bindings[key]
          break
        }
        case 'grant':
        case 'revoke': {
          check([params.pluginId,params.peerId,params.accountId,params.chatId].every(id))
          key = params.pluginId
          next.grants = next.grants.filter(g => !same(g,params))
          if (action === 'grant') {
            const item = instances.get(key)
            check(item && Array.isArray(params.scopes) && params.scopes.every(scope =>
              item.manifest.tools.some(tool => tool.scope === scope && validToolDeclaration(item, tool))), '未声明的插件权限')
            if (!bound(item, params.accountId, params.chatId)) throw pluginOwnerError('PLUGIN_BIND_FIRST')
            const binding = bindingFor(policy, key, params.accountId, params.chatId)
            if (isV2(item.manifest) && params.scopes.some(scope => scope.startsWith(driverPrefix) &&
                !item.manifest.tools.some(tool => tool.scope === scope && resourceAllows(item, tool, params.accountId, params.chatId)))) {
              throw pluginOwnerError('PLUGIN_DRIVER_RESOURCE')
            }
            if (ocrSnapshot(binding) && params.scopes.includes(executeScope) && !params.scopes.includes(captureScope)) {
              throw pluginOwnerError('PLUGIN_CAPTURE_REQUIRED')
            }
            if (binding?.readOnly &&
                !params.scopes.every(scope => item.manifest.tools.some(tool =>
                  tool.scope === scope && resourceAllows(item, tool, params.accountId, params.chatId)))) {
              throw pluginOwnerError('APP_WINDOW_READ_ONLY')
            }
            if (restrictedKind(binding?.kind) && !restrictedScopes(item, binding.kind, params.scopes)) {
              throw pluginOwnerError(binding.kind === composerKind ? 'PLUGIN_COMPOSER_SCOPE' : 'PLUGIN_VISUAL_SCOPE')
            }
            next.grants.push(params)
          }
          break
        }
        case 'target':
          check(consoleTarget(params) && !next.targets.some(t => t.id === key), '主控端配置无效或标识重复')
          next.targets.push(params)
          key = undefined
          break
        case 'untarget':
          check(id(key) && next.targets.some(t => t.id === key), '没有这个主控端')
          next.targets = next.targets.filter(t => t.id !== key)
          next.rules = next.rules.filter(r => r.targetId !== key)
          key = undefined
          break
        case 'route':
        case 'unroute':
          check(id(params.id))
          next.rules = next.rules.filter(r => r.id !== params.id)
          if (action === 'route') {
            const item = instances.get(params.pluginId)
            check(item?.manifest.events.includes(params.name),'未声明的事件')
            if (!receives(policy, item, params)) {
              const binding = bindingFor(policy, params.pluginId, params.accountId, params.chatId)
              if (binding?.kind === composerKind) throw pluginOwnerError('PLUGIN_COMPOSER_EVENTS')
              throw pluginOwnerError(listenerKind(binding?.kind) && binding.receiveEvents ? 'PLUGIN_VISUAL_EVENT' : 'PLUGIN_RECEIVE_FIRST')
            }
            next.rules.push(params)
          }
          key = undefined
          break
        default: throw new Error('未知的插件管理操作')
      }
      if (action === 'enable' || action === 'disable') await save(next)
      else await switchPolicy(next, bindingItem)
      audit('plugin.' + action, { pluginId:key })
      return { ok:true, ...(key && {id:key}) }
    })
  }
  return { start, admin, preview, commit, rpc, description, status, policyStamp,
    matchesCatalog: (key, sha256) => store?.matchesArchive?.(key, sha256) === true,
    async close() { stopped = true; await serial(stopRuntime) } }
}
