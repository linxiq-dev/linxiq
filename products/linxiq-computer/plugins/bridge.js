import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createPluginHost } from './host.js'
import { pluginOwnerError, pluginOwnerHint } from './hints.js'
import { createDistribution } from './catalog.js'

const forbidden = () => Object.assign(Error('当前身份没有有效的插件授权'), {code:'PERMISSION_DENIED'})
/** Not now, rather than no: the Agent's linxiq asks again by itself (resource-watch.js), and does not give the subscription up. */
const away = () => Object.assign(Error('这台电脑的插件现在不能用（接入已暂停，或暂时查不到授权），请稍后再试'), {code:'PLUGIN_AWAY'})
const UPDATED = 'notifications/resources/updated'
/** Requests that only end subscriptions. */
const LETS_GO = new Set(['peerClosed', 'revokePeer', 'unsubscribe'])
export const TOOLS_CHANGED = 'notifications/tools/list_changed'

// The service never opens the interactive user's policy, credentials, store or plugin executables.
// Only this module, on the signed-in user's side of session-link, owns the instances.
export function userPluginSession({ home, create = createPluginHost, now = Date.now, distribution = createDistribution(), onNotify }) {
  let instance, instanceId, scope, ready, expires = 0, permits = false, hostDeviceId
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
    const shortDir = join(home, 'plugins', req.scope.slice(0, 20))
    const legacyDir = join(home, 'plugins', req.scope)
    const directory = existsSync(legacyDir) && !existsSync(shortDir) ? legacyDir : shortDir
    const active = await serial(async () => {
      if (scope && scope !== req.scope) await stop()
      expires = now() + 16_000
      if (instance && req.enabled !== permits) await stop()
      permits = req.enabled === true
      if (!instance) {
        if (!existsSync(join(directory, 'policy.json')) && req.kind !== 'admin') return null
        if (!permits && req.kind !== 'admin') return null
        scope = req.scope
        instanceId = randomUUID()
        instance = create({ directory, enabled: live, builtinKeys: distribution.builtinKeys, deviceId: () => hostDeviceId,
          onResourceNotification: event => onNotify?.(event), onToolsChanged: () => onNotify?.({ method: TOOLS_CHANGED }) })
        ready = instance.start().then(() => true, () => false)
      }
      return instance
    })
    if (!active) {
      if (req.kind === 'describe') return []
      if (req.kind === 'pulse') return false
      if (LETS_GO.has(req.kind)) return { ok: true }
      throw Error('插件未配置')
    }
    // Which one answers: a new one knows nothing of the subscriptions the last one had (pluginBridge restore).
    if (req.kind === 'pulse') { active.tellNotices?.(); return { instance: instanceId } }
    // After what was sent before it (adoptSubscriptions, a subscribe), which waits for the plugins: those would come back for nobody.
    if (LETS_GO.has(req.kind)) await ready
    if (req.kind === 'peerClosed') { await active.peerClosed?.(req.peer, req.connectionId ?? ''); return { ok: true } }
    if (req.kind === 'unsubscribe') { await active.unsubscribe?.(req.peer, req.connectionId ?? '', req.connector, req.uri); return { ok: true } }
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
    if (req.kind === 'adoptSubscriptions') return active.adoptSubscriptions(req.items)
    if (req.kind === 'describe') return active.description(req.peer)
    if (req.kind === 'rpc') {
      const stamp = active.policyStamp()
      if (!stamp) throw forbidden()
      const message = await active.rpc(req.peer, req.connector, req.message, { approval: req.approval, connectionId: req.connectionId ?? '' })
      return message?.ask ? { ask: message.ask } : { pluginPolicyStamp:stamp, message }
    }
    if (req.kind === 'stillAuthorized') return !!req.stamp && active.policyStamp() === req.stamp
    if (req.kind === 'admitWriter') return active.admitWriter(req)
    throw Error('未知的插件请求')
  }
}

/**
 * The authenticated device router and the owner-only pipe are deliberately different entry points.
 * `freshAllows(id)` asks the Server: true, false, or undefined when it did not answer. Only false takes subscriptions
 * away, which `onSubscriptionsEnded([{ peer, connectionId, connector, uri }])` is for telling.
 * `confirm({ peer, ask, signal })` has the person allow one write on their account and resolves { by }, or throws
 * NOT_CONFIRMED with what to tell the Agent.
 */
export function pluginBridge({ session, identity, allowed, freshAllows, confirm, isEnabled, server = () => undefined, peers = async () => ({items:[]}), deviceId = () => undefined, onResourceNotification, onToolsChanged, onSubscriptionsEnded }) {
  const scope = () => {
    const key = identity()
    return key ? createHash('sha256').update(JSON.stringify(key)).digest('hex') : null
  }
  const send = req => {
    const key = scope()
    if (!key) throw pluginOwnerError('PLUGIN_SIGN_IN')
    const currentDeviceId = deviceId()
    return session({ ...req, scope: key, enabled: isEnabled(), ...(currentDeviceId ? { deviceId: currentDeviceId } : {}) })
  }
  const active = () => !!scope() && isEnabled()
  /**
   * What the Agents connected here subscribed to, by connection: kept here, where the connections are. The plugin host
   * comes and goes (paused, the person took the desktop, their session on a service install), and each new one adopts these.
   */
  const subscribed = new Map() // key → { account, peer, connectionId, connector, uri }
  const subscriptionKey = (peer, connector, uri) => JSON.stringify([peer.deviceId, peer.connectionId ?? '', connector, uri])
  const forget = gone => {
    const items = [...subscribed].filter(([, item]) => gone(item))
    for (const [key] of items) subscribed.delete(key)
    return items.map(([, item]) => item)
  }
  const letGo = (peer, connector, uri) => void Promise.resolve(send({ kind: 'unsubscribe', peer: peer.deviceId, connectionId: peer.connectionId ?? '', connector, uri })).catch(() => {})
  let adopter, adopting = false
  /** Updates held back while nothing may leave, or the Server did not say whether the Agent may still have them: peer and resource → event. */
  const owed = new Map()
  const owe = (event, target) => owed.set(JSON.stringify([target, event.uri]), { ...event, targets: [target] })
  async function restore(instance) {
    if (instance === adopter || adopting) return
    adopting = true
    try {
      const account = scope(), items = [...subscribed.values()].filter(item => item.account === account)
      // The new host reports every resource it adopts: what was held back is in that.
      owed.clear()
      if (items.length) await send({ kind:'adoptSubscriptions', items })
      adopter = instance
    } finally { adopting = false }
  }
  let last
  const pulse = async () => {
    const key = scope()
    if (key) {
      last = key
      const state = await send({ kind:'pulse' })
      if (!state?.instance) return
      await restore(state.instance)
      const waiting = [...owed.values()]
      owed.clear()
      for (const event of waiting) void push(event).catch(() => {})
    } else if (last) { last = null; await session({ kind:'disconnect' }) }
  }
  const timer = setInterval(() => void pulse().catch(() => {}), 4000)
  timer.unref()

  async function push(event) {
    const verdicts = new Map(), targets = []
    for (const target of event.targets) {
      if (!target?.peerId) continue
      if (!verdicts.has(target.peerId)) verdicts.set(target.peerId, await freshAllows(target.peerId).catch(() => undefined))
      const verdict = active() ? verdicts.get(target.peerId) : undefined
      if (verdict === true && allowed(target.peerId)) targets.push(target)
      else if (verdict === false) {
        const ended = forget(item => item.peer === target.peerId)
        void send({ kind: 'revokePeer', peer: target.peerId }).catch(() => {})
        if (ended.length) onSubscriptionsEnded?.(ended)
      } else if (verdict === undefined) owe(event, target)
    }
    if (targets.length) await onResourceNotification?.({ ...event, targets })
  }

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
    /**
     * A subscription given up, also while the computer takes no calls (paused, plugins starting, a Server that does not
     * answer): the host must not keep it, nor the one that comes next get it back.
     */
    unsubscribed(peer, connector, message) {
      if (message?.method !== 'resources/unsubscribe' || !subscribed.delete(subscriptionKey(peer, connector, message.params?.uri)) || !scope()) return
      letGo(peer, connector, message.params.uri)
    },
    async rpc(peer, connector, message) {
      try { return await this.answer(peer, connector, message) }
      catch (error) {
        // The host may have taken it although the Agent hears that it did not.
        if (message?.method === 'resources/subscribe' && peer?.deviceId && scope() && !subscribed.has(subscriptionKey(peer, connector, message.params?.uri))) letGo(peer, connector, message.params?.uri)
        throw error
      }
    },
    async answer(peer, connector, message) {
      this.unsubscribed(peer, connector, message)
      const key = scope()
      const permitted = () => active() && !peer.signal?.aborted && key === scope() && allowed(peer.deviceId)
      if (!peer?.deviceId || peer.assist || peer.organization || !connector.startsWith('plugin:')) throw forbidden()
      const subscribing = message?.method === 'resources/subscribe', subscription = subscriptionKey(peer, connector, message?.params?.uri)
      const refused = verdict => subscribing && !peer.signal?.aborted && (!active() || key !== scope() || verdict === undefined) ? away() : forbidden()
      if (!permitted()) throw refused(false)
      const verdict = await freshAllows(peer.deviceId)
      if (!verdict || !permitted()) throw refused(verdict)
      const request = { kind:'rpc', peer:peer.deviceId, connectionId: peer.connectionId ?? '', connector, message }
      let reply
      try { reply = await send(request) }
      // The host refuses like this while plugins start again.
      catch (error) { throw subscribing && error?.code === 'PERMISSION_DENIED' ? refused(undefined) : error }
      if (reply?.ask) {
        const { ask } = reply
        try {
          if (ask.once) await askOnce(peer, ask)
          else await confirm({ peer, ask, signal:peer.signal })
        } catch (cause) {
          if (cause?.code !== 'NOT_CONFIRMED') throw cause
          return { jsonrpc:'2.0', id:message.id, result:{ isError:true, content:[{ type:'text', text:cause.message }] } }
        }
        // The person may take minutes: everything that let this call in is checked again before it runs.
        if (!permitted() || !await freshAllows(peer.deviceId) || !permitted()) throw forbidden()
        reply = await send(ask.once ? request : { ...request, approval:ask.token })
        if (reply?.ask) throw forbidden()
      }
      const result = reply?.pluginPolicyStamp ? reply.message : reply
      // Don't disclose data returned by a slow plugin or a long poll to a revoked/disconnected controller.
      const hasData = ['tools/call', 'resources/read', 'resources/list', 'resources/templates/list'].includes(message?.method)
        || (message?.method === 'events/next' && !result?.result?.idle)
      if (!permitted() || (hasData && !await freshAllows(peer.deviceId)) || !permitted()) {
        throw forbidden()
      }
      if (reply?.pluginPolicyStamp && !await send({kind:'stillAuthorized', stamp:reply.pluginPolicyStamp})) throw refused(undefined)
      if (!permitted()) throw refused(false)
      if (subscribing && result?.result) subscribed.set(subscription, { account: key, peer: peer.deviceId, connectionId: peer.connectionId ?? '', connector, uri: message.params.uri })
      return result
    },
    async peerClosed(peer) {
      if (!peer?.deviceId) return
      const ofPeer = item => item.connectionId === (peer.connectionId ?? '')
      forget(item => item.peer === peer.deviceId && ofPeer(item))
      for (const [key, { targets: [target] }] of owed) if (target.peerId === peer.deviceId && ofPeer(target)) owed.delete(key)
      if (!scope()) return
      await send({ kind: 'peerClosed', peer: peer.deviceId, connectionId: peer.connectionId ?? '' }).catch(() => {})
    },
    async handleResourceNotification(event) {
      if (!event || typeof event.method !== 'string') return
      if (!active()) { if (event.method === UPDATED) for (const target of event.targets ?? []) owe(event, target); return }
      if (event.method === UPDATED && Array.isArray(event.targets)) { await push(event); return }
      if (event.method === TOOLS_CHANGED) { await onToolsChanged?.(); return }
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
