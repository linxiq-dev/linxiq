const KEY = /^[a-z][a-z0-9-]{0,63}$/
const ID = value => typeof value === 'string' && /^[^\s\p{C}]{1,256}$/u.test(value)
const key = value => typeof value === 'string' && KEY.test(value)
const by = fn => (a, b) => fn(a).localeCompare(fn(b))
const array = value => Array.isArray(value) ? value : []
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ACCOUNT = /^wechat-account:[\w.@-]{1,160}$/
const CHAT = /^wechat-chat:[\w.@-]{1,160}$/
const cleanName = value => typeof value === 'string' ? value.replace(/\p{C}/gu, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : ''
const fold = text => text.normalize('NFKC').toLowerCase()
const searchTerm = value => typeof value === 'string' && value.length <= 64 && !/\p{C}/u.test(value) ? fold(value.trim()) : ''

/** Compact labels for a single explicit owner lookup. Never merge these into policy snapshots. */
function matchingWechatRows(rows, term) {
  const items = [], seen = new Set()
  for (const row of rows) {
    const accountId = row?.accountId, resourceId = row?.resourceId
    if (typeof accountId !== 'string' || typeof resourceId !== 'string' || !ACCOUNT.test(accountId) || !CHAT.test(resourceId)) continue
    const chatName = cleanName(row.chatName), accountName = cleanName(row.accountName)
    // Matching an account name or the common wechat-chat: prefix must not dump all its contacts.
    const label = fold(chatName), identifier = fold(resourceId)
    const exact = label === term || identifier === term || identifier.slice('wechat-chat:'.length) === term
    if (!exact && !label.includes(term)) continue
    const key = JSON.stringify([accountId, resourceId])
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ accountId, resourceId, accountName, chatName, exact })
  }
  return items.sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, 12).map(({ exact, ...item }) => item)
}

/** Run inside the Windows user's plugin host, before any names cross the session link. */
export function lookupWechatResources(result, keyword) {
  const term = searchTerm(keyword)
  const accounts = array(result?.accounts).filter(a => !['read_only', 'offline', 'signed_out', 'busy'].includes(a.status))
  if (!term || !accounts.length) return { items: [], unavailable: true }
  const rows = accounts.flatMap(a => array(a.resources).filter(r => !r.readOnly).map(r => ({
    accountId: a.id, resourceId: r.id, accountName: a.label === a.id ? '' : a.label, chatName: r.label === r.id ? '' : r.label,
  })))
  return { items: matchingWechatRows(rows, term) }
}

/** The center needs policy identifiers, not a plugin's settings, data, accounts or events. */
export function projectPluginAccess(status) {
  const plugins = array(status?.plugins).filter(item => key(item?.id)).map(item => ({ id: item.id, title: String(item.title ?? item.id).slice(0, 160), enabled: item.enabled === true, managed: item.managed === true, resources: item.resources === true, events: array(item.events).filter(ID).sort().slice(0, 64) }))
  const writers = array(status?.writers).filter(item => key(item?.pluginId) && ID(item?.peerId)).map(({ pluginId, peerId }) => ({ pluginId, peerId }))
  const routes = array(status?.rules).filter(item => key(item?.pluginId) && ID(item?.id)).map(({ pluginId, id }) => ({ pluginId, id }))
  const bindings = Object.entries(status?.bindings ?? {}).filter(([id]) => key(id)).flatMap(([pluginId, items]) => array(items)
    .filter(item => ID(item?.accountId) && ID(item?.resourceId)).map(({ accountId, resourceId, readOnly, receiveEvents }) =>
      ({ pluginId, accountId, resourceId, readOnly: readOnly === true, receiveEvents: receiveEvents === true })))
  const targets = array(status?.targets).map(item => item?.id).filter(ID).sort().slice(0, 64)
  return { plugins: plugins.sort(by(p => p.id)).slice(0, 64), writers: writers.sort(by(p => `${p.pluginId}/${p.peerId}`)).slice(0, 128),
    routes: routes.sort(by(p => p.id)).slice(0, 128), bindings: bindings.sort(by(p => JSON.stringify([p.pluginId, p.accountId, p.resourceId]))).slice(0, 512),
    targets, revision: typeof status?.accessRevision === 'string' ? status.accessRevision.slice(0, 256) : '' }
}

export function createPluginAccessSync({ connection, call, status, apply, lookupWechat, log = () => {} }) {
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
        const term = searchTerm(lookup.keyword)
        if (!term) return
        const unchanged = async () => current() && JSON.stringify(before) === JSON.stringify(projectPluginAccess(await status())) && current()
        if (!await unchanged()) return
        let result
        if (before.plugins.some(plugin => plugin.id === 'wechat' && plugin.enabled && plugin.resources)) {
          try { result = await lookupWechat?.(lookup.keyword.trim()) } catch { /* No diagnostic text or contacts in logs. */ }
        }
        if (!await unchanged()) return
        const answer = !Array.isArray(result?.items) || result.unavailable
          ? { items: [], unavailable: true } : { items: matchingWechatRows(result.items, term) }
        await call('POST', '/api/v1/services/plugin-access/lookup', { id: lookup.id, epoch, ...answer }, session)
        return
      }
      if (!job || job.epoch !== epoch || typeof job.id !== 'string' || !current()) return
      let applied = false
      if ((job.reduction === true || JSON.stringify(before) === JSON.stringify(projectPluginAccess(await status()))) && current()) {
        try {
          const expectedRevision = array(local.plugins).find(item => item.id === job.operation?.pluginId)?.accessRevision
          await apply(job.operation, { reduction: job.reduction === true, expectedRevision })
          applied = current()
        } catch { /* remote sees failure, not a fake grant */ }
      }
      if (!current()) return
      pendingAck = { session, data: { id: job.id, applied } }
      await call('POST', '/api/v1/services/plugin-access/ack', pendingAck.data, session)
      pendingAck = undefined
    } catch (error) {
      if (current() && !['METHOD_NOT_FOUND', 'SERVICE_UNSUPPORTED', 'ACCOUNT_AUTH_REQUIRED'].includes(error?.code)) log(`plugin-access: ${error?.code ?? 'not ready'}`)
    } finally { active = false }
  }
}
