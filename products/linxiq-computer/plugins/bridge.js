import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createPluginHost, pluginOwnerError, pluginOwnerHint } from './host.js'
import { createDistribution } from './catalog.js'

const forbidden = () => Object.assign(Error('当前身份没有有效的插件授权'), {code:'PERMISSION_DENIED'})

// The service never opens the interactive user's policy, credentials, store or plugin executables.
// Only this module, on the signed-in user's side of session-link, owns the instances.
export function userPluginSession({ home, create = createPluginHost, now = Date.now, distribution = createDistribution() }) {
  let instance, scope, ready, expires = 0, permits = false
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
    const directory = join(home, 'plugins', req.scope)
    const active = await serial(async () => {
      if (scope && scope !== req.scope) await stop()
      expires = now() + 16_000
      if (instance && req.enabled !== permits) await stop()
      permits = req.enabled === true
      if (!instance) {
        if (!existsSync(join(directory, 'policy.json')) && req.kind !== 'admin') return null
        if (!permits && req.kind !== 'admin') return null
        scope = req.scope
        instance = create({directory, enabled: live, builtinKeys:distribution.builtinKeys})
        ready = instance.start().then(() => true, () => false)
      }
      return instance
    })
    if (!active) {
      if (req.kind === 'describe') return []
      if (req.kind === 'pulse') return false
      throw Error('插件未配置')
    }
    if (req.kind === 'pulse') return true
    if (!await ready && !(req.kind === 'admin' && ['status', 'catalog', 'configure'].includes(req.action))) throw pluginOwnerError('PLUGIN_UNAVAILABLE')
    if (instance !== active) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
    if (req.kind === 'admin') {
      if (req.action === 'catalog') return distribution.list(active)
      if (!live() && !['status','resources','disable','revoke','unroute','reject'].includes(req.action)) throw pluginOwnerError('PLUGIN_PAUSED')
      if (req.action === 'installCatalog') return distribution.install(active,directory,req.params?.id)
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
      const message = await active.rpc(req.peer,req.connector,req.message)
      return { pluginPolicyStamp:stamp, message }
    }
    if (req.kind === 'stillAuthorized') return !!req.stamp && active.policyStamp() === req.stamp
    if (req.kind === 'preview') return active.preview(req.id)
    if (req.kind === 'commit') return active.commit(req.approval)
    throw Error('未知的插件请求')
  }
}

/** The authenticated device router and the owner-only pipe are deliberately different entry points. */
export function pluginBridge({ session, identity, allowed, freshAllows, confirm, isEnabled, peers = async () => ({items:[]}), audit = () => {} }) {
  const scope = () => {
    const key = identity()
    return key ? createHash('sha256').update(JSON.stringify(key)).digest('hex') : null
  }
  const send = req => {
    const key = scope()
    if (!key) throw pluginOwnerError('PLUGIN_SIGN_IN')
    return session({ ...req, scope:key, enabled:isEnabled() })
  }
  const active = () => !!scope() && isEnabled()
  let last
  const pulse = async () => {
    const key = scope()
    if (key) { last = key; await send({ kind:'pulse' }) }
    else if (last) { last = null; await session({ kind:'disconnect' }) }
  }
  const timer = setInterval(() => void pulse().catch(() => {}), 4000)
  timer.unref()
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
      const permitted = () => active() && !peer.signal?.aborted && key === scope() && allowed(peer.deviceId)
      if (!peer?.deviceId || peer.assist || peer.organization || !connector.startsWith('plugin:') ||
          !permitted() || !await freshAllows(peer.deviceId) || !permitted()) throw forbidden()
      const reply = await send({kind:'rpc', peer:peer.deviceId,connector,message})
      const result = reply?.pluginPolicyStamp ? reply.message : reply
      // Don't disclose data returned by a slow plugin or a long poll to a revoked/disconnected controller.
      const hasData = message?.method === 'tools/call' || (message?.method === 'events/next' && !result?.result?.idle)
      if (!permitted() || (hasData && !await freshAllows(peer.deviceId)) || !permitted()) {
        throw forbidden()
      }
      if (reply?.pluginPolicyStamp && !await send({kind:'stillAuthorized', stamp:reply.pluginPolicyStamp})) throw forbidden()
      if (!permitted()) throw forbidden()
      return result
    },
    async owner({action,params = {}} = {}) {
      const key = scope()
      if (action === 'peers') {
        if (!key || !active()) return {items:[]}
        const result=await peers()
        return key===scope() && active() ? result : {items:[]}
      }
      if (action !== 'approve') {
        const result = await send({kind:'admin',action,params})
        if (scope() !== key) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
        return result
      }
      const d = await send({kind:'preview',id:params.id})
      if (!active() || scope() !== key || !allowed(d.peerId)) throw pluginOwnerError('PLUGIN_APPROVAL_STALE')
      // The local key helper displays these exact values. The Remote never receives a message body.
      const text = JSON.stringify({purpose:'linxiq.plugin.approval',version:1, ...d})
      if (Buffer.byteLength(text) > 16384 || d.text.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(d.text.replace(/\n/g,''))) {
        throw pluginOwnerError('PLUGIN_APPROVAL_TEXT')
      }
      try { await confirm(text) }
      catch (cause) { throw pluginOwnerError(cause?.code === 'NOT_CONFIRMED' ? 'NOT_CONFIRMED' : 'APPROVAL_UNAVAILABLE') }
      if (!await freshAllows(d.peerId) || !active() || scope() !== key || !allowed(d.peerId)) throw pluginOwnerError('PLUGIN_APPROVAL_STALE')
      audit({ event:'plugin.approved', peer:d.peerId, tool:d.pluginId })
        // Once dispatched, a transport timeout or disconnect is not proof of failure.
        // Never show the generic "try again" hint for an accepted write.
        try {
          const receipt = await send({kind:'commit', approval:{id:d.id,binding:d.binding}})
          if (scope() !== key || !active()) throw pluginOwnerError('PLUGIN_WRITE_UNKNOWN')
          return receipt
        } catch (cause) {
          if (['PLUGIN_APPROVAL_STALE','TARGET_NOT_VISIBLE','BINDING_REQUIRED','OPERATION_UNAVAILABLE'].includes(cause?.code)) throw cause
          throw pluginOwnerError('PLUGIN_WRITE_UNKNOWN')
        }
    },
  }
}
