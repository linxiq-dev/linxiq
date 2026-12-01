/**
 * Clipboard contents over a viewer's input data channel (viewer.js on the controlling computer,
 * computer/screen-engine.js on the controlled one), in pieces a data channel message holds:
 *
 *   { "t": "clip", "id", "i", "n", "kind": "text" | "png", "data": <piece> }
 *
 * The whole content is { kind, data } as the remote window and dsh-screen read and write it (dsh-screen
 * src/clipdata.rs). The channel is ordered, so pieces arrive in order; a content left incomplete is dropped.
 */
import { randomUUID } from 'node:crypto'

const PIECE = 30_000
const MAX = 24 * 1024 * 1024
const KINDS = new Set(['text', 'png'])

/** The messages that carry one clipboard content. */
export function clipPieces({ kind, data }) {
  if (!KINDS.has(kind) || typeof data !== 'string' || data.length > MAX) return []
  const id = randomUUID(), n = Math.max(1, Math.ceil(data.length / PIECE))
  return Array.from({ length: n }, (_, i) => JSON.stringify({ t: 'clip', id, i, n, kind, data: data.slice(i * PIECE, (i + 1) * PIECE) }))
}

/** Joins pieces back into whole contents; onWhole({ kind, data }) for each complete one. */
export function clipJoiner(onWhole) {
  let current = null
  return message => {
    if (message?.t !== 'clip' || !KINDS.has(message.kind) || typeof message.data !== 'string') return
    const { id, i, n } = message
    if (!Number.isSafeInteger(i) || !Number.isSafeInteger(n) || n < 1 || n > Math.ceil(MAX / PIECE) || i < 0 || i >= n) return
    // A new content starts with its first piece; an unfinished one before it is dropped.
    if (i === 0) current = { id, n, kind: message.kind, parts: [] }
    if (!current || current.id !== id || current.parts.length !== i) { current = null; return }
    current.parts.push(message.data)
    if (current.parts.length === n) { const whole = { kind: current.kind, data: current.parts.join('') }; current = null; onWhole(whole) }
  }
}
