/**
 * The signed plugin runtime runs in the interactive user's session, including on a service install.
 * It has no control-pipe endpoint of its own. Events leave through explicit, exact local routes.
 */
import { mkdirSync, readFileSync, existsSync, appendFileSync, statSync, renameSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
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
const neutral = () => ({ trustedKeys: {}, configs: {}, targets: [], rules: [], grants: [], enabled: [] })
const denied = '未获授权、授权已过期或插件不可用'
const routeScope = r => [r.pluginId, r.name, r.accountId, r.chatId, r.targetId]
const response = (id, result) => ({ jsonrpc: '2.0', id, result })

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
  makeDestinations = createDestinations, makeRunner = createPluginRunner, makeStore = createPluginStore }) {
  const file = join(directory, 'policy.json')
  const data = join(directory, 'data')
  const auditFile = join(directory, 'activity.ndjson')
  let policy = neutral(), store, destinations, generation = 0, stopped = false
  let instances = new Map(), drafts = new Map(), transitioning = false, error
  let mutations = Promise.resolve()
  const available = () => !stopped && enabled() && !transitioning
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
  async function stopRuntime() {
    generation++
    drafts.clear()
    const old = instances, routes = destinations
    instances = new Map()
    destinations = undefined
    for (const item of old.values()) item.stop.abort()
    await Promise.all([routes?.close(), ...[...old.values()].map(item => item.runner?.close())])
  }
  const instanceTools = (item, peer) => item.tools.filter(t => policy.grants.some(g =>
    g.peerId === peer && g.pluginId === item.manifest.id && (!g.expiresAt || Date.parse(g.expiresAt) > now()) && g.scopes.includes(t.scope)))
  function allowed(item, peer, name, args) {
    const tool = item?.tools.find(t => t.name === name)
    return available() && instances.get(item?.manifest.id) === item && tool && id(peer) && obj(args) &&
      id(args.account_id) && id(args.chat_id) && policy.grants.some(g => g.peerId === peer && g.pluginId === item.manifest.id &&
        g.accountId === args.account_id && g.chatId === args.chat_id && g.scopes.includes(tool.scope) &&
        (!g.expiresAt || Date.parse(g.expiresAt) > now())) ? tool : undefined
  }
  async function load(next) {
    transitioning = true
    await stopRuntime()
    policy = next
    const epoch = generation
    error = undefined
    try {
      store = makeStore({ directory: join(directory, 'installed'), trustedKeys: next.trustedKeys })
      const active = new Set(enabled() ? next.enabled : [])
      for (const manifest of store.list()) {
        check(pluginId(manifest.id) && manifest.tools.every(t => t.name.startsWith(manifest.id + '_')), '保留的插件名或工具前缀无效')
        instances.set(manifest.id, { manifest, tools: [], state: 'disabled', stop: new AbortController() })
      }
      const rules = policy.rules.filter(r => active.has(r.pluginId) && instances.get(r.pluginId)?.manifest.events.includes(r.name))
      if (enabled() || rules.length) {
        destinations = await makeDestinations({ directory: join(directory,'routes'), targets: policy.targets, rules,
          enabled: () => !stopped && generation === epoch && enabled() })
      }
      await Promise.all([...active].map(async key => {
        const item = instances.get(key)
        if (!item) return
        const { manifest } = item
        const { entry } = store.resolve(key)
        item.state = 'starting'
        try {
          const configFile = Object.hasOwn(next.configs, key) ? next.configs[key] : join(directory,'config',key + '.json')
          item.runner = makeRunner({ manifest, entry, configFile, home: join(data, key),
            verifyEntry: () => !stopped && generation === epoch && store.resolve(key)?.entry === entry,
            onStatus: ({ state, tools }) => {
              if (epoch !== generation) return
              item.state = state
              item.tools = state === 'ready' ? (tools ?? item.tools) : []
            },
            onEvent: async event => {
              if (generation !== epoch || !enabled() || stopped || !manifest.events.includes(event.name)) return false
              const result = await destinations?.publish({ ...event, pluginId: key })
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
    } catch (cause) {
      error = '插件签名、来源或路由配置无效，已停止。请检查配置。'
      await stopRuntime()
      throw cause
    } finally { transitioning = false }
  }
  async function save(value) {
    const next = checkPluginPolicy(value)
    const previous = policy
    try {
      await load(next)
      writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n')
    } catch (cause) {
      await load(previous).catch(() => {})
      throw cause
    }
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
    chatId: d.chatId, text: d.text, expiresAt: new Date(d.until).toISOString() })
  function getDraft(key) {
    expire()
    const d = drafts.get(key)
    check(d?.pending && available() && allowed(instances.get(d.pluginId), d.peerId, d.name, d.args), '操作已失效或权限已撤销')
    return d
  }
  async function invoke(item, peer, name, args, requestId, approved = false) {
    const tool = allowed(item, peer, name, args)
    check(tool, denied)
    const key = item.manifest.id
    const auditMeta = { pluginId: key, peer: digest(peer), tool: name, resource: digest([args.account_id,args.chat_id]) }
    if (tool.effect === 'write' && !approved) {
      // Untrusted requests can request a preview; a device call can never approve itself.
      expire()
      const d = drafts.get(args.operation_id)
      check(d && d.pluginId === key && d.peerId === peer && name === d.name &&
        args.account_id === d.accountId && args.chat_id === d.chatId && Object.keys(args).length === 3, '请先生成当前账号和会话的草稿')
      if (!d.pending) {
        d.pending = true
        d.until = Math.min(d.until, now() + 120_000)
        audit('approval.requested', { ...auditMeta, id: d.id })
      }
      return toolText({ status: 'pending_approval', operation_id: d.id, expires_at: new Date(d.until).toISOString() })
    }
    const result = await item.runner.call(name, args, { caller: peer, approved, requestId, signal: item.stop.signal })
    check(allowed(item, peer, name, args), denied)
    check(Buffer.byteLength(JSON.stringify(result)) <= 3_500_000, '响应过大，请缩小查询范围')
    // Never return arbitrary plugin _meta to a controller (task invitations, handoff tickets, etc.).
    const content = result.content?.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => ({type:'text',text:c.text})) ?? []
    if (!content.length && result.structuredContent) content.push({ type:'text', text:JSON.stringify(result.structuredContent) })
    check(content.length > 0, '插件没有返回文本结果')
    if (!result.isError && name === key + '_prepare_text' && tool.effect === 'read') {
      expire()
      const preview = JSON.parse(content[0].text)
      check(id(preview.operation_id) && !drafts.has(preview.operation_id) && drafts.size < 128 &&
        preview.account_id === args.account_id && preview.chat_id === args.chat_id &&
        typeof args.text === 'string' && preview.text === args.text && args.text.trim() && args.text.length <= 4096, '预览与原请求不一致')
      drafts.set(preview.operation_id, { id: preview.operation_id, pluginId: key, name: key + '_send_message', peerId: peer,
        accountId: args.account_id, chatId: args.chat_id, text: args.text, pending: false, until: now() + 15 * 60_000,
        args: { operation_id: preview.operation_id, account_id: args.account_id, chat_id: args.chat_id } })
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
        const offered = await routes?.poll(peerId, {waitMs: params.waitMs})
        return response(rpcId, (available() && routes === destinations && offered) || {idle:true})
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
      tools:manifest.tools.map(({name,scope,effect}) => ({name,scope,effect})), events:manifest.events,
    })), grants:policy.grants, rules:policy.rules, targets:policy.targets.map(({id,type}) => ({id,type})),
    pending:[...drafts.values()].filter(d => d.pending).map(publicDraft),
    diagnostics:{ ...(error && { error }), events:await destinations?.status() } }
  }
  // Only the local service, after native user presence and a second live policy check, sends 'commit'.
  async function commit({ id, binding }) {
    const d = getDraft(id)
    check(digest(publicDraft(d)) === binding, denied)
    drafts.delete(id)
    audit('approval.accepted', { id, pluginId:d.pluginId })
    return await invoke(instances.get(d.pluginId),d.peerId,d.name,d.args,id,true)
  }
  function preview(key) {
    const summary = publicDraft(getDraft(key))
    return { ...summary, binding:digest(summary) }
  }
  async function admin(action, params = {}) {
    check(!stopped && obj(params))
    if (action === 'status') return status()
    if (action === 'reject') {
      check(drafts.delete(params.id),'草稿已失效')
      audit('approval.refused', { id:params.id })
      return {ok:true}
    }
    return serial(async () => {
      check(!stopped)
      const next = structuredClone(policy)
      let key = params.id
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
        case 'grant':
        case 'revoke': {
          check([params.pluginId,params.peerId,params.accountId,params.chatId].every(id))
          key = params.pluginId
          next.grants = next.grants.filter(g => !same(g,params))
          if (action === 'grant') {
            const tools = instances.get(key)?.manifest.tools
            check(tools && Array.isArray(params.scopes) && params.scopes.every(s => tools.some(t => t.scope === s)), '未声明的插件权限')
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
            check(instances.get(params.pluginId)?.manifest.events.includes(params.name),'未声明的事件')
            next.rules.push(params)
          }
          key = undefined
          break
        default: throw new Error('未知的插件管理操作')
      }
      await save(next)
      audit('plugin.' + action, { pluginId:key })
      return { ok:true, ...(key && {id:key}) }
    })
  }
  return { start, admin, preview, commit, rpc, description, status,
    async close() { stopped = true; await serial(stopRuntime) } }
}
