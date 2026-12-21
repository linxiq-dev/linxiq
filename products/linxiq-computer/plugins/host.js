/**
 * The signed plugins of this computer: installed, started, stopped and called here, in the interactive user's session
 * (also on a service install). It has no control-pipe endpoint of its own; bridge.js is its only caller.
 *
 * Who may do what:
 *   use      an Agent of the account with the 「使用插件」 permission for this computer (bridge.js checks it)
 *   content  a plugin with resources gives only those the person chose in its settings, unless it has a settings page
 *            of its own, where it keeps that choice itself
 *   write    an Agent's first write with a plugin waits for the person (plugin.write) and is then kept (policy.js
 *            writers). A tool marked approval "each", or "draft" (a preview first), waits every time (plugin.action).
 *            Each request of a write runs at most once, whatever the connection or linxiq does meanwhile (writes.js)
 *
 * Events leave through the routes the person set (event-router.js) and no other way; what becomes of one after that is
 * the receiver's.
 */
import { mkdirSync, readFileSync, existsSync, appendFileSync, statSync, lstatSync, renameSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createPluginStore, createPluginRunner } from './runner.js'
import { pluginStorage } from './paths.js'
import { createDestinations } from './destinations.js'
import { exactAgentSource, isCompany, isWake, sourceKey, validWake } from './event-router.js'
import { pluginOwnerError, pluginOwnerHint, pluginResourceDiagnostics } from './hints.js'
import { createPluginLog } from './log.js'
import { createWrites, writeName } from './writes.js'
import { bindingFor, bindingsOf, check, checkBindings, checkPluginPolicy, digest, displayText, emptyPolicy, isId as id, isObject as obj,
  isPluginId as pluginId, resourceKey, ruleScope, withoutAccess } from './policy.js'
import { applyHostChange, isHostChange, managedPage, ownPage, plainPage, sharedSections } from './settings-page.js'
import { companyWechatEventAtSource } from '../company-resident-wechat-source.js'
import { lookupPluginDirectory } from '../plugin-access-sync.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

const denied = '未获授权、授权已过期或插件不可用'
const response = (id, result) => ({ jsonrpc: '2.0', id, result })
const ASK_MS = 12 * 60_000
const PREVIEW_MS = 30 * 60_000
/** What the person is shown of one write, in full: longer ones are refused rather than cut. */
const MAX_CONTENT = 16_000

/** What an Agent is told when a call did not end well: never a plugin's own error text. */
const agentMessages = {
  PLUGIN_NOT_CHOSEN: '本人没有允许使用这项内容，或者账号、内容的标识不对。标识请用这个插件自己的工具查；需要的话，请本人在这台电脑的 设置 → 插件中心 里打开。',
  PLUGIN_PREVIEW_REQUIRED: '请先用这个插件的预览工具生成这次操作的预览，再带上它的 operation_id 提交。',
  PLUGIN_CONTENT_TOO_LONG: '这次操作的内容太长，没法完整显示给本人确认，没有执行。请拆成几次。',
  PLUGIN_ASK_STALE: '这次确认已经失效，没有执行。请重新发起。',
  PLUGIN_WRITE_UNKNOWN: '操作已经交给插件，但不知道有没有做成。请先核对结果，不要直接重做。',
  PLUGIN_WRITE_ANSWERED: '这次写操作已经交给插件并有了答复，但答复现在不能给出。请先核对结果，不要直接重做。',
  PLUGIN_WRITE_UNKEPT: '灵栖没能在这台电脑上记下这次写操作（例如磁盘满了），所以没有执行。',
  PLUGIN_REQUEST_REUSED: '这个请求号已经用在另一次写操作上，没有执行。请重新发起。',
  PLUGIN_BUSY: '插件正在处理的请求太多，请稍后再试。',
}
/** What an Agent hears of a call whose plugin, or the session it ran in, went away under it. */
export const UNKNOWN_END = agentMessages.PLUGIN_WRITE_UNKNOWN
const fault = code => Object.assign(new Error(agentMessages[code]), { code })
const refusal = code => ({ isError: true, content: [{ type: 'text', text: agentMessages[code] }] })
const unfinished = '插件未完成操作。请检查目标和权限；写操作不确定有没有做成时，先核对再决定要不要重做。'

export { pluginStorage }

const isV2 = manifest => manifest?.manifestVersion === 2
const hasResources = manifest => isV2(manifest) && manifest.resources === true
const hasSettings = manifest => isV2(manifest) && manifest.settings === true
/** A plugin whose content the person chooses on linxiq's own settings page. */
const isManaged = manifest => hasResources(manifest) && !hasSettings(manifest)
const forPlugin = bindings => bindings.map(({ accountId, resourceId, receiveEvents }) => ({ accountId, resourceId, receiveEvents }))
const standingScopes = manifest => [...new Set(manifest.tools.filter(tool => tool.effect === 'write' && !(isV2(manifest) && tool.approval)).map(tool => tool.scope))]

function resourceAddress(accountId, primary, legacy) {
  if (!id(accountId) || (primary !== undefined && !id(primary)) || (legacy !== undefined && !id(legacy))) return undefined
  if (primary !== undefined && legacy !== undefined && primary !== legacy) return undefined
  const resourceId = primary ?? legacy
  return id(resourceId) ? { accountId, resourceId } : undefined
}

/** Whether a tool works on one resource: its schema asks for an account, a resource or a chat. */
function isScoped(tool) {
  const properties = tool.inputSchema?.properties ?? {}, required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : []
  return ['account_id', 'resource_id', 'chat_id'].some(field => Object.hasOwn(properties, field) || required.includes(field))
}

/** The arguments with the resource under the name this tool uses (resource_id, or chat_id of a chat plugin). */
function resourceArgs(tool, args, address) {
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

function discoveredResources(result, directory = false) {
  check(Array.isArray(result?.accounts) && result.accounts.length <= 64, '插件返回的资源列表无效')
  const accountIds = new Set()
  let count = 0, truncated = result.truncated === true
  const accounts = result.accounts.map(account => {
    check(id(account?.id) && !accountIds.has(account.id) && Array.isArray(account.resources), '插件返回的账号列表无效')
    accountIds.add(account.id)
    const readOnlyAccount = account.status === 'read_only' || account.status === 'window_read_only'
    const resourceIds = new Set()
    if (directory && (count + account.resources.length > 512 || account.truncated === true)) truncated = true
    const resources = (directory ? account.resources.slice(0, 512 - count) : account.resources).map(resource => {
      check(++count <= 512 && id(resource?.id) && !resourceIds.has(resource.id), '插件返回的资源列表无效')
      resourceIds.add(resource.id)
      return { id: resource.id, label: displayText(resource.label, 160) || resource.id, kind: displayText(resource.kind, 48),
        ...((readOnlyAccount || resource.readOnly === true || resource.kind === 'window_read_only') && { readOnly: true }) }
    })
    const status = ['online', 'ready', 'offline', 'signed_out', 'busy'].includes(account.status) ? account.status : readOnlyAccount ? 'read_only' : ''
    return { id: account.id, label: displayText(account.label, 160) || account.id, status, resources }
  })
  const diagnostics = pluginResourceDiagnostics(result.diagnostics)
  const hint = code => { if (!diagnostics.includes(pluginOwnerHint(code))) diagnostics.push(pluginOwnerHint(code)) }
  if (accounts.some(account => account.resources.some(resource => resource.readOnly))) hint('APP_WINDOW_READ_ONLY')
  if (!diagnostics.length && !accounts.some(account => account.resources.length)) hint(accounts.length ? 'APP_NO_VERIFIABLE_RESOURCE' : 'PLUGIN_RESOURCE_UNAVAILABLE')
  return { accounts, ...(directory && truncated && { truncated: true }), ...(diagnostics.length && { diagnostics }) }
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

/**
 * The account and resource an MCP resource belongs to, for a plugin whose content the person chooses in linxiq: such a
 * plugin names its resources <plugin>:///<account ID>/<resource ID>[/…], each ID percent-encoded. Undefined for any other
 * address, and for one that could mean another place than it says (a "." or ".." segment, also behind an encoded slash).
 */
function uriAddress(localUri, key) {
  if (typeof localUri !== 'string' || !localUri.startsWith(`${key}:///`)) return undefined
  let segments
  try { segments = localUri.slice(key.length + 4).split(/[?#]/)[0].split('/').map(decodeURIComponent) } catch { return undefined }
  if (segments.some(segment => segment.includes('\\') || segment.split('/').some(part => part === '.' || part === '..'))) return undefined
  const [accountId, resourceId] = segments
  return id(accountId) && id(resourceId) ? { accountId, resourceId } : undefined
}

/** Text a person reads before they allow a write: nothing invisible in it passes unseen. */
const visible = text => text.replace(/\r\n/g, '\n').replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0).toString(16)}}`)

const MAX_SUBS_PER_SUBSCRIBER = 256
const MAX_TOTAL_SUBS = 2048
const UPDATED = 'notifications/resources/updated'
/** A plugin that does not take a subscription again is asked again: the first wait, and the longest. */
const RESTORE_MS = [1_000, 60_000]
/** A plugin that did not answer about a resource was ended for it (runner.js): it is not asked about that one again for so long. */
const STUCK_MS = [60_000, 10 * 60_000]

function toGlobalUri(uri, key, hostDeviceId) {
  if (typeof uri !== 'string') return uri
  const localPrefix = `${key}:///`
  if (hostDeviceId && uri.startsWith(localPrefix)) return `${key}://${hostDeviceId}/${uri.slice(localPrefix.length)}`
  return uri
}

function toLocalUri(uri, key, hostDeviceId) {
  if (typeof uri !== 'string' || !uri.length || uri.length > 1024 || /[\u0000-\u001f]/.test(uri)) {
    throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
  }
  const localPrefix = `${key}:///`
  if (uri.startsWith(localPrefix)) return uri
  const schemePrefix = `${key}://`
  if (!uri.startsWith(schemePrefix)) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
  const rest = uri.slice(schemePrefix.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
  const authority = rest.slice(0, slash)
  if (hostDeviceId && authority !== hostDeviceId) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
  return `${localPrefix}${rest.slice(slash + 1)}`
}

/**
 * Only the owner's local control surface can change this policy. Nothing a peer or a plugin says about permission is trusted.
 * `resident` ({ runner }): this host keeps the programs of linxiq itself (residents.js), and only those; it trusts
 * `builtinKeys` alone, whatever its policy says. `runner` goes to each runner: how to spawn, and what they may ask.
 */
export function createPluginHost({ directory, enabled = () => true, now = Date.now, deviceId = () => undefined, onResourceNotification, onToolsChanged, onCompanyEvent, onResidentWechat,
  makeDestinations = createDestinations, makeRunner = createPluginRunner, makeStore = createPluginStore, makeLog = createPluginLog, builtinKeys = {}, resident }) {
  const file = join(directory, 'policy.json'), companyWechats = join(directory, 'resident-wechat.json')
  const wechatState = () => {
    try { return JSON.parse(readFileSync(companyWechats, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error }
  }
  const residentRoute = rule => rule?.id.startsWith('resident-wx-') && rule.pluginId === 'wechat' && rule.name === 'message.received' &&
    isCompany(rule.targetId) && rule.includeText === true && /^wechat-account:[\w.@-]{1,160}$/.test(rule.accountId) && /^wechat-chat:[\w.@-]{1,160}$/.test(rule.chatId)
  const sameSource = (rule, other, targets = policy.targets) => exactAgentSource(rule, targets) && rule.pluginId === other.pluginId &&
    rule.name === other.name && rule.accountId === other.accountId && rule.chatId === other.chatId
  const sameChat = (rule, other) => sameSource(rule, { pluginId: 'wechat', name: 'message.received', accountId: other.accountId, chatId: other.chatId })
  const belongs = (rule, binding) => residentRoute(rule) && sameChat(rule, binding) &&
    rule.id === binding.approvedBindingId && rule.targetId === `company:${binding.companyId}` && binding.sourceDeviceId === deviceId()
  /** Legacy policies may contain both a direct route and an unactivated company grant.
   * Never promote the pending grant or silently choose a winner by order. */
  function wechatAssignments() {
    const groups = new Map(), states = new Map(), blocked = []
    for (const rule of policy.rules.filter(r => exactAgentSource(r, policy.targets))) {
      const k = sourceKey(rule)
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(rule)
    }
    let active, saved
    for (const rules of groups.values()) {
      const company = rules.some(residentRoute)
      if (company && !active) {
        try { saved = Object.values(wechatState()); active = saved.filter(b => b?.state === 'active' && b.expiresAt > now()) }
        catch { active = [] }
      }
      const live = rules.filter(rule => !residentRoute(rule) || active.some(b => belongs(rule, b)))
      if (company && (live.length !== 1 || residentRoute(live[0]))) blocked.push(rules[0])
      for (const rule of rules) {
        const stopped = !live.includes(rule) && saved?.some(b => b && belongs(rule, b) && (b.state === 'disabled' || b.expiresAt <= now()))
        states.set(rule.id, !live.includes(rule) ? stopped ? 'disabled' : 'pending' : live.length > 1 ? 'conflict' : 'active')
      }
    }
    return { states, blocked }
  }
  const currentWechat = binding => {
    if (!available() || !policy.enabled.includes('wechat')) return false
    const exact = policy.rules.filter(rule => sameChat(rule, binding))
    const route = exact.find(rule => belongs(rule, binding))
    return !!route && receives(policy, instances.get('wechat'), route) && (exact.length === 1 ||
      binding.state === 'active' && wechatState()[binding.subscriptionId]?.state === 'active' &&
      wechatAssignments().states.get(route.id) === 'active')
  }

  const auditFile = join(directory, 'activity.ndjson')
  let policy = emptyPolicy(), store, destinations, generation = 0, stopped = false
  let instances = new Map(), unavailable = new Map(), transitioning = false, error
  let revision = 0, failedClosed = false
  /** Previews an Agent made for a "draft" write: operation_id → { key, peer, tool, text, until }. */
  const previews = new Map()
  /** Writes waiting for the person: token → { digest, until }. */
  const asks = new Map()
  const writes = createWrites({ directory })
  /** Writes at work now: name (writes.js) → { subject, reply }. */
  const writing = new Map()
  /**
   * MCP resource subscriptions of the Agents connected here: pluginId → Map<localUri, { peers: Set<subscriberKey>, on, placing }>.
   * They outlast the plugin's process (`on`: the one that took it), which starts again whenever a plugin or a setting changes.
   */
  const subscriptions = new Map()
  /** Reverse index for O(1) disconnect/revocation cleanup: subscriberKey → Set<subKey>. */
  const subscriberIndex = new Map()
  let totalSubscriptions = 0
  /** Resources a plugin did not answer about: subKey → { until, wait }. */
  const stuck = new Map()
  const blamed = new WeakSet()
  /** What plugins reported while nothing could leave, told afterwards. */
  const notices = new Map()
  let toldTools
  const logs = new Map()
  const hidden = new Set()
  const instanceId = randomUUID()
  const policyStamp = () => available() ? `${instanceId}/${revision}` : null
  let policyLifetime = new AbortController()
  let mutations = Promise.resolve()
  const available = () => !stopped && enabled() && !transitioning && !failedClosed
  const serial = fn => {
    const result = mutations.then(fn)
    mutations = result.catch(() => {})
    return result
  }
  const logOf = key => {
    if (!logs.has(key)) logs.set(key, makeLog({ file: join(directory, 'logs', `${key}.log`), now }))
    return logs.get(key)
  }
  function audit(action, fields = {}) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (existsSync(auditFile) && statSync(auditFile).size > 1024 * 1024) renameSync(auditFile, auditFile + '.1')
      appendFileSync(auditFile, JSON.stringify({ at: new Date(now()).toISOString(), action, ...fields }) + '\n', { mode: 0o600 })
    } catch { /* logging never authorizes a request */ }
  }
  function forget() { previews.clear(); asks.clear() }
  function beginTransition() {
    transitioning = true
    revision++
    policyLifetime.abort()
    policyLifetime = new AbortController()
    forget()
  }
  async function stopDestinations() {
    const routes = destinations
    destinations = undefined
    await routes?.close()
  }
  async function stopRuntime() {
    generation++
    forget()
    const old = instances
    instances = new Map()
    for (const item of old.values()) {
      item.stop.abort()
      item.run = undefined
      clearTimeout(item.retry)
    }
    await Promise.all([stopDestinations(), ...[...old.values()].map(item => item.runner?.close())])
    for (const log of logs.values()) log.flush()
  }

  // ---- What an Agent may call -----------------------------------------------------------------------------------

  const receives = (settings, item, { accountId, chatId }) => !isManaged(item?.manifest) ||
    bindingFor(settings, item.manifest.id, accountId, chatId)?.receiveEvents === true

  function offeredTools(item) {
    if (item.state !== 'ready') return []
    if (!isManaged(item.manifest)) return item.tools
    const bindings = bindingsOf(policy, item.manifest.id)
    return item.tools.filter(tool => !isScoped(tool) || bindings.some(binding => !binding.readOnly || tool.effect === 'read'))
  }
  /** A call this host takes: its tool and the arguments for the plugin. Undefined when it is not allowed, { refused } when its content was not chosen. */
  function admit(item, peer, name, args) {
    if (!available() || !item || instances.get(item.manifest.id) !== item || !id(peer) || !obj(args)) return undefined
    const tool = offeredTools(item).find(entry => entry.name === name)
    if (!tool) return undefined
    const address = resourceAddress(args.account_id, isV2(item.manifest) ? args.resource_id : undefined, args.chat_id)
    if (isManaged(item.manifest) && isScoped(tool)) {
      const binding = address && bindingFor(policy, item.manifest.id, address.accountId, address.resourceId)
      if (!binding || binding.readOnly && tool.effect !== 'read') return { refused: 'PLUGIN_NOT_CHOSEN' }
    }
    return { tool, args: address && isV2(item.manifest) ? resourceArgs(tool, args, address) : args }
  }
  const mayWrite = (key, peer, scope) => policy.writers.some(writer => writer.pluginId === key && writer.peerId === peer && writer.scopes.includes(scope))
  function sweep() {
    for (const list of [previews, asks]) for (const [key, entry] of list) if (entry.until <= now()) list.delete(key)
  }
  /** What the person is asked before a write runs, or undefined when it may run now. */
  function toAsk(item, peer, tool, args, token) {
    const key = item.manifest.id
    const step = { pluginId: key, title: displayText(item.manifest.title, 160) || key, tool: tool.name, description: displayText(tool.description, 200) }
    if (!tool.approval) return mayWrite(key, peer, tool.scope) ? undefined : { ...step, once: true, scopes: standingScopes(item.manifest) }
    sweep()
    const subject = digest([key, peer, tool.name, args])
    if (token !== undefined) {
      const asked = asks.get(token)
      asks.delete(token)
      if (asked?.digest !== subject) throw pluginOwnerError('PLUGIN_ASK_STALE')
      if (tool.approval === 'draft') previews.delete(args.operation_id)
      return undefined
    }
    let content
    if (tool.approval === 'draft') {
      const preview = previews.get(args.operation_id)
      if (preview?.key !== key || preview.peer !== peer || preview.tool !== tool.name) throw pluginOwnerError('PLUGIN_PREVIEW_REQUIRED')
      content = visible(preview.text)
    } else content = visible(JSON.stringify(args, null, 2))
    if (content.length > MAX_CONTENT) throw pluginOwnerError('PLUGIN_CONTENT_TOO_LONG')
    check(asks.size < 128, denied)
    const ask = randomUUID()
    asks.set(ask, { digest: subject, until: now() + ASK_MS })
    return { ...step, once: false, token: ask, content }
  }
  function rememberPreview(key, peer, tool, result) {
    if (tool.effect !== 'read' || !tool.prepares || result.isError) return
    let preview = result.structuredContent
    if (!obj(preview)) { try { preview = JSON.parse(result.content?.find(part => part.type === 'text')?.text) } catch { return } }
    if (!id(preview?.operation_id) || typeof preview.text !== 'string' || !preview.text.trim()) return
    sweep()
    // Another Agent's preview is never replaced by one that happens to carry its number.
    if (previews.size >= 256 || previews.has(preview.operation_id)) return
    previews.set(preview.operation_id, { key, peer, tool: tool.prepares, text: preview.text, until: now() + PREVIEW_MS })
  }
  async function invoke(item, peer, name, args, requestId, token, onWrite) {
    const admitted = admit(item, peer, name, args)
    check(admitted, denied)
    if (admitted.refused) throw pluginOwnerError(admitted.refused)
    const { tool } = admitted
    if (tool.effect !== 'write') return run(item, peer, admitted, args, requestId)
    const ask = toAsk(item, peer, tool, args, token)
    return ask ? { ask } : write(item, peer, admitted, args, requestId, onWrite)
  }
  /** One call in the plugin, and what an Agent gets of its answer. `answered` has it before anything else is checked. */
  async function run(item, peer, admitted, args, requestId, { onSend, answered } = {}) {
    const { tool } = admitted, key = item.manifest.id, name = tool.name
    const began = revision
    const signal = AbortSignal.any([item.stop.signal, policyLifetime.signal])
    const result = await item.runner.call(name, admitted.args, { caller: peer, approved: tool.effect === 'write', requestId, signal, onSend })
    // Never return arbitrary plugin _meta to a controller (task invitations, handoff tickets, etc.).
    const content = result.content?.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => ({ type: 'text', text: part.text })) ?? []
    if (!content.length && result.structuredContent) content.push({ type: 'text', text: JSON.stringify(result.structuredContent) })
    const out = { content, ...(result.isError ? { isError: true } : {}) }
    const refused = !content.length ? '插件没有返回文本结果' : Buffer.byteLength(JSON.stringify(result)) > 3_500_000 ? '响应过大，请缩小查询范围' : undefined
    answered?.(refused ? refusal('PLUGIN_WRITE_ANSWERED') : out)
    check(began === revision && admit(item, peer, name, args)?.tool, denied)
    check(!refused, refused)
    rememberPreview(key, peer, tool, result)
    audit(tool.effect === 'write' ? 'write.returned' : 'tool.returned', { pluginId: key, peer: digest(peer), tool: name, isError: !!result.isError })
    return out
  }
  const subjectOf = (key, name, args) => digest([key, name, args])
  /** A write the person allowed. From here on this request never runs again: a repeat gets this reply (`repeated`). */
  function write(item, peer, admitted, args, requestId, onWrite) {
    const key = item.manifest.id, tool = admitted.tool.name
    const name = writeName(peer, requestId), subject = subjectOf(key, tool, args)
    let sent = false
    const keep = result => { try { writes.done(name, subject, result) } catch { /* Without it a repeat hears that the end is not known. */ } }
    const reply = run(item, peer, admitted, args, requestId, { answered: keep, onSend() {
      try { writes.sent(name, subject) } catch (error) {
        throw error.code?.startsWith('PLUGIN_') ? error : fault('PLUGIN_WRITE_UNKEPT')
      }
      sent = true
      onWrite?.()
    } }).catch(cause => {
      if (!sent) throw cause
      audit('write.unfinished', { pluginId: key, peer: digest(peer), tool, ...(cause.code && { code: cause.code }) })
      // The plugin itself said that it failed: an answer like any other.
      if (cause.code === 'PLUGIN_RPC_ERROR') {
        const failed = { isError: true, content: [{ type: 'text', text: unfinished }] }
        keep(failed)
        return failed
      }
      return refusal(writes.find(name)?.result !== undefined ? 'PLUGIN_WRITE_ANSWERED' : 'PLUGIN_WRITE_UNKNOWN')
    }).finally(() => writing.delete(name))
    writing.set(name, { subject, reply })
    return reply
  }
  /** The reply to a write this Agent asked for before with the same request ID; undefined when there was none. */
  function repeated(peer, key, { name: tool, arguments: given }, requestId) {
    const args = given ?? {}, name = writeName(peer, requestId), subject = subjectOf(key, tool, args)
    const running = writing.get(name), kept = running ?? writes.find(name)
    if (!kept) return undefined
    if (kept.subject !== undefined && kept.subject !== subject) return refusal('PLUGIN_REQUEST_REUSED')
    if (running) return running.reply
    if (kept.result === undefined) return refusal('PLUGIN_WRITE_UNKNOWN')
    // What it answered then is given only while this Agent may still have it.
    const item = instances.get(key)
    const allowed = item && kept.result && (!isManaged(item.manifest) || item.state === 'ready' && !!admit(item, peer, tool, args)?.tool)
    return allowed ? kept.result : refusal('PLUGIN_WRITE_ANSWERED')
  }

  /** Whether Agents may have an MCP resource: any of a plugin that keeps its own choice, else those of what the person chose. */
  function readable(item, localUri) {
    if (!isManaged(item.manifest)) return true
    const address = uriAddress(localUri, item.manifest.id)
    return !!address && !!bindingFor(policy, item.manifest.id, address.accountId, address.resourceId)
  }
  function chosenUri(item, rawUri) {
    const localUri = toLocalUri(rawUri, item.manifest.id, deviceId?.())
    if (!readable(item, localUri)) throw pluginOwnerError('PLUGIN_NOT_CHOSEN')
    return localUri
  }

  // ---- MCP Resource Subscriptions (ref-counted, isolated per peer connection) ------------------------------------

  const subKeyOf = (key, localUri) => JSON.stringify([key, localUri])
  const subscriberKeyOf = (peerId, connectionId) => JSON.stringify([peerId, typeof connectionId === 'string' ? connectionId : ''])
  const subscriptionTo = (key, localUri) => subscriptions.get(key)?.get(localUri)

  function addSubscriber(key, localUri, sKey) {
    if ((subscriberIndex.get(sKey)?.size ?? 0) >= MAX_SUBS_PER_SUBSCRIBER || totalSubscriptions >= MAX_TOTAL_SUBS) throw pluginOwnerError('PLUGIN_BUSY')
    if (!subscriptions.has(key)) subscriptions.set(key, new Map())
    const byUri = subscriptions.get(key)
    if (!byUri.has(localUri)) byUri.set(localUri, { peers: new Set() })
    byUri.get(localUri).peers.add(sKey)
    if (!subscriberIndex.has(sKey)) subscriberIndex.set(sKey, new Set())
    subscriberIndex.get(sKey).add(subKeyOf(key, localUri))
    totalSubscriptions++
  }
  /** Whether it was the last one: the plugin is then to be told. */
  function removeSubscriber(key, localUri, sKey) {
    const byUri = subscriptions.get(key), entry = byUri?.get(localUri)
    if (!entry?.peers.delete(sKey)) return false
    if (entry.reply?.subscriber === sKey) delete entry.reply
    totalSubscriptions--
    const index = subscriberIndex.get(sKey)
    index?.delete(subKeyOf(key, localUri))
    if (index && !index.size) subscriberIndex.delete(sKey)
    if (entry.peers.size) return false
    byUri.delete(localUri)
    if (!byUri.size) subscriptions.delete(key)
    // One the plugin is just being asked for is given up once it answered (placeSubscription).
    return !entry.placing
  }
  async function unsubscribePlugin(key, localUri) {
    const item = instances.get(key)
    if (item?.state === 'ready') await item.runner?.unsubscribeResource?.(localUri).catch(() => {})
  }
  /** The plugin process of now (item.run) is subscribed to `localUri`; those who ask at the same time share its answer. */
  function placeSubscription(item, localUri, entry) {
    const { run } = item, key = item.manifest.id, subKey = subKeyOf(key, localUri)
    if (run && entry.on === run) return Promise.resolve()
    if (entry.placing?.run === run) return entry.placing.done
    if (stuck.get(subKey)?.until > now()) return Promise.reject(pluginOwnerError('PLUGIN_BUSY'))
    const placing = entry.placing = { run }
    placing.done = item.runner.subscribeResource(localUri, { signal: item.stop.signal }).then(() => {
      entry.on = run
      stuck.delete(subKey)
      if (!subscriptionTo(key, localUri) && item.run === run) return unsubscribePlugin(key, localUri)
    }, cause => {
      // Everything the plugin was asked at that time fails with this same error: the one it did not answer comes first.
      if (cause?.code === 'PLUGIN_TIMEOUT' && cause.message.includes(' resources/subscribe ') && !blamed.has(cause)) {
        blamed.add(cause)
        for (const [other, { until }] of stuck) if (until + STUCK_MS[1] < now()) stuck.delete(other)
        const wait = Math.min(STUCK_MS[1], (stuck.get(subKey)?.wait ?? STUCK_MS[0] / 2) * 2)
        stuck.set(subKey, { wait, until: now() + wait })
      }
      throw cause
    }).finally(() => { if (entry.placing === placing) entry.placing = undefined })
    placing.done.catch(() => {})
    return placing.done
  }
  // A scoped reply never adds a persistent plugin writer. Bind the receipt to the
  // connection, subscription, exact text, term and recipient, even while mail is pending.
  async function watchReply(item, peer, connectionId, input, requestId, approval, onWrite, directWatch) {
    const {uri, watch, until, mode, text, sender} = input
    const local = toLocalUri(uri,'wechat',deviceId?.())
    const match = /^wechat:\/\/\/(wechat-account:[\w.@-]{1,160})\/chats\/(wechat-chat:[\w.@-]{1,160})\/messages$/.exec(local)
    check(match && ['auto','review'].includes(mode) && /^[a-f0-9-]{36}$/.test(watch) &&
      Number.isSafeInteger(until) && until>now() && until<=now()+86_460_000 && typeof text==='string' && text.trim() && Buffer.byteLength(text)<=4096,denied)
    const [,accountId,chatId]=match, subscriber=subscriberKeyOf(peer,connectionId)
    const entry=subscriptionTo('wechat',local)
    const valid=()=> entry?.peers.has(subscriber) && entry.on===item.run && entry===subscriptionTo('wechat',local) &&
      !policy.rules.some(r=>exactAgentSource(r,policy.targets) && sameChat(r,{accountId,chatId}))
    check(valid(),'请先停止该会话的长期接管，或仅监听。')
    const args={action:'text',account_id:accountId,chat_id:chatId.slice('wechat-chat:'.length),text}
    const admitted=admit(item,peer,'wechat_send',args)
    check(admitted?.tool?.effect==='write' && !admitted.tool.approval,denied)
    const subject=digest([subscriber,watch,until,mode,accountId,chatId,sender])
    if (entry.reply?.watch===watch && entry.reply.subscriber===subscriber && mode==='review') delete entry.reply
    if (entry.reply?.until<=now()) delete entry.reply
    if (entry.reply && entry.reply.subject!==subject)
      throw new Error('已有另一个监听者负责回复。')
    if (mode!=='auto' || entry.reply?.subject!==subject || entry.reply?.directWatch) {
      sweep()
      const key=digest([subject,requestId,text])
      if (!approval) {
        const found=await discover('wechat')
        const account=found.accounts?.find(a=>a.id===accountId), chat=account?.resources?.find(c=>c.id===chatId)
        const label=chatId==='wechat-chat:filehelper'?'文件传输助手':chat?.label
        check(valid() && label && label!==chatId && !/^(?:wxid_|wechat-chat:)/.test(label) && asks.size<128,denied)
        const token=randomUUID()
        asks.set(token,{digest:key,entry,watch,subscriber,until:Math.min(until,now()+ASK_MS)})
        return {ask:{pluginId:'wechat',title:'微信',tool:'wechat_send',once:false,token,watch:true,
          description:'回复「'+visible(label)+'」'+ (chatId.endsWith('@chatroom')?'（群内所有人可见）':'') +
          (mode==='auto'?'，允许本次监听持续回复这个会话，最长到 '+new Date(until).toLocaleString('zh-CN'):'，只允许下面这一条'),content:visible(text)}}
      }
      const kept=asks.get(approval)
      asks.delete(approval)
      check(kept?.entry===entry && kept.digest===key && valid() && (!entry.reply || entry.reply.subject===subject),denied)
      // A direct operation is checked again for the next message. Do not
      // turn it into approval for the remainder of the watch on rollback.
      if (mode==='auto') entry.reply={subject,watch,until,subscriber,directWatch}
    }
    return write(item,peer,admitted,args,requestId,onWrite)
  }

  /** The plugin runs (again): what was subscribed to before is subscribed again, and reported once, for what nobody heard of meanwhile. */
  async function restoreSubscriptions(item, wait = RESTORE_MS[0]) {
    const { run } = item, key = item.manifest.id
    if (!run || item.restoring === run || item.resourceCapabilities?.subscribe !== true) return
    item.restoring = run
    clearTimeout(item.retry)
    const failed = new Set()
    // More may be added meanwhile (adoptSubscriptions). One the person does not have chosen any more waits until they do (endTransition).
    for (let next; item.run === run && (next = [...(subscriptions.get(key) ?? [])].find(([localUri, entry]) => entry.on !== run && !failed.has(entry) && readable(item, localUri)));) {
      const [localUri, entry] = next
      try { await placeSubscription(item, localUri, entry) } catch { failed.add(entry); continue }
      if (item.run === run && subscriptionTo(key, localUri) === entry) notifyResource(key, UPDATED, localUri)
    }
    if (item.restoring === run) item.restoring = undefined
    if (!failed.size || item.run !== run) return
    item.retry = setTimeout(() => void restoreSubscriptions(item, Math.min(RESTORE_MS[1], wait * 2)), wait)
    item.retry.unref()
  }
  function notifyResource(key, method, localUri) {
    if (!onResourceNotification || stopped) return
    const item = instances.get(key), entry = localUri === undefined ? undefined : subscriptionTo(key, localUri)
    // Nothing leaves while plugins stop and start, a setting changes, access is off, or of what the person does not have
    // chosen any more; nor is it lost.
    if (!available() || (entry && !(item && readable(item, localUri)))) { notices.set(JSON.stringify([key, method, localUri]), [key, method, localUri]); return }
    let event = { pluginId: key, method }
    if (localUri !== undefined) {
      if (!entry) return
      event = { ...event, uri: toGlobalUri(localUri, key, deviceId?.()), targets: [...entry.peers].map(sKey => {
        const [peerId, connectionId] = JSON.parse(sKey)
        return { peerId, connectionId }
      }) }
    }
    try { Promise.resolve(onResourceNotification(event)).catch(() => {}) } catch { /* Nobody to tell. */ }
  }
  /** Whether the tools an Agent is offered are others than it was last told. */
  function noticeTools() {
    if (!onToolsChanged || !available()) return
    const offered = [...instances.values()].flatMap(item => {
      const tools = offeredTools(item).map(({ name, description, inputSchema }) => [name, description, inputSchema])
      return tools.length || item.resourceCapabilities ? [[item.manifest.id, tools, item.resourceCapabilities]] : []
    })
    const now = digest(offered)
    if (now === toldTools) return
    const first = toldTools === undefined
    toldTools = now
    if (!first || offered.length) { try { onToolsChanged() } catch { /* Nobody to tell. */ } }
  }
  function tellNotices() {
    if (!available() || !notices.size) return
    const waiting = [...notices.values()]
    notices.clear()
    for (const [key, method, localUri] of waiting) notifyResource(key, method, localUri)
  }
  function endTransition() {
    transitioning = false
    for (const item of instances.values()) void restoreSubscriptions(item)
    tellNotices()
    noticeTools()
  }

  async function subscribeResource(item, peerId, connectionId, rawUri, signal) {
    const key = item.manifest.id
    if (item.resourceCapabilities?.subscribe !== true) throw pluginOwnerError('PLUGIN_RESOURCE_UNAVAILABLE')
    const localUri = toLocalUri(rawUri, key, deviceId?.())
    const sKey = subscriberKeyOf(peerId, connectionId)
    const had = subscriptionTo(key, localUri)?.peers.has(sKey)
    if (!had) addSubscriber(key, localUri, sKey)
    const entry = subscriptionTo(key, localUri)
    let gone
    try {
      await Promise.race([placeSubscription(item, localUri, entry), new Promise((_, reject) => {
        gone = () => reject(signal.reason)
        if (signal.aborted) gone(); else signal.addEventListener('abort', gone, { once: true })
      })])
    } catch (cause) {
      // One it had stays, to be made again (restoreSubscriptions).
      if (!had && removeSubscriber(key, localUri, sKey)) void unsubscribePlugin(key, localUri)
      throw cause
    } finally { signal.removeEventListener('abort', gone) }
    return {}
  }

  /** Also while the plugin does not run: it is not subscribed again then. */
  async function unsubscribeResource(key, peerId, connectionId, rawUri) {
    const localUri = toLocalUri(rawUri, key, deviceId?.())
    if (removeSubscriber(key, localUri, subscriberKeyOf(peerId, connectionId))) await unsubscribePlugin(key, localUri)
    return {}
  }

  /** Given up by an Agent, or never confirmed to it: needs no permission, and is taken also while plugins start again. */
  async function unsubscribe(peerId, connectionId, connector, uri) {
    await unsubscribeResource(connector.slice(7), peerId, connectionId, uri)
  }

  /** Subscriptions this computer's linxiq took before this host was there (bridge.js), as if they had never been gone. */
  async function adoptSubscriptions(items) {
    const behind = []
    for (const { peer, connectionId, connector, uri } of items) {
      const key = connector.slice(7)
      try {
        const localUri = toLocalUri(uri, key, deviceId?.()), sKey = subscriberKeyOf(peer, connectionId)
        if (!id(peer) || !pluginId(key) || subscriptionTo(key, localUri)?.peers.has(sKey)) continue
        addSubscriber(key, localUri, sKey)
        // Subscribed for another already: nothing to restore, but this one heard nothing either.
        if (subscriptionTo(key, localUri).on) behind.push([key, localUri])
      } catch { /* One that is not valid any more, or over the limit. */ }
    }
    for (const [key, localUri] of behind) notifyResource(key, UPDATED, localUri)
    for (const item of instances.values()) void restoreSubscriptions(item)
    return { ok: true }
  }

  async function dropSubscriberKey(sKey) {
    const owned = [...(subscriberIndex.get(sKey) ?? [])].map(pair => JSON.parse(pair))
    await Promise.all(owned.filter(([key, localUri]) => removeSubscriber(key, localUri, sKey)).map(([key, localUri]) => unsubscribePlugin(key, localUri)))
  }

  // Cancellation is scoped to the authenticated channel, never just a caller-supplied ID.
  const eventWaits = new Map(), cancelledWaits = new Map()
  function cancelWaits(peerId, connectionId) {
    for (const pending of eventWaits.values()) {
      if (pending.peerId === peerId && (connectionId === undefined || pending.connectionId === connectionId)) pending.stop.abort()
    }
  }
  async function peerClosed(peerId, connectionId = '') {
    cancelWaits(peerId, connectionId)
    if (!id(peerId)) return
    await dropSubscriberKey(subscriberKeyOf(peerId, connectionId))
  }

  async function revokePeerSubscriptions(peerId) {
    cancelWaits(peerId)
    if (!id(peerId)) return
    const matching = [...subscriberIndex.keys()].filter(sKey => JSON.parse(sKey)[0] === peerId)
    await Promise.all(matching.map(sKey => dropSubscriberKey(sKey)))
  }

  // ---- Events ---------------------------------------------------------------------------------------------------

  function routedEvent(item, event) {
    if (!isV2(item.manifest)) return event
    const address = resourceAddress(event.accountId, event.resourceId, event.chatId)
    if (!address) return null
    if (isManaged(item.manifest)) {
      const binding = bindingFor(policy, item.manifest.id, address.accountId, address.resourceId)
      const timestamp = Date.parse(event.timestamp)
      if (binding?.receiveEvents !== true || !Number.isFinite(timestamp) || timestamp < (binding.receiveSince ?? item.startedAt)) return null
    }
    const { resourceId, ...fields } = event
    return { ...fields, chatId: address.resourceId }
  }
  /**
   * What plugins here have for the AI companies of the account (company/events.js): linxiq itself fetches it, as an Agent
   * does (events/next), and settles it once the company has it. A name for what the IDs stand for goes with it, for people.
   */
  async function companyEvents(act, params = {}) {
    check(available(), denied)
    const named = (key, accountId, chatId) => ({ title: displayText(instances.get(key)?.manifest.title, 60) || key, of: [accountId, chatId].includes('*') ? undefined : digest([accountId, chatId]).slice(0, 24),
      label: displayText(bindingFor(policy, key, accountId, chatId)?.label, 80) || undefined })
    switch (act) {
      // This private queue is reachable only from the signed-in host's bridge. Never take
      // a caller-supplied chat, account, tool, or policy as authority to send a reply.
      case 'wakeNext': return destinations?.wakeNext?.() ?? null
      case 'wakeCheck': return destinations?.wakeCheck?.(params.deliveryId) ?? null
      case 'wakeFinish': {
        const { deliveryId, text } = params
        const rule = destinations?.wakeCheck?.(deliveryId)
        if (!rule) return { state: 'stopped' }
        if (text === undefined) {
          destinations.wakeCheck(deliveryId, params.ok === true)
          return { state: params.ok ? 'done' : 'failed' }
        }
        check(rule.wake.reply === 'auto' || (rule.wake.reply === 'review' && params.reviewed === true), denied)
        check(typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 4096, denied)
        const item = instances.get('wechat'), peer = 'wake:' + rule.id
        const binding = bindingsOf(policy, 'wechat').find(b => b.accountId === rule.accountId)
        const args = { action:'text', account_id:rule.accountId, chat_id:rule.chatId.slice('wechat-chat:'.length), text }
        const admitted = admit(item, peer, 'wechat_send', args)
        check(binding?.receiveEvents && !binding.readOnly && admitted?.tool?.effect === 'write' && !admitted.tool.approval, denied)
        const requestId = 'wx:' + digest([rule.id, deliveryId])
        // Commit before handing a real message to WeChat. Losing its receipt must not send twice.
        if (!destinations.wakeCheck(deliveryId, true)) return { state: 'stopped' }
        const sent = await (repeated(peer, 'wechat', { name:'wechat_send', arguments:args }, requestId)
          ?? write(item, peer, admitted, args, requestId))
        let verified = false
        try {
          const value = JSON.parse(sent.content[0].text)
          verified = !sent.isError && (value.result ?? value).status === 'verified'
        } catch { /* no proof of delivery */ }
        audit(verified ? 'reply.verified' : 'reply.unknown', { pluginId:'wechat', peer:digest(peer) })
        return { state: verified ? 'verified' : 'unknown' }
      }
      case 'residentWechat': {
        const { op, companyId, serviceId, approvedBindingId, subscriptionId } = params
        check(typeof onResidentWechat === 'function' && isCompany(`company:${companyId}`) && id(serviceId), denied)
        if (op === 'owns') return { owned: policy.rules.some(r => residentRoute(r) && r.id === approvedBindingId && r.targetId === 'company:' + companyId) }
        if (op === 'list') {
          if (instances.get('wechat')?.state !== 'ready') return { bindings: [], reason: '微信插件尚未就绪，请确认源设备已登录并启用插件。' }
          const allowed = rule => residentRoute(rule) && rule.targetId === `company:${companyId}` && receives(policy, instances.get('wechat'), rule)
          if (!policy.rules.some(allowed)) return { bindings: [] }
          const { accounts } = await discover('wechat')
          const state = wechatState(), sourceDeviceId = deviceId(), assignments = wechatAssignments()
          const bindings = policy.rules.flatMap(rule => {
            if (!allowed(rule)) return []
            const { accountId, chatId, id: approvedBindingId } = rule
            const key = `wx-${digest([companyId, serviceId, approvedBindingId, sourceDeviceId]).slice(0, 48)}`
            const saved = state[key]
            const blocked = policy.rules.some(other => other.id !== rule.id && sameChat(other, rule)) &&
              assignments.states.get(rule.id) !== 'active'
            const available = saved && currentWechat(saved) && saved.expiresAt > now()
            const account = accounts.find(item => item.id === accountId)
            const resource = account?.resources.find(item => item.id === chatId)
            const name = displayText((resource?.label !== chatId && resource?.label) || bindingFor(policy, 'wechat', accountId, chatId)?.label, 80) || undefined
            const accountName = account?.label !== accountId ? displayText(account?.label, 80) || undefined : undefined
            return [{ accountId, accountName, chatId, name, approvedBindingId, sourceDeviceId,
              state: blocked ? 'disabled' : !saved ? 'available' : available ? saved.state : 'disabled',
              ...(saved && { subscriptionId: key, expiresAt: saved.expiresAt }) }]
          })
          return { bindings }
        }
        check(id(approvedBindingId), denied)
        const state = wechatState(), key = `wx-${digest([companyId, serviceId, approvedBindingId, deviceId()]).slice(0, 48)}`
        const before = state[key]
        if (op === 'activate') {
          check(before?.subscriptionId === subscriptionId && key === subscriptionId && before.state !== 'disabled' && before.expiresAt > now() && currentWechat(before), denied)
          writeFileAtomic(companyWechats, JSON.stringify({ ...state, [key]: { ...before, state: 'active' } }), 0o600)
          return { state: 'active', subscriptionId }
        }
        if (op === 'verifyReply' || op === 'verifyEvent') {
          check(before?.subscriptionId === subscriptionId && key === subscriptionId && before.state === 'active' && before.expiresAt > now() && currentWechat(before), denied)
          return before
        }
        if (op === 'disconnect') {
          check(before?.subscriptionId === subscriptionId && key === subscriptionId, denied)
          writeFileAtomic(companyWechats, JSON.stringify({ ...state, [key]: { ...before, state: 'disabled' } }), 0o600)
          return { state: 'disabled', subscriptionId }
        }
        check(op === 'connect', denied)
        const route = policy.rules.find(rule => residentRoute(rule) && rule.id === approvedBindingId && rule.targetId === `company:${companyId}`)
        check(route && (!before || before.state !== 'disabled' && before.expiresAt > now()), denied)
        const binding = before ?? { companyId, serviceId, approvedBindingId, subscriptionId: key, sourceDeviceId: deviceId(), state: 'active', ownerApproved: true,
          accountId: route.accountId, chatId: route.chatId, ...(route.chatId.endsWith('@chatroom') ? {} : { senderId: route.chatId }),
          notBefore: now(), expiresAt: now() + 30 * 86_400_000 }
        check(currentWechat(binding), denied)
        if (!before) {
          check(Object.keys(state).length < 256, '公司微信接入数量已满')
          writeFileAtomic(companyWechats, JSON.stringify({ ...state, [key]: { ...binding, state: 'pending' } }), 0o600)
        }
        return { ...binding, state: 'active', requiresActivation: true }
      }
      case 'next': {
        const given = await destinations?.companyNext(Array.isArray(params.except) ? params.except : [])
        return given ? { ...given, ...named(given.event.pluginId, given.event.accountId, given.event.chatId) } : null
      }
      case 'settled': return { settled: await destinations?.companySettled(params.deliveryId, params.taken === true) === true }
      // What could begin something in this company, and the plugins that have events but give it none yet.
      case 'offers': {
        const able = [...instances.values()].filter(({ manifest }) => policy.enabled.includes(manifest.id) && manifest.events.length), target = `company:${params.company}`
        const given = destinationPlan(policy).rules.filter(rule => rule.targetId === target)
        return { events: given.map(rule => ({ plugin: rule.pluginId, name: rule.name, text: rule.includeText, ...named(rule.pluginId, rule.accountId, rule.chatId) })),
          others: able.filter(({ manifest }) => !given.some(rule => rule.pluginId === manifest.id)).map(({ manifest }) => named(manifest.id).title) }
      }
      default: throw new Error(denied)
    }
  }
  function destinationPlan(settings) {
    const rules = settings.rules.filter(rule => {
      const item = instances.get(rule.pluginId)
      if (residentRoute(rule)) return false // This company route never writes an event to the generic delivery queue.
      return settings.enabled.includes(rule.pluginId) && item?.manifest.events.includes(rule.name) && receives(settings, item, rule)
    })
    const used = new Set(rules.map(rule => rule.targetId))
    return { rules, targets: settings.targets.filter(target => used.has(target.id)) }
  }
  async function startDestinations(plan) {
    if (!enabled() || stopped) return
    const epoch = generation
    destinations = await makeDestinations({ directory: join(directory,'routes'), ...plan,
      routerOptions: { reservedWechat: () => wechatAssignments().blocked, agentTargets: plan.targets },
      enabled: () => !stopped && generation === epoch && enabled() })
  }

  // ---- Starting, and changing what the person decided -----------------------------------------------------------

  async function load(next, { persisted = false } = {}) {
    beginTransition()
    try {
      await stopRuntime()
      const epoch = generation
      store = makeStore({ directory: join(directory, 'installed'), trustedKeys: { ...(resident ? {} : next.trustedKeys), ...builtinKeys } })
      unavailable = new Map()
      const manifests = store.list({ onUnavailable(key, { code } = {}) {
        if (!pluginId(key)) return
        unavailable.set(key, code === 'PLUGIN_UNTRUSTED_SIGNER' ? code : 'PLUGIN_INVALID_REVISION')
      } })
      for (const manifest of manifests) if (!unavailable.has(manifest.id) && !!manifest.resident !== !!resident) unavailable.set(manifest.id, 'PLUGIN_RESIDENT')
      policy = withoutAccess(next, unavailable)
      if (persisted && !isDeepStrictEqual(next, policy)) persist(policy)
      const active = new Set(enabled() ? policy.enabled : [])
      for (const manifest of manifests) {
        if (unavailable.has(manifest.id)) continue
        check(pluginId(manifest.id) && manifest.tools.every(t => t.name.startsWith(manifest.id + '_')), '保留的插件名或工具前缀无效')
        instances.set(manifest.id, { manifest, tools: [], resourceCapabilities: null, state: 'disabled', stop: new AbortController(), startedAt: now() })
      }
      await startDestinations(destinationPlan(policy))
      await Promise.all([...active].map(async key => {
        const item = instances.get(key)
        if (!item) return
        const { manifest } = item
        const log = logOf(key)
        item.state = 'starting'
        log.note(`启动 v${manifest.version}`)
        try {
          const verified = store.resolve(key, { pinLegacy: true })
          const { entry, publisher, usesLegacyPaths } = verified
          const explicitConfig = Object.hasOwn(policy.configs, key) ? policy.configs[key] : undefined
          const storage = pluginStorage(directory, key, verified, explicitConfig)
          item.runner = makeRunner({ manifest, entry, ...storage, ...resident?.runner,
            ...(hasResources(manifest) && { bindings: forPlugin(bindingsOf(policy, key)) }),
            verifyEntry: () => {
              if (stopped || generation !== epoch) return false
              const active = store.resolve(key)
              if (active?.entry !== entry || active.publisher !== publisher || active.usesLegacyPaths !== usesLegacyPaths) return false
              pluginStorage(directory, key, active, explicitConfig)
              return true
            },
            onStderr: chunk => log.stderr(chunk),
            onExit: ({ code, signal }) => log.note(generation !== epoch ? '已停止' : signal ? `进程意外结束（${signal}）` : `进程意外结束，退出码 ${code}`),
            onStatus: ({ state, tools, resources, code, reason, retryInMs }) => {
              if (state === 'ready') log.note('已就绪')
              if (state === 'backoff') log.note(`${code ?? 'PLUGIN_UNAVAILABLE'}：${reason ?? '插件中断'}，${Math.max(1, Math.round((retryInMs ?? 0) / 1000))} 秒后重试`)
              if (epoch !== generation) return
              item.state = state
              item.tools = state === 'ready' ? (tools ?? item.tools) : []
              item.resourceCapabilities = state === 'ready' ? (resources ?? item.runner?.resourceCapabilities?.() ?? null) : null
              item.problem = state === 'backoff' ? (pluginOwnerHint(code) ? code : item.problem ?? 'PLUGIN_BACKOFF') : undefined
              // Ready is also said again by the same process (refreshTools): it still has its subscriptions.
              item.run = state === 'ready' ? item.run ?? {} : undefined
              if (state !== 'ready') return
              void restoreSubscriptions(item)
              if (!transitioning) noticeTools()
            },
            onResourceNotification: notification => {
              if (generation !== epoch) return
              if (notification.method === UPDATED) {
                if (subscriptionTo(key, notification.uri)) notifyResource(key, UPDATED, notification.uri)
              } else if (notification.method === 'notifications/resources/list_changed') notifyResource(key, notification.method)
            },
            onEvent: async event => {
              if (!available() || generation !== epoch || !manifest.events.includes(event.name)) return false
              if (key === 'wechat' && event.name === 'message.received' && typeof onResidentWechat === 'function') {
                for (const binding of Object.values(wechatState())) {
                  if (binding.state !== 'active' || !currentWechat(binding)) continue
                  const sourceDeviceId = deviceId()
                  const envelope = companyWechatEventAtSource(binding, { pluginId: key, ...event }, { sourceDeviceId, now: now() })
                  if (!envelope) continue
                  const began = revision
                  const delivered = await onResidentWechat({ ...envelope, approvedBindingId: binding.approvedBindingId },
                    () => generation === epoch && currentWechat(binding) && binding.expiresAt > now() && wechatState()[binding.subscriptionId]?.state === 'active')
                  if (!['ignored', 'accepted'].includes(delivered?.state)) return false
                  // A grant changed mid-flight must not hand this event to a newly selected
                  // recipient. Otherwise continue to unrelated, non-Agent notification sinks.
                  if (revision !== began || generation !== epoch || !currentWechat(binding)) return true
                  break
                }
              }
              const routed = routedEvent(item, event)
              if (!routed) return true
              const result = await destinations?.publish({ ...routed, pluginId: key })
              // This plugin owns its inbound stream. An unselected or stale delivery must not
              // block newer messages or be delivered retroactively after a rule change.
              if (result?.accepted || result?.reason === 'expired') {
                if (result.queued && policy.rules.some(rule => rule.pluginId === key && isCompany(rule.targetId))) onCompanyEvent?.()
                audit(result.queued ? 'event.accepted' : 'event.skipped', { pluginId: key, event: digest(event.eventId), count: result.queued, reason:result.reason })
                return true
              }
              return false
            },
          })
          item.tools = await item.runner.start()
          item.resourceCapabilities = item.runner.resourceCapabilities?.() ?? null
          item.state = 'ready'
          item.problem = undefined
          if (!item.run) { item.run = {}; void restoreSubscriptions(item) }
        } catch (cause) {
          if (item.state !== 'backoff' && item.state !== 'ready') {
            item.state = 'failed'
            log.note(`没能启动：${cause?.code ?? ''} ${cause?.message ?? ''}`)
          }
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
    } finally { endTransition() }
  }
  function preparePolicy(value, approvedWake) {
    const next = checkPluginPolicy(value)
    // Configuration files and plugin settings sync may keep existing routes but may
    // never mint an automatic execution grant. Only an approved exact edit does so.
    for (const rule of next.rules.filter(r=>r.wake)) {
      check(rule.id===approvedWake || policy.rules.some(old=>isDeepStrictEqual(old,rule)),denied)
    }
    for (const rule of next.rules.filter(r => exactAgentSource(r, next.targets))) {
      const peers = next.rules.filter(r => sameSource(r, rule, next.targets))
      if (peers.length < 2) continue
      // Permit a legacy conflict to survive an unrelated edit, but never create
      // or expand one via bulk settings, plugin sync, or a local CLI route.
      check(policy.rules.some(old => isDeepStrictEqual(old, rule)), '重复的事件路由，请先确认此消息来源的唯一接收方')
    }
    for (const [key, bindings] of Object.entries(next.bindings)) {
      next.bindings[key] = bindings.map(binding => {
        const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
        const label = binding.label ?? before?.label
        const plain = { accountId: binding.accountId, resourceId: binding.resourceId, receiveEvents: binding.receiveEvents, ...(label && { label }) }
        if (binding.readOnly) return { ...plain, receiveEvents: false, readOnly: true }
        return binding.receiveEvents ? { ...plain, receiveSince: before?.receiveEvents ? before.receiveSince ?? now() : now() } : plain
      })
    }
    next.rules = next.rules.filter(rule => receives(next, instances.get(rule.pluginId), rule) &&
      (!rule.wake || bindingsOf(next,'wechat').some(b=>b.accountId===rule.accountId && b.receiveEvents && !b.readOnly)))
    return next
  }
  function persist(settings) { writeFileAtomic(file, JSON.stringify(settings, null, 2) + '\n') }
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
  async function switchPolicy(value, bindingItem, approvedWake) {
    const next = preparePolicy(value, approvedWake)
    const previous = policy
    if (isDeepStrictEqual(next, previous)) return
    const oldPlan = destinationPlan(previous), newPlan = destinationPlan(next)
    const routingChanged = !isDeepStrictEqual(oldPlan, newPlan)
    const runner = bindingItem?.runner, key = bindingItem?.manifest.id
    const before = runner ? forPlugin(bindingsOf(previous, key)) : []
    const after = runner ? forPlugin(bindingsOf(next, key)) : []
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
        error = '无法恢复之前的插件设置，已停止插件。请检查配置。'
        await stopRuntime().catch(() => {})
        audit('policy.rollback-failed')
      }
      throw cause
    } finally { endTransition() }
  }
  const start = () => serial(async () => {
    if (existsSync(file)) await load(checkPluginPolicy(JSON.parse(readFileSync(file,'utf8'))), { persisted:true })
    else await load(emptyPolicy())
  })
  /** The person allowed an Agent's writes with a plugin (bridge.js, after they confirmed on their account). Nothing running stops for it. */
  const admitWriter = ({ pluginId: key, peerId, scopes, by }) => serial(async () => {
    const item = instances.get(key)
    check(item && id(peerId) && Array.isArray(scopes), denied)
    // Only what they were asked about, and only as far as the plugin still declares it.
    const declared = standingScopes(item.manifest).filter(scope => scopes.includes(scope))
    check(declared.length, denied)
    const next = checkPluginPolicy({ ...policy, writers: [...policy.writers.filter(writer => writer.pluginId !== key || writer.peerId !== peerId),
      { pluginId: key, peerId, scopes: declared, at: new Date(now()).toISOString(), ...(by && { by: String(by) }) }] })
    persist(next)
    policy = next
    audit('write.allowed', { pluginId: key, peer: digest(peerId) })
    return { ok: true }
  })

  // ---- Requests -------------------------------------------------------------------------------------------------

  function description(peer) {
    if (!available() || !id(peer)) return []
    return [...instances.values()].flatMap(item => {
      const tools = offeredTools(item).map(tool => tool.name)
      const resources = item.state === 'ready' && item.resourceCapabilities ? item.resourceCapabilities : null
      return tools.length || resources ? [{ type: 'plugin:' + item.manifest.id, name: item.manifest.id, tools, ...(resources ? { resources } : {}) }] : []
    })
  }
  const told = cause => ({ isError:true, content:[{ type:'text', text:cause.message === denied ? denied : agentMessages[cause.code] ?? unfinished }] })
  /**
   * One MCP message of an Agent. A write that needs the person answers { ask } instead: bridge.js asks and calls again (`approval`).
   * `onWrite` hears that the plugin got the write, now or at an earlier request: whatever becomes of the answer, it may be done.
   */
  async function rpc(peerId, connector, message, { approval, directWatch = false, connectionId = '', onWrite } = {}) {
    check(available() && id(peerId) && message?.jsonrpc === '2.0' && typeof connector === 'string' && connector.startsWith('plugin:'), denied)
    const { method, params = {}, id: rpcId } = message
    if (rpcId === undefined) return null
    const key = connector.slice(7)
    if (key === 'events') {
      const routes = destinations
      if (method === 'events/cancel') {
        if (!id(params?.requestId)) return response(rpcId, { cancelled: false })
        const key = JSON.stringify([peerId, connectionId, params.requestId])
        const pending = eventWaits.get(key)
        if (pending) pending.stop.abort()
        else {
          // The original wait may still be in the asynchronous access check.
          if (cancelledWaits.size >= 128) cancelledWaits.delete(cancelledWaits.keys().next().value)
          cancelledWaits.set(key, now() + 60_000)
        }
        return response(rpcId, { cancelled: !!pending })
      }
      if (method === 'events/wait') {
        const key = JSON.stringify([peerId, connectionId, rpcId])
        const cancelledUntil = cancelledWaits.get(key)
        cancelledWaits.delete(key)
        if (cancelledUntil > now()) return response(rpcId, { cancelled: true })
        if (!routes?.wait || !id(rpcId) || !pluginId(params?.plugin) || eventWaits.has(key)) return response(rpcId, { refused: true })
        if (eventWaits.size >= 32 || [...eventWaits.values()].filter(wait => wait.peerId === peerId).length >= 8)
          return response(rpcId, { busy: true })
        const began = revision, stop = new AbortController()
        const signal = AbortSignal.any([stop.signal, policyLifetime.signal])
        eventWaits.set(key, { peerId, connectionId, stop })
        try {
          const delivery = await routes.wait(peerId, { plugin: params.plugin, name: params.name, timeoutMs: params.timeoutMs, signal })
          return response(rpcId, !signal.aborted && available() && began === revision && routes === destinations
            ? delivery : { cancelled: true })
        } finally { eventWaits.delete(key) }
      }
      if (method === 'events/next') {
        const began = revision
        const offered = await routes?.poll(peerId, {waitMs: params.waitMs, leaseMs: params.leaseMs})
        return response(rpcId, (available() && began === revision && routes === destinations && offered) || {idle:true})
      }
      if (method === 'events/ack') return response(rpcId, { accepted: !!(await routes?.ack(peerId, params.deliveryId)) })
      throw new Error(denied)
    }
    const requestId = method === 'tools/call' && id(params._meta?.['linxiq.com/requestId']) ? params._meta['linxiq.com/requestId'] : undefined
    // Before anything is awaited, so that two of the same request at once are told apart, and before the plugin has to
    // be there: after a restart it may not be yet.
    const earlier = requestId && repeated(peerId, key, params, requestId)
    if (earlier) onWrite?.()
    if (earlier) return response(rpcId, await Promise.resolve(earlier).catch(told))
    const item = instances.get(key)
    if (method === 'resources/unsubscribe' && pluginId(key)) {
      try { return response(rpcId, await unsubscribeResource(key, peerId, connectionId, params.uri)) }
      catch { return { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: unfinished } } }
    }
    check(item && item.state === 'ready' && (offeredTools(item).length || item.resourceCapabilities), denied)
    if (key==='wechat' && method==='wechat/watchEnd') {
      const entry=subscriptionTo(key,toLocalUri(params.uri,key,deviceId?.()))
      const subscriber=subscriberKeyOf(peerId,connectionId)
      if (entry?.reply?.subscriber===subscriber && entry.reply.watch===params.watch) delete entry.reply
      for (const [id,ask] of asks) if (entry && ask.entry===entry && ask.subscriber===subscriber && ask.watch===params.watch) asks.delete(id)
      return response(rpcId,{})
    }
    if (method === 'tools/list') return response(rpcId, { tools: offeredTools(item).map(({name, description, inputSchema, effect}) => ({name, description, inputSchema, ...(effect ? { annotations: { readOnlyHint: effect === 'read' } } : {})})) })
    if (method === 'initialize') return response(rpcId, { protocolVersion: '2025-06-18', capabilities:{ tools:{}, ...(item.resourceCapabilities ? { resources: item.resourceCapabilities } : {}) }, serverInfo:{name:key,version:item.manifest.version} })
    if (['resources/list', 'resources/templates/list', 'resources/read', 'resources/subscribe'].includes(method)) {
      if (!item.resourceCapabilities) {
        return { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: 'Plugin does not support MCP resources' } }
      }
      const began = revision
      const signal = AbortSignal.any([item.stop.signal, policyLifetime.signal])
      const hostDeviceId = deviceId?.()
      try {
        if (method === 'resources/list') {
          const listed = await item.runner.listResources({ cursor: params.cursor, signal })
          check(began === revision && available() && instances.get(key) === item, denied)
          const resources = listed.resources.filter(entry => readable(item, entry?.uri)).map(entry => obj(entry) ? { ...entry, uri: toGlobalUri(entry.uri, key, hostDeviceId) } : entry)
          const out = { resources, ...(listed.nextCursor !== undefined ? { nextCursor: listed.nextCursor } : {}) }
          check(Buffer.byteLength(JSON.stringify(out)) <= 3_500_000, '响应过大，请缩小查询范围')
          return response(rpcId, out)
        }
        if (method === 'resources/templates/list') {
          const listed = await item.runner.listResourceTemplates({ cursor: params.cursor, signal })
          check(began === revision && available() && instances.get(key) === item, denied)
          const resourceTemplates = listed.resourceTemplates.map(entry => obj(entry) ? { ...entry, uriTemplate: toGlobalUri(entry.uriTemplate, key, hostDeviceId) } : entry)
          return response(rpcId, { resourceTemplates, ...(listed.nextCursor !== undefined ? { nextCursor: listed.nextCursor } : {}) })
        }
        if (method === 'resources/read') {
          const localUri = chosenUri(item, params.uri)
          const read = await item.runner.readResource(localUri, { signal })
          check(began === revision && available() && instances.get(key) === item, denied)
          audit('resource.read', { pluginId: key, peer: digest(peerId) })
          const contents = read.contents.filter(part => readable(item, part?.uri ?? localUri)).map(part => obj(part) ? { ...part, uri: toGlobalUri(part.uri ?? localUri, key, hostDeviceId) } : part)
          const out = { contents }
          check(Buffer.byteLength(JSON.stringify(out)) <= 3_500_000, '响应过大，请缩小查询范围')
          return response(rpcId, out)
        }
        if (method === 'resources/subscribe') {
          chosenUri(item, params.uri)
          const out = await subscribeResource(item, peerId, connectionId, params.uri, signal)
          audit('resource.subscribed', { pluginId: key, peer: digest(peerId) })
          return response(rpcId, out)
        }
      } catch (cause) {
        audit('resource.refused', { pluginId: key, peer: digest(peerId), ...(cause?.code && { code: cause.code }) })
        const code = cause?.code === 'PLUGIN_INVALID_ARGUMENTS' ? -32602 : -32000
        return { jsonrpc: '2.0', id: rpcId, error: { code, message: cause?.message === denied ? denied : (agentMessages[cause?.code] ?? unfinished) } }
      }
    }
    check(method === 'tools/call' && typeof params.name === 'string', denied)
    try {
      const result = key==='wechat' && params.name==='wechat_watch_reply' && requestId ?
        await watchReply(item,peerId,connectionId,params.arguments??{},requestId,approval,onWrite,directWatch) :
        await invoke(item, peerId, params.name, params.arguments ?? {}, requestId ?? randomUUID(), approval, onWrite)
      return result.ask ? { ask: result.ask } : response(rpcId, result)
    } catch (cause) {
      audit('tool.refused', { pluginId:key, peer:digest(peerId), ...(cause.code && { code: cause.code }) })
      return response(rpcId, told(cause))
    }
  }
  async function status() {
    const plugins = [...instances.values()].map(({manifest,state,problem}) => ({
      id:manifest.id, ...(manifest.id === 'wechat' && { wechatBatch: true, wakeAgent:true }), managed:isManaged(manifest), accessRevision:policyStamp(), version:manifest.version, enabled:policy.enabled.includes(manifest.id), state, canRollback:canRollback(manifest.id), settings:true,
      ...(isV2(manifest) && { manifestVersion:2, title:displayText(manifest.title, 160) || manifest.id, resources:hasResources(manifest) }),
      ...(problem && { problem:pluginOwnerHint(problem) }), ...(manifest.resident && { resident:true }),
      tools:manifest.tools.map(({name,scope,effect,prepares,approval}) => ({name,scope,effect,...(prepares && {prepares}),...(approval && {approval})})), events:manifest.events,
    }))
    for (const [id, reason] of unavailable) plugins.push({ id, enabled:false, state:'unavailable', canRollback:canRollback(id), problem:pluginOwnerHint(reason) })
    const assignment = (() => { try { return Object.fromEntries(wechatAssignments().states) } catch { return {} } })()
    return { running:available(), accessRevision:policyStamp(), plugins, bindings:policy.bindings, writers:policy.writers, rules:policy.rules,
      wechatRouteStates: assignment, targets:policy.targets.map(({id,type}) => ({id,type})),
      diagnostics:{ ...(error && { error }), events:await destinations?.status() } }
  }
  function canRollback(key) {
    try { return store?.canRollback?.(key) === true } catch { return false }
  }
  async function discover(key, wake = false, directory = false) {
    const item = instances.get(key)
    if (unavailable.has(key)) throw pluginOwnerError(unavailable.get(key))
    check(hasResources(item?.manifest), '此插件没有可选择的内容')
    const bindings = forPlugin(bindingsOf(policy, key))
    if (!available() || item.state !== 'ready') {
      const state = !available() ? 'PLUGIN_PAUSED' : item.problem ?? (item.state === 'disabled' ? 'PLUGIN_ENABLE_FIRST' : 'PLUGIN_STARTING')
      return { accounts: [], bindings, diagnostics: [pluginOwnerHint(state)] }
    }
    // A window is woken only after the plugin said its application's window is hidden.
    if (wake) check(hidden.has(key), '请先检测目标应用的窗口状态，再唤醒。')
    const began = revision
    let result
    try { result = discoveredResources(await item.runner.resources(wake ? { wake:true } : {}), directory) }
    catch (cause) { result = { accounts: [], diagnostics: [pluginOwnerHint(cause?.code) ?? pluginOwnerHint('PLUGIN_RESOURCE_UNAVAILABLE')] } }
    if (!available() || began !== revision || instances.get(key) !== item) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
    const isHidden = result.diagnostics?.includes(pluginOwnerHint('APP_HIDDEN')) === true
    if (isHidden) hidden.add(key)
    else hidden.delete(key)
    return { ...result, bindings, ...(isHidden && { hidden: true }) }
  }
  /** Resources named by the person, checked against what the plugin finds now; those chosen before need not be there. */
  async function verifyBindings(key, resources) {
    const isNew = binding => {
      const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
      return !before || binding.receiveEvents && !before.receiveEvents || before.readOnly && binding.readOnly !== true
    }
    const offered = new Map()
    if (resources.some(isNew)) {
      const { accounts } = await discover(key)
      for (const account of accounts) for (const resource of account.resources) offered.set(resourceKey({ accountId: account.id, resourceId: resource.id }), resource)
      if (!resources.filter(isNew).every(binding => offered.has(resourceKey(binding)))) throw pluginOwnerError('PLUGIN_RESOURCE_STALE')
    }
    return resources.map(binding => {
      const live = offered.get(resourceKey(binding)), before = bindingFor(policy, key, binding.accountId, binding.resourceId)
      const readOnly = binding.readOnly === true || (live ? live.readOnly : before?.readOnly)
      if (readOnly && binding.receiveEvents) throw pluginOwnerError('APP_WINDOW_READ_ONLY')
      return { accountId:binding.accountId, resourceId:binding.resourceId, receiveEvents:binding.receiveEvents,
        ...(live?.label && { label:live.label }), ...(readOnly && { readOnly:true }) }
    })
  }

  // ---- Settings pages -------------------------------------------------------------------------------------------

  function settingsContext(raw) {
    const peers = Array.isArray(raw?.peers)
      ? raw.peers.filter(p => obj(p) && id(p.id)).slice(0, 256).map(p => ({ id: p.id, name: displayText(p.name, 128) || p.id }))
      : []
    const companies = Array.isArray(raw?.companies) ? raw.companies.filter(one => obj(one) && isCompany(`company:${one.id}`)).slice(0, 64) : []
    return { peers, targets: [...policy.targets.map(({ id: tid, type }) => ({ id: tid, type })),
      ...companies.map(one => ({ id: `company:${one.id}`, type: 'company', name: displayText(one.name, 60) || 'AI 公司' }))] }
  }
  /**
   * What a plugin's own page decided about its resources and where its events go. Returns what the person has to know when
   * not all of it could be kept: the page opens all the same, or they could not set it right there.
   */
  function expandsAccess(key, next) {
    return bindingsOf(next, key).some(binding => {
      const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
      return !before || (binding.receiveEvents && !before.receiveEvents) || (binding.readOnly !== true && before.readOnly === true)
    }) || next.rules.some(rule => rule.pluginId === key && !policy.rules.some(before =>
      ['id', 'pluginId', 'name', 'accountId', 'chatId', 'targetId', 'fallback'].every(field => before[field] === rule[field]) &&
      (!rule.includeText || before.includeText)))
  }
  async function applyPluginSync(item, result, central) {
    if (!obj(result?.sync)) return
    const key = item.manifest.id
    const next = structuredClone(policy)
    let problem
    if (Array.isArray(result.sync.bindings)) {
      try {
        const bindings = checkBindings(result.sync.bindings).map(binding => {
          const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
          return central && before?.readOnly ? { ...binding, readOnly: true, receiveEvents: false } : binding
        })
        if (bindings.length) next.bindings[key] = bindings
        else delete next.bindings[key]
      } catch {
        audit('settings.sync-refused', { pluginId: key, count: result.sync.bindings.length })
        problem = '这个插件登记的内容太多或写法不对，灵栖没有保存这份名单，还按之前的来。新加的内容可能收不到通知，请更新插件。'
      }
    }
    if (Array.isArray(result.sync.routes)) {
      const targetIds = new Set(next.targets.map(t => t.id))
      // A settings refresh may replace only the plugin's own routes. The exact resident
      // grants belong to the permission center and cannot be minted or replaced by sync.
      next.rules = next.rules.filter(r => r.pluginId !== key || residentRoute(r) || exactAgentSource(r, next.targets))
      const protectedRoutes = new Set(next.rules.filter(residentRoute).map(r => digest(ruleScope(r))))
      const isRoute = route => obj(route) && id(route.id) && !route.id.startsWith('resident-wx-') &&
        !protectedRoutes.has(digest(ruleScope({ ...route, pluginId: key }))) && item.manifest.events.includes(route.name) &&
        id(route.accountId) && id(route.chatId) && id(route.targetId) &&
        (route.targetId === 'drop' || route.targetId.startsWith('peer:') || isCompany(route.targetId) || targetIds.has(route.targetId))
      const routes = result.sync.routes.filter(isRoute).slice(0, 512)
      // Its author would never see why these events go nowhere.
      const skipped = result.sync.routes.length - routes.length
      if (skipped) logOf(key).note(`设置页带回的事件去向有 ${skipped} 条没有保存：name 要是清单 events 里的事件名，targetId 要存在，最多 512 条`)
      for (const route of routes) {
        const incoming = { ...route, pluginId: key }
        if (exactAgentSource(incoming, next.targets) && policy.rules.some(r => sameSource(r, incoming))) continue
        next.rules.push({ id: route.id, pluginId: key, name: route.name, accountId: route.accountId, chatId: route.chatId, targetId: route.targetId,
          includeText: route.includeText === true, ...(route.fallback === true && { fallback: true }) })
      }
    }
    if (central && expandsAccess(key, next)) {
      audit('settings.sync-refused', { pluginId: key })
      return '插件提出了新的资源或转发权限，未应用。请到 Remote 的权限中心 → 插件授权。'
    }
    const before = forPlugin(bindingsOf(policy, key))
    await switchPolicy(next)
    const after = forPlugin(bindingsOf(policy, key))
    if (!hasResources(item.manifest) || isDeepStrictEqual(before, after)) return problem
    // The plugin is running with the bindings it started with. These are its own decision: they stay saved whatever it answers.
    try { await item.runner.bind(after) } catch {
      audit('settings.bind-failed', { pluginId: key })
      problem ??= '已保存，但插件没有应答，新的设置可能还没生效。请停用再启用这个插件。'
    }
    return problem
  }
  async function settingsPage(action, params) {
    const key = params.id
    const item = instances.get(key)
    if (unavailable.has(key)) throw pluginOwnerError(unavailable.get(key))
    if (!item) throw pluginOwnerError('PLUGIN_SETTINGS_UNAVAILABLE')
    if (!available() || item.state !== 'ready') {
      throw pluginOwnerError(!available() ? 'PLUGIN_PAUSED' : item.problem ?? (item.state === 'disabled' ? 'PLUGIN_ENABLE_FIRST' : 'PLUGIN_STARTING'))
    }
    const context = settingsContext(params.context)
    const own = hasSettings(item.manifest), managed = isManaged(item.manifest)
    let change = action === 'settingsSet' ? params.change : undefined
    if (change !== undefined) check(obj(change), '设置内容无效')
    let found, notice
    if (managed) found = await discover(key, change?.action === 'linxiq:wake')
    if (change && isHostChange(change)) {
      if (!['linxiq:refresh', 'linxiq:wake'].includes(change.action)) {
        const next = applyHostChange({ manifest: item.manifest, policy, found: found ?? { accounts: [] }, context, change, now })
        if (params.centralAccess === true && expandsAccess(key, next)) throw Object.assign(new Error('请到 Remote 的权限中心 → 插件授权，扩大访问范围'), { code: 'PERMISSION_CENTER_REQUIRED' })
        await switchPolicy(next, item)
        audit('settings.changed', { pluginId: key })
        notice = change.action === 'linxiq:revoke' ? '已收回。这个 Agent 下次执行写操作时会再问你。' : '已保存。'
      }
      change = undefined
    } else if (change && !own) throw pluginOwnerError('PLUGIN_SETTINGS_INVALID')
    let page
    if (own) {
      const began = revision
      const result = change ? await item.runner.settingsSet(change, context) : await item.runner.settingsGet(context)
      if (!available() || began !== revision || instances.get(key) !== item) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      const problem = await applyPluginSync(item, result, params.centralAccess === true)
      if (change && typeof item.runner?.refreshTools === 'function') {
        try {
          const refreshed = await item.runner.refreshTools()
          if (Array.isArray(refreshed) && instances.get(key) === item && item.state === 'ready') { item.tools = refreshed; noticeTools() }
        } catch { /* Keep previous tool snapshot if refresh races with shutdown. */ }
      }
      const { sync, ...rest } = result
      page = ownPage({ ...rest, ...(problem && { warning: [problem, rest.warning].filter(text => typeof text === 'string').join(' ') }) })
    } else page = managed ? managedPage({ manifest: item.manifest, policy, found, context }) : plainPage(item.manifest)
    return { ...page, ...(notice && { notice }), sections: [...page.sections.slice(0, 15), ...sharedSections({ manifest: item.manifest, policy, context })] }
  }

  // ---- The person's own actions (the plugin center and `linxiq plugin`) -------------------------------------------

  async function install(action, params) {
    let key = params.id, expectedDigest, keeps = action === 'rollback' && !unavailable.has(params.id)
    let next = structuredClone(policy)
    if (action === 'install') {
      check(typeof params.sourceDir === 'string' && isAbsolute(params.sourceDir))
      const inspected = store.inspect(params.sourceDir, { receipt:true })
      key = inspected.manifest.id
      expectedDigest = inspected.digest
      if (!!inspected.manifest.resident !== !!resident) throw pluginOwnerError(resident ? 'PLUGIN_NOT_RESIDENT' : 'PLUGIN_RESIDENT')
      check(pluginId(key) && inspected.manifest.tools.every(t => t.name.startsWith(key + '_')), '插件名或工具前缀不合法')
      // The same publisher's other version keeps what the person decided. A write scope it adds is asked when first used.
      keeps = !unavailable.has(key) && store.samePublisher?.(key, params.sourceDir, expectedDigest) === true
    } else check(pluginId(key))
    if (action === 'rollback' && !canRollback(key)) throw pluginOwnerError('PLUGIN_NO_ROLLBACK')
    if (!keeps) {
      const known = instances.has(key) || unavailable.has(key)
      next = withoutAccess(next, new Set([key]))
      if (action !== 'install' || known) delete next.configs[key]
      // Persist deny-first so a crash between the package and policy writes cannot give another
      // publisher's binary the access of the one before it.
      await save(next)
    }
    if (action === 'install') store.install(params.sourceDir,{expectedId:key,expectedDigest})
    else if (action === 'rollback') store.rollback(key)
    else store.remove(key)
    await load(policy, { persisted:true })
    audit('plugin.' + action,{pluginId:key})
    return {ok:true,id:key,...(keeps && {kept:true})}
  }
  function editRoute(next, action, params) {
    check(id(params.id))
    if (params.replace !== undefined && !(action === 'route' && params.centralAccess === true && exactAgentSource(params, next.targets)))
      throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
    if (action === 'route' && exactAgentSource(params, next.targets)) {
      const previous = next.rules.filter(r => sameSource(r, params, next.targets))
      if (params.replace !== undefined) {
        const ids = params.replace
        if (!Array.isArray(ids) || ids.length > 128 || !ids.every(id) || new Set(ids).size !== ids.length)
          throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
        if (ids.length !== previous.length || previous.some(r => !ids.includes(r.id)) ||
            ids.length && (!params.expectedRevision || params.expectedRevision !== policyStamp()))
          throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      } else if (previous.some(r => r.id !== params.id || r.targetId !== params.targetId)) {
        throw Error('重复的事件路由，请先确认此消息来源的唯一接收方')
      }
      // Mutate only the candidate. switchPolicy will persist the whole change
      // once and restore the old policy if starting the destination fails.
      if (params.replace?.length) {
        check(!next.rules.some(r => r.id === params.id), '已有同编号的转发')
        next.rules = next.rules.filter(r => !sameSource(r, params, next.targets))
      }
    }
    if (action === 'unroute' && params.centralAccess === true) {
      check(!next.rules.some(rule => rule.id === params.id && rule.pluginId !== params.pluginId), '没有这项插件转发')
    }
    if (action === 'route' && isWake(params.targetId)) check(params.centralAccess === true && validWake(params.wake), denied)
    if (action === 'route' && params.id.startsWith('resident-wx-')) check(params.centralAccess === true && residentRoute(params), denied)
    if (action === 'route' && params.centralAccess === true) check(!next.rules.some(rule => rule.id === params.id), '已有同编号的转发')
    next.rules = next.rules.filter(r => r.id !== params.id)
    if (action === 'route') {
      const item = instances.get(params.pluginId)
      check(item?.manifest.events.includes(params.name),'未声明的事件')
      if (!receives(policy, item, params)) throw pluginOwnerError('PLUGIN_RECEIVE_FIRST')
      if (params.centralAccess === true) {
        check(params.targetId === 'drop' || residentRoute(params) || (isWake(params.targetId) && validWake(params.wake)) || /^peer:[^\s]{1,251}$/.test(params.targetId) || next.targets.some(t => t.id === params.targetId), '没有这个接收方')
        const { centralAccess: _internal, id, pluginId, name, accountId, chatId, targetId, includeText } = params
        if (isWake(targetId)) {
          check(bindingsOf(policy,'wechat').some(b => b.accountId === accountId && b.receiveEvents && !b.readOnly), '请先开启微信新消息报告')
        }
        next.rules.push({ id, pluginId, name, accountId, chatId, targetId, includeText, ...(params.wake && { wake:params.wake }) })
      } else next.rules.push(params)
    }
  }
  async function admin(action, params = {}) {
    check(!stopped && obj(params))
    if (action === 'status') return status()
    if (action === 'resources' && params.directory === true) {
      return lookupPluginDirectory(params.id, await discover(params.id, false, true))
    }
    if (action === 'resources') return discover(params.id, params.wake === true)
    if (action === 'logs') {
      check(pluginId(params.id) && (instances.has(params.id) || unavailable.has(params.id)), '未安装此插件')
      const log = logOf(params.id)
      return { id: params.id, text: log.tail(), file: log.file }
    }
    if (action === 'settingsGet' || action === 'settingsSet') return serial(() => settingsPage(action, params))
    return serial(async () => {
      check(!stopped)
      if (params.centralAccess === true && params.expectedRevision !== undefined && policyStamp() !== params.expectedRevision)
        throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      const next = structuredClone(policy)
      let key = params.id, bindingItem
      switch (action) {
        case 'configure': {
          check(typeof params.file === 'string' && isAbsolute(params.file))
          const configured = checkPluginPolicy(JSON.parse(readFileSync(params.file, 'utf8').replace(/^﻿/, '')))
          for (const [key, bindings] of Object.entries(configured.bindings)) {
            if (hasResources(instances.get(key)?.manifest)) configured.bindings[key] = await verifyBindings(key, bindings)
          }
          // Who may write is the person's answer on their account alone (admitWriter): what a file says of it counts for
          // nothing, since an Agent that may run commands here can write one.
          configured.writers = policy.writers
          await save(configured)
          audit('policy.changed')
          return { ok:true }
        }
        case 'install':
        case 'remove':
        case 'rollback':
          return install(action, params)
        case 'trust':
          check(/^[A-Za-z0-9_-]{1,128}$/.test(params.keyId) && /^-----BEGIN PUBLIC KEY-----\r?\n/.test(params.publicKey), '发布者的密钥 ID 或公钥无效')
          if (next.trustedKeys[params.keyId] === params.publicKey) return { ok:true }
          next.trustedKeys[params.keyId] = params.publicKey
          await save(next)
          audit('publisher.trusted', { keyId: params.keyId })
          return { ok:true }
        case 'enable':
        case 'disable':
          if (action === 'enable' && unavailable.has(key)) throw pluginOwnerError(unavailable.get(key))
          check(instances.has(key), '未安装此插件')
          next.enabled = next.enabled.filter(k => k !== key)
          if (action === 'enable') next.enabled.push(key)
          break
        case 'bind': {
          const item = instances.get(key)
          check((available() || params.centralAccess === true && params.restrictAccess === true) && hasResources(item?.manifest), '此插件没有可选择的内容')
          bindingItem = item
          let resources = params.centralAccess === true && Array.isArray(params.resources)
            ? checkBindings(params.resources.map(({ accountId, resourceId, readOnly, receiveEvents }) =>
              ({ accountId, resourceId, receiveEvents, ...(readOnly === true && { readOnly: true }) })), true) : checkBindings(params.resources)
          // A queued revocation remains safe even if the resource policy changed while this device was offline.
          if (params.centralAccess === true && params.restrictAccess === true) {
            const wanted = new Map(resources.map(item => [resourceKey(item), item]))
            resources = bindingsOf(policy, key).flatMap(item => {
              const kept = wanted.get(resourceKey(item))
              if (!kept) return []
              const readOnly = item.readOnly === true || kept.readOnly === true
              return [{ ...item, receiveEvents: !readOnly && item.receiveEvents && kept.receiveEvents, ...(readOnly && { readOnly: true }) }]
            })
          }
          if (resources.length) next.bindings[key] = await verifyBindings(key, resources)
          else delete next.bindings[key]
          if (params.centralAccess === true) next.rules = next.rules.filter(rule => rule.pluginId !== key || receives(next, item, rule))
          break
        }
        case 'revoke':
          key = params.pluginId
          check(params.centralAccess === true || next.writers.some(writer => writer.pluginId === key && writer.peerId === params.peerId), '没有这项写操作授权')
          next.writers = next.writers.filter(writer => writer.pluginId !== key || writer.peerId !== params.peerId)
          break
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
          editRoute(next, action, params)
          key = undefined
          break
        case 'wechatBatch': {
          const rows = params.routes
          if (key !== 'wechat' || params.centralAccess !== true || !params.expectedRevision || !Array.isArray(rows) ||
              !rows.length || rows.length > 12 || !policy.enabled.includes('wechat') ||
              new Set(rows.map(row => row?.chatId)).size !== rows.length) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
          // A delayed approval must still match live resources, including
          // plugins that administer their own account bindings.
          const directory = lookupPluginDirectory('wechat', await discover('wechat', false, true))
          for (const row of rows) {
            if (!obj(row) || !id(row.id) || !residentRoute(row) || row.targetId !== rows[0].targetId ||
                row.accountId !== rows[0].accountId || !Array.isArray(row.replace)) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
            if (!directory.items.some(r => r.accountId === row.accountId && r.resourceId === row.chatId))
              throw pluginOwnerError('PLUGIN_RESOURCE_STALE')
            editRoute(next, 'route', { ...row, centralAccess: true, expectedRevision: params.expectedRevision })
          }
          if (next.rules.length > 128) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
          break
        }
        default: throw new Error(denied)
      }
      if (action === 'enable' || action === 'disable') await save(next)
      else await switchPolicy(next, bindingItem, action==='route' && params.centralAccess===true && params.wake ? params.id : undefined)
      audit('plugin.' + action, { pluginId:key })
      return { ok:true, ...(key && {id:key}) }
    })
  }
  const running = key => { const item = instances.get(key); return available() && item?.state === 'ready' ? item.runner : undefined }
  return { start, admin, admitWriter,
    has: key => instances.has(key) || unavailable.has(key),
    running: key => !!running(key),
    /** linxiq's own requests and notifications to a resident program (linxiq/<name>). */
    ask: async (key, name, params, options) => {
      const runner = running(key)
      if (!runner) throw pluginOwnerError('PLUGIN_STARTING')
      return runner.ask(name, params, options)
    },
    tell: (key, name, params) => running(key)?.tell(name, params) === true,
    /** Something waits for a company now (bridge.js looks with every pulse, in case it was not told). */
    wakeDue: () => available() && destinations?.wakeDue?.() === true,
    companyDue: () => available() && destinations?.companyDue?.() === true, companyEvents,
    rpc, peerClosed, revokePeerSubscriptions, unsubscribe, adoptSubscriptions, tellNotices, description, status, policyStamp,
    subscriptionCount: () => totalSubscriptions,
    matchesCatalog: (key, sha256) => store?.matchesArchive?.(key, sha256) === true,
    publisherOf: key => { try { return store?.resolve(key)?.publisher } catch { return undefined } },
    async close() { stopped = true; notices.clear(); await serial(stopRuntime) } }
}
