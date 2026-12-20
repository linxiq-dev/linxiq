import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, parse, relative, sep } from 'node:path'
import { digestRun, openRunFences } from './company-resident-runs-state.js'

export const RUN_START = 'linxiq/companyRunStart'
export const RUN_STOP = 'linxiq/companyRunStop'
export const RUN_REPORT = 'linxiq/companyRunReport'
export const RUN_LEASE = 'linxiq/companyRunLease'
export const LEASE_MS = 45_000
const HEARTBEAT_MS = 10_000, RPC_MS = 8_000, MAX_ACTIVE = 8, MAX_PERMITS = 96
const ID = /^[\w.:@+/=-]{1,100}$/
const COMPANY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const SOURCES = ['window', 'web', 'phone', 'hotkey', 'agent', 'routine', 'event', 'chat']
const KINDS = ['work', 'resume', 'check']
const REFS = ['companyId', 'serviceId', 'taskId', 'runId', 'lease', 'endpointId', 'expectedDeviceId', 'memberId', 'round', 'dispatcherMemberId', 'taskSource']
const IDENTITY = ['companyId', 'serviceId', 'residentUserId', 'residentDeviceId', 'targetUserId', 'targetDeviceId']
const SCOPE = ['agent', 'cwd', 'access']
const id = v => typeof v === 'string' && ID.test(v)
const int = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max
const text = (v, n) => typeof v === 'string' && Buffer.byteLength(v) <= n
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k))
const pick = (v, keys) => Object.fromEntries(keys.map(k => [k, v[k]]))
const same = (v, expected) => !!v && Object.entries(expected).every(([k, value]) => v[k] === value)
const error = (code, message) => Object.assign(new Error(message), { code })
const denied = () => { throw error('PERMISSION_DENIED', '未核验公司本轮派活及目标机主授权') }
const stale = () => { throw error('STALE', '这轮派活已经收回、替换或到期') }
const unconfirmed = () => { throw error('RUN_UNCONFIRMED', '尚未确认这轮派活的运行或停止状态') }
const unavailable = () => { throw error('HOST_CAPABILITY_MISSING', '目标设备或 Agent 不支持此次授权、工作目录或派活监督') }
const invalid = () => { throw error('INVALID', '公司派活请求格式不符') }

function references(p) {
  if (typeof p?.companyId !== 'string' || !COMPANY.test(p.companyId) ||
      ![p.serviceId, p.endpointId, p.expectedDeviceId, p.memberId].every(id) ||
      typeof p.runId !== 'string' || !/^r[0-9a-f]{1,60}$/.test(p.runId) ||
      typeof p.taskId !== 'string' || !/^LX-\d{1,14}$/.test(p.taskId) ||
      !int(p.round, 0) || !int(p.lease, 1) || p.dispatcherMemberId !== null && !id(p.dispatcherMemberId) || !SOURCES.includes(p.taskSource)) invalid()
  return Object.freeze(pick(p, REFS))
}
const scopeValid = s => only(s, SCOPE) && id(s.agent) && ['read', 'folder', 'full'].includes(s.access) &&
  typeof s.cwd === 'string' && s.cwd.length <= 1000 && isAbsolute(s.cwd) && s.cwd !== parse(s.cwd).root && !/^[\\/]{2}|[\u0000-\u001f\u007f]/.test(s.cwd)

async function directory(cwd, file) {
  try {
    const [canonical, privateDir] = await Promise.all([realpath(cwd), realpath(dirname(file))])
    const where = relative(canonical, privateDir)
    if (canonical !== cwd || !(isAbsolute(where) || where === '..' || where.startsWith('..' + sep))) denied()
    const info = await stat(cwd, { bigint: true })
    if (info.isDirectory()) return `${info.dev}:${info.ino}`
  } catch { /* A route never exposes a private path or filesystem error. */ }
  denied()
}

function terminalUpdate(finished) {
  const u = finished?.update
  if (finished?.stopped !== true || !only(u, ['state', 'steps', 'note', 'reply', 'stop', 'why', 'usage']) ||
      !['ended', 'away', 'limit'].includes(u.state) || u.steps !== undefined && !int(u.steps, 0) ||
      u.state !== 'ended' && (u.reply !== undefined || u.stop !== undefined) ||
      Object.entries({ note: 8000, reply: 256 * 1024, stop: 40, why: 4000 }).some(([k, max]) => u[k] !== undefined && !text(u[k], max)) ||
      u.usage !== undefined && (!only(u.usage, ['tokensIn', 'tokensOut', 'money']) ||
        ['tokensIn', 'tokensOut'].some(k => u.usage[k] !== undefined && !int(u.usage[k], 0)) ||
        u.usage.money !== undefined && !(typeof u.usage.money === 'number' && u.usage.money >= 0 && u.usage.money < 1e9))) return null
  return structuredClone(u)
}

/** Resolve access from the company-specific Remote ledger. `grantFor` reads the approved ID bound by
 * the authenticated channel, and `assigned` proves that this exact assignment is still live through that channel.
 * It intentionally supplies no fallback to legacy company shares, Agent tool access or the local settings file. */
export function companyRunAuthority({ lookup, grantFor, assigned, now = Date.now }) {
  return async (refs, identity, signal) => {
    if (signal.aborted) stale()
    const grantId = await grantFor(refs, identity, signal)
    if (!id(grantId) || signal.aborted) denied()
    const request = { id: grantId, company: refs.companyId, service: refs.serviceId, target: refs.expectedDeviceId, enrolledAgent: refs.endpointId }
    const proof = await lookup(request, signal)
    if (signal.aborted || !same(proof, { ...request, source: identity.residentDeviceId, sourceUser: identity.residentUserId,
      targetUser: identity.targetUserId, target: identity.targetDeviceId, ownerApproved: true, state: 'active' }) ||
        !['owned', 'shared'].includes(proof.deviceAccess) || !int(proof.notBefore, 1) || proof.notBefore > now() ||
        !int(proof.expiresAt, 1) || proof.expiresAt <= now() || !scopeValid(proof.scope)) denied()
    if (!await assigned(refs, identity, signal) || signal.aborted || proof.expiresAt <= now()) denied()
    return { binding: { ...refs, ...identity }, state: 'active', ownerApproved: true, deviceAccess: proof.deviceAccess,
      grantId, notBefore: proof.notBefore, expiresAt: proof.expiresAt, scope: pick(proof.scope, SCOPE) }
  }
}

/** Private target-host protocol, not a tool or HTTP entrypoint.
 *
 * `target` is the local signed-in identity { deviceId, ownerUserId }. `handle`'s third argument comes only
 * from the authenticated resident-to-target channel: the IDENTITY fields, its lifetime AbortSignal
 * (including sign-out, device suspension or disconnect), and rpc(method, body, signal) on that same
 * scoped reverse channel. A per-request cancellation signal, if any, is separate (fourth argument).
 *
 * `resolveCurrent(refs, identity, signal)` must freshly verify the current core assignment, both logged-in
 * devices, current resident service, and local owner's EXPLICIT company-run grant (not legacy company
 * permission). It returns { binding: { ...refs, ...identity }, state:'active', ownerApproved:true,
 * deviceAccess:'owned'|'shared', grantId, notBefore, expiresAt, scope:{agent,cwd,access} }. `shared` means
 * this exact target is currently explicitly shared to this company; `owned` requires matching accounts.
 * The owner grant ID must change when its authorization is replaced. A missing proof denies the run.
 *
 * The host supplies the executor. Only explicit, verified owner grants can select full access.
 * A full grant pins the initial working directory but does not promise a filesystem sandbox.
 * prove(spec, signal) confirms platform/Agent/installed mode and both directory and kill guarantees for
 * this exact pinned directory (dev:ino) and access. It has no task material and must not start a turn.
 * start(spec, { kind, task, prompt, limits, deadline }, signal) admits one fresh turn (no native resume),
 * returns { done: Promise<{stopped:true, update}> }; `done` confirms the entire job tree is no longer active.
 * It must atomically honor `spec.fence`, the abort signal, the pinned directory and the independent
 * watchdog, even during startup. renew(spec, previous, next, signal) compare-and-sets a live watchdog
 * and returns true only if applied. Each deadline is { expiresAt, monotonicExpiresAt } in milliseconds
 * on the host's wall and system monotonic clocks; prove the clocks are shared and enforce the earlier one.
 * A restricted grant cannot be upgraded by the caller or a task from an external conversation.
 * stop(spec) MUST persist a cancellation fence even before start completes; true means no process can
 * still run or start for that exact fence (also after restart). On recovery only the fence and authenticated
 * refs/IDs are available, not the path, prompts or structured task data. An RPC/IPC receipt alone is not proof.
 * Absent dependencies advertise no methods.
 */
export function createCompanyResidentRuns({ file, target, resolveCurrent, executor, now = Date.now, monotonic = () => Number(process.hrtime.bigint() / 1_000_000n) } = {}) {
  if (!id(target?.deviceId) || !id(target?.ownerUserId) || typeof file !== 'string' || !isAbsolute(file) ||
      typeof resolveCurrent !== 'function' || !['prove', 'start', 'renew', 'stop'].every(k => typeof executor?.[k] === 'function'))
    return { methods: Object.freeze([]), async handle() { unavailable() }, async close() {} }

  const { deviceId, ownerUserId } = target, db = openRunFences(file, [deviceId, ownerUserId])
  const permits = new Map(), jobs = new Map(), stopping = new Map(), shutdown = new AbortController()
  let closing
  const available = signal => { if (shutdown.signal.aborted || signal.aborted) stale() }
  const future = (expiresAt, ms = LEASE_MS) => int(expiresAt, 1) && expiresAt > now() && expiresAt <= now() + ms
  const budget = (...signals) => AbortSignal.any([...signals, AbortSignal.timeout(RPC_MS)])
  async function stopWithin(spec) {
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(() => executor.stop(spec)),
        new Promise(resolve => { timer = setTimeout(resolve, RPC_MS); timer.unref?.() }),
      ])
    } finally { clearTimeout(timer) }
  }
  const receipt = (r, requestId, state) => ({ runId: r.runId, lease: r.lease, requestId, state })
  const keyOf = r => digestRun([r.companyId, r.serviceId, r.runId])
  const taskOf = r => digestRun([r.companyId, r.taskId])
  const fenceOf = (r, a, grantId) => digestRun([r, a.identity, grantId])
  const specOf = (r, a, grantId) => ({ ...r, ...a.identity, grantId, fence: fenceOf(r, a, grantId) })
  const left = j => Math.floor(Math.min(j.deadline.expiresAt - now(), j.deadline.monotonicExpiresAt - monotonic()))
  const isLive = j => !j.signal.aborted && left(j) > 0
  const ensureLive = j => { if (!isLive(j)) stale() }

  function authority(context, r) {
    const identity = context && pick(context, IDENTITY)
    if (!same(identity, { companyId: r.companyId, serviceId: r.serviceId, targetUserId: ownerUserId, targetDeviceId: deviceId }) ||
        r.expectedDeviceId !== deviceId || !id(identity.residentUserId) || !id(identity.residentDeviceId) ||
        !(context.signal instanceof AbortSignal) || typeof context.rpc !== 'function') denied()
    available(context.signal)
    return { identity: Object.freeze(identity), signal: context.signal, rpc: context.rpc.bind(context) }
  }

  async function approval(r, a, signal) {
    available(signal)
    let grant
    try { grant = await resolveCurrent(r, a.identity, signal) } catch { denied() }
    available(signal)
    if (grant?.state !== 'active' || grant.ownerApproved !== true || !same(grant.binding, { ...r, ...a.identity }) ||
        !['owned', 'shared'].includes(grant.deviceAccess) || grant.deviceAccess === 'owned' && a.identity.residentUserId !== ownerUserId ||
        !id(grant.grantId) || !int(grant.notBefore, 1) || grant.notBefore > now() || !int(grant.expiresAt, 1) || grant.expiresAt <= now() || !scopeValid(grant.scope)) denied()
    const scope = pick(grant.scope, SCOPE), inode = await directory(scope.cwd, file)
    available(signal)
    if (grant.expiresAt <= now()) denied()
    return { grantId: grant.grantId, expiresAt: grant.expiresAt, scope, inode }
  }

  function freshStart(r, spec) {
    if (db.get(keyOf(r)) || db.fenced(spec.fence) || db.conflicts(taskOf(r), r.lease, r.round)) stale()
  }

  async function authorize(r, a, requestId, signal) {
    const g = await approval(r, a, signal), key = keyOf(r)
    const spec = Object.freeze({ ...specOf(r, a, g.grantId), scope: Object.freeze(g.scope), inode: g.inode })
    freshStart(r, spec)
    let proven
    try { proven = await executor.prove(spec, signal) } catch { unavailable() }
    available(signal)
    if (proven !== true) unavailable()
    freshStart(r, spec)
    for (const [k, p] of permits) if (p.signal.aborted || p.validUntil <= now() || p.cut <= monotonic()) permits.delete(k)
    const old = permits.get(key)
    if (old && (old.signal !== a.signal || old.spec.fence !== spec.fence || !same(old.spec.scope, spec.scope) || old.spec.inode !== spec.inode)) denied()
    if (!old && permits.size >= MAX_PERMITS) unavailable()
    const validUntil = Math.min(old?.validUntil ?? now() + LEASE_MS, g.expiresAt)
    if (!future(validUntil)) stale()
    permits.set(key, { spec, signal: a.signal, validUntil, cut: Math.min(old?.cut ?? Infinity, monotonic() + validUntil - now()) })
    return { ...r, requestId, state: 'authorized', grantId: g.grantId, ownerUserId, ownerApproved: true, scopeEnforced: true, scope: spec.scope, validUntil, ...(executor.openDisk && { taskDisk: true }) }
  }

  async function current(j, signal) {
    const g = await approval(j.refs, j.authority, signal)
    if (g.grantId !== j.spec.grantId || !same(g.scope, j.spec.scope) || g.inode !== j.spec.inode) denied()
    return g
  }

  function cleanup(j) {
    j.disk?.close()
    clearTimeout(j.expiry); clearTimeout(j.tick)
    j.authority.signal.removeEventListener('abort', j.onDisconnect)
    if (jobs.get(j.key) === j) jobs.delete(j.key)
  }

  function stopExact(spec, key, job = jobs.get(key)) {
    // Persist a pre-start fence even if the prepare call is currently in flight. Do not fence a different grant.
    const prior = db.get(key)
    if (prior && prior.binding !== spec.fence) denied()
    if (!prior) { db.fence(spec.fence); return 'not_started' }
    job?.abort.abort()
    if (job) cleanup(job)
    if (prior.state === 'ended') return 'already_ended'
    if (prior.state === 'stopped') return 'stopped'
    // The existing row itself precludes every restart. Even a failing state write must not prevent a kill.
    try { db.state(key, spec.fence, 'stopping') } catch { /* still stop; only acknowledge after the final durable write */ }
    if (!stopping.has(key)) stopping.set(key, Promise.resolve().then(async () => {
      // Cannot use the caller's cancel signal: the exact stop must still happen if the channel dies.
      let stopped
      try { stopped = await stopWithin(spec) } catch { unconfirmed() }
      if (stopped !== true) unconfirmed()
      db.state(key, spec.fence, 'stopped')
      return 'stopped'
    }).finally(() => stopping.delete(key)))
    return stopping.get(key)
  }

  function halt(j) {
    j.abort.abort()
    cleanup(j)
    return stopExact(j.spec, j.key, j)
  }
  const haltQuietly = j => { j.abort.abort(); void Promise.resolve().then(() => halt(j)).catch(() => {}) }

  function arm(j) {
    clearTimeout(j.expiry)
    j.expiry = setTimeout(() => { if (isLive(j)) arm(j); else haltQuietly(j) }, Math.max(0, left(j)))
    j.expiry.unref?.()
  }

  const reverse = (j, fields) => ({ ...j.refs, deviceId, grantId: j.spec.grantId, ownerAuthorized: true, ...fields })
  function deadlineFor(j, validUntil, g) {
    const wall = now(), mono = monotonic(), end = Math.min(validUntil, g.expiresAt, j.hardWall)
    const previousCut = validUntil === j.wireUntil ? j.deadline.monotonicExpiresAt : Infinity
    const monotonicExpiresAt = Math.floor(Math.min(mono + end - wall, j.hardCut, previousCut))
    if (monotonicExpiresAt <= mono) stale()
    return Object.freeze({ expiresAt: end, monotonicExpiresAt })
  }

  async function lease(j, signal, beforeStart = false) {
    ensureLive(j)
    const g = await current(j, signal)
    ensureLive(j); available(signal)
    // A running full turn must also relinquish its lease when the device owner lowers the local ceiling.
    if (!beforeStart && j.spec.scope.access === 'full' && await executor.prove(j.spec, signal) !== true) denied()
    ensureLive(j); available(signal)
    let reply
    try { reply = await j.authority.rpc(RUN_LEASE, reverse(j, { validUntil: j.wireUntil }), signal) } catch { unconfirmed() }
    ensureLive(j); available(signal)
    if (j.finished) return // The job's confirmed exit beat the reply; its final report can use the old receipt.
    if (!only(reply, ['valid', 'validUntil']) || reply.valid !== true || !future(reply.validUntil) || reply.validUntil < j.wireUntil) stale()
    const deadline = deadlineFor(j, reply.validUntil, g)
    if (!beforeStart && (deadline.expiresAt !== j.deadline.expiresAt || deadline.monotonicExpiresAt !== j.deadline.monotonicExpiresAt)) {
      let renewed
      try { renewed = await executor.renew(j.spec, j.deadline, deadline, signal) } catch { unconfirmed() }
      ensureLive(j); available(signal)
      if (j.finished) return
      if (renewed !== true) unconfirmed()
    }
    Object.assign(j, { deadline, wireUntil: reply.validUntil })
    ensureLive(j); arm(j)
  }

  function plan(j, delay = HEARTBEAT_MS) {
    if (!isLive(j)) return haltQuietly(j)
    clearTimeout(j.tick)
    j.tick = setTimeout(() => void heartbeat(j), delay)
    j.tick.unref?.()
  }

  async function heartbeat(j) {
    if (j.polling || !isLive(j)) return
    j.polling = true
    try {
      if (!j.finished) await lease(j, budget(j.signal))
      const signal = budget(j.signal)
      const g = await current(j, signal)
      ensureLive(j); available(signal)
      if (g.expiresAt <= now()) stale()
      const update = j.pending ??= Object.freeze({ n: ++j.n, ...(j.finished ?? { state: j.n === 1 ? 'accepted' : 'alive' }) })
      let reply
      try { reply = await j.authority.rpc(RUN_REPORT, reverse(j, { update }), signal) }
      catch { return plan(j, j.finished ? 1000 : HEARTBEAT_MS) } // Same n and same update after a lost report response; watchdog is independent.
      ensureLive(j)
      if (signal.aborted) return plan(j, j.finished ? 1000 : HEARTBEAT_MS)
      if (only(reply, ['stale']) && reply.stale === true) stale()
      if (only(reply, ['ignored', 'n']) && reply.ignored === true && reply.n !== update.n) stale()
      if (!only(reply, []) && !(only(reply, ['ignored', 'n']) && reply.ignored === true && reply.n === update.n)) return plan(j)
      j.pending = undefined
      if (update.state === j.finished?.state) { cleanup(j); return }
      plan(j, j.finished ? 0 : HEARTBEAT_MS)
    } catch { haltQuietly(j) } finally { j.polling = false }
  }

  function finish(j, result) {
    if (jobs.get(j.key) !== j || !isLive(j)) return
    const update = terminalUpdate(result)
    if (!update) return haltQuietly(j)
    db.state(j.key, j.spec.fence, 'ended')
    j.disk?.close()
    j.finished = update
    if (!j.polling) plan(j, 0)
  }

  async function start(r, a, p, signal) {
    const key = keyOf(r), permit = permits.get(key)
    if (p.taskDisk !== undefined && p.taskDisk !== true || !id(p.grantId) || !int(p.validUntil, 1) || !scopeValid(p.scope) || !KINDS.includes(p.kind) ||
        !only(p.task, ['id', 'title', 'number']) || p.task.id !== r.taskId || !text(p.task.title, 4096) || !int(p.task.number, 1) ||
        !only(p.limits, ['ms', 'steps']) || !int(p.limits.ms, 1, 7 * 86_400_000) || !int(p.limits.steps, 1, 100_000) ||
        !text(p.prompt, 512 * 1024) || !p.prompt.trim()) invalid()
    const order = { task: pick(p.task, ['id', 'number', 'title']), kind: p.kind, prompt: p.prompt, limits: pick(p.limits, ['ms', 'steps']) }
    // This fingerprint is memory-only. A replay with changed material is not a receipt for the original job.
    const fingerprint = digestRun([p.validUntil, pick(p.scope, SCOPE), order, p.taskDisk === true])
    const spec = specOf(r, a, p.grantId)
    if (db.get(key)) {
      if (jobs.get(key)?.fingerprint !== fingerprint) unconfirmed()
      return reconcile(r, a, p, signal)
    }
    if (!permit || permit.signal !== a.signal || permit.spec.fence !== spec.fence || !same(p.scope, permit.spec.scope) ||
        p.validUntil > permit.validUntil || !future(p.validUntil) || permit.cut <= monotonic()) denied()
    freshStart(r, spec)
    if (jobs.size + stopping.size >= MAX_ACTIVE) unavailable()
    available(signal)
    const abort = new AbortController(), startedAt = now(), mono = monotonic(), ms = p.limits.ms
    const j = { key, refs: r, authority: a, spec: permit.spec, fingerprint, abort, signal: AbortSignal.any([abort.signal, a.signal, shutdown.signal]),
      hardWall: startedAt + ms, hardCut: mono + ms, wireUntil: p.validUntil, n: 0 }
    j.deadline = Object.freeze({ expiresAt: Math.min(p.validUntil, j.hardWall), monotonicExpiresAt: Math.min(permit.cut, mono + p.validUntil - startedAt, j.hardCut) })
    ensureLive(j)
    db.admit(key, spec.fence, taskOf(r), r.lease, r.round)
    permits.delete(key)
    jobs.set(key, j)
    j.onDisconnect = () => { j.abort.abort(); haltQuietly(j) }
    a.signal.addEventListener('abort', j.onDisconnect, { once: true })
    signal.addEventListener('abort', j.onDisconnect, { once: true })
    arm(j)
    try {
      // The initial core lease round-trip must succeed before delivering any task material.
      await lease(j, AbortSignal.any([j.signal, signal]), true)
      ensureLive(j); available(signal)
      if (p.taskDisk === true && executor.openDisk) {
        const send = async body => {
          ensureLive(j)
          if (j.finished || jobs.get(j.key) !== j) stale()
          const callSignal = budget(j.signal)
          // The signed channel revalidates the current device grant on the publishing side.
          // Locally revalidate the pinned folder and local ceiling before each access.
          if (body.action === 'disk.chunk' || body.action === 'disk.get' && body.params?.offset != null) {
            if (await directory(j.spec.scope.cwd, file) !== j.spec.inode) denied()
          } else await current(j, callSignal)
          if (await executor.prove(j.spec, callSignal) !== true) denied()
          ensureLive(j)
          const result = await j.authority.rpc('linxiq/companyRunDisk', reverse(j, { body }), callSignal)
          ensureLive(j)
          if (j.finished || jobs.get(j.key) !== j || callSignal.aborted) stale()
          return result
        }
        j.disk = executor.openDisk(j.spec, send, order.kind === 'check')
      }
      const running = await executor.start(j.spec, { ...order, deadline: j.deadline, ...(j.disk && { diskAccess: j.disk.start }) }, j.signal)
      if (typeof running?.done?.then !== 'function') unconfirmed()
      void Promise.resolve(running.done).then(result => finish(j, result)).catch(() => haltQuietly(j))
      ensureLive(j); available(signal)
      db.state(key, spec.fence, 'running')
      plan(j, 0)
      return receipt(r, p.requestId, 'running')
    } catch (err) {
      haltQuietly(j)
      if (['STALE', 'PERMISSION_DENIED', 'RUN_UNCONFIRMED'].includes(err?.code)) throw err
      unconfirmed()
    } finally { signal.removeEventListener('abort', j.onDisconnect) }
  }

  async function reconcile(r, a, p, signal) {
    const key = keyOf(r), spec = specOf(r, a, p.grantId), job = jobs.get(key), row = db.get(key)
    if (row && row.binding !== spec.fence) denied()
    if (!job || job.authority.signal !== a.signal || !isLive(job) || row?.state !== 'running') unconfirmed()
    try { await current(job, signal) } catch (err) { if (!signal.aborted) haltQuietly(job); throw err }
    ensureLive(job); available(signal)
    if (db.get(key)?.state !== 'running') unconfirmed()
    return receipt(r, p.requestId, 'running')
  }

  return {
    methods: Object.freeze([RUN_START, RUN_STOP]),
    async handle(method, p, context, callSignal) {
      if (method !== RUN_START && method !== RUN_STOP) invalid()
      const r = references(p), a = authority(context, r), stop = method === RUN_STOP
      const fields = stop ? ['grantId'] : { authorize: [], start: ['grantId', 'validUntil', 'scope', 'limits', 'kind', 'task', 'prompt', 'taskDisk'], reconcile: ['grantId'] }[p.op]
      if (!Array.isArray(fields) || !only(p, [...REFS, 'requestId', ...(stop ? [] : ['op']), ...fields]) || fields.includes('grantId') && !id(p.grantId) ||
          p.requestId !== `run-${stop ? 'stop' : 'start'}:${digestRun([r.companyId, r.serviceId, r.runId, r.lease])}`) invalid()
      if (stop) return receipt(r, p.requestId, await stopExact(specOf(r, a, p.grantId), keyOf(r)))
      // Cold ACP startup can take longer than a heartbeat. Keep the independent lease
      // watchdog and the original caller's deadline, even on a local dispatch.
      const signal = AbortSignal.any([a.signal, shutdown.signal, ...(callSignal ? [callSignal] : []),
        AbortSignal.timeout(p.op === 'start' ? 19_000 : RPC_MS)])
      if (p.op === 'authorize') return authorize(r, a, p.requestId, signal)
      if (p.op === 'reconcile') return reconcile(r, a, p, signal)
      return start(r, a, p, signal)
    },
    close() {
      if (!closing) {
        shutdown.abort()
        closing = Promise.resolve().then(async () => {
          await Promise.allSettled([...jobs.values()].map(j => Promise.resolve().then(() => halt(j))))
          await Promise.allSettled([...stopping.values()])
          permits.clear(); db.close()
        })
      }
      return closing
    },
  }
}
