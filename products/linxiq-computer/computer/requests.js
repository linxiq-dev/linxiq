/**
 * This computer's tools, each call run once per request ID. A controller that did not get an answer (a
 * dropped connection, a reply too large for one message) sends the same request again; the result is kept
 * briefly by its ID, so the repeat returns the first result instead of acting twice. Screenshots come back
 * inline with the result.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { imageDimensions } from '../../../core/sdk/device/images.js'
import { compactImage } from '../images.js'

/** How long a finished result answers a repeated request. */
const RESULT_TTL_MS = 120_000
/** Results kept at most; a running request is never dropped. */
export const RESULT_LIMIT = 64
/** A finished result is kept at least this long, even at capacity (a retry may still be on its way). */
export const SETTLED_MIN_MS = 30_000
/** A legacy caller may retry from a long recovery window. Remember that a
 * result was accepted after evicting its bytes. Monotonic expiry is well beyond
 * the automatic reconnect window. New callers use retryOnly, which never
 * executes on a cache miss, even beyond this window. */
export const REQUEST_HISTORY_MS = 30 * 60_000
export const REQUEST_HISTORY_LIMIT = 65_536
const fail = (code, message) => Object.assign(new Error(message), { code })
const expired = () => fail('REQUEST_RESULT_EXPIRED',
  'The earlier request may have run, but its result is unavailable. Verify what happened before deciding whether to run it again.')
function fingerprint(tool, args) {
  // JSON wire arguments may have differing object key order on retry.
  // Sort keys, not array elements; no raw argument or hash is written to logs.
  const canonical = (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value
  return createHash('sha256').update(JSON.stringify([tool, args], canonical)).digest('hex')
}
function checkFingerprint(entry, signature, record) {
  if (entry.signature !== signature) {
    record('conflict')
    throw fail('REQUEST_ID_CONFLICT', 'A request ID was reused with a different tool or arguments.')
  }
}
const operationCategory = tool => ['device_exec','command'].includes(tool) ? 'command'
  : ['device_files','files'].includes(tool) ? 'files'
  : ['device_desktop','computer'].includes(tool) ? 'desktop' : 'other'



/** Capture one tool call's screenshots for an inline MCP response. */
export function captureToolImages() {
  const images = []
  const attachments = {
    async saveImage({ data, mediaType, name }) {
      const rawBytes = Buffer.from(data)
      const rawBase64 = rawBytes.toString('base64')
      const compacted = compactImage({ mediaType, name, dataBase64: rawBase64 })
      const finalMediaType = compacted?.mediaType ?? mediaType
      const finalName = compacted?.name ?? name
      const finalBase64 = compacted?.dataBase64 ?? rawBase64
      const finalBytes = finalBase64 === rawBase64 ? rawBytes : Buffer.from(finalBase64, 'base64')
      const { width, height } = imageDimensions(finalBytes, finalMediaType)
      const attachmentId = `remote-image-${randomUUID()}`
      images.push({ attachmentId, mediaType: finalMediaType, name: finalName, width, height, dataBase64: finalBase64 })
      return { attachmentId, mediaType: finalMediaType, bytes: finalBytes.length, width, height, ...(finalName ? { name: finalName } : {}) }
    },
  }
  return { images, attachments }
}

export class ToolRequests {
  constructor({ now = () => performance.now(), historyLimit = REQUEST_HISTORY_LIMIT, audit = fields => console.log('tool request ledger', JSON.stringify(fields)) } = {}) {
    this.definitions = new Map()
    this.images = new AsyncLocalStorage()
    this.results = new Map()
    this.expired = new Map()
    this.now = now
    this.audit = audit
    this.historyLimit = Number.isSafeInteger(historyLimit) ? Math.max(1, Math.min(REQUEST_HISTORY_LIMIT, historyLimit)) : REQUEST_HISTORY_LIMIT
  }

  evict(id, entry, now) {
    // Only completed results may be evicted. Reserve a tombstone instead of
    // turning a missing result into permission to execute the old request.
    this.results.delete(id)
    this.expired.set(id, { signature: entry.signature, until: now + REQUEST_HISTORY_MS })
  }

  /** The attachment service the tools see: the capture of the call being run. */
  attachments(fallback) { return this.images.getStore() ?? fallback }

  /** Run `tool` with `arguments` once for `requestId` → { text, images }. */
  async run({ requestId, tool, arguments: args = {}, retryOnly = false, requestTag }, signal) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) throw new Error('A requestId is required')
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
    const signature = fingerprint(tool, args), now = this.now()
    const tag = typeof requestTag === 'string' && /^[0-9a-f]{16}$/.test(requestTag)
      ? requestTag : createHash('sha256').update(requestId).digest('hex').slice(0,16)
    const category = operationCategory(tool)
    const record = decision => {
      // No identifiers, raw request IDs, argument hashes, or content in logs.
      if (category !== 'command' && !retryOnly && !['conflict','tombstone','retry-miss','ledger-full','busy'].includes(decision)) return
      try { this.audit({ requestTag: tag, tool: category, decision }) } catch { /* logging cannot change execution */ }
    }
    // In-flight requests never expire or get evicted. Tombstones are ordered
    // by insertion time, so sweeping old ones does not scan the full ledger.
    for (const [id, entry] of this.expired) {
      if (entry.until > now) break
      this.expired.delete(id)
    }
    for (const [id, entry] of this.results) {
      if (entry.settled && now - entry.at > RESULT_TTL_MS) this.evict(id, entry, now)
    }
    const existing = this.results.get(requestId)
    if (existing) {
      checkFingerprint(existing, signature, record)
      record(existing.settled ? 'hit' : 'inflight-hit')
      return existing.promise
    }
    const tombstone = this.expired.get(requestId)
    if (tombstone) {
      checkFingerprint(tombstone, signature, record)
      record('tombstone')
      throw expired()
    }
    // Negotiated recovery is lookup-only, not an implicit fresh submission.
    if (retryOnly) { record('retry-miss'); throw expired() }
    const definition = this.definitions.get(tool)
    if (!definition) throw new Error(`${tool} is not available on this computer`)
    // The combined ledger is bounded. Never evict a live tombstone to admit a
    // new operation; an expired result must not enable duplicate side effects.
    if (this.results.size + this.expired.size >= this.historyLimit) {
      record('ledger-full')
      throw Object.assign(fail('REQUEST_LEDGER_FULL', 'Too many recent requests; this new request was not started.'), { requestNotStarted: true })
    }
    if (this.results.size >= RESULT_LIMIT) {
      const old = [...this.results].filter(([, entry]) => entry.settled && now - entry.at >= SETTLED_MIN_MS).sort((a, b) => a[1].at - b[1].at)
      for (const [id, entry] of old) { if (this.results.size < RESULT_LIMIT) break; this.evict(id, entry, now) }
    }
    if (this.results.size >= RESULT_LIMIT) {
      record('busy')
      throw Object.assign(fail('REQUEST_LEDGER_FULL', 'Too many requests are running or were just answered; this request was not started'), { requestNotStarted: true })
    }
    record('miss')
    const { images, attachments } = captureToolImages()
    const entry = { at: now, settled: false, promise: null, signature }
    // Scheduled after registration, so even a synchronous throw stays deduplicated.
    entry.promise = Promise.resolve().then(() => {
      if (signal?.aborted && (tool === 'device_exec' || tool === 'command')) {
        throw Object.assign(fail('COMMAND_NOT_STARTED', 'The command was cancelled before execution started.'), { requestNotStarted: true })
      }
      signal?.throwIfAborted()
      return this.images.run(attachments, () => definition.execute(args, { signal, callId: randomUUID() }))
    })
      .then(value => ({ text: value.text, images }))
      .finally(() => { entry.settled = true; entry.at = this.now() })
    this.results.set(requestId, entry)
    return entry.promise
  }
}
