const KEY = /^[a-z][a-z0-9-]{0,63}$/
const ID = value => typeof value === 'string' && /^[^\s\p{C}]{1,256}$/u.test(value)
const key = value => typeof value === 'string' && KEY.test(value)
const by = fn => (a, b) => fn(a).localeCompare(fn(b))
const array = value => Array.isArray(value) ? value : []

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

export function createPluginAccessSync({ connection, call, status, apply, log = () => {} }) {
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
      const { jobs } = await call('GET', '/api/v1/services/plugin-access/jobs', undefined, session)
      // Run one change at a time. The next one must match a freshly reported device policy.
      const job = array(jobs)[0]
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
