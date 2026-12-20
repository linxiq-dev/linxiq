import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, parse } from 'node:path'
import { TextDecoder } from 'node:util'
import { LEASE_MS } from '../company-resident-runs.js'

const VERSION = 1, IPC_MS = 6000, MAX_REQUEST = 4 * 1024 * 1024, MAX_REPLY = 2 * 1024 * 1024
const ID = /^[\w.:@+/=-]{1,100}$/
const ID_KEYS = ['serviceId', 'endpointId', 'grantId', 'targetUserId', 'targetDeviceId']
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const capabilities = Object.freeze({
  mode: 'macos-vm-v1', directory: 'pinned-directory-only', lease: 'independent-dual-clock',
  fence: 'native-durable-single-use', tree: 'no-breakaway', network: 'none', hostCredentials: 'none', maxLeaseMs: LEASE_MS,
})
// Node special-cases NODE_V8_COVERAGE: an explicit empty value prevents inherited paths.
export const companyRunHelperEnv = Object.freeze({ LC_ALL: 'C', NODE_V8_COVERAGE: '' })
const bad = () => Object.assign(new Error('未确认原生派活执行器状态'), { code: 'RUN_UNCONFIRMED' })
const integer = (x, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(x) && x >= min && x <= max
const text = (x, max) => typeof x === 'string' && Buffer.byteLength(x) <= max
const id = x => typeof x === 'string' && ID.test(x)
const regex = (x, re) => typeof x === 'string' && re.test(x)
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const only = (x, keys) => object(x) && Object.keys(x).every(key => keys.includes(key))
const pick = (x, keys) => Object.fromEntries(keys.map(key => [key, x[key]]))
const exact = (x, expected) => only(x, Object.keys(expected)) && Object.keys(x).length === Object.keys(expected).length &&
  Object.entries(expected).every(([key, value]) => x[key] === value)
const hostClock = () => ({ wallMs: Date.now(), monotonicMs: Number(process.hrtime.bigint() / 1_000_000n) })
const validSignal = signal => signal instanceof AbortSignal && !signal.aborted

function binding(spec) {
  if (!spec || !regex(spec.fence, /^[0-9a-f]{64}$/) || !regex(spec.companyId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/) ||
      !regex(spec.taskId, /^LX-\d{1,14}$/) || !regex(spec.runId, /^r[0-9a-f]{1,60}$/) ||
      !ID_KEYS.every(key => id(spec[key])) || spec.expectedDeviceId !== spec.targetDeviceId || !integer(spec.lease, 1) || !integer(spec.round, 0)) throw bad()
  return pick(spec, ['fence', 'companyId', 'taskId', 'runId', 'lease', 'round', ...ID_KEYS])
}

function scoped(spec) {
  const run = binding(spec), scope = spec.scope
  if (!only(scope, ['agent', 'cwd', 'access']) || !id(scope.agent) || !['read', 'folder'].includes(scope.access) ||
      typeof scope.cwd !== 'string' || scope.cwd.length > 1000 || !isAbsolute(scope.cwd) || scope.cwd === parse(scope.cwd).root ||
      /^[\\/]{2}|[\u0000-\u001f\u007f]/.test(scope.cwd) || !regex(spec.inode, /^\d{1,24}:\d{1,24}$/)) throw bad()
  return { run, scope: pick(scope, ['agent', 'cwd', 'access']), inode: spec.inode }
}

// This is a local rejection check, never an isolation proof. The native backend must securely open
// from the root without following links, compare the identity, then enforce scope through the pinned handle.
async function matchesDirectory({ scope: { cwd }, inode }) {
  if (await realpath(cwd) !== cwd) return false
  const entry = await lstat(cwd, { bigint: true })
  return entry.isDirectory() && `${entry.dev}:${entry.ino}` === inode
}

function orderFor(order, taskId) {
  if (!only(order, ['kind', 'task', 'prompt', 'limits', 'deadline']) || !['work', 'resume', 'check'].includes(order.kind) ||
      !only(order.task, ['id', 'title', 'number']) || order.task.id !== taskId || !text(order.task.title, 4096) || !integer(order.task.number, 1) ||
      !only(order.limits, ['ms', 'steps']) || !integer(order.limits.ms, 1, 7 * 86_400_000) || !integer(order.limits.steps, 1, 100_000) ||
      !text(order.prompt, 512 * 1024) || !order.prompt.trim()) throw bad()
  return { limits: pick(order.limits, ['ms', 'steps']), deadline: pickDeadline(order.deadline),
    material: { kind: order.kind, task: pick(order.task, ['id', 'title', 'number']), prompt: order.prompt } }
}

function pickDeadline(d) {
  if (!only(d, ['expiresAt', 'monotonicExpiresAt']) || !integer(d.expiresAt, 1) || !integer(d.monotonicExpiresAt, 1)) throw bad()
  return pick(d, ['expiresAt', 'monotonicExpiresAt'])
}

function isLive(d, clock, ms = LEASE_MS) {
  return integer(d.expiresAt - clock.wallMs, 1, ms) && integer(d.monotonicExpiresAt - clock.monotonicMs, 1, ms)
}

function sharedClocks(sample, before, after) {
  return only(sample, ['wallMs', 'monotonicMs']) && ['wallMs', 'monotonicMs'].every(key =>
    integer(sample[key], before[key], after[key]) && integer(after[key] - before[key], 0, IPC_MS))
}

function terminalUpdate(update) {
  if (!only(update, ['state', 'steps', 'note', 'reply', 'stop', 'why', 'usage']) || !['ended', 'away', 'limit'].includes(update.state) ||
      update.steps !== undefined && !integer(update.steps, 0) || update.state !== 'ended' && (update.reply !== undefined || update.stop !== undefined) ||
      Object.entries({ note: 8000, reply: 256 * 1024, stop: 40, why: 4000 }).some(([key, max]) => update[key] !== undefined && !text(update[key], max)) ||
      update.usage !== undefined && (!only(update.usage, ['tokensIn', 'tokensOut', 'money']) ||
        ['tokensIn', 'tokensOut'].some(key => update.usage[key] !== undefined && !integer(update.usage[key], 0)) ||
        update.usage.money !== undefined && !(typeof update.usage.money === 'number' && update.usage.money >= 0 && update.usage.money < 1e9))) throw bad()
  return update
}

// Wire: capped UTF-8 JSON per LF, private inherited stdio only. Each invocation carries one operation
// (start has a conditional second frame on the same pipe). No network, shell, arbitrary argv or task logs.
// Timeouts bound this courier's IPC only. Killing a courier cannot establish that a task is stopped.
function exchange(launch, op, fields, signal, intermediate) {
  return new Promise((resolve, reject) => {
    if (signal && !validSignal(signal)) return reject(bad())
    const id = randomUUID()
    let child, timer, finished = false, final, chunks = [], size = 0
    function finish(ok) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      child?.stdin.destroy()
      child?.stdout.destroy()
      if (!ok) {
        try { child?.kill() } catch { /* Exiting the courier says nothing about the native sandbox. */ }
        reject(bad())
      } else resolve(final)
    }
    const abort = () => finish(false)
    const waitForReply = () => { clearTimeout(timer); timer = setTimeout(abort, IPC_MS) }
    const send = (verb, data, end) => {
      const frame = JSON.stringify({ v: VERSION, id, op: verb, ...data }) + '\n'
      if (Buffer.byteLength(frame) > MAX_REQUEST || signal?.aborted || finished) throw bad()
      if (end) child.stdin.end(frame)
      else child.stdin.write(frame)
    }
    try {
      child = launch()
      child.on('error', abort)
      child.stdin.on('error', abort)
      child.stdout.on('error', abort)
      child.on('close', (code, signalName) => finish(code === 0 && !signalName && final !== undefined && size === 0 && !signal?.aborted))
      child.stdout.on('data', buffer => {
        if (finished) return
        try {
          for (let from = 0; from < buffer.length;) {
            if (final !== undefined) throw bad()
            const nl = buffer.indexOf(10, from), end = nl === -1 ? buffer.length : nl
            size += end - from
            if (size > MAX_REPLY) throw bad()
            if (end > from) chunks.push(buffer.subarray(from, end))
            if (nl === -1) return
            const answer = JSON.parse(utf8.decode(Buffer.concat(chunks, size)))
            chunks = []; size = 0; from = nl + 1
            if (!object(answer) || answer.v !== VERSION || answer.id !== id || answer.op !== op) throw bad()
            const { v, id: _, op: __, ...body } = answer
            if (intermediate?.(body, send, () => clearTimeout(timer))) continue
            final = body
            waitForReply() // Bound a matching terminal frame plus orderly courier exit.
          }
        } catch { abort() }
      })
      signal?.addEventListener('abort', abort, { once: true })
      waitForReply()
      send(op, fields, !intermediate)
    } catch { abort() }
  })
}

/** Internal: launch is supplied only by the installed, release-pinned native courier (or fixtures).
 * The native supervisor, NOT this JS protocol client, must retain durable admission/cancellation
 * tombstones, own per-run isolation/termination, and enforce min(wall, host monotonic) deadlines
 * even when JS stops, the courier disconnects, or the supervisor itself crashes. No native resume.
 * The task receives only the effective VM directory mount, not this IPC, host credentials, env,
 * arbitrary network or local tools. The VM/supervisor, not the task, may broker provider calls.
 */
export function bindCompanyRunSupervisor(launch) {
  const call = (op, fields, signal, intermediate) => exchange(launch, op, fields, signal, intermediate)
  async function available() {
    try {
      const before = hostClock(), { state, hello, clock, ...unknown } = await call('capabilities', {})
      return exact(unknown, {}) && state === 'ready' && exact(hello, capabilities) && sharedClocks(clock, before, hostClock())
    } catch { return false }
  }

  async function prove(spec, signal) {
    try {
      const request = scoped(spec)
      if (!validSignal(signal) || !await matchesDirectory(request) || !validSignal(signal)) return false
      const before = hostClock()
      const { scope, clock, ...reply } = await call('prove', request, signal)
      // Native probe selects a preinstalled fixed Agent profile and probes guarantees, not a turn.
      return validSignal(signal) && exact(reply, { state: 'proven', fence: request.run.fence, inode: request.inode }) &&
        exact(scope, request.scope) && sharedClocks(clock, before, hostClock())
    } catch { return false }
  }

  async function stop(spec) {
    try {
      const run = binding(spec)
      // No scope, local filesystem access or cancellation signal: this also works during recovery,
      // or while start is in flight. Native stop commits the exact fence and confirms no active tree.
      return exact(await call('stop', { run }), { state: 'stopped', fence: run.fence, journal: 'cancelled', tree: 'empty' })
    } catch { return false }
  }

  async function start(spec, order, signal) {
    try {
      const request = scoped(spec), { material, limits, deadline } = orderFor(order, request.run.taskId), fence = request.run.fence
      const live = () => validSignal(signal) && isLive(deadline, hostClock(), Math.min(LEASE_MS, limits.ms))
      if (!live() || !await matchesDirectory(request) || !live()) throw bad()
      let phase = 0, ready, failed, cancelling = false
      const cancel = () => { if (!cancelling) { cancelling = true; void stop(spec) } }
      const admitted = new Promise((resolve, reject) => { ready = resolve; failed = reject })
      const done = call('start', { ...request, limits, deadline }, signal, (body, send, armed) => {
        if (phase < 2) {
          const { scope, deadline: confirmed, ...rest } = body
          if (!live() || !exact(confirmed, deadline) || !exact(scope, request.scope) ||
              !exact(rest, { state: phase === 0 ? 'prepared' : 'running', fence, inode: request.inode, journal: 'admitted', watchdog: 'armed' })) throw bad()
          if (phase++ === 0) {
            // Only now has the native backend opened the pinned directory, durably reserved the
            // single-use fence and armed its deadline. It must check all three atomically at delivery.
            send('deliver', { fence, ...material }, true)
          } else { armed(); ready() }
          return true
        }
        return false
      }).then(body => {
        const { update, ...proof } = body
        if (!exact(proof, { state: 'terminal', fence, journal: 'terminal', tree: 'empty' })) throw bad()
        return { stopped: true, update: terminalUpdate(update) }
      }).catch(() => {
        const error = bad()
        failed(error)
        cancel()
        throw error
      })
      void done.catch(() => {}) // Admission can fail before the caller ever gets a done promise.
      await admitted
      if (!live()) { cancel(); throw bad() }
      return { done }
    } catch { throw bad() }
  }

  async function renew(spec, previous, next, signal) {
    try {
      const request = scoped(spec), prior = pickDeadline(previous), proposed = pickDeadline(next)
      const before = hostClock()
      if (!validSignal(signal) || !isLive(prior, before) || !isLive(proposed, before)) return false
      const { previous: confirmedPrior, deadline, ...reply } = await call('renew', { ...request, previous: prior, next: proposed }, signal)
      const after = hostClock()
      // The backend MUST compare-and-set a still-live lease, check the same pinned scope, and keep
      // the original turn's hard limit. A receipt, an expired lease or a substituted deadline is not proof.
      return validSignal(signal) && isLive(prior, after) && isLive(proposed, after) && exact(confirmedPrior, prior) && exact(deadline, proposed) &&
        exact(reply, { state: 'renewed', fence: request.run.fence, inode: request.inode, watchdog: 'armed' })
    } catch { return false }
  }

  return { available, executor: Object.freeze({ prove, start, renew, stop }) }
}
