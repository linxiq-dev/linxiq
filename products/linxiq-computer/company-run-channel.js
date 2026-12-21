import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { companyRunAuthority, createCompanyResidentRuns, RUN_LEASE, RUN_REPORT, RUN_START, RUN_STOP } from './company-resident-runs.js'

export const RUN_CHECK = 'linxiq/companyRunCheck'
const PATH = '/api/v1/services/company-run-relay', PROOF = '/api/v1/services/company-run-authority'
const COMMANDS = new Set([RUN_START, RUN_STOP]), FEEDBACK = new Set([RUN_LEASE, RUN_REPORT, RUN_CHECK, 'linxiq/companyRunDisk'])
const PROBE = 'linxiq/companyRunProbe'
const BLOCK = 32_000, LIMIT = 680_000, life = 12_000, maxWait = 15_000
const uuid = /^[0-9a-f-]{36}$/
const unavailable = () => Object.assign(new Error('目标设备未就绪或本轮派活尚未确认'), { code: 'COMPANY_RUN_TARGET_UNAVAILABLE' })
const no = () => Object.assign(new Error('公司设备通道的授权、任务或收件人不一致'), { code: 'PERMISSION_DENIED' })
const makeHead = (grant, message, direction, at, count) => ({ company: grant.company,
  id: `company-run:${grant.id}:${message.lane}:${message.id}:${direction}:${at}/${count}`, expires: message.expires })

/** End-to-end opaque envelopes: use the SDK's normal device-letter format, including on chunks of large business messages. */
export function companyRunCodec(crypto, identity) {
  return {
    pack(grant, message, value, direction) {
      const sender = (message.lane === 'command') === (direction === 'request') ? grant.source : grant.target
      const recipient = sender === grant.source ? grant.target : grant.source, local = identity()
      if (sender.id !== local.deviceId || sender.key !== local.publicKey) throw no()
      const bytes = Buffer.from(JSON.stringify(value))
      if (!bytes.length || bytes.length > LIMIT) throw Object.assign(new Error('派活内容超过安全传输上限，未发送'), { code: 'COMPANY_RUN_TOO_LARGE' })
      const count = Math.ceil(bytes.length / BLOCK), pieces = []
      for (let i = 0; i < count; i++) pieces.push(crypto.sealLetter(makeHead(grant, message, direction, i, count), recipient.key,
        { from: sender.id, privateKey: local.privateKey }, { to: recipient.id, piece: bytes.subarray(i * BLOCK, (i + 1) * BLOCK).toString('base64url') }))
      return pieces
    },
    open(grant, message, pieces, direction) {
      const sender = (message.lane === 'command') === (direction === 'request') ? grant.source : grant.target
      const recipient = sender === grant.source ? grant.target : grant.source, local = identity()
      if (recipient.id !== local.deviceId || recipient.key !== local.publicKey || !Array.isArray(pieces) || !pieces.length || pieces.length > 22) throw no()
      const list = pieces.map((part, i) => {
        const { body } = crypto.openLetter(makeHead(grant, message, direction, i, pieces.length), part, local, { from: sender.id, key: sender.key })
        if (body?.to !== recipient.id || typeof body.piece !== 'string' || !/^[\w-]+$/.test(body.piece)) throw no()
        const piece = Buffer.from(body.piece, 'base64url')
        if (i < pieces.length - 1 ? piece.length !== BLOCK : !piece.length || piece.length > BLOCK) throw no()
        return piece
      })
      const bytes = Buffer.concat(list)
      if (bytes.length > LIMIT) throw no()
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    },
  }
}

/** The publisher and target each run this in their own authenticated host (never in a browser, connector or Agent).
 * `executor` is admitted only by the signed platform supervisor factory; omitting it leaves inbound starts unavailable. */
export function createCompanyRunChannel({ call, crypto, identity, current, lifetime, file, target, residentReady, residentCall, executor, listPrograms, now = Date.now }) {
  const codec = companyRunCodec(crypto, identity), leases = new Map(), pending = new Map(), serving = new Map(), starts = new Map()
  const own = new AbortController(), signal = AbortSignal.any([own.signal, lifetime])
  let closed = false, polling = false, readyAt = 0, programsAt = 0, programs, generation = 0
  const live = () => !signal.aborted && !closed && current()
  const send = (payload, local = signal) => {
    if (!live() || local.aborted) throw unavailable()
    return call(PATH, payload, AbortSignal.any([local, signal]))
  }
  const authority = (grant, p, local) => call(PROOF, {
    id: grant.id, company: p.companyId, service: p.serviceId, target: p.expectedDeviceId, enrolledAgent: p.endpointId,
  }, local)
  const matches = (grant, p) => p?.companyId === grant.company && p?.serviceId === grant.service && p?.expectedDeviceId === grant.target.id && p?.endpointId === grant.enrolledAgent
  const who = grant => ({ companyId: grant.company, serviceId: grant.service, residentUserId: grant.source.owner, residentDeviceId: grant.source.id,
    targetUserId: grant.target.owner, targetDeviceId: grant.target.id })
  const verify = (grant, p, proof) => matches(grant, p) && proof?.id === grant.id && proof.company === grant.company && proof.service === grant.service &&
    proof.source === grant.source.id && proof.target === grant.target.id && proof.sourceUser === grant.source.owner && proof.targetUser === grant.target.owner &&
    proof.enrolledAgent === p.endpointId && proof.state === 'active' && proof.ownerApproved === true && proof.expiresAt > now()
  const runKey = (grant, p) => JSON.stringify([grant.id, p.runId, p.lease])
  const identityMatches = (a, b) => Object.entries(b).every(([key, value]) => a?.[key] === value)
  const boundContext = (grant, packet) => {
    const key = runKey(grant, packet)
    let state = leases.get(key)
    if (!state || state.abort.signal.aborted) {
      if (leases.size >= 64) throw unavailable()
      const abort = new AbortController()
      state = { grant, refs: packet, abort, expires: Math.min(grant.expiresAt, now() + 50_000) }
      state.context = { ...who(grant), signal: AbortSignal.any([abort.signal, signal]),
        async rpc(method, p, callSignal) {
          const result = await exchange(grant, 'feedback', method, p, callSignal)
          if (method === RUN_LEASE && result?.valid && Number.isSafeInteger(result.validUntil)) state.expires = Math.min(grant.expiresAt, result.validUntil + 5000)
          return result
        } }
      leases.set(key, state)
    }
    return state
  }
  const resolve = companyRunAuthority({
    now,
    grantFor: async (p, given) => {
      const state = [...leases.values()].find(row => row.refs.companyId === p.companyId && row.refs.serviceId === p.serviceId && row.refs.runId === p.runId && row.refs.lease === p.lease &&
        !row.abort.signal.aborted && identityMatches(given, who(row.grant)))
      return state?.grant.id
    },
    lookup: (request, local) => call(PROOF, request, AbortSignal.any([local, signal])),
    assigned: async (p, given, local) => {
      const state = [...leases.values()].find(row => row.refs.companyId === p.companyId && row.refs.serviceId === p.serviceId && row.refs.runId === p.runId && row.refs.lease === p.lease &&
        !row.abort.signal.aborted && identityMatches(given, who(row.grant)))
      return !!state && (await exchange(state.grant, 'feedback', RUN_CHECK, p, local))?.active === true
    },
  })
  const receiver = executor && createCompanyResidentRuns({ file, target, executor, resolveCurrent: resolve, now })

  // An authenticated preflight may prepare the granted automatic directory, but it never starts a turn.
  async function probeHere(grant, p, proof, local) {
    if (!live() || local.aborted || !receiver?.methods.length || !executor?.probe || grant.target.id !== target.deviceId ||
        grant.target.owner !== target.ownerUserId || !Number.isSafeInteger(proof?.notBefore) || proof.notBefore > now() ||
        !Number.isSafeInteger(proof.expiresAt) || !verify(grant, p, proof) || !grant.enrolledAgent ||
        !p.scope || !proof.scope || !grant.scope || !identityMatches(grant.scope, proof.scope) || !identityMatches(proof.scope, grant.scope) ||
        !identityMatches(proof.scope, p.scope) || !identityMatches(p.scope, proof.scope)) return false
    const bound = AbortSignal.any([local, AbortSignal.timeout(Math.max(1, Math.min(life, proof.expiresAt - now())))])
    return await executor.probe(proof.scope, file, bound, grant.enrolledAgent, grant.company) && live() && !bound.aborted && proof.expiresAt > now()
  }

  // Local and relayed orders use the same live proof, lease, execution fence and reverse checks.
  async function dispatch(grant, lane, method, params, expires, local) {
    if (!(lane === 'command' ? COMMANDS.has(method) || method === PROBE : FEEDBACK.has(method)) || !matches(grant, params)) throw no()
    const proof = await authority(grant, params, local)
    if (!verify(grant, params, proof) || now() >= expires || local.aborted || !live()) throw no()
    if (method === PROBE) {
      return probeHere(grant, params, proof, local)
    } else if (lane === 'command') {
      if (!receiver?.methods.includes(method) || grant.target.id !== target.deviceId) throw unavailable()
      const state = boundContext(grant, params)
      const reply = await receiver.handle(method, params, state.context, local)
      if (method === RUN_STOP || ['already_ended', 'not_started', 'stopped'].includes(reply?.state)) {
        state.abort.abort(); leases.delete(runKey(grant, params))
      } else if (reply?.validUntil) state.expires = Math.min(grant.expiresAt, reply.validUntil + 5000)
      else state.expires = Math.min(grant.expiresAt, now() + 50_000)
      return reply
    } else {
      if (!residentReady(grant.company, grant.service)) throw unavailable()
      const started = starts.get(runKey(grant, params))
      if (!started || started.expires <= now() || !identityMatches(params, started.refs)) throw no()
      const result = await residentCall(method, method === RUN_CHECK ? params : { ...params, ownerAuthorized: true, deviceId: grant.target.id, grantId: grant.id }, local)
      if (method === RUN_LEASE && result?.valid && Number.isSafeInteger(result.validUntil)) started.expires = Math.min(grant.expiresAt, result.validUntil + 5000)
      return result
    }
  }

  async function incoming(message, main) {
    const { id, lane, grant, expires } = message
    if (!uuid.test(id) || !grant || expires <= now()) return
    let data
    try { data = codec.open(grant, message, message.pieces, 'request') } catch { return }
    const { method, params } = data ?? {}
    if (!(lane === 'command' ? COMMANDS.has(method) || method === PROBE : FEEDBACK.has(method)) || !matches(grant, params)) return
    let outcome
    try {
      const local = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, expires - now()))])
      outcome = { result: await dispatch(grant, lane, method, params, expires, local) }
    } catch (error) { outcome = { error: typeof error?.code === 'string' && /^[A-Z_]{1,100}$/.test(error.code) ? error.code : 'RUN_UNCONFIRMED' } }
    if (live() && now() < expires) {
      const pieces = codec.pack(grant, message, outcome, 'reply')
      main.reply = pieces
      await send({ op: 'reply', id, pieces }).catch(() => {})
    }
  }

  async function poll(activePublisher = true) {
    if (!live() || polling) return
    const at = now()
    for (const [key, state] of leases) if (state.expires <= at) { state.abort.abort(); leases.delete(key) }
    for (const [key, state] of starts) if (state.expires <= at) starts.delete(key)
    for (const [key, state] of serving) if (state.expires <= at) serving.delete(key)
    for (const [key, state] of pending) if (state.expires <= at) pending.delete(key)
    if (!receiver?.methods.length && !activePublisher && !pending.size) return
    polling = true
    try {
      if (receiver?.methods.length && at >= readyAt) {
        const currentScan = generation
        if (listPrograms && at >= programsAt) {
          // Do not advertise an empty directory while discovery is still in progress.
          // A refresh during this scan wins. A failed scan is retried promptly.
          let fresh
          try { fresh = await listPrograms() } catch { /* keep the previous report only until its lease expires */ }
          if (!live() || currentScan !== generation) return
          programs = fresh
          programsAt = fresh ? now() + 24_000 : 0
          if (!fresh) { readyAt = now() + 1500; return }
        }
        try { await send({ op: 'ready', ...(programs && { programs }) }) }
        catch (e) { if (!programs || e?.code !== 'INVALID_MESSAGE') throw e; await send({ op: 'ready' }) }
        if (currentScan === generation) readyAt = now() + 8000
      }
      const { items } = await send({ op: 'inbox' })
      if (!live() || !Array.isArray(items)) return
      for (const message of items) {
        const old = serving.get(message.id)
        if (old) {
          if (old.reply) void send({ op: 'reply', id: message.id, pieces: old.reply }).catch(() => {})
          continue
        }
        if (serving.size >= 96 || !Number.isSafeInteger(message.expires)) continue
        const job = { expires: message.expires }
        serving.set(message.id, job)
        void incoming(message, job).catch(() => {})
      }
    } catch { readyAt = 0 /* Without proof the lease clock continues to count down. */ }
    finally { polling = false }
  }

  async function exchange(grant, lane, method, params, senderSignal = signal) {
    const starting = method === RUN_START && params.op === 'start'
    const expires = Math.min(now() + (starting ? 21_000 : life), grant.expiresAt), id = randomUUID(), message = { id, lane, expires }
    const local = AbortSignal.any([signal, senderSignal, AbortSignal.timeout(Math.max(1, Math.min(starting ? 21_000 : maxWait, expires - now())))])
    if (expires <= now() || !matches(grant, params) || pending.size >= 48) throw unavailable()
    if (grant.source.id === target.deviceId && grant.target.id === target.deviceId) {
      const localIdentity = identity()
      if (localIdentity.deviceId !== target.deviceId || localIdentity.publicKey !== grant.target.key || grant.source.key !== grant.target.key) throw no()
      if (grant.source.owner !== target.ownerUserId || grant.target.owner !== target.ownerUserId ||
          !residentReady(grant.company, grant.service) || !live() || local.aborted) throw no()
      const result = await dispatch(grant, lane, method, structuredClone(params), expires, local)
      if (local.aborted || !live() || expires <= now()) throw unavailable()
      return result
    }
    const pieces = codec.pack(grant, message, { method, params }, 'request')
    pending.set(id, message)
    try {
      await send({ op: 'send', id, lane, grant: grant.id, expires, pieces }, local)
      while (live() && !local.aborted && now() < expires) {
        void poll()
        const result = await send({ op: 'result', id }, local)
        if (result.pieces) {
          const opened = codec.open(grant, message, result.pieces, 'reply')
          if (opened?.error) throw Object.assign(unavailable(), { code: opened.error })
          return opened.result
        }
        await delay(240, undefined, { signal: local })
      }
      throw unavailable()
    } finally {
      pending.delete(id)
      try { await send({ op: 'finish', id }, AbortSignal.timeout(2000)) } catch { /* Mailbox TTL is authoritative. */ }
    }
  }

  return { poll,
    refreshPrograms() { generation++; programsAt = 0; readyAt = 0 },
    async probe({ companyId, serviceId, reach }, caller = signal) {
      if (!live() || caller.aborted || reach?.by !== 'computer' || !residentReady(companyId, serviceId)) return false
      const local = AbortSignal.any([caller, signal, AbortSignal.timeout(life)])
      const { device, identity: endpointId, agent, cwd, access } = reach
      const p = { companyId, serviceId, expectedDeviceId: device, endpointId, scope: { agent, cwd, access } }
      const { grant } = await send({ op: 'locate', company: companyId, service: serviceId, target: device, enrolledAgent: endpointId }, local)
      if (!matches(grant, p) || !identityMatches(grant.scope, p.scope) || grant.source.id !== target.deviceId) return false
      const ok = device === target.deviceId
        ? await probeHere(grant, p, await authority(grant, p, local), local)
        : await exchange(grant, 'command', PROBE, p, local)
      return ok === true && live() && !local.aborted && residentReady(companyId, serviceId) && grant.expiresAt > now()
    },
    async command(method, p, caller) {
      if (!live() || !COMMANDS.has(method) || !residentReady(p?.companyId, p?.serviceId)) throw unavailable()
      const { grant } = await send({ op: 'locate', company: p.companyId, service: p.serviceId, target: p.expectedDeviceId, enrolledAgent: p.endpointId }, caller)
      if (!matches(grant, p) || (p.grantId !== undefined && grant.id !== p.grantId)) throw no()
      const key = runKey(grant, p)
      if (method === RUN_START && ['authorize', 'start', 'reconcile'].includes(p.op)) {
        const { companyId, serviceId, runId, taskId, lease, expectedDeviceId, endpointId, round, memberId, dispatcherMemberId, taskSource } = p
        const refs = { companyId, serviceId, runId, taskId, lease, expectedDeviceId, endpointId, round, memberId, dispatcherMemberId, taskSource }
        const prior = starts.get(key)
        if ((prior && !identityMatches(prior.refs, refs)) || (!prior && starts.size >= 64)) throw unavailable()
        starts.set(key, { refs, expires: Math.min(grant.expiresAt, now() + 50_000) })
      }
      const answer = await exchange(grant, 'command', method, p, caller)
      if (method === RUN_STOP && ['stopped', 'not_started', 'already_ended'].includes(answer?.state)) starts.delete(key)
      return answer
    },
    async close() {
      if (closed) return
      const retire = live()
      closed = true; own.abort()
      const retiring = retire ? call(PATH, { op: 'retire' }, AbortSignal.timeout(2000)).catch(() => {}) : null
      for (const state of leases.values()) state.abort.abort()
      leases.clear(); starts.clear()
      await Promise.allSettled([receiver?.close(), retiring])
    },
  }
}
