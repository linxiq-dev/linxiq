import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createPluginHost, UNKNOWN_END } from './host.js'
import { pluginOwnerError, pluginOwnerHint } from './hints.js'
import { createDistribution } from './catalog.js'
import { resolveAccountFolder } from './paths.js'
import { digest } from './policy.js'

const forbidden = () => Object.assign(Error('当前身份没有有效的插件授权'), {code:'PERMISSION_DENIED'})
/** Not now, rather than no: the Agent's linxiq asks again by itself (resource-watch.js), and does not give the subscription up. */
const away = () => Object.assign(Error('这台电脑的插件现在不能用（接入已暂停，或暂时查不到授权），请稍后再试'), {code:'PLUGIN_AWAY'})
const UPDATED = 'notifications/resources/updated'
/** Requests that only end subscriptions. */
const LETS_GO = new Set(['peerClosed', 'revokePeer', 'unsubscribe'])
export const TOOLS_CHANGED = 'notifications/tools/list_changed'
/** A plugin here has something for an AI company (company/events.js). */
const COMPANY_EVENT = 'linxiq/company-event'

/**
 * The folder of one account's plugins. Earlier versions named it by the whole hash, so long that on some Windows
 * computers nothing could be installed in it: such a folder without a plugin goes on under the short name.
 */
export { resolveAccountFolder }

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
export function userPluginSession({ home, create = createPluginHost, now = Date.now, distribution = createDistribution(), onNotify, onResidentWechat }) {
  let instance, instanceId, scope, ready, directory, expires = 0, permits = false, hostDeviceId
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
        instanceId = randomUUID()
        instance = create({ directory, enabled: live, builtinKeys: distribution.builtinKeys, deviceId: () => hostDeviceId,
          onResourceNotification: event => onNotify?.(event), onToolsChanged: () => onNotify?.({ method: TOOLS_CHANGED }),
          onResidentWechat: onResidentWechat && ((envelope, permitted) =>
            onResidentWechat({ ...envelope, accountScope: req.scope }, () => scope === req.scope && live() && permitted())),
          onCompanyEvent: () => onNotify?.({ method: COMPANY_EVENT }) })
        ready = instance.start().then(() => true, () => false)
      }
      return instance
    })
    if (!active) {
      if (req.kind === 'describe') return []
      if (req.kind === 'pulse') return false
      if (LETS_GO.has(req.kind)) return { ok: true }
      if (permits && req.kind === 'rpc' && req.connector === 'plugin:events' && req.message?.jsonrpc === '2.0' && req.message?.id !== undefined) {
        if (req.message.method === 'events/wait') return { jsonrpc: '2.0', id: req.message.id, result: { refused: true } }
        if (req.message.method === 'events/next') return { jsonrpc: '2.0', id: req.message.id, result: { idle: true } }
        if (req.message.method === 'events/ack') return { jsonrpc: '2.0', id: req.message.id, result: { accepted: false } }
      }
      throw Error('插件未配置')
    }
    // Which one answers: a new one knows nothing of the subscriptions the last one had (pluginBridge restore).
    if (req.kind === 'pulse') { active.tellNotices?.(); return { instance: instanceId, ...(active.wakeDue?.() && { wakeDue:true }), ...(active.companyDue?.() && { companyDue: true }) } }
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
    if (req.kind === 'companyEvents') return active.companyEvents(req.act, req.params)
    if (req.kind === 'rpc') {
      const stamp = active.policyStamp()
      if (!stamp) throw forbidden()
      let wrote = false
      const message = await active.rpc(req.peer, req.connector, req.message, { approval: req.approval, directWatch: req.directWatch === true, connectionId: req.connectionId ?? '', onWrite: () => { wrote = true } })
      return message?.ask ? { ask: message.ask } : { pluginPolicyStamp:stamp, message, ...(wrote && { wrote }) }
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
 * NOT_CONFIRMED with what to tell the Agent. `residents` (residents.js) are linxiq's own programs among the plugins: they
 * stay usable while the person has taken over the desktop (`enabled` says when). `companies` ({ list, take }): the account's
 * AI companies, to choose one for a plugin's events, and where such an event goes; take() resolves once it is safely on its
 * way, or throws, with `never` where asking again is of no use.
 */
export function pluginBridge({ session, identity, allowed, freshAllows, confirm, autoAdmitStandingWrites, directWatchReply, authorizeOwner, centralOwner = false, isEnabled, residents = { has: () => false, any: () => false, enabled: () => false }, server = () => undefined, peers = async () => ({items:[]}), deviceId = () => undefined, onResourceNotification, onToolsChanged, onSubscriptionsEnded, companies, beforeCompanyWechatWrite, onWake }) {
  let ownerRevision = 0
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
  /**
   * What the Agents connected here subscribed to, by connection: kept here, where the connections are. The plugin host
   * comes and goes (paused, the person took the desktop, their session on a service install), and each new one adopts these.
   * linxiq's own programs have a host of their own: what happens to one host is nothing to the other.
   */
  const subscribed = new Map() // key → { account, peer, connectionId, connector, uri }
  const subscriptionKey = (peer, connector, uri) => JSON.stringify([peer.deviceId, peer.connectionId ?? '', connector, uri])
  const forget = gone => {
    const items = [...subscribed].filter(([, item]) => gone(item))
    for (const [key] of items) subscribed.delete(key)
    return items.map(([, item]) => item)
  }
  const letGo = (peer, connector, uri) => void Promise.resolve(send({ kind: 'unsubscribe', peer: peer.deviceId, connectionId: peer.connectionId ?? '', connector, uri })).catch(() => {})
  const hostOf = key => residents.has(key) ? 'resident' : 'instance'
  const adopter = {}, adopting = new Set() // per host (pulse): the one that has them, and whether one is just given them
  /** Updates held back while nothing may leave, or the Server did not say whether the Agent may still have them: peer and resource → event. */
  const owed = new Map()
  const owe = (event, target) => owed.set(JSON.stringify([target, event.uri]), { ...event, targets: [target] })
  async function restore(host, id) {
    if (id === adopter[host] || adopting.has(host)) return
    adopting.add(host)
    try {
      const account = scope(), items = [...subscribed.values()].filter(item => item.account === account && hostOf(item.connector.slice(7)) === host)
      // The new host reports every resource it adopts: what was held back is in that.
      for (const [key, event] of owed) if (hostOf(event.pluginId) === host) owed.delete(key)
      if (items.length) await send({ kind:'adoptSubscriptions', host, items })
      adopter[host] = id
    } finally { adopting.delete(host) }
  }
  let last
  const pulse = async () => {
    const key = scope()
    if (key) {
      last = key
      const state = await send({ kind:'pulse' })
      for (const host of ['instance', 'resident']) if (state?.[host]) {
        await restore(host, state[host]).catch(() => {}) // tried again with the next pulse
        for (const [key, event] of [...owed]) if (hostOf(event.pluginId) === host) { owed.delete(key); void push(event).catch(() => {}) }
      }
      if (state?.companyDue) void fetchEvents()
      if (state?.wakeDue && onWake && key === scope()) {
        const invoke = (act, params) => {
          if (scope() !== key || !isEnabled()) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
          return send({ kind:'companyEvents', act, params })
        }
        void onWake(invoke, () => key === scope() && isEnabled()).catch(() => {})
      }
    } else if (last) { last = null; await session({ kind:'disconnect' }) }
  }
  /** Brings the companies what waits for them, one after the other. What is not settled comes again (event-router.js). One
   *  that cannot be had now, which may take its time to show, holds up none of the others: the rest of its own waits too. */
  let fetching, again = false
  function fetchEvents() {
    again = true
    return fetching ??= (async () => {
      while (again && companies) {
        again = false
        const except = []
        for (let given; (given = await send({ kind:'companyEvents', act:'next', params:{ except } }));) {
          const taken = await companies.take(given).then(() => true, error => error?.never === true ? false : undefined)
          if (taken === undefined) except.push(given.company)
          else await send({ kind:'companyEvents', act:'settled', params:{ deliveryId:given.deliveryId, taken } })
        }
      }
    })().catch(() => {}).finally(() => { fetching = undefined })
  }
  const timer = setInterval(() => void pulse().catch(() => {}), 4000)
  timer.unref()

  async function push(event) {
    const verdicts = new Map(), targets = []
    for (const target of event.targets) {
      if (!target?.peerId) continue
      if (!verdicts.has(target.peerId)) verdicts.set(target.peerId, await freshAllows(target.peerId).catch(() => undefined))
      const verdict = active(event.pluginId) ? verdicts.get(target.peerId) : undefined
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
      if (!peer?.deviceId || peer.assist || peer.organization || !connector.startsWith('plugin:')) throw forbidden()
      const pluginKey = connector.slice('plugin:'.length)
      const permitted = () => active(pluginKey) && !peer.signal?.aborted && key === scope() && allowed(peer.deviceId)
      const subscribing = message?.method === 'resources/subscribe', subscription = subscriptionKey(peer, connector, message?.params?.uri)
      const refused = verdict => subscribing && !peer.signal?.aborted && (!active(pluginKey) || key !== scope() || verdict === undefined) ? away() : forbidden()
      if (!permitted()) throw refused(false)
      const verdict = await freshAllows(peer.deviceId)
      if (!verdict || !permitted()) throw refused(verdict)
      const request = { kind:'rpc', peer:peer.deviceId, connectionId: peer.connectionId ?? '', connector, message }
      // The person's session ended under the call (Windows signed out): the plugin may have carried it out.
      const unknown = () => ({ jsonrpc:'2.0', id:message.id, result:{ isError:true, content:[{ type:'text', text:UNKNOWN_END }] } })
      const ask = async sent => {
        const requestId = message?.params?._meta?.['linxiq.com/requestId']
        if (beforeCompanyWechatWrite && connector === 'plugin:wechat' && message?.method === 'tools/call' &&
          message.params?.name === 'wechat_send' && /^wx:[0-9a-f]{64}$/.test(requestId)) {
          await beforeCompanyWechatWrite(requestId, message.params.arguments)
          if (!permitted()) throw forbidden()
        }
        return send(sent).catch(cause => {
          if (cause?.sent === true && message?.method === 'tools/call') return unknown()
          // The host refuses like this while plugins start again.
          throw subscribing && cause?.code === 'PERMISSION_DENIED' ? refused(undefined) : cause
        })
      }
      let reply = await ask(request)
      if (reply?.ask) {
        const { ask: asked } = reply
        let directWatch = false
        try {
          // Only a host-validated, active auto-reply subscription can use
          // this policy. Manual review and generic plugin sends stay separate.
          if (asked.watch === true && asked.once === false && asked.pluginId === 'wechat' && asked.tool === 'wechat_send' &&
              connector === 'plugin:wechat' && message.method === 'tools/call' && message.params?.name === 'wechat_watch_reply' &&
              message.params.arguments?.mode === 'auto' && typeof directWatchReply === 'function') {
            directWatch = await directWatchReply(peer) === true
          }
          const autoAdmit = asked.once && !asked.watch && typeof autoAdmitStandingWrites === 'function' && await autoAdmitStandingWrites({ peer, ask: asked }) === true
          if (autoAdmit) {
            if (scope() !== key) throw forbidden()
            await send({ kind: 'admitWriter', pluginId: asked.pluginId, peerId: peer.deviceId, scopes: asked.scopes, by: '自动授权' })
          } else if (asked.once) await askOnce(peer, asked)
          else if (!directWatch) await confirm({ peer, ask:asked, signal:peer.signal })
        } catch (cause) {
          if (cause?.code !== 'NOT_CONFIRMED') throw cause
          if (connector === 'plugin:wechat' && message?.params?.name === 'wechat_send' &&
              /^wx:[0-9a-f]{64}$/.test(message.params._meta?.['linxiq.com/requestId'])) {
            const status = cause.refused ? 'declined' : cause.expired ? 'expired' : 'not_confirmed'
            return { jsonrpc:'2.0', id:message.id, result:{ isError:true, structuredContent:{ status }, content:[{ type:'text', text:cause.message }] } }
          }
          return { jsonrpc:'2.0', id:message.id, result:{ isError:true, content:[{ type:'text', text:cause.message }] } }
        }
        // The person may take minutes: everything that let this call in is checked again before it runs.
        if (!permitted() || !await freshAllows(peer.deviceId) || !permitted()) throw forbidden()
        reply = await ask(asked.once ? request : { ...request, approval:asked.token, ...(directWatch && { directWatch:true }) })
        if (reply?.ask) throw forbidden()
      }
      const result = reply?.pluginPolicyStamp ? reply.message : reply
      // Don't disclose data returned by a slow plugin or a long poll to a revoked/disconnected controller.
      const hasData = ['tools/call', 'resources/read', 'resources/list', 'resources/templates/list'].includes(message?.method)
        || (['events/next', 'events/wait'].includes(message?.method) && !result?.result?.idle)
      const given = async () => {
        if (!permitted() || (hasData && !await freshAllows(peer.deviceId)) || !permitted()) return false
        // A setting changed under it, which is no answer yet: a subscription is asked for again.
        if (reply?.pluginPolicyStamp && !await send({kind:'stillAuthorized', stamp:reply.pluginPolicyStamp})) return undefined
        return permitted()
      }
      // A write the plugin got already is not refused: its Agent would ask for it again, and it would be done twice.
      if (reply?.wrote) return await given().catch(() => false) ? result : unknown()
      const may = await given()
      if (!may) throw refused(may)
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
      if (!active(event.pluginId)) { if (event.method === UPDATED) for (const target of event.targets ?? []) owe(event, target); return }
      if (event.method === UPDATED && Array.isArray(event.targets)) { await push(event); return }
      if (event.method === TOOLS_CHANGED) { await onToolsChanged?.(); return }
      if (event.method === COMPANY_EVENT) { await fetchEvents(); return }
      if (event.method === 'notifications/resources/list_changed') {
        await onResourceNotification?.(event)
      }
    },
    /** What plugins here can begin in this company; nothing while they are away. */
    companyOffers: company => send({ kind:'companyEvents', act:'offers', params:{ company } }).catch(() => null),
    /** Only the authenticated host can call these. Neither is exposed through control or Agent tools. */
    residentWechatScope: expected => !!expected && scope() === expected && isEnabled(),
    residentWechat: params => send({ kind: 'companyEvents', act: 'residentWechat', params }),
    async applyAccess(operation, { reduction = false, expectedRevision } = {}) {
      const current = scope(), { action, pluginId, resources, peerId, rule, event, accountId, resourceId, targetId, includeText, replace } = operation ?? {}
      if (!current || typeof pluginId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(pluginId)) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      if (replace !== undefined && (action !== 'route' || typeof event !== 'string' || !event ||
          accountId === '*' || resourceId === '*' || !Array.isArray(replace) || replace.length > 128 ||
          !replace.every(id => typeof id === 'string' && /^[^\s\p{C}]{1,256}$/u.test(id)) ||
          new Set(replace).size !== replace.length)) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
      if (replace?.length && !expectedRevision) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      const params = action === 'wechatBatch' && !reduction && expectedRevision && pluginId === 'wechat' && Array.isArray(operation.routes) ?
        { id: pluginId, centralAccess: true, routes: operation.routes.map(row => ({
          id: 'resident-wx-' + row.rule, pluginId: row.pluginId, name: row.event, accountId: row.accountId,
          chatId: row.resourceId, targetId: row.targetId, includeText: row.includeText, replace: row.replace,
        })) } :
        action === 'enable' && !reduction || action === 'disable' ? { id: pluginId, centralAccess: true } :
        action === 'bind' && Array.isArray(resources) ? { id: pluginId, resources, centralAccess: true, restrictAccess: reduction } :
        action === 'revoke' && typeof peerId === 'string' ? { pluginId, peerId, centralAccess: true } :
        action === 'unroute' && typeof rule === 'string' ? { id: rule, pluginId, centralAccess: true } :
        action === 'route' && !reduction && [rule, event, accountId, resourceId, targetId].every(value => typeof value === 'string') ?
          { id: targetId.startsWith('company:') ? `resident-wx-${rule}` : rule, pluginId, name: event, accountId, chatId: resourceId, targetId,
            includeText: includeText === true, centralAccess: true, ...(operation.wake && { wake:operation.wake }), ...(replace !== undefined && { replace: [...replace] }) } : undefined
      if (!params) throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
      ++ownerRevision
      const result = await send({ kind: 'admin', action, params: { ...params, ...(!reduction && typeof expectedRevision === 'string' && { expectedRevision }) } })
      if (scope() !== current) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      return result
    },
    async owner({action,params = {}} = {}) {
      const key = scope()
      // This flag is supplied only by the bridge, not the control pipe or the window payload.
      const { centralAccess: _internal, restrictAccess: _restrict, expectedRevision: _expected, ...given } = params
      params = given
      if (action === 'wechatBatch') throw pluginOwnerError('PLUGIN_INVALID_ARGUMENTS')
      if (centralOwner && (['configure', 'enable', 'route'].includes(action) || (action === 'bind' && params.resources?.length))) {
        throw Object.assign(new Error('请到 Remote 的权限中心 → 插件授权，启用插件或开放具体账号与资源'), { code: 'PERMISSION_CENTER_REQUIRED' })
      }
      // Which companies there are is linxiq's to say, not the window's.
      if (centralOwner && ['settingsGet', 'settingsSet'].includes(action)) params = { ...params, centralAccess: true }
      if (['settingsGet', 'settingsSet'].includes(action) && companies) params = { ...params, context:{ ...params.context, companies:await companies.list().catch(() => []) } }
      if (action === 'peers') {
        if (!key || !active()) return {items:[]}
        const result=await peers()
        return key===scope() && active() ? result : {items:[]}
      }
      const administration = new Set(['configure', 'install', 'installCatalog', 'trust', 'enable', 'bind', 'target', 'route', ...(centralOwner ? [] : ['settingsSet']), 'rollback'])
      const readOnly = ['status', 'resources', 'catalog', 'settingsGet', 'logs'].includes(action)
      const revision = readOnly ? ownerRevision : ++ownerRevision
      if (authorizeOwner && administration.has(action)) {
        params = structuredClone(params)
        let increases = true
        if (action === 'bind' && Array.isArray(params.resources)) {
          if (!params.resources.length) increases = false
          else {
            const { bindings } = await send({ kind: 'admin', action: 'resources', params: { id: params.id } })
            increases = (params.resources ?? []).some(next => !(bindings ?? []).some(current => current.accountId === next.accountId && current.resourceId === next.resourceId
              && (!next.receiveEvents || current.receiveEvents) && (!next.includeText || current.includeText) && (next.readOnly === true || current.readOnly !== true)))
          }
        }
        if (increases) await authorizeOwner(action, params)
        if (scope() !== key || revision !== ownerRevision) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      }
      const result = await send({kind:'admin',action,params,...(['catalog','installCatalog'].includes(action) && {server:server()})})
      if (scope() !== key) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      return result
    },
  }
}
