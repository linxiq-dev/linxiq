import { exactAgentSource, wakeFingerprint } from './plugins/event-router.js'

const KEY = /^[a-z][a-z0-9-]{0,63}$/
const ID = value => typeof value === 'string' && /^[^\s\p{C}]{1,256}$/u.test(value)
const key = value => typeof value === 'string' && KEY.test(value)
// Only fixed, user-actionable categories may leave the host. Never include
// message contents, local paths, plugin responses or private account names.
function reasonFor(error) {
  const code = error?.code
  if (['PLUGIN_PAUSED', 'PLUGIN_SCOPE_CHANGED', 'PLUGIN_RECEIVE_FIRST', 'PLUGIN_RESOURCE_STALE', 'PLUGIN_UNAVAILABLE',
    'PLUGIN_TIMEOUT', 'PLUGIN_INVALID_ARGUMENTS', 'PLUGIN_SIGN_IN'].includes(code)) return code
  if (['EPERM', 'EACCES', 'ENOSPC', 'EROFS'].includes(code)) return 'STORAGE'
  const message = error?.message ?? ''
  if (/已有同编号|重复的事件路由/.test(message)) return 'DUPLICATE'
  if (/未声明的事件/.test(message)) return 'NOT_REGISTERED'
  if (/没有这个接收方/.test(message)) return 'NOT_FOUND'
  return 'FAILED'
}
const by = fn => (a, b) => fn(a).localeCompare(fn(b))
const array = value => Array.isArray(value) ? value : []
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ACCOUNT = /^wechat-account:[\w.@-]{1,160}$/
const CHAT = /^wechat-chat:[\w.@-]{1,160}$/
const cleanName = value => typeof value === 'string' ? value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : ''

// Only a dedicated, explicit directory request can select this path. The owner
// receives IDs and display labels, never previews, settings or plugin-specific fields.
function directoryItems(pluginId, result) {
  const items = [], seen = new Set()
  for (const row of array(result?.items)) {
    const accountId = row?.accountId, resourceId = row?.resourceId
    if (!ID(accountId) || !ID(resourceId) || accountId === '*' || resourceId === '*') continue
    if (pluginId === 'wechat' && (!ACCOUNT.test(accountId) || !CHAT.test(resourceId))) continue
    const mark = JSON.stringify([accountId, resourceId])
    if (seen.has(mark)) continue
    if (items.length === 512) return { items, truncated: true }
    seen.add(mark)
    items.push({ accountId, resourceId, accountName: cleanName(row.accountName), chatName: cleanName(row.chatName) })
  }
  return { items, ...(result?.truncated === true && { truncated: true }) }
}

/** Project here in the interactive session so a Windows service sees no raw plugin reply. */
export function lookupPluginDirectory(pluginId, result) {
  const accounts = array(result?.accounts)
  if ((!accounts.length && result?.diagnostics?.length) || (pluginId === 'wechat' && accounts.length && accounts.every(a => ['read_only', 'offline', 'signed_out', 'busy'].includes(a.status)))) return { items: [], unavailable: true }
  const items = accounts.flatMap(a => {
    if (pluginId === 'wechat' && ['read_only', 'offline', 'signed_out', 'busy'].includes(a.status)) return []
    return array(a.resources).filter(r => pluginId !== 'wechat' || !r.readOnly).map(r => ({
      accountId: a.id, resourceId: r.id, accountName: a.label === a.id ? '' : a.label, chatName: r.label === r.id ? '' : r.label,
    }))
  })
  return directoryItems(pluginId, { items, truncated: result?.truncated })
}

function directoryRoutes(pluginId, rules, states) {
  return array(rules).filter(rule => rule?.pluginId === pluginId && ID(rule.name) && (pluginId !== 'wechat' || rule.name === 'message.received') &&
    [rule.id, rule.accountId, rule.chatId, rule.targetId].every(ID)).slice(0, 128)
    .map(({ id, accountId, chatId: resourceId, targetId, includeText, name, wake }) => ({ id, accountId, resourceId, targetId,
      ...(wake && { wake:{ agentName:wake.agentName, reply:wake.reply, access:wake.access, cwd:wake.cwd, title:wake.title, keyword:wake.keyword } }),
      includeText: includeText === true, ...(pluginId !== 'wechat' && { event: name }),
      ...(['active', 'pending', 'conflict', 'disabled'].includes(states?.[id]) && { state: states[id] }) }))
}

async function directoryPrograms(listPrograms) {
  const reply = { directory: true, items: [], programs: [] }
  try {
    const { agents, root, limit = 'edit' } = await listPrograms()
    if (typeof root === 'string' && root.length <= 800) reply.root = root
    if (!Array.isArray(agents)) throw Error('Agent runtime unavailable')
    const allowFolder = ['folder', 'edit', 'full'].includes(limit)
    reply.programs = agents.filter(a => ID(a?.id) && /^[\w.:@+=-]{1,128}$/.test(a.id)).slice(0, 64)
      .map(a => ({ id: a.id, name: cleanName(a.name), full: limit === 'full' && a.full === true, folder: allowFolder && a.folder === true }))
  } catch { reply.unavailable = true }
  return reply
}

/** The center needs policy identifiers, not a plugin's settings, data, accounts or events. */
export function projectPluginAccess(status) {
  const plugins = array(status?.plugins).filter(item => key(item?.id)).map(item => ({ id: item.id, title: String(item.title ?? item.id).slice(0, 160),
    singleChat: true, ...(item.id==='wechat' && item.wakeAgent===true && {wakeAgent:true}), ...(item.id === 'wechat' && item.wechatBatch === true && { wechatBatch: true }),
    ...(typeof item.accessRevision === 'string' && { accessRevision: item.accessRevision.slice(0, 256) }), enabled: item.enabled === true, managed: item.managed === true, resources: item.resources === true, events: array(item.events).filter(ID).sort().slice(0, 64) }))
  const writers = array(status?.writers).filter(item => key(item?.pluginId) && ID(item?.peerId)).map(({ pluginId, peerId }) => ({ pluginId, peerId }))
  const routes = array(status?.rules).filter(item => key(item?.pluginId) && ID(item?.id)).map(rule => ({ pluginId:rule.pluginId, id:rule.id, ...(rule.wake && { wakeHash:wakeFingerprint(rule) }) }))
  const bindings = Object.entries(status?.bindings ?? {}).filter(([id]) => key(id)).flatMap(([pluginId, items]) => array(items)
    .filter(item => ID(item?.accountId) && ID(item?.resourceId)).map(({ accountId, resourceId, readOnly, receiveEvents }) =>
      ({ pluginId, accountId, resourceId, readOnly: readOnly === true, receiveEvents: receiveEvents === true })))
  const targets = array(status?.targets).map(item => item?.id).filter(ID).sort().slice(0, 64)
  return { plugins: plugins.sort(by(p => p.id)).slice(0, 64), writers: writers.sort(by(p => `${p.pluginId}/${p.peerId}`)).slice(0, 128),
    routes: routes.sort(by(p => p.id)).slice(0, 128), bindings: bindings.sort(by(p => JSON.stringify([p.pluginId, p.accountId, p.resourceId]))).slice(0, 512),
    targets, revision: typeof status?.accessRevision === 'string' ? status.accessRevision.slice(0, 256) : '' }
}

function relevant(snapshot, pluginId) {
  const plugin = snapshot.plugins.find(item => item.id === pluginId)
  if (!plugin?.accessRevision) return JSON.stringify(snapshot)
  const same = item => item.pluginId === pluginId
  return JSON.stringify([plugin, snapshot.bindings.filter(same), snapshot.writers.filter(same), snapshot.routes.filter(same), snapshot.targets])
}

export function createPluginAccessSync({ connection, call, status, apply, lookupDirectory, listPrograms, listDestinations, chooseFolder, log = () => {} }) {
  let active = false
  let pendingAck
  return async () => {
    const session = connection()
    if (!session || active) return
    function current() { return connection() === session }
    active = true
    try {
      // Report the outcome before reporting the changed policy revision. Otherwise a lost ACK can make a successful
      // write look stale and turn it into a failure on the next poll.
      if (pendingAck?.session === session) {
        try { await call('POST', '/api/v1/services/plugin-access/ack', pendingAck.data, session) }
        catch (error) { if (error?.code !== 'ACCESS_CHANGED') throw error }
        if (!current()) return
      }
      pendingAck = undefined
      const local = await status()
      const before = projectPluginAccess(local)
      if (!current()) return
      const { epoch } = await call('POST', '/api/v1/services/plugin-access/report', before, session)
      if (!current() || typeof epoch !== 'string') return
      const { jobs, lookup } = await call('GET', '/api/v1/services/plugin-access/jobs', undefined, session)
      // Run one change at a time. The next one must match a freshly reported device policy.
      const job = array(jobs)[0]
      if (!job && lookup && lookup.epoch === epoch && typeof lookup.id === 'string' && UUID.test(lookup.id) && current()) {
        const pluginId = lookup.pluginId
        if (!key(pluginId) || lookup.directory !== true) return
        const unchanged = async () => current() && JSON.stringify(before) === JSON.stringify(projectPluginAccess(await status())) && current()
        if (!await unchanged()) return
        const plugin = before.plugins.find(entry => entry.id === pluginId)
        let answer
        if (pluginId === 'wake-directory' || pluginId === 'wake-history') {
          answer = { directory:true, items:[], ...await listDestinations(lookup.agent).catch(() => ({ unavailable:true })) }
        } else if (pluginId === 'company-folder' || pluginId === 'wake-folder') {
          const folder = await Promise.resolve().then(() => chooseFolder?.()).catch(() => null)
          answer = { directory: true, items: [], ...(typeof folder === 'string' && folder && folder.length <= 800 ? { root: folder } : { unavailable: true }) }
        } else if (pluginId === 'company-run') {
          answer = await directoryPrograms(listPrograms)
        } else {
          if (!plugin) return
          // Receiver names come from the account directory directly. Don't
          // wait for another WAN round trip from the source PC to enumerate chats.
          const start = performance.now()
          const result = plugin.resources && plugin.enabled ? await lookupDirectory?.(pluginId).catch(() => undefined) : { items: [] }
          log('plugin-access: directory ready in ' + Math.round(performance.now() - start) + ' ms')
          const routes = directoryRoutes(pluginId, local.rules, local.wechatRouteStates)
          answer = { directory: true, routes, ...(!Array.isArray(result?.items) || result.unavailable
            ? { items: [], unavailable: true } : directoryItems(pluginId, result)) }
        }
        if (!await unchanged()) return
        await call('POST', '/api/v1/services/plugin-access/lookup', { id: lookup.id, epoch, ...answer }, session)
        return
      }
      if (!job || job.epoch !== epoch || typeof job.id !== 'string' || !current()) return
      let applied = false, reason = 'PLUGIN_SCOPE_CHANGED'
      if ((job.reduction === true || relevant(before, job.operation?.pluginId) === relevant(projectPluginAccess(await status()), job.operation?.pluginId)) && current()) {
        try {
          const expectedRevision = array(local.plugins).find(item => item.id === job.operation?.pluginId)?.accessRevision
          await apply(job.operation, { reduction: job.reduction === true, expectedRevision })
          applied = current()
          if (applied && ['route', 'wechatBatch'].includes(job.operation?.action)) {
            // A single successful ack covers every exact assignment in the approved batch.
            const operations = job.operation.action === 'route' ? [job.operation] : job.operation.routes
            const saved = await status(), rules = array(saved?.rules)
            applied = operations.length > 0 && operations.every(op => {
              const id = op.targetId.startsWith('company:') ? 'resident-wx-' + op.rule : op.rule
              const same = rules.filter(r => r.pluginId === op.pluginId && r.name === op.event && r.chatId === op.resourceId && r.accountId === op.accountId)
              const single = exactAgentSource({ ...op, chatId: op.resourceId }, saved.targets)
              return (!single || same.filter(r => exactAgentSource(r, saved.targets)).length === 1) &&
                same.some(r => r.id === id && r.targetId === op.targetId && r.includeText === op.includeText) && !rules.some(r => op.replace?.includes(r.id))
            })
            if (!applied) reason = 'NOT_SAVED'
          }
        } catch (error) { reason = reasonFor(error) }
      }
      if (!current()) return
      if (!applied) log('plugin-access: ' + reason)
      pendingAck = { session, data: { id: job.id, applied, ...(!applied && { reason }) } }
      await call('POST', '/api/v1/services/plugin-access/ack', pendingAck.data, session)
      pendingAck = undefined
      if (applied && ['wechatBatch','route','unroute','disable'].includes(job.operation?.action) && current()) {
        const confirmed = projectPluginAccess(await status())
        if (current()) await call('POST', '/api/v1/services/plugin-access/report', confirmed, session)
      }
    } catch (error) {
      if (current() && !['METHOD_NOT_FOUND', 'SERVICE_UNSUPPORTED', 'ACCOUNT_AUTH_REQUIRED'].includes(error?.code)) log(`plugin-access: ${error?.code ?? 'not ready'}`)
    } finally { active = false }
  }
}
