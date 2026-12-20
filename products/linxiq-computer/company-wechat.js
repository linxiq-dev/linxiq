/**
 * WeChat lives in the signed-in person's plugin session, the company in a resident.
 * Both computers use their ordinary encrypted link. The reverse calls additionally
 * prove the HOST (not an Agent's controller), site, company and current service version.
 * The Remote only locates the two endpoints; it never carries a WeChat body here.
 */
import { randomUUID } from 'node:crypto'
import { companyRunCodec } from './company-run-channel.js'

const IDENTIFIER = /^[\w.:@+/=-]{1,100}$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
// The signed request still has to arrive in twenty seconds. Only the
// authenticated write can wait for the person's mailbox, then receive a fresh
// short-lived receipt bound to the same request, host and service version.
const WRITE_WAIT = 650_000
const COMMANDS = new Set(['list', 'connect', 'activate', 'disconnect', 'reply'])
const PATH = '/api/v1/services/company-wechat'
const unavailable = () => ({ state: 'unavailable' })
const deny = () => { throw Object.assign(new Error('公司站点或微信来源授权不可用'), { code: 'PERMISSION_DENIED' }) }
const check = ok => { if (!ok) deny() }
const matches = (re, value) => typeof value === 'string' && re.test(value)
const same = (left, right) => left.companyId === right.companyId && left.serviceId === right.serviceId
const permitted = context => context.current() && !context.signal.aborted

/** Called only after the source host has filtered the real event. Keep the body on the
 * person's side of the Windows service boundary until the company accepts metadata. */
export async function forwardCompanyWechat(envelope, current, dispatch) {
  if (!current()) return unavailable()
  const { text, ...event } = envelope.event
  try {
    const first = await dispatch({ ...envelope, event, check: true })
    if (first?.state !== 'allowed') return first?.state === 'ignored' ? first : unavailable()
    if (!current()) return unavailable()
    return await dispatch({ ...envelope, check: false })
  } catch { return unavailable() }
}

export function createCompanyWechat({ session, identity, crypto, remote, controller, source, sourceLive, siteLive, deliver, sendReply }) {
  const codec = companyRunCodec(crypto, identity), received = new Map(), writes = new Map()
  const validate = (p, context) => check(permitted(context) && matches(UUID, p.companyId) && matches(UUID, p.serviceId))

  async function directory(p, context, sourceId) {
    validate(p, context)
    const found = await remote(PATH, { company: p.companyId, service: p.serviceId, ...(sourceId && { source: sourceId }) }, context.signal, context.current)
    validate(p, context)
    check(found.site && Array.isArray(found.sources) && Number.isSafeInteger(found.version))
    if (sourceId) check(found.sources.length === 1 && found.sources[0].id === sourceId)
    else check(found.site.id === identity().deviceId)
    return found
  }

  // Same chunking and signed device envelopes as the run channel. A separate grant
  // namespace prevents messages from the run protocol from being accepted here.
  const pair = (p, result, target) => ({
    id: 'wechat:' + p.serviceId + ':' + result.version,
    company: p.companyId, source: result.site, target,
  })
  async function cross(p, context, grant, lane, beforeSend) {
    const peer = lane === 'command' ? grant.target : grant.source
    check(grant.target.id !== grant.source.id)
    const link = await controller()
    const { client, target } = await link.connect(peer.id)
    check(target?.deviceId === peer.id && target.publicKey === peer.key)
    if (beforeSend) await beforeSend()
    validate(p, context)
    const message = { op: 'resident.wechat', id: randomUUID(), lane, expires: Date.now() + 20_000,
      companyId: p.companyId, serviceId: p.serviceId, sourceDeviceId: grant.target.id }
    const pieces = codec.pack(grant, message, p, 'request')
    const writing = lane === 'command' && p.op === 'reply'
    const response = await client.rpc('link.company', { ...message, pieces }, context.signal, { timeoutMs: writing ? WRITE_WAIT + 5000 : 20_000 })
    validate(p, context)
    let receipt = message
    if (writing && response?.replyExpires !== undefined) {
      const expires = response.replyExpires
      check(Number.isSafeInteger(expires) && expires > Date.now() && expires <= Date.now() + 30_000)
      receipt = { ...message, expires }
    }
    return codec.open(grant, receipt, response?.pieces, 'reply')
  }

  /** The sender cannot choose a resource, recipient or plugin method for a reply. */
  async function atSource(p, context, recheck) {
    validate(p, context)
    const { op, companyId, serviceId, approvedBindingId, subscriptionId } = p
    check(COMMANDS.has(op))
    const request = { companyId, serviceId, approvedBindingId, subscriptionId }
    if (op !== 'reply') {
      const answer = await source({ op, ...request })
      validate(p, context)
      return answer
    }
    const { deliveryId, text } = p
    check(matches(/^wx:[a-f0-9]{64}$/, deliveryId) && typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 16 * 1024)
    const stop = new AbortController(), signal = AbortSignal.any([context.signal, stop.signal])
    const verify = async () => {
      validate(p, context)
      if (recheck) await recheck()
      const binding = await source({ ...request, op: 'verifyReply' })
      check(permitted(context) && binding.sourceDeviceId === identity().deviceId)
      return binding
    }
    const binding = await verify()
    check(!writes.has(deliveryId) && writes.size < 32)
    writes.set(deliveryId, async args => {
      check(!signal.aborted && args?.action === 'text' && args.text === text &&
        args.account_id === binding.accountId && args.chat_id === binding.chatId.replace(/^wechat-chat:/, ''))
      await verify()
      check(!signal.aborted)
    })
    const watchdog = setInterval(() => void verify().catch(() => stop.abort()), 2000).unref()
    try {
      // Preserve the original delivery ID through the ordinary plugin write gate.
      // The company outbox fenced it durably before invoking us. Never retry a send.
      const answer = await sendReply(companyId, { id: deliveryId, text, channel: { device: binding.sourceDeviceId,
        account: binding.accountId, chat: binding.chatId, plugin: 'wechat' } }, signal)
      const state = ['verified', 'declined', 'expired', 'not_confirmed'].includes(answer?.status) ? answer.status : 'unknown'
      return { deliveryId, state }
    } finally { writes.delete(deliveryId); clearInterval(watchdog); stop.abort() }
  }

  async function atSite(p, context) {
    validate(p, context)
    check(siteLive(p) && p.op === 'event' && typeof p.check === 'boolean' && (!p.check || p.event?.text === undefined))
    const { companyId, serviceId, sourceDeviceId, subscriptionId, event } = p
    return deliver({ companyId, serviceId, sourceDeviceId, subscriptionId, event, check: p.check }, context.signal)
  }

  /** Called by the session host on Windows, or directly by the source on other installs. */
  async function event(envelope, stillCurrent) {
    const { accountScope, approvedBindingId, companyId, serviceId, sourceDeviceId, subscriptionId, event, check: metadataOnly } = envelope
    const conn = session(AbortSignal.timeout(13_000))
    const context = { signal: conn.signal, current: () => conn.current() && stillCurrent() && sourceLive(accountScope) }
    const p = { companyId, serviceId, sourceDeviceId, subscriptionId, event, check: metadataOnly, op: 'event' }
    if (!permitted(context) || sourceDeviceId !== identity().deviceId) return unavailable()
    const verify = async () => {
      validate(p, context)
      const row = await source({ op: 'verifyEvent', companyId, serviceId, approvedBindingId, subscriptionId })
      check(permitted(context) && row.sourceDeviceId === sourceDeviceId && event?.accountId === row.accountId && event?.chatId === row.chatId)
    }
    try {
      if (siteLive(p)) { await verify(); return await atSite(p, context) }
      const found = await directory(p, context, sourceDeviceId)
      return await cross(p, context, pair(p, found, found.sources[0]), 'feedback', verify)
    } catch { return unavailable() }
  }

  /** A site request may select only an approved binding. Source IDs are not accepted from a browser. */
  async function command(params, context) {
    const { companyId, serviceId, approvedBindingId, subscriptionId, op } = params
    const p = { companyId, serviceId, approvedBindingId, subscriptionId, op,
      ...(op === 'reply' && { deliveryId: params.deliveryId, text: params.text }) }
    validate(p, context)
    check(COMMANDS.has(op) && siteLive(p))
    // Resolving one opaque grant does not require enumerating the publisher's
    // WeChat contacts. Only an explicit list request discovers their names.
    const [local, found] = await Promise.all([
      (op === 'list' ? atSource(p, context) : source({ op: 'owns', companyId, serviceId, approvedBindingId })).catch(() => ({})),
      directory(p, context).catch(() => null),
    ])
    const here = local.bindings ?? []
    validate(p, context)
    const sources = found?.sources ?? []
    if (op === 'list') {
      const candidates = await Promise.allSettled(sources.map(peer =>
        cross(p, context, pair(p, found, peer), 'command').then(answer =>
          answer.bindings.filter(b => b.sourceDeviceId === peer.id && peer.rules.includes(b.approvedBindingId))
            .map(b => ({ ...b, sourceName: peer.name })))))
      validate(p, context)
      const all = [...here.map(b => ({ ...b, sourceName: found?.site?.name || '本机' })), ...candidates.flatMap(v => v.status === 'fulfilled' ? v.value : [])]
      const bindings = all.filter(b => all.filter(x => x.approvedBindingId === b.approvedBindingId).length === 1).slice(0, 96)
      const unconfirmed = sources.filter((_, i) => candidates[i].status === 'rejected' &&
        (candidates[i].reason?.code === 'PEER_NOT_CONFIRMED' || /PEER_NOT_CONFIRMED|还没在你开着保险箱/.test(candidates[i].reason?.message)))
      const reason = unconfirmed.length ? '「' + unconfirmed.map(peer => peer.name).join('、') +
        '」尚未信任「' + found.site.name + '」。请在来源电脑打开灵栖的「设置 → 保险箱」，比对两台电脑的核对码。一致并确认信任后，再刷新会话列表。' :
        bindings.length < all.length ? '有重复或过多的来源授权，请在插件授权中核对。' :
        !found || candidates.some(v => v.status === 'rejected') ? '部分设备未能核对，请检查两端版本、登录状态和网络。' :
        !bindings.length ? '当前没有可接入的会话。请在权限中心确认会话已分配给这家公司，并检查微信所在电脑是否在线。' : undefined
      return { bindings, ...(reason && { reason }) }
    }
    const remoteSources = sources.filter(peer => peer.rules.includes(approvedBindingId))
    const localMatch = local.owned === true
    check(remoteSources.length + Number(localMatch) <= 1)
    if (!remoteSources.length) return atSource(p, context) // local host rechecks even when the directory is down
    const peer = remoteSources[0]
    const answer = await cross(p, context, pair(p, found, peer), 'command')
    if (op === 'connect') check(answer?.sourceDeviceId === peer.id)
    return answer
  }

  /** link.company on an ordinary same-account desktop connection only. Re-resolve the
   * site on receipt and require proof by the registered host's device key. */
  async function receive(message, peer, signal) {
    const { sourceDeviceId, id, expires, lane } = message
    check(peer.agent === false && matches(UUID, id) && matches(IDENTIFIER, sourceDeviceId) &&
      Number.isSafeInteger(expires) && expires > Date.now() && expires <= Date.now() + 30_000 &&
      ['command', 'feedback'].includes(lane) && Array.isArray(message.pieces) && message.pieces.length <= 5)
    let context = session(AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, expires - Date.now()))]))
    const resolve = async () => {
      const found = await directory(message, context, sourceDeviceId)
      const grant = pair(message, found, found.sources[0])
      const sender = lane === 'command' ? grant.source : grant.target
      check(sender.identity === peer.identity && grant.target.id !== grant.source.id)
      return grant
    }
    const grant = await resolve()
    const p = codec.open(grant, message, message.pieces, 'request')
    validate(p, context)
    check(same(p, message))
    for (const [token, until] of received) if (until <= Date.now()) received.delete(token)
    check(!received.has(id) && received.size < 2048)
    received.set(id, expires)
    const writing = lane === 'command' && p.op === 'reply'
    if (writing) {
      const accepted = context
      const longer = session(AbortSignal.any([signal, AbortSignal.timeout(WRITE_WAIT)]))
      check(permitted(accepted) && accepted.scope === longer.scope)
      context = longer
    }
    const recheck = async () => {
      const live = await resolve()
      check(live.id === grant.id && live.source.id === grant.source.id && live.source.key === grant.source.key)
    }
    if (lane === 'feedback') check(p.sourceDeviceId === grant.target.id)
    const result = lane === 'command' ? await atSource(p, context, recheck) : await atSite(p, context)
    validate(p, context)
    if (writing && Date.now() + 2000 >= expires) {
      const replyExpires = Date.now() + 20_000
      return { replyExpires, pieces: codec.pack(grant, { ...message, expires: replyExpires }, result, 'reply') }
    }
    return { pieces: codec.pack(grant, message, result, 'reply') }
  }

  return { event, command, receive,
    // The normal plugin write gate can wait on an email decision. Recheck the route
    // even if the desktop controller's local RPC itself survived a timeout.
    async beforeWrite(id, args) {
      const verify = writes.get(id)
      if (!verify) deny()
      await verify(args)
    },
  }
}
