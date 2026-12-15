/**
 * One plugin's log on this computer: what it writes to stderr, and linxiq's own lines about starting and stopping it.
 * For the person here only (更多管理 → 运行日志, `linxiq plugin logs <id>`): no Agent and no server gets it, since a
 * plugin may write what it works on.
 *
 *   <directory>/logs/<plugin id>.log      at most MAX_BYTES, the one before it kept as .log.1
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const MAX_BYTES = 1024 * 1024
const MAX_LINE = 4000
const FLUSH_MS = 200
const TAIL_BYTES = 64 * 1024

export function createPluginLog({ file, now = Date.now, maxBytes = MAX_BYTES }) {
  const decoder = new StringDecoder('utf8')
  let partial = '', waiting = '', timer

  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (!waiting) return
    const text = waiting
    waiting = ''
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      if (existsSync(file) && statSync(file).size > maxBytes) renameSync(file, `${file}.1`)
      appendFileSync(file, text, { mode: 0o600 })
    } catch { /* a log never stops a plugin */ }
  }
  function line(text) {
    // A plugin that floods its log keeps the newest part of each batch.
    waiting = (waiting + `${new Date(now()).toLocaleString('sv-SE')} ${text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, MAX_LINE)}\n`).slice(-maxBytes)
    if (!timer) { timer = setTimeout(flush, FLUSH_MS); timer.unref() }
  }
  return {
    file,
    /** A chunk of the plugin's stderr. */
    stderr(chunk) {
      const lines = (partial + decoder.write(chunk)).split(/\r?\n/)
      partial = lines.pop().slice(-MAX_LINE)
      for (const text of lines) if (text.trim()) line(text)
    },
    /** linxiq's own line. */
    note(text) {
      if (partial.trim()) { line(partial); partial = '' }
      line(`[灵栖] ${text}`)
    },
    /** The newest lines. */
    tail(count = 200) {
      flush()
      try {
        const text = readFileSync(file)
        return text.subarray(Math.max(0, text.length - TAIL_BYTES)).toString('utf8').split('\n').filter(Boolean).slice(-count).join('\n')
      } catch { return '' }
    },
    flush,
  }
}
