/**
 * The writes of plugins on this computer, each run at most once: a controller that got no answer (a dropped
 * connection, linxiq restarted) sends the same request again, with the same request ID, and gets the first result.
 *
 *   <plugins folder>/writes/<hash of Agent and request ID>.json   { at, subject } when the write goes out to the plugin,
 *                                                                 { at, subject, result } once it answered
 *
 * The file is on disk before the plugin hears of the write. So a write whose file has no result was sent and its end is
 * not known (a crash, a timeout): that is what a repeat is told, and it is never sent again. A file that cannot be read
 * counts the same. Results stay here (the folder is the person's own) and go after a day, at the next call from then on.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { digest, isObject } from './policy.js'
import { pluginOwnerError } from './hints.js'

const KEEP_MS = 24 * 60 * 60_000
const SWEEP_MS = 60 * 60_000
/**
 * Writes remembered at most. Past it those older than an hour go early (a controller repeats within minutes), so that one
 * busy Agent does not stop every write for a day; with none that old, a new one is refused.
 */
const LIMIT = 10_000
const FULL_KEEP_MS = 60 * 60_000
/** How often at most the folder is looked through while it is full. */
const FULL_SWEEP_MS = 60_000
/** A longer result is not kept, only that there was one. */
const RESULT_BYTES = 256 * 1024

export const writeName = (peer, requestId) => digest([peer, requestId]).slice(0, 40)

export function createWrites({ directory, now = Date.now, limit = LIMIT }) {
  const folder = join(directory, 'writes')
  const fileOf = name => join(folder, `${name}.json`)
  let count = 0, swept = -Infinity
  function sweep(keep = KEEP_MS) {
    swept = now()
    count = 0
    let names = []
    try { names = readdirSync(folder) } catch { return }
    for (const name of names) {
      try {
        if (now() - statSync(join(folder, name)).mtimeMs > keep) rmSync(join(folder, name), { force: true })
        else count++
      } catch { count++ }
    }
    if (count >= limit && keep > FULL_KEEP_MS) sweep(FULL_KEEP_MS)
  }
  const tidy = () => { if (now() - swept > (count >= limit ? FULL_SWEEP_MS : SWEEP_MS)) sweep() }
  return {
    /** What is known of a write: undefined when it never went out, else { subject?, result? }. */
    find(name) {
      tidy()
      let text
      try { text = readFileSync(fileOf(name), 'utf8') } catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? undefined : {} }
      try { const kept = JSON.parse(text); return isObject(kept) ? kept : {} } catch { return {} }
    },
    /** Right before the plugin gets it. Throws when it cannot be remembered, or went out before: then it must not go. */
    sent(name, subject) {
      tidy()
      if (count >= limit) throw pluginOwnerError('PLUGIN_BUSY')
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      let handle
      try { handle = openSync(fileOf(name), 'wx', 0o600) }
      catch (error) { throw error.code === 'EEXIST' ? Object.assign(new Error('This write went out before'), { code: 'PLUGIN_WRITE_UNKNOWN' }) : error }
      try {
        try { writeFileSync(handle, JSON.stringify({ at: now(), subject })); fsyncSync(handle) } finally { closeSync(handle) }
      } catch (error) { rmSync(fileOf(name), { force: true }); throw error }
      count++
      // The name too, so that it outlasts a power cut.
      if (process.platform !== 'win32') { const at = openSync(folder, 'r'); try { fsyncSync(at) } finally { closeSync(at) } }
    },
    done(name, subject, result) {
      const text = JSON.stringify({ at: now(), subject, result })
      writeFileAtomic(fileOf(name), Buffer.byteLength(text) > RESULT_BYTES ? JSON.stringify({ at: now(), subject, result: null }) : text)
    },
  }
}
