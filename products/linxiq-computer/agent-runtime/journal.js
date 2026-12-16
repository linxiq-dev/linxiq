/**
 * Everything said between linxiq and one Agent session, numbered and kept as it came (ACP messages, `from` 'agent' or
 * 'client'; linxiq's own notes `from` 'linxiq'). Whoever follows the session reads from a number on: after a dropped
 * connection it goes on where it was, and several may follow at once.
 *
 * One line of JSON each in `file`, the latest also in memory.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

/** The longest text kept whole in one message (a command's output, a file in a diff). */
const MAX_TEXT = 256 * 1024

const shorten = (_key, value) => typeof value === 'string' && value.length > MAX_TEXT
  ? `${value.slice(0, MAX_TEXT)}\n… (${value.length - MAX_TEXT} more characters not kept)` : value

function stored(file) {
  if (!existsSync(file)) return []
  // The last line may be cut short (the computer went down while writing it).
  return readFileSync(file, 'utf8').split('\n').flatMap(line => { try { return line ? [JSON.parse(line)] : [] } catch { return [] } })
}

export function createJournal({ file, keep = 4000, now = Date.now }) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const before = stored(file)
  let entries = before.slice(-keep)
  let last = before.at(-1)?.seq ?? 0
  let handle = openSync(file, 'a', 0o600)
  const waiting = new Set()
  const wake = () => { for (const done of [...waiting]) done() }

  return {
    get last() { return last },
    add(from, message) {
      const entry = JSON.parse(JSON.stringify({ seq: ++last, at: now(), from, ...message }, shorten))
      // A full disk ends no Agent: the line is kept as long as this process is.
      if (handle !== undefined) try { writeSync(handle, JSON.stringify(entry) + '\n') } catch { /* not on disk */ }
      entries.push(entry)
      if (entries.length > keep * 1.25) entries = entries.slice(-keep)
      wake()
      return entry
    },
    /** The entries after `since`, oldest first. */
    read(since = 0) {
      return (entries.length && entries[0].seq > since + 1 ? stored(file) : entries).filter(entry => entry.seq > since)
    },
    /** Resolves once there is something after `since`, after `ms`, or when `signal` aborts. */
    wait(since, ms, signal) {
      if (last > since || ms <= 0 || signal?.aborted) return Promise.resolve()
      return new Promise(resolve => {
        const done = () => { clearTimeout(timer); waiting.delete(done); signal?.removeEventListener('abort', done); resolve() }
        const timer = setTimeout(done, ms)
        waiting.add(done)
        signal?.addEventListener('abort', done, { once: true })
      })
    },
    close() { if (handle !== undefined) closeSync(handle); handle = undefined; wake() },
  }
}
