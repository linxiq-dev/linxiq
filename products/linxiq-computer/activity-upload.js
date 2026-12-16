/**
 * This computer's part of the account's activity (操作记录; linxiq-remote activity.ts): what control.js records of
 * each tool call and of the owner's events here, and the calls the service gateway let in, sent to the Server in
 * batches (POST /api/v1/device/activity) so the account sees who did what on which computer.
 *
 * Only the fields the record keeps (who, which tool and action, when, whether it worked): never arguments or results.
 * What an Agent linxiq runs here did for a task (agent-work: its commands and files) stays in this computer's record.
 *
 * A batch every 30 seconds (at most 200 a call); what could not be sent waits (the newest 2000); a Server without the
 * endpoint is asked again an hour later.
 */
const FIELDS = ['connector', 'tool', 'action', 'event', 'peer', 'peerName', 'ok', 'ms', 'service', 'caller', 'count']
const EVERY_MS = 30_000
const BATCH = 200
const KEEP = 2000
const ABSENT_MS = 3_600_000

/**
 * @param {{ server: () => string | undefined, token: () => Promise<string>, fetch?: typeof fetch, log?: (line: string) => void,
 *   every?: number }} options  server: this computer's Remote while it is signed in (undefined otherwise)
 */
export function createActivityUpload({ server, token, fetch: request = globalThis.fetch, log = () => {}, every = EVERY_MS }) {
  let queue = [], sending, absentUntil = 0, closed = false
  const timer = setInterval(() => void flush(), every)
  timer.unref?.()

  function add(record) {
    if (closed || !record || typeof record !== 'object' || record.event === 'agent-work') return
    const item = { at: typeof record.at === 'number' ? record.at : Date.parse(record.at ?? '') || Date.now() }
    for (const field of FIELDS) if (record[field] !== undefined && record[field] !== null) item[field] = record[field]
    if (['flow-run', 'flow-step-revoked', 'browser-signin-borrowed', 'browser-signin-revoked', 'browser-vault-fill'].includes(record.event) && typeof record.target === 'string') item.target = record.target.slice(0, 200)
    if (typeof item.peerName === 'string') item.peerName = item.peerName.slice(0, 200)
    if (typeof item.ms === 'number') item.ms = Math.max(0, Math.round(item.ms))
    if (!item.tool && !item.event && !item.service) return
    queue.push(item)
    if (queue.length > KEEP) queue.splice(0, queue.length - KEEP)
  }

  async function flush() {
    if (sending || !queue.length || closed || Date.now() < absentUntil) return sending
    const base = server()
    if (!base) return undefined
    sending = (async () => {
      while (queue.length && !closed) {
        const batch = queue.slice(0, BATCH)
        let response
        try {
          response = await request(new URL('/api/v1/device/activity', base), { method: 'POST', signal: AbortSignal.timeout(20_000),
            headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ items: batch }) })
        } catch (error) { log(`activity: not sent (${error.cause?.code ?? error.message})`); return }
        if (response.status === 404) { absentUntil = Date.now() + ABSENT_MS; await response.body?.cancel(); return }
        // Refused for good (not this computer's to report, a malformed batch): dropped, not retried forever.
        if (response.status === 400 || response.status === 403) { queue.splice(0, batch.length); await response.body?.cancel(); log(`activity: refused (HTTP ${response.status})`); continue }
        if (!response.ok) { await response.body?.cancel(); return }
        await response.body?.cancel()
        queue.splice(0, batch.length)
      }
    })().finally(() => { sending = undefined })
    return sending
  }

  return {
    add,
    flush,
    pending: () => queue.length,
    close() { closed = true; clearInterval(timer) },
  }
}

/**
 * The calls a service gateway let in, counted per service, caller and minute (one line in the record for a burst of
 * requests, not one per request): { service, caller: { kind, id, actor? }, count, at }.
 */
export function createCallCounter(report, { every = 60_000 } = {}) {
  const counts = new Map()
  const timer = setInterval(() => drain(), every)
  timer.unref?.()
  function drain() {
    for (const [key, entry] of counts) report({ at: entry.at, service: entry.service, caller: entry.caller, count: entry.count })
    counts.clear()
  }
  return {
    /**
     * A request the gateway let in: the service's name and the assertion's claims (k: who, g: its grant, u: the
     * account, a: the Agent a device called for).
     */
    count(service, claims = {}) {
      const kind = ['browser', 'device', 'connector'].includes(claims.k) ? claims.k : 'browser'
      const id = typeof claims.g === 'string' ? claims.g : typeof claims.u === 'string' ? claims.u : undefined
      const actor = kind === 'device' && typeof claims.a === 'string' ? claims.a.slice(0, 256) : undefined
      const key = JSON.stringify([service, kind, id, actor])
      const entry = counts.get(key)
      if (entry) entry.count++
      else counts.set(key, { at: Date.now(), service, caller: { kind, ...(id ? { id } : {}), ...(actor ? { actor } : {}) }, count: 1 })
    },
    drain,
    close() { clearInterval(timer); drain() },
  }
}
