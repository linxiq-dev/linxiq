/**
 * Adapt the existing linxiq ACP runtime (agent-runtime/) to the independent company plugin's
 * constrained run contract. No agent process is started here: start, wait, stop and the
 * directory/access limits all remain owned by the existing keeper.
 */
import { access, constants, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, parse, relative, sep } from 'node:path'
import { AGENTS, accessWithin } from './agent-runtime/catalog.js'

const WORKING = new Set(['starting', 'running', 'waiting'])
const RUN_ACCESS = new Set(['read', 'folder', 'full'])
const REPLY_MAX = 256 * 1024
const clip = (value, max) => {
  let text = typeof value === 'string' ? value : ''
  if (Buffer.byteLength(text) <= max) return text
  while (text && Buffer.byteLength(text) > max) text = text.slice(0, Math.floor(text.length * 0.75))
  return text
}
const busy = session => !!session && (WORKING.has(session.state) || (session.queued ?? 0) > 0)
const failure = (message, code = 'RUN_UNCONFIRMED') => Object.assign(new Error(message), { code })

/**
 * @param {{ runtime: (request: object, signal?: AbortSignal) => Promise<any>, deviceId: string }} options
 *   runtime is `control.handle('agentRuntime', …)` or the keeper's local handle. The caller has already
 *   verified the company request, target device, task round and owner grant before prove/start.
 */
export function createAcpRunExecutor({ runtime, deviceId, prepareWorkspace, openDisk, now = Date.now, monotonic = () => Number(process.hrtime.bigint() / 1_000_000n) }) {
  if (typeof runtime !== 'function' || typeof deviceId !== 'string' || !deviceId) throw new TypeError('ACP executor needs runtime and device identity')
  const active = new Map(), starting = new Map(), stops = new Map(), cancelled = new Set()
  const call = (request, signal) => runtime(request, signal)
  const requestId = fence => `company-run:${fence}`
  const refOf = spec => `company-run:${spec.taskId}:${spec.runId}`.slice(0, 120)

  async function pinned(spec) {
    try {
      const { cwd } = spec.scope
      if (typeof cwd !== 'string' || await realpath(cwd) !== cwd) return false
      const info = await stat(cwd, { bigint: true })
      return info.isDirectory() && spec.inode === `${info.dev}:${info.ino}`
    } catch { return false }
  }

  async function supported(scope, signal) {
    try {
      const { agents, limit = 'edit', access: levels } = await call({ action: 'agents' }, signal)
      const found = Array.isArray(agents) && agents.find(agent => agent?.id === scope.agent)
      const level = scope.access
      if (signal?.aborted || !found || !accessWithin(level, limit)) return false
      // Full is opt-in at the device boundary. A missing ceiling never grants it. A runtime may
      // further restrict a particular adapter even when its catalogue entry supports the mode.
      if (level === 'full') return limit === 'full' && found.full !== false &&
        !!AGENTS.find(agent => agent.id === found.id)?.modes?.full &&
        (levels === undefined || Array.isArray(levels) && levels.some(item => (item?.id ?? item) === 'full'))
      return level !== 'folder' || found.folder === true
    } catch { return false }
  }

  async function prove(spec, signal) {
    if (signal?.aborted || !spec?.scope || spec.targetDeviceId !== deviceId || spec.expectedDeviceId !== deviceId ||
        !RUN_ACCESS.has(spec.scope.access) || !await pinned(spec)) return false
    return supported(spec.scope, signal)
  }

  // A membership check never opens a turn or issues a run permit. Use only the target owner's
  // approved path, and apply the same real-directory and private-state exclusions as dispatch.
  async function probe(scope, stateFile, signal, enrolledAgent, companyId) {
    try {
      const cwd = scope.cwd
      if (signal.aborted || !isAbsolute(cwd) || cwd === parse(cwd).root || /^[\\/]{2}/.test(cwd) ||
          !RUN_ACCESS.has(scope.access)) return false
      const where = relative(cwd, await realpath(dirname(stateFile)))
      if (!(isAbsolute(where) || where === '..' || where.startsWith('..' + sep))) return false
      // The channel has checked the current grant, company, owner, endpoint and exact scope.
      // Only the host callback knows the designated auto-created directory for this enrolment.
      if (prepareWorkspace && enrolledAgent) {
        if (!await supported(scope, signal) || signal.aborted) return false
        if (await prepareWorkspace(scope, enrolledAgent, companyId) === false) return false
      }
      if (signal.aborted || await realpath(cwd) !== cwd) return false
      const info = await stat(cwd, { bigint: true })
      if (!info.isDirectory()) return false
      await access(cwd, constants.R_OK | constants.X_OK | (scope.access !== 'read' ? constants.W_OK : 0))
      const spec = { targetDeviceId: deviceId, expectedDeviceId: deviceId, scope, inode: `${info.dev}:${info.ino}` }
      return await prove(spec, signal) && await pinned(spec) && !signal.aborted
    } catch { return false }
  }

  function terminal(session, cancelled = false) {
    const last = session?.last
    if (cancelled) return { state: 'ended', stop: 'cancelled', why: '任务已收回或租约到期', ...(last?.reply ? { reply: clip(last.reply, REPLY_MAX) } : {}) }
    if (!last) return { state: 'ended', stop: 'failed', why: 'Agent 没有留下可用的结果' }
    const common = {
      ...(Number.isSafeInteger(last.steps) && last.steps >= 0 ? { steps: last.steps } : {}),
      ...(Number.isFinite(last.tokens?.in) && Number.isFinite(last.tokens?.out)
        ? { usage: { tokensIn: Math.max(0, Math.trunc(last.tokens.in)), tokensOut: Math.max(0, Math.trunc(last.tokens.out)) } } : {}),
    }
    if (session.state === 'limit' || last.limit) return { state: 'limit', ...common, ...(last.limit === 'maxSteps' ? { why: '做到了步数上限，已叫停' } : { why: '达到了运行时限，已叫停' }) }
    const ended = { state: 'ended', stop: 'end', ...common, ...(last.reply ? { reply: clip(last.reply, REPLY_MAX) } : {}) }
    if (session.state === 'failed' || last.error) return { ...ended, stop: 'failed', why: clip(session.error ?? last.error ?? 'Agent 启动失败', 4000) }
    if (last.stopReason === 'end_turn' || last.stopReason === undefined) return ended
    if (last.refused) return { ...ended, stop: 'refused', why: clip(`Agent 需要人工允许的步骤：${last.refused}`, 4000) }
    if (last.stopReason === 'cancelled') return { ...ended, stop: 'cancelled', why: 'Agent 已停止' }
    return { ...ended, stop: clip(String(last.stopReason), 40), why: clip(`Agent 结束：${last.stopReason}`, 4000) }
  }

  async function findSession(spec, signal) {
    try {
      const { sessions = [] } = await call({ action: 'sessions', request: requestId(spec.fence) }, signal)
      return sessions.find(session => session?.requests?.some(item => item.id === requestId(spec.fence)))
    } catch { return undefined }
  }

  async function stopSession(session, turn, signal) {
    if (!session?.id) return true
    let current = session
    try {
      if (busy(current)) ({ session: current } = await call({ action: 'stop', session: current.id, ...(turn ? { turn } : {}) }, signal))
    } catch (error) {
      if (!['NO_SESSION', 'SESSION_CLOSED', 'NO_PERSON'].includes(error?.code)) throw error
      return true
    }
    // The existing keeper owns the Agent process. A turn is over only when it says so; a timeout is not a stop.
    const deadline = now() + 15_000
    while (busy(current) && now() < deadline) {
      if (signal?.aborted) throw failure('等待 ACP 会话停止超时')
      try { ({ session: current } = await call({ action: 'wait', session: current.id, after: current.signal, waitMs: 2500 }, signal)) }
      catch (error) { if (['NO_SESSION', 'SESSION_CLOSED'].includes(error?.code)) return true; throw error }
    }
    return !busy(current)
  }

  async function stop(spec) {
    cancelled.add(spec.fence)
    const running = active.get(spec.fence), pending = starting.get(spec.fence)
    if (running) running.cancel()
    if (pending) pending.cancel()
    if (!stops.has(spec.fence)) stops.set(spec.fence, (async () => {
      try {
        if (pending) await pending.settled
        const state = running ?? { session: await findSession(spec), turn: running?.turn }
        if (state.session) {
          const halted = await stopSession(state.session, state.turn)
          if (!halted) return false
        }
        return true
      } catch { return false } finally {
        if (running && active.get(spec.fence) === running) active.delete(spec.fence)
        stops.delete(spec.fence)
      }
    })())
    return stops.get(spec.fence)
  }

  async function explainUnsupported(scope, signal) {
    try {
      const { agents = [], diagnostics = [], limit = 'edit' } = await call({ action: 'agents' }, signal)
      if (!accessWithin(scope.access, limit)) {
        return `当前电脑的 Agent 权限上限为「${limit}」，不足以执行「${scope.access}」任务，请在「设置 → Agent 接入」调整权限（不会自动绕过权限设置）`
      }
      const diag = Array.isArray(diagnostics) ? diagnostics.find(item => item?.id === scope.agent) : undefined
      if (diag?.reason) return diag.reason
      if (!agents.some(item => item?.id === scope.agent)) {
        return `当前电脑未发现可用的 ${scope.agent} 程序`
      }
    } catch { /* fall through to generic message */ }
    return '当前 Agent 或工作区不符合本轮派活权限'
  }

  async function start(spec, order, signal) {
    if (signal?.aborted || cancelled.has(spec.fence)) throw failure('当前 Agent 或工作区不符合本轮派活权限')
    if (!await prove(spec, signal)) throw failure(await explainUnsupported(spec.scope, signal))
    if (active.has(spec.fence) || starting.has(spec.fence)) throw failure('这一轮已经在执行')
    const cancel = new AbortController(), combined = AbortSignal.any([signal ?? new AbortController().signal, cancel.signal])
    let settle
    const settled = new Promise(resolve => { settle = resolve })
    const pending = { cancel: () => cancel.abort(), settled }
    starting.set(spec.fence, pending)
    let started
    try {
      if (combined.aborted || cancelled.has(spec.fence)) throw failure('任务已取消')
      started = await call({ action: 'start', agent: spec.scope.agent, cwd: spec.scope.cwd, access: spec.scope.access,
        ...(order.diskAccess && { diskAccess: order.diskAccess }),
        task: order.prompt + (order.diskAccess ? '\n本轮如提供 company_disk 工具，请通过它浏览和传送本任务的公司文件。使用交付目录上传后，把返回的公司盘路径填入交付物。工具缺失、权限不足或上传失败时要明确报告。' : ''), title: `${order.task.id} ${order.task.title}`.slice(0, 80), ref: refOf(spec),
        maxMs: order.limits.ms, maxSteps: order.limits.steps, requestId: requestId(spec.fence),
        by: '灵栖公司' }, combined)
      if (spec.scope.access === 'full' && (started?.session?.access !== 'full' || started.session.agent !== spec.scope.agent ||
          started.session.cwd !== spec.scope.cwd || started.session.state === 'failed' || !await pinned(spec))) {
        const found = started?.session ?? await findSession(spec)
        if (found?.id) await stopSession(found, started?.turn)
        throw failure('ACP 没有确认本次完整授权与指定工作区', 'ACCESS_UNAVAILABLE')
      }
      if (combined.aborted || cancelled.has(spec.fence)) {
        const found = started?.session ?? await findSession(spec)
        if (found?.id) await stopSession(found, started?.turn)
        throw failure('任务已取消')
      }
    } catch (error) {
      starting.delete(spec.fence); settle()
      throw failure('现有 ACP 未能启动这轮任务', error?.code ?? 'RUN_UNCONFIRMED')
    }
    const session = started?.session
    if (!session?.id) { starting.delete(spec.fence); settle(); throw failure('ACP 没有返回会话') }
    const control = new AbortController()
    const done = new Promise(resolve => {
      const entry = { session, turn: started.turn ?? 1, deadline: order.deadline, cancel: () => control.abort(), resolve }
      active.set(spec.fence, entry)
      starting.delete(spec.fence); settle()
      void (async () => {
        let terminalSession, after = session.signal
        try {
          while (!control.signal.aborted) {
            const { session: info } = await call({ action: 'wait', session: session.id, after, waitMs: 20_000 }, control.signal)
            if (!busy(info)) { terminalSession = info; break }
            if (info.asks?.length) {
              await stop({ ...spec })
              terminalSession = info; break
            }
            after = info.signal
          }
        } catch { /* A cancelled wait or ended keeper is confirmed by stop before the receipt is returned. */ }
        if (!terminalSession && active.get(spec.fence) === entry) {
          // Do not report a terminal update until stop has confirmed that the ACP turn is over.
          await stops.get(spec.fence)?.catch(() => false) ?? Promise.resolve(stop({ ...spec }))
          terminalSession = await findSession({ ...spec }, undefined)
        }
        if (active.get(spec.fence) === entry) active.delete(spec.fence)
        resolve({ stopped: true, update: terminal(terminalSession, control.signal.aborted) })
      })()
    })
    return { done }
  }

  function renew(spec, previous, next) {
    const running = active.get(spec.fence)
    if (!running || JSON.stringify(running.deadline) !== JSON.stringify(previous)) return false
    if (!next || next.expiresAt <= now() || next.monotonicExpiresAt <= monotonic()) return false
    running.deadline = next
    return true
  }

  return Object.freeze({ probe, prove, start, renew, stop, openDisk })
}
