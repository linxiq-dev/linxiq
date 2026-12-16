import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createPluginHost, UNKNOWN_END } from './host.js'
import { pluginOwnerError, pluginOwnerHint } from './hints.js'
import { createDistribution } from './catalog.js'
import { digest } from './policy.js'

const forbidden = () => Object.assign(Error('当前身份没有有效的插件授权'), {code:'PERMISSION_DENIED'})

/**
 * The folder of one account's plugins. Earlier versions named it by the whole hash, so long that on some Windows
 * computers nothing could be installed in it: such a folder without a plugin goes on under the short name.
 */
function accountFolder(home, scope) {
  const short = join(home, 'plugins', scope.slice(0, 20)), long = join(home, 'plugins', scope)
  if (existsSync(short) || !existsSync(long)) return short
  const states = join(long, 'installed', 'state')
  let files = []
  try { files = readdirSync(states).filter(name => name.endsWith('.json')) } catch { /* nothing was ever installed */ }
  const installed = files.some(name => { try { return JSON.parse(readFileSync(join(states, name), 'utf8')).current !== null } catch { return true } })
  if (installed) return long
  // With what the person set up already (publishers they trust, receivers).
  try { renameSync(long, short) } catch { /* in use: a new one beside it */ }
  return short
}

// The service never opens the interactive user's policy, credentials, store or plugin executables.
// Only this module, on the signed-in user's side of session-link, owns the instances.
export function userPluginSession({ home, create = createPluginHost, now = Date.now, distribution = createDistribution(), onNotify }) {
  let instance, scope, ready, directory, expires = 0, permits = false, hostDeviceId
  let switchTask = Promise.resolve()
  const live = () => permits && expires > now()
  const stop = async () => {
    permits = false
    const current = instance
    instance = undefined
    scope = undefined
    await current?.close()
  }
  const serial = fn => { const result = switchTask.then(fn); switchTask = result.catch(() => {}); return result }
  const timer = setInterval(() => {
    if (instance && expires <= now()) void serial(() => expires <= now() && stop()).catch(() => {})
  }, 4000)
  timer.unref()
  return async function session(req) {
    if (req.kind === 'disconnect') { permits = false; return serial(stop) }
    if (!/^[0-9a-f]{64}$/.test(req.scope)) throw Error('无效的插件身份')
    if (typeof req.deviceId === 'string' && req.deviceId) hostDeviceId = req.deviceId
    const active = await serial(async () => {
      if (scope && scope !== req.scope) await stop()
      expires = now() + 16_000
      if (instance && req.enabled !== permits) await stop()
      permits = req.enabled === true
      if (!instance) {
        directory = accountFolder(home, req.scope)
        if (!existsSync(join(directory, 'policy.json')) && req.kind !== 'admin') return null
        if (!permits && req.kind !== 'admin') return null
        scope = req.scope
        instance = create({ directory, enabled: live, builtinKeys: distribution.builtinKeys, deviceId: () => hostDeviceId,
          onResourceNotification: event => onNotify?.(event) })
        ready = instance.start().then(() => true, () => false)
      }
      return instance
    })
    if (!active) {
      if (req.kind === 'describe') return []
      if (req.kind === 'pulse') return false
      if (req.kind === 'peerClosed' || req.kind === 'revokePeer') return { ok: true }
      throw Error('插件未配置')
    }
    if (req.kind === 'pulse') return true
    if (req.kind === 'peerClosed') { await active.peerClosed?.(req.peer, req.connectionId ?? ''); return { ok: true } }
    if (req.kind === 'revokePeer') { await active.revokePeerSubscriptions?.(req.peer); return { ok: true } }
    if (!await ready && !(req.kind === 'admin' && ['status', 'catalog', 'configure', 'logs'].includes(req.action))) throw pluginOwnerError('PLUGIN_UNAVAILABLE')
    if (instance !== active) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
    if (req.kind === 'admin') {
      if (req.action === 'catalog') return distribution.list(active, { directory, server: req.server })
      if (!live() && !['status','resources','disable','revoke','unroute','logs'].includes(req.action)) throw pluginOwnerError('PLUGIN_PAUSED')
      if (req.action === 'installCatalog') return distribution.install(active, { directory, server: req.server, id: req.params?.id })
      const value = await active.admin(req.action, req.params)
      if (req.action === 'configure') ready = Promise.resolve(true)
      if (req.action === 'status' && !live()) return { ...value, availabilityMessage:pluginOwnerHint('PLUGIN_PAUSED') }
      return value
    }
    if (!live()) throw Error('插件已暂停')
    if (req.kind === 'describe') return active.description(req.peer)
    if (req.kind === 'rpc') {
      const stamp = active.policyStamp()
      if (!stamp) throw forbidden()
      let wrote = false
      const message = await active.rpc(req.peer, req.connector, req.message, { approval: req.approval, connectionId: req.connectionId ?? '', onWrite: () => { wrote = true } })
      return message?.ask ? { ask: message.ask } : { pluginPolicyStamp:stamp, message, ...(wrote && { wrote }) }
    }
    if (req.kind === 'stillAuthorized') return !!req.stamp && active.policyStamp() === req.stamp
    if (req.kind === 'admitWriter') return active.admitWriter(req)
    throw Error('未知的插件请求')
  }
}

/**
 * The authenticated device router and the owner-only pipe are deliberately different entry points.
 * `confirm({ peer, ask, signal })` has the person allow one write on their account and resolves { by }, or throws
 * NOT_CONFIRMED with what to tell the Agent. `residents` (residents.js) are linxiq's own programs among the plugins: they
 * stay usable while the person has taken over the desktop (`enabled` says when).
 */
export function pluginBridge({ session, identity, allowed, freshAllows, confirm, isEnabled, residents = { has: () => false, any: () => false, enabled: () => false }, server = () => undefined, peers = async () => ({items:[]}), deviceId = () => undefined, onResourceNotification }) {
  const scope = () => {
    const key = identity()
    return key ? digest(key) : null
  }
  const send = req => {
    const key = scope()
    if (!key) throw pluginOwnerError('PLUGIN_SIGN_IN')
    const currentDeviceId = deviceId()
    return session({ ...req, scope: key, enabled: isEnabled(), ...(currentDeviceId ? { deviceId: currentDeviceId } : {}) })
  }
  /** Whether plugins may be used now: `key` one of them, or without it any. */
  const active = key => !!scope() && (isEnabled() || (key === undefined ? residents.any() : residents.has(key)) && residents.enabled())
  let last
  const pulse = async () => {
    const key = scope()
    if (key) { last = key; await send({ kind:'pulse' }) }
    else if (last) { last = null; await session({ kind:'disconnect' }) }
  }
  const timer = setInterval(() => void pulse().catch(() => {}), 4000)
  timer.unref()

  /** First writes of one Agent with one plugin, made at the same time: the person is asked once for all of them. */
  const asking = new Map()
  function askOnce(peer, ask) {
    const account = scope(), key = JSON.stringify([account, peer.deviceId, ask.pluginId])
    let entry = asking.get(key)
    if (!entry) {
      const stop = new AbortController()
      entry = { stop, waiting: 0 }
      entry.answer = Promise.resolve(confirm({ peer, ask, signal: stop.signal }))
        .then(answer => {
          // Allowed for the account it was asked on, never for one signed in since.
          if (scope() !== account) throw forbidden()
          return send({ kind:'admitWriter', pluginId:ask.pluginId, peerId:peer.deviceId, scopes:ask.scopes, by:answer?.by })
        })
        .finally(() => { if (asking.get(key) === entry) asking.delete(key) })
      entry.answer.catch(() => {})
      asking.set(key, entry)
    }
    entry.waiting++
    // Every call that waited is gone: the person is not asked any more.
    return untilGone(entry.answer, peer.signal).finally(() => {
      if (--entry.waiting) return
      if (asking.get(key) === entry) asking.delete(key)
      entry.stop.abort()
    })
  }
  function untilGone(promise, signal) {
    if (!signal) return promise
    return new Promise((resolve, reject) => {
      const gone = () => reject(forbidden())
      signal.addEventListener('abort', gone, { once: true })
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', gone))
      if (signal.aborted) gone()
    })
  }

  return {
    pulse,
    async disconnect() { last = null; await session({ kind:'disconnect' }) },
    async close() { clearInterval(timer); await this.disconnect() },
    async describe(peer) {
      if (!active() || !peer?.deviceId || peer.organization || peer.assist || !allowed(peer.deviceId)) return []
      const key = scope()
      try {
        const list = await send({kind:'describe', peer:peer.deviceId})
        if (!list.length || !await freshAllows(peer.deviceId)) return []
        return active() && key === scope() && !peer.signal?.aborted && allowed(peer.deviceId) ? list : []
      } catch { return [] }
    },
    async rpc(peer, connector, message) {
      const key = scope()
      const pluginKey = connector.slice('plugin:'.length)
      const permitted = () => active(pluginKey) && !peer.signal?.aborted && key === scope() && allowed(peer.deviceId)
      if (!peer?.deviceId || peer.assist || peer.organization || !connector.startsWith('plugin:') ||
          !permitted() || !await freshAllows(peer.deviceId) || !permitted()) throw forbidden()
      const request = { kind:'rpc', peer:peer.deviceId, connectionId: peer.connectionId ?? '', connector, message }
      // The person's session ended under the call (Windows signed out): the plugin may have carried it out.
      const unknown = () => ({ jsonrpc:'2.0', id:message.id, result:{ isError:true, content:[{ type:'text', text:UNKNOWN_END }] } })
      const ask = sent => send(sent).catch(cause => {
        if (cause?.sent !== true || message?.method !== 'tools/call') throw cause
        return unknown()
      })
      let reply = await ask(request)
      if (reply?.ask) {
        const { ask: asked } = reply
        try {
          if (asked.once) await askOnce(peer, asked)
          else await confirm({ peer, ask:asked, signal:peer.signal })
        } catch (cause) {
          if (cause?.code !== 'NOT_CONFIRMED') throw cause
          return { jsonrpc:'2.0', id:message.id, result:{ isError:true, content:[{ type:'text', text:cause.message }] } }
        }
        // The person may take minutes: everything that let this call in is checked again before it runs.
        if (!permitted() || !await freshAllows(peer.deviceId) || !permitted()) throw forbidden()
        reply = await ask(asked.once ? request : { ...request, approval:asked.token })
        if (reply?.ask) throw forbidden()
      }
      const result = reply?.pluginPolicyStamp ? reply.message : reply
      // Don't disclose data returned by a slow plugin or a long poll to a revoked/disconnected controller.
      const hasData = ['tools/call', 'resources/read', 'resources/list', 'resources/templates/list'].includes(message?.method)
        || (message?.method === 'events/next' && !result?.result?.idle)
      const given = async () => {
        if (!permitted() || (hasData && !await freshAllows(peer.deviceId)) || !permitted()) return false
        if (reply?.pluginPolicyStamp && !await send({kind:'stillAuthorized', stamp:reply.pluginPolicyStamp})) return false
        return permitted()
      }
      // A write the plugin got already is not refused: its Agent would ask for it again, and it would be done twice.
      if (reply?.wrote) return await given().catch(() => false) ? result : unknown()
      if (!await given()) throw forbidden()
      return result
    },
    async peerClosed(peer) {
      if (!scope() || !peer?.deviceId) return
      await send({ kind: 'peerClosed', peer: peer.deviceId, connectionId: peer.connectionId ?? '' }).catch(() => {})
    },
    async handleResourceNotification(event) {
      if (!event || !active(event.pluginId) || typeof event.method !== 'string') return
      if (event.method === 'notifications/resources/updated' && Array.isArray(event.targets)) {
        const verdicts = new Map()
        const authorized = []
        for (const target of event.targets) {
          if (!target?.peerId) continue
          let ok = verdicts.get(target.peerId)
          if (ok === undefined) {
            ok = allowed(target.peerId) && await freshAllows(target.peerId).catch(() => false) && active(event.pluginId) && allowed(target.peerId)
            verdicts.set(target.peerId, ok)
            if (!ok) void send({ kind: 'revokePeer', peer: target.peerId }).catch(() => {})
          }
          if (ok) authorized.push(target)
        }
        if (authorized.length) await onResourceNotification?.({ ...event, targets: authorized })
        return
      }
      if (event.method === 'notifications/resources/list_changed') {
        await onResourceNotification?.(event)
      }
    },
    async owner({action,params = {}} = {}) {
      const key = scope()
      if (action === 'peers') {
        if (!key || !active()) return {items:[]}
        const result=await peers()
        return key===scope() && active() ? result : {items:[]}
      }
      const result = await send({kind:'admin',action,params,...(['catalog','installCatalog'].includes(action) && {server:server()})})
      if (scope() !== key) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      return result
    },
  }
}
