const DEFAULT_CALL_TIMEOUT_MS = 180_000 // 3 min default for slow LLM / image generation calls
const MAX_CALL_TIMEOUT_MS = 600_000
const deadlines = new WeakMap()

/** A filesystem commit cannot be cancelled mid-system-call. Record a completed commit up the nested budget chain. */
export function markServiceCommitted(signal) {
  let record = deadlines.get(signal)
  while (record) { record.committed = true; record = record.parent }
}

export function normalizeCallTimeout(timeoutMs) {
  if (timeoutMs === undefined || timeoutMs === null) return DEFAULT_CALL_TIMEOUT_MS
  const n = Number(timeoutMs)
  if (!Number.isFinite(n)) return DEFAULT_CALL_TIMEOUT_MS
  return Math.max(1_000, Math.min(MAX_CALL_TIMEOUT_MS, Math.floor(n)))
}

/** Timer callbacks can be late when fs/JS blocks the event loop. Check the monotonic budget before dispatch or commit, too. */
export function checkServiceDeadline(signal) {
  if (!signal) return
  const record = deadlines.get(signal)
  if (!signal.aborted && record && performance.now() >= record.end) record.expire()
  signal.throwIfAborted()
}

/** Inherit the parent's absolute deadline when an independent stage signal is added. */
export function inheritServiceDeadline(signal, parent) {
  if (parent && deadlines.has(parent)) deadlines.set(signal, deadlines.get(parent))
  return signal
}

/** Wait without owning/cancelling a shared handshake. Dispose any late per-call result. */
export function waitFor(signal, start, discard) {
  if (!signal) return start()
  checkServiceDeadline(signal)
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => { checkServiceDeadline(signal); return start() }).then(value => {
      try { checkServiceDeadline(signal) }
      catch (error) { discard?.(value); reject(error); return }
      resolve(value)
    }, reject).finally(() => signal.removeEventListener('abort', abort)).catch(reject)
  })
}

/** One monotonic budget from the earliest service entry, inherited by nested stages. */
export async function withServiceDeadline(timeoutMs, parent, run) {
  const duration = normalizeCallTimeout(timeoutMs)
  const parentRecord = deadlines.get(parent)
  const end = Math.min(performance.now() + duration, parentRecord?.end ?? Infinity)
  const own = new AbortController()
  const signal = parent ? AbortSignal.any([parent, own.signal]) : own.signal
  const record = { end, parent: parentRecord, committed: false }
  const expire = () => own.abort(Object.assign(new Error(
    record.committed ? '共享服务调用已超时，响应文件已完成落盘；请核实，不要重复操作' :
      `共享服务调用超时（${duration}ms，含服务发现与建连）`),
  { code: 'SERVICE_CALL_TIMEOUT', ...(record.committed ? { responseCommitted: true } : {}) }))
  record.expire = expire
  deadlines.set(signal, record)
  const timer = setTimeout(expire, Math.max(0, end - performance.now()))
  timer.unref?.()
  try {
    const result = await waitFor(signal, () => run(signal))
    checkServiceDeadline(signal)
    return result
  } catch (error) {
    checkServiceDeadline(signal)
    throw error
  } finally { clearTimeout(timer) }
}
