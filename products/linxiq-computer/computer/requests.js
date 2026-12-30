/**
 * This computer's tools, each call run once per request ID. A controller that did not get an answer (a
 * dropped connection, a reply too large for one message) sends the same request again; the result is kept
 * briefly by its ID, so the repeat returns the first result instead of acting twice. Screenshots come back
 * inline with the result.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { imageDimensions } from '../../../core/sdk/device/images.js'
import { compactImage } from '../images.js'

/** How long a finished result answers a repeated request. */
const RESULT_TTL_MS = 120_000
/** Results kept at most; a running request is never dropped. */
export const RESULT_LIMIT = 64
/** A finished result is kept at least this long, even at capacity (a retry may still be on its way). */
export const SETTLED_MIN_MS = 30_000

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
  constructor() { this.definitions = new Map(); this.images = new AsyncLocalStorage(); this.results = new Map() }

  /** The attachment service the tools see: the capture of the call being run. */
  attachments(fallback) { return this.images.getStore() ?? fallback }

  /** Run `tool` with `arguments` once for `requestId` → { text, images }. */
  async run({ requestId, tool, arguments: args = {} }, signal) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) throw new Error('A requestId is required')
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
    // In-flight requests never expire or get evicted: a duplicate would execute twice.
    for (const [id, entry] of this.results) if (entry.settled && Date.now() - entry.at > RESULT_TTL_MS) this.results.delete(id)
    const existing = this.results.get(requestId)
    if (existing) return existing.promise
    const definition = this.definitions.get(tool)
    if (!definition) throw new Error(`${tool} is not available on this computer`)
    if (this.results.size >= RESULT_LIMIT) {
      const old = [...this.results].filter(([, entry]) => entry.settled && Date.now() - entry.at >= SETTLED_MIN_MS).sort((a, b) => a[1].at - b[1].at)
      for (const [id] of old) { if (this.results.size < RESULT_LIMIT) break; this.results.delete(id) }
    }
    if (this.results.size >= RESULT_LIMIT) throw new Error('Too many requests are running or were just answered; this request was not started')
    const { images, attachments } = captureToolImages()
    const entry = { at: Date.now(), settled: false, promise: null }
    // Scheduled after registration, so even a synchronous throw stays deduplicated.
    entry.promise = Promise.resolve().then(() => {
      signal?.throwIfAborted()
      return this.images.run(attachments, () => definition.execute(args, { signal, callId: randomUUID() }))
    })
      .then(value => ({ text: value.text, images }))
      .finally(() => { entry.settled = true; entry.at = Date.now() })
    this.results.set(requestId, entry)
    return entry.promise
  }
}
