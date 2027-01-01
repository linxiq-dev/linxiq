const DEFAULT_CALL_TIMEOUT_MS = 180_000 // 3 min default for slow LLM / image generation calls
const MAX_CALL_TIMEOUT_MS = 600_000 // 10 min max (aligned with Go data-plane HeadTimeout)

export function normalizeCallTimeout(timeoutMs) {
  if (timeoutMs === undefined || timeoutMs === null) return DEFAULT_CALL_TIMEOUT_MS
  const n = Number(timeoutMs)
  if (!Number.isFinite(n)) return DEFAULT_CALL_TIMEOUT_MS
  return Math.max(1_000, Math.min(MAX_CALL_TIMEOUT_MS, Math.floor(n)))
}

/** Wait without owning/cancelling a shared handshake. Dispose any late per-call result. */
export function waitFor(signal, start, discard) {
  if (!signal) return start()
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => { signal.throwIfAborted(); return start() }).then(value => {
      if (signal.aborted) discard?.(value)
      else resolve(value)
    }, reject).finally(() => signal.removeEventListener('abort', abort)).catch(reject)
  })
}

/** Single wall-clock budget. Callers may add their own shorter cancellation signal; shared sessions remain intact. */
export async function withServiceDeadline(timeoutMs, parent, run) {
  const duration = normalizeCallTimeout(timeoutMs)
  const own = new AbortController()
  const signal = parent ? AbortSignal.any([parent, own.signal]) : own.signal
  const timer = setTimeout(() => own.abort(Object.assign(new Error(`共享服务调用超时（${duration}ms，含服务发现与建连）`), { code: 'SERVICE_CALL_TIMEOUT' })), duration)
  timer.unref?.()
  const end = performance.now() + duration
  try {
    const result = await waitFor(signal, () => run(signal))
    if (performance.now() >= end && !signal.aborted) own.abort(Object.assign(new Error('共享服务调用超时'), { code: 'SERVICE_CALL_TIMEOUT' }))
    signal.throwIfAborted()
    return result
  }
  catch (error) { throw signal.aborted ? signal.reason : error }
  finally { clearTimeout(timer) }
}
