/**
 * The signed plugin runtime runs in the interactive user's session, including on a service install.
 * It has no control-pipe endpoint of its own. Events leave through explicit, exact local routes.
 */
import { mkdirSync, readFileSync, existsSync, appendFileSync, statSync, renameSync } from 'node:fs'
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
const isV2 = manifest => manifest?.manifestVersion === 2
const hasResources = manifest => isV2(manifest) && manifest.resources === true
const resourcesOf = (policy, key) => Object.hasOwn(policy.bindings, key) ? policy.bindings[key] : []
const resourceKey = ({ accountId, resourceId }) => JSON.stringify([accountId, resourceId])
const bindingFor = (policy, key, accountId, resourceId) => resourcesOf(policy, key).find(binding =>
  binding.accountId === accountId && binding.resourceId === resourceId)
const visibleBindings = bindings => bindings.map(({ accountId, resourceId, receiveEvents }) => ({ accountId, resourceId, receiveEvents }))

function checkedBindings(value, persisted = false) {
  check(Array.isArray(value) && value.length <= 512, '插件资源绑定无效')
  const fields = ['accountId', 'resourceId', 'receiveEvents', ...(persisted ? ['receiveSince'] : [])]
  check(value.every(binding => obj(binding) && Object.keys(binding).every(field => fields.includes(field)) &&
    id(binding.accountId) && id(binding.resourceId) && typeof binding.receiveEvents === 'boolean' &&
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
    })
    return { id: account.id, label: displayText(account.label, 160) || account.id, status: displayText(account.status, 48), resources }
  })
  const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics.slice(0, 32).map(value => displayText(value, 240)).filter(Boolean) : []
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
    check(obj(value) && Object.keys(value).every(field => ['id','pluginId','name','accountId','chatId','targetId','includeText','contains','senderId'].includes(field)),
      '事件规则含不支持的过滤条件')
    const r = normalizeRule(value)
    check(r && pluginId(r.pluginId) && (targets.has(r.targetId) || r.targetId.startsWith('peer:')), '事件范围无效或目标未配置')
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

/** Only the owner's local control surface can change this policy. No permit or plugin provided by a peer is trusted. */
export function createPluginHost({ directory, enabled = () => true, now = Date.now,
  makeDestinations = createDestinations, makeRunner = createPluginRunner, makeStore = createPluginStore, builtinKeys = {} }) {
  const file = join(directory, 'policy.json')
  const data = join(directory, 'data')
  const auditFile = join(directory, 'activity.ndjson')
  let policy = neutral(), store, destinations, generation = 0, stopped = false
  let instances = new Map(), drafts = new Map(), transitioning = false, error
  let revision = 0, failedClosed = false
  const instanceId = randomUUID()
  const policyStamp = () => available() ? instanceId + '/' + revision : null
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
  const receives = (settings, item, accountId, resourceId) => !hasResources(item?.manifest) ||
    bindingFor(settings, item.manifest.id, accountId, resourceId)?.receiveEvents === true
  const instanceTools = (item, peer) => item.tools.filter(t => (t.effect !== 'write' || declaredWrite(item, t.name)) && policy.grants.some(g =>
    g.peerId === peer && g.pluginId === item.manifest.id && bound(item, g.accountId, g.chatId) &&
    (!g.expiresAt || Date.parse(g.expiresAt) > now()) && g.scopes.includes(t.scope)))
  function allowed(item, peer, name, args) {
    const tool = item?.tools.find(t => t.name === name)
    if (!available() || !item || instances.get(item.manifest.id) !== item || !tool || !id(peer)) return undefined
    const address = callAddress(item, args)
    if (!address || !bound(item, address.accountId, address.resourceId)) return undefined
    const granted = policy.grants.some(g => g.peerId === peer && g.pluginId === item.manifest.id &&
      g.accountId === address.accountId && g.chatId === address.resourceId && g.scopes.includes(tool.scope) &&
      (!g.expiresAt || Date.parse(g.expiresAt) > now()))
    return granted ? { tool, address } : undefined
  }
  function allowedEvent(item, event) {
    if (!isV2(item.manifest)) return event
    const address = resourceAddress(event.accountId, event.resourceId, event.chatId)
    if (!address) return null
    if (hasResources(item.manifest)) {
      const binding = bindingFor(policy, item.manifest.id, address.accountId, address.resourceId)
      const timestamp = Date.parse(event.timestamp)
      if (!binding?.receiveEvents || !Number.isFinite(timestamp) || timestamp < (binding.receiveSince ?? item.startedAt)) return null
    }
    const { resourceId, ...fields } = event
    return { ...fields, chatId: address.resourceId }
  }
  function destinationPlan(settings) {
    const rules = settings.rules.filter(rule => {
      const item = instances.get(rule.pluginId)
      return settings.enabled.includes(rule.pluginId) && item?.manifest.events.includes(rule.name) &&
        receives(settings, item, rule.accountId, rule.chatId)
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
  async function load(next) {
    beginTransition()
    try {
      await stopRuntime()
      policy = next
      const epoch = generation
      store = makeStore({ directory: join(directory, 'installed'), trustedKeys: { ...next.trustedKeys, ...builtinKeys } })
      const active = new Set(enabled() ? next.enabled : [])
      for (const manifest of store.list()) {
        check(pluginId(manifest.id) && manifest.tools.every(t => t.name.startsWith(manifest.id + '_')), '保留的插件名或工具前缀无效')
        instances.set(manifest.id, { manifest, tools: [], state: 'disabled', stop: new AbortController(), startedAt: now() })
      }
      await startDestinations(destinationPlan(next))
      await Promise.all([...active].map(async key => {
        const item = instances.get(key)
        if (!item) return
        const { manifest } = item
        const { entry } = store.resolve(key)
        item.state = 'starting'
        try {
          const configFile = Object.hasOwn(next.configs, key) ? next.configs[key] : join(directory,'config',key + '.json')
          item.runner = makeRunner({ manifest, entry, configFile, home: join(data, key),
            ...(hasResources(manifest) && { bindings: visibleBindings(resourcesOf(next, key)) }),
            verifyEntry: () => !stopped && generation === epoch && store.resolve(key)?.entry === entry,
            onStatus: ({ state, tools }) => {
              if (epoch !== generation) return
              item.state = state
              item.tools = state === 'ready' ? (tools ?? item.tools) : []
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
        } catch { item.state = 'failed'; audit('plugin.failed', { pluginId: key }) }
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
      next.bindings[key] = visibleBindings(bindings).map(binding => {
        if (!binding.receiveEvents) return binding
        const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
        return { ...binding, receiveSince: before?.receiveEvents ? before.receiveSince ?? now() : now() }
      })
    }
    next.grants = next.grants.filter(g => !hasResources(instances.get(g.pluginId)?.manifest) || bindingFor(next, g.pluginId, g.accountId, g.chatId))
    next.rules = next.rules.filter(r => !hasResources(instances.get(r.pluginId)?.manifest) || bindingFor(next, r.pluginId, r.accountId, r.chatId)?.receiveEvents)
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
      persist(next)
    } catch (cause) {
      await load(previous).catch(() => {})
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
    if (existsSync(file)) await load(checkPluginPolicy(JSON.parse(readFileSync(file,'utf8'))))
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
    chatId: d.chatId, ...(d.modern && { tool: d.name, resourceId: d.chatId }), text: d.text, expiresAt: new Date(d.until).toISOString() })
  const draftBinding = draft => digest([draft.challenge, publicDraft(draft)])
  function getDraft(key) {
    expire()
    const d = drafts.get(key)
    check(d?.pending && available() && allowed(instances.get(d.pluginId), d.peerId, d.name, d.args), '操作已失效或权限已撤销')
    return d
  }
  function declaredWrite(item, name) {
    return item.manifest.tools.find(tool => tool.name === name && tool.effect === 'write' &&
      (!isV2(item.manifest) || tool.approval === 'draft'))
  }
  async function invoke(item, peer, name, args, requestId, approved = false) {
    const access = allowed(item, peer, name, args)
    check(access, denied)
    const { tool, address } = access
    const { accountId, resourceId } = address
    const key = item.manifest.id
    const auditMeta = { pluginId: key, peer: digest(peer), tool: name, resource: digest([accountId, resourceId]) }
    if (tool.effect === 'write') check(declaredWrite(item, name), denied)
    if (tool.effect === 'write' && !approved) {
      // Untrusted requests can request a preview; a device call can never approve itself.
      expire()
      const d = drafts.get(args.operation_id)
      const fields = ['operation_id', 'account_id', 'chat_id', ...(isV2(item.manifest) ? ['resource_id'] : [])]
      check(d && d.pluginId === key && d.peerId === peer && name === d.name &&
        accountId === d.accountId && resourceId === d.chatId && Object.keys(args).every(field => fields.includes(field)), '请先生成当前账号和会话的草稿')
      if (!d.pending) {
        d.pending = true
        d.until = Math.min(d.until, now() + 120_000)
        audit('approval.requested', { ...auditMeta, id: d.id })
      }
      return toolText({ status: 'pending_approval', operation_id: d.id, expires_at: new Date(d.until).toISOString() })
    }
    const began = revision
    const signal = AbortSignal.any([item.stop.signal, policyLifetime.signal])
    const result = await item.runner.call(name, resourceArgs(item, tool, args, address), { caller: peer, approved, requestId, signal })
    check(began === revision && allowed(item, peer, name, args), denied)
    check(Buffer.byteLength(JSON.stringify(result)) <= 3_500_000, '响应过大，请缩小查询范围')
    // Never return arbitrary plugin _meta to a controller (task invitations, handoff tickets, etc.).
    const content = result.content?.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => ({type:'text',text:c.text})) ?? []
    if (!content.length && result.structuredContent) content.push({ type:'text', text:JSON.stringify(result.structuredContent) })
    check(content.length > 0, '插件没有返回文本结果')
    const prepares = isV2(item.manifest)
      ? item.manifest.tools.find(definition => definition.name === name)?.prepares
      : (name === key + '_prepare_text' ? key + '_send_message' : undefined)
    if (!result.isError && prepares && tool.effect === 'read') {
      check(declaredWrite(item, prepares), denied)
      expire()
      const structuredPreview = isV2(item.manifest) && obj(result.structuredContent) ? result.structuredContent : undefined
      const preview = structuredPreview ?? JSON.parse(content[0].text)
      const previewAddress = callAddress(item, preview)
      check(id(preview.operation_id) && !drafts.has(preview.operation_id) && drafts.size < 128 &&
        previewAddress?.accountId === accountId && previewAddress.resourceId === resourceId &&
        typeof args.text === 'string' && preview.text === args.text && args.text.trim() && args.text.length <= 4096, '预览与原请求不一致')
      drafts.set(preview.operation_id, { id: preview.operation_id, pluginId: key, name: prepares, peerId: peer,
        accountId, chatId: resourceId, modern: isV2(item.manifest), text: args.text, pending: false, until: now() + 15 * 60_000,
        challenge: randomUUID(),
        args: { operation_id: preview.operation_id, account_id: accountId, [isV2(item.manifest) ? 'resource_id' : 'chat_id']: resourceId } })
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
    return { running:available(), plugins:[...instances.values()].map(({manifest,state}) => ({
      id:manifest.id, version:manifest.version, enabled:policy.enabled.includes(manifest.id), state,
      ...(isV2(manifest) && { manifestVersion:2, title:displayText(manifest.title, 160) || manifest.id, resources:hasResources(manifest) }),
      tools:manifest.tools.map(({name,scope,effect}) => ({name,scope,effect})), events:manifest.events,
    })), grants:policy.grants, rules:policy.rules, targets:policy.targets.map(({id,type}) => ({id,type})),
    pending:[...drafts.values()].filter(d => d.pending).map(publicDraft),
    diagnostics:{ ...(error && { error }), events:await destinations?.status() } }
  }
  // Only the local service, after native user presence and a second live policy check, sends 'commit'.
  async function commit({ id, binding }) {
    const d = getDraft(id)
    check(draftBinding(d) === binding, denied)
    drafts.delete(id)
    audit('approval.accepted', { id, pluginId:d.pluginId })
    return await invoke(instances.get(d.pluginId),d.peerId,d.name,d.args,id,true)
  }
  function preview(key) {
    const draft = getDraft(key)
    return { ...publicDraft(draft), binding:draftBinding(draft) }
  }
  async function discover(key) {
    const item = instances.get(key)
    check(hasResources(item?.manifest), '此插件没有可绑定的资源')
    const bindings = visibleBindings(resourcesOf(policy, key))
    if (!available() || item.state !== 'ready') return { accounts: [], bindings, diagnostics: ['插件尚未连接，请启用后重试'] }
    const began = revision
    let result
    try { result = discoveredResources(await item.runner.resources()) }
    catch { result = { accounts: [], diagnostics: ['暂时无法读取插件账号与资源'] } }
    check(available() && began === revision && instances.get(key) === item, '插件会话已切换，请重新读取资源')
    return { ...result, bindings }
  }
  async function admin(action, params = {}) {
    check(!stopped && obj(params))
    if (action === 'status') return status()
    if (action === 'resources') return discover(params.id)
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
          await save(configured)
          audit('policy.changed')
          return { ok:true }
        }
        case 'install':
        case 'remove':
        case 'rollback': {
          if (action !== 'install') check(pluginId(key))
          else check(typeof params.sourceDir === 'string' && isAbsolute(params.sourceDir))
          // Upgrades never inherit old grants, even when the plugin ID has not changed.
          if (action === 'install') {
            const pkg = store.inspect(params.sourceDir)
            key = pkg.id
            check(pluginId(key) && pkg.tools.every(t => t.name.startsWith(key + '_')), '插件名或工具前缀不合法')
          }
          next.enabled = next.enabled.filter(k => k !== key)
          next.grants = next.grants.filter(g => g.pluginId !== key)
          next.rules = next.rules.filter(r => r.pluginId !== key)
          delete next.bindings[key]
          if (action === 'remove') delete next.configs[key]
          // Persist deny-first so a crash between the package and policy writes cannot give
          // a changed binary its predecessor's authority. A failed upgrade stays disabled.
          await save(next)
          if (action === 'install') store.install(params.sourceDir,{expectedId:key})
          else if (action === 'rollback') store.rollback(key)
          else store.remove(key)
          await load(next)
          audit('plugin.' + action,{pluginId:key})
          return {ok:true,id:key}
        }
        case 'enable':
        case 'disable':
          check(instances.has(key), '未安装此插件')
          next.enabled = next.enabled.filter(k => k !== key)
          if (action === 'enable') next.enabled.push(key)
          break
        case 'bind': {
          const item = instances.get(key)
          check(available() && hasResources(item?.manifest), '此插件没有可绑定的资源')
          bindingItem = item
          const resources = checkedBindings(params.resources)
          const needsDiscovery = resources.filter(binding => {
            const before = bindingFor(policy, key, binding.accountId, binding.resourceId)
            return !before || (binding.receiveEvents && !before.receiveEvents)
          })
          if (needsDiscovery.length) {
            const { accounts } = await discover(key)
            const offered = new Set(accounts.flatMap(account => account.resources.map(resource =>
              resourceKey({ accountId: account.id, resourceId: resource.id }))))
            check(needsDiscovery.every(binding => offered.has(resourceKey(binding))), '只能绑定当前插件发现的账号和资源')
          }
          if (resources.length) next.bindings[key] = visibleBindings(resources)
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
            check(item && Array.isArray(params.scopes) && params.scopes.every(s => item.manifest.tools.some(t => t.scope === s)), '未声明的插件权限')
            check(bound(item, params.accountId, params.chatId), '请先绑定该账号的资源')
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
            check(receives(policy, item, params.accountId, params.chatId), '请先在资源绑定中打开接收事件')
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
    async close() { stopped = true; await serial(stopRuntime) } }
}
