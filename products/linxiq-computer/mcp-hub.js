/**
 * One process for all sessions of an Agent on this computer (`linxiq mcp-hub --as <name> --key <key>`). An Agent app
 * runs its MCP server once for every window; each used to be a Node process of its own (30 to 110 MB). Now each is
 * linxiq-mcp (mcp/, a small program of a few MB) that passes its lines on to this one, which it starts when none runs.
 *
 * A session here is what `linxiq mcp --as <name>` is in a process of its own: the same code (main.mjs), its own
 * connection state, previews and assistance. Sessions share the process only, so nothing of one may be kept in a
 * module's variable, and who asks is told by `caller`, the process the Agent itself started, never by process.pid.
 * Agents do not share one: each has its own sign-in.
 *
 *   <home>/mcp-hub/<name>-<key>.json   { pipe, token, pid, version }, for the person only. The key stands for this
 *                                      linxiq and the environment (proxy): after an update new sessions get a new hub
 *                                      and the old one ends with its last session
 *   a session                          two connections with the same session ID, each used one way only (a Windows
 *                                      pipe opened as a file cannot read and write at once): the first line is
 *                                      { token, session, side: "in" | "out", pid }, then the Agent's lines go in on one
 *                                      and come out on the other, which starts with { "ready": true }
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

const IDLE_MS = 5 * 60_000
const PAIR_MS = 15_000
const FIRST_LINE_BYTES = 4096
const LOG_BYTES = 256 * 1024
const KEY = /^[A-Za-z0-9_.-]{1,96}$/

/** A pipe nobody else can guess; on a Mac and Linux a socket in a folder of the person's own (its path may be 104 bytes at most). */
function pipePath(directory) {
  const name = randomBytes(12).toString('hex')
  if (process.platform === 'win32') return `\\\\.\\pipe\\linxiq-mcp-${name}`
  const own = join(directory, `${name}.sock`)
  return Buffer.byteLength(own) < 100 ? own : join(tmpdir(), `linxiq-mcp-${name}.sock`)
}

/** Reads the first line of a connection; what follows it stays for the session. */
function firstLine(socket, done) {
  let held = Buffer.alloc(0)
  const take = chunk => {
    held = Buffer.concat([held, chunk])
    const end = held.indexOf(10)
    if (end === -1 && held.length <= FIRST_LINE_BYTES) return
    socket.off('data', take)
    socket.pause()
    let hello
    try { hello = JSON.parse(held.subarray(0, end).toString('utf8')) } catch { /* not one of ours */ }
    done(hello, held.subarray(end + 1))
  }
  socket.on('data', take)
}

/**
 * Runs until no session is left for a while. `session({ input, output, caller })` serves one and resolves when it is
 * over; `caller` is the process ID of the window's linxiq-mcp.
 * @param {{ home: string, key: string, version: string, session(streams: { input: import('node:stream').Readable, output: import('node:stream').Writable, caller?: number }): Promise<void>,
 *   idleMs?: number, pairMs?: number }} options
 */
export async function runMcpHub({ home, key, version, session, idleMs = IDLE_MS, pairMs = PAIR_MS }) {
  if (!KEY.test(key ?? '')) throw new Error('mcp-hub is started by linxiq-mcp')
  const directory = join(home, 'mcp-hub')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, `${key}.json`), logFile = join(directory, `${key}.log`)
  const log = line => {
    try {
      if (statSync(logFile, { throwIfNoEntry: false })?.size > LOG_BYTES) writeFileSync(logFile, '')
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
    } catch { /* a log never stops a session */ }
  }
  const pipe = pipePath(directory), token = randomBytes(32), digest = value => createHash('sha256').update(String(value)).digest()
  const waiting = new Map(), sessions = new Set()
  let idle, finish
  const over = new Promise(resolve => { finish = resolve })
  const rest = () => {
    clearTimeout(idle)
    if (!sessions.size && !waiting.size) idle = setTimeout(finish, idleMs)
  }

  async function start(id, { in: input, out: output, leave }, caller) {
    sessions.add(id)
    clearTimeout(idle)
    output.write('{"ready":true}\n')
    // The Agent closed its end either way: the session is over. Its input is ended, not destroyed: one that reads it line
    // by line would never hear of that.
    output.once('close', leave)
    try { await session({ input, output, caller }) }
    catch (error) { log(`session: ${error?.stack ?? error}`) }
    finally {
      output.end()
      input.destroy()
      sessions.delete(id)
      rest()
    }
  }
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => {})
    const impatient = setTimeout(() => socket.destroy(), pairMs)
    socket.once('close', () => clearTimeout(impatient))
    firstLine(socket, (hello, more) => {
      const id = hello?.session
      if (typeof id !== 'string' || !KEY.test(id) || !['in', 'out'].includes(hello.side) ||
          !timingSafeEqual(digest(hello.token), digest(token.toString('hex'))) || sessions.has(id)) { clearTimeout(impatient); socket.destroy(); return }
      const half = waiting.get(id) ?? {}
      if (half[hello.side]) { clearTimeout(impatient); socket.destroy(); return }
      let stream = socket
      if (hello.side === 'in') {
        stream = new PassThrough()
        if (more.length) stream.write(more)
        socket.pipe(stream)
        half.leave = () => { socket.unpipe(stream); stream.end() }
        socket.once('close', half.leave)
        stream.once('close', () => socket.destroy())
      } else socket.once('end', () => socket.destroy()).resume()
      half[hello.side] = stream
      half.timers = [...(half.timers ?? []), impatient]
      waiting.set(id, half)
      socket.once('close', () => { if (waiting.get(id) === half) { waiting.delete(id); half.in?.destroy(); half.out?.destroy(); rest() } })
      if (!half.in || !half.out) return
      for (const timer of half.timers) clearTimeout(timer)
      waiting.delete(id)
      void start(id, half, Number.isInteger(hello.pid) && hello.pid > 1 ? hello.pid : undefined)
    })
  })
  // One session's failure is that session's: the others go on.
  const survive = error => log(`unexpected: ${error?.stack ?? error}`)
  process.on('uncaughtException', survive)
  process.on('unhandledRejection', survive)
  // Started by an Agent's window, and kept when that one closes.
  process.on('SIGHUP', () => {})
  const stop = () => finish()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipe, resolve) })
    writeFileAtomic(file, JSON.stringify({ pipe, token: token.toString('hex'), pid: process.pid, version }) + '\n', 0o600)
    rest()
    await over
  } finally {
    clearTimeout(idle)
    server.close()
    // A newer hub may have taken the file over meanwhile.
    try { if (JSON.parse(readFileSync(file, 'utf8')).pipe === pipe) rmSync(file, { force: true }) } catch { /* gone */ }
    if (process.platform !== 'win32') rmSync(pipe, { force: true })
    process.off('uncaughtException', survive)
    process.off('unhandledRejection', survive)
  }
}
