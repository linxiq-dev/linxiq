/**
 * One company on this computer, kept running: its program (program.mjs) started with its key, started again when it ends,
 * grows too big or no longer answers. What was asked of it meanwhile waits and is asked again under the same number, so a
 * restart loses nothing and does nothing twice.
 *
 *   const company = startCompany({ file, key, host, create?, lost? })   the calls home.js makes of a company, plus
 *   company.state    starting | open | broken     company.problem: { code, message } when it cannot be opened
 *   await company.ready()                         open, or throws why it is not
 *   lost(error)                                   it was open, and after a restart it cannot be opened any more
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eachLine } from '../lines.js'

const MB = 1024 * 1024
/** The company aims at 100 MB; over this it is started again. Its heap is kept below, so that it rather cleans up than grows. */
export const LIMIT_MB = 256
const HEAP_MB = 160
/** Node's young generation, which would otherwise take most of the limit while the company is busy (design.md 11). */
const YOUNG_MB = 4
/** It says so with every round of checks (20 s): silent for this long, it hangs. */
const SILENT_MS = 100_000, LOOKS = 5
const AGAIN_MS = [300, 2_000, 10_000, 60_000]
const WELL_MS = 5 * 60_000
/** How long a request waits for a program that is being started again. */
const WAIT_MS = 15_000
/** Opening fails the same way every time: no use in trying again. */
export const FOR_GOOD = ['BAD_KEY', 'NEWER', 'DAMAGED', 'INVALID', 'EMPTY']

export const companyError = (code, message, details) => Object.assign(new Error(message), { code, ...(details ? { details } : {}) })
/** `promise`, or after `ms` the error: what answers late answers nobody. */
export function inTime(promise, ms, error) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(error), ms) })]).finally(() => clearTimeout(timer))
}

/** Beside the runtime as it is shipped (build.mjs); in a checkout, the source. */
export function companyProgram() {
  const shipped = join(dirname(process.argv[1] ?? '.'), 'company', 'program.mjs')
  return existsSync(shipped) ? shipped : fileURLToPath(new URL('./program.mjs', import.meta.url))
}

export function startCompany({ file, key, host = {}, create, log = () => {}, lost = () => {}, program = companyProgram(), limitMb = LIMIT_MB, run = spawn, pauses = AGAIN_MS, waitMs = WAIT_MS, silentMs = SILENT_MS }) {
  const listeners = new Set(), waiting = new Set(), calls = new Map()
  let child = null, state = 'starting', problem, closed = false, ticking = false, empty = false, tries = 0, failures = 0, count = 0, quiet = 0, timer, opening = create, next, been = false
  const secret = { key: Buffer.from(key).toString('base64url') }

  function settle(next, why) { state = next; problem = why; for (const done of [...waiting]) done() }
  function send(call, params) {
    const made = child, id = ++count
    return new Promise((resolve, reject) => { calls.set(id, { resolve, reject, made }); made.stdin.write(`${JSON.stringify({ id, call, params })}\n`) })
  }

  function start() {
    if (closed) return
    const made = child = run(process.execPath, [`--max-old-space-size=${HEAP_MB}`, `--max-semi-space-size=${YOUNG_MB}`, '--disable-warning=ExperimentalWarning', program], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, NODE_OPTIONS: '' } })
    const began = Date.now()
    quiet = 0; tries++
    made.stdin.on('error', () => {})
    made.once('error', error => { log(`没有启动起来：${error.message}`); ended(error.code) })
    made.once('exit', (code, signal) => ended(signal ?? code))
    let last = ''
    made.stderr.on('data', bytes => { last = `${last}${bytes}`.slice(-1000) })
    eachLine(made.stdout, text => {
      let line; try { line = JSON.parse(text) } catch { return }
      if (made === child) hear(made, line)
    })
    function ended(how) {
      if (child !== made) return
      child = null
      for (const [id, call] of calls) if (call.made === made) { calls.delete(id); call.reject(companyError('AWAY', '公司程序正在重启')) }
      if (closed || state === 'broken') return
      settle('starting')
      if (Date.now() - began > WELL_MS) failures = 0
      const pause = pauses[Math.min(failures++, pauses.length - 1)]
      log(`公司程序停了（${how}），${pause / 1000} 秒后重新启动${last ? `：${last.trim()}` : ''}`)
      timer = setTimeout(start, pause)
    }
    send('open', { file, ...secret, host: Object.keys(host), ...(opening ? { create: opening } : {}) }).then(async ({ seq, empty: nothing }) => {
      opening = undefined; empty = nothing
      // What was written just before the one before this ended may not have been said: which tables, nobody knows.
      for (const listener of listeners) listener({ seq, kinds: [] })
      been = true; settle('open')
      if (ticking) await send('tick')
    }).catch(error => {
      if (error.code === 'AWAY') return
      // The file was made by the try before this one, whose answer got lost.
      if (opening && error.code === 'INVALID' && tries > 1) { opening = undefined; made.kill('SIGKILL'); return }
      // It ended while the key was being changed, after the file had the new one.
      if (next && next !== secret.key && error.code === 'BAD_KEY') { secret.key = next; made.stdin.end(); return }
      log(`公司没有打开：${error.message}`)
      if (FOR_GOOD.includes(error.code)) { settle('broken', { code: error.code, message: error.message }); if (been) lost(error) }
      made.stdin.end()
    })
  }

  function hear(made, line) {
    if (line.ask !== undefined) {
      const answer = value => { try { made.stdin.write(`${JSON.stringify({ answer: line.ask, ...value })}\n`) } catch { /* it ended */ } }
      Promise.resolve().then(() => host[line.name](line.params)).then(result => answer({ result: result ?? null }), error => answer({ error: { code: error.code, message: String(error.message ?? error) } }))
    } else if (line.id !== undefined) {
      const call = calls.get(line.id)
      calls.delete(line.id)
      if (line.error) call?.reject(companyError(line.error.code, line.error.message, line.error.details)); else call?.resolve(line.result)
    } else if (line.change) { for (const listener of listeners) listener(line.change) } else if (line.log) log(line.log)
    else if (line.alive) {
      quiet = 0
      if (line.alive > limitMb * MB) { log(`公司程序用了 ${Math.round(line.alive / MB)} MB，超过 ${limitMb} MB，重新启动`); made.stdin.end(); kill(made) }
    }
  }
  // Told to end, it writes what it has and goes; one that does not is ended.
  const kill = made => setTimeout(() => { if (made.exitCode === null && made.signalCode === null) made.kill('SIGKILL') }, 5_000).unref()
  // Counted in looks, not by the clock: a computer that slept, or whose clock was set, has no silent program. It may also hang
  // while it opens.
  const watch = setInterval(() => { if (child && (ticking || state === 'starting') && ++quiet > LOOKS) { quiet = 0; log('公司程序没有动静了，重新启动'); child.kill('SIGKILL') } }, silentMs / LOOKS)
  watch.unref()

  function ready(ms = waitMs) {
    return new Promise((resolve, reject) => {
      const look = () => {
        if (closed) done(() => reject(companyError('CLOSED', '公司程序已经关了')))
        else if (state === 'open') done(resolve)
        else if (state === 'broken') done(() => reject(companyError(problem.code, problem.message)))
      }
      const done = then => { clearTimeout(late); waiting.delete(look); then() }
      const late = setTimeout(() => done(() => reject(companyError('OFFLINE', '公司程序正在重启，马上就好'))), ms)
      waiting.add(look); look()
    })
  }
  async function call(name, params) {
    for (const until = Date.now() + waitMs; ;) {
      await ready(Math.max(until - Date.now(), 1))
      try { return await send(name, params) } catch (error) { if (error.code !== 'AWAY') throw error; if (closed) throw companyError('CLOSED', '公司程序已经关了') }
    }
  }
  start()

  return {
    get state() { return state }, /** Nothing in the file: it was never opened for good, or is to be restored. */ get empty() { return empty }, get problem() { return problem }, get pid() { return child?.pid }, ready,
    /** Under a number of its own where it has none: asked again after a restart, it is not done twice. */
    handle: ({ id = randomUUID(), ...request }) => call('handle', { id, ...request }),
    /** From now on it looks after the company, also after a restart. Whatever was left for it has been handed over before. */
    async begin() { ticking = true; quiet = 0; await call('tick') },
    changes: request => call('changes', request), snapshot: path => call('snapshot', { path }),
    /** Once, also when the program ends in the middle of it: then the file says whether it was done. */
    async rekey(key) {
      next = Buffer.from(key).toString('base64url')
      try {
        while (secret.key !== next) {
          await ready()
          if (secret.key !== next) try { await send('rekey', { key: next }); secret.key = next } catch (error) { if (error.code !== 'AWAY' || closed) throw error }
        }
        await ready()
      } finally { next = undefined }
    },
    on(event, listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async close() {
      if (closed) return
      closed = true; clearTimeout(timer); clearInterval(watch); settle(state)
      const made = child
      if (!made || made.exitCode !== null) return
      await new Promise(resolve => { made.once('exit', resolve); made.stdin.end(); kill(made) })
    },
  }
}
