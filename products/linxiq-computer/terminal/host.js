/**
 * The terminals of this computer that the person opened from another one (link.terminal, main.mjs): each a shell on a
 * pseudo terminal (worker.mjs), kept here apart from the connection it is seen over. The connection breaks, the program in
 * it goes on; the window comes back within KEEP_MS and goes on where it was.
 *
 *   open({ cols, rows }, to)            → { id, key, title, at }       `to`: { deviceId, connectionId, send(data) }
 *   attach({ id, key, from }, to)       → { at, from, typed, missed? } what came after `from` follows; missed: so many bytes are gone
 *   input({ id, key, n, text })         → { typed }                    n counts what is typed: sent twice, it is typed once
 *   resize · ack({ at }) · busy → { name } · close                     all with { id, key }
 *
 * What the terminal shows is sent as it comes, { id, at, data (base64) }, `at` being the number of bytes before it. The
 * window says up to where it has it (ack); with more than AHEAD on the way the shell is held back, as a slow screen would.
 * With nobody looking nothing holds it back, and what does not fit in KEPT is gone.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { desktopSession, desktopSpawn } from '../../../core/sdk/desktop/spawn.js'
import { eachLine } from '../lines.js'
import { personEnvironment } from '../person-env.js'

export const KEEP_MS = 10 * 60_000
const KEPT = 2 * 1024 * 1024
const AHEAD = 512 * 1024
const PIECE = 32 * 1024
/** What comes within so many ms after a piece goes out as one: a full screen is many small writes. */
const GATHER_MS = 6
const MOST = 20
const TYPED_MOST = 256 * 1024

export const terminalError = (code, message) => Object.assign(new Error(message), { code })

/** The shell a person gets on this computer: their login shell, PowerShell on Windows. */
export function shellOf({ platform = process.platform, env = process.env, user = () => userInfo(), exists = existsSync } = {}) {
  if (platform === 'win32') {
    const root = env.ProgramFiles || 'C:\\Program Files', newer = `${root}\\PowerShell\\7\\pwsh.exe`
    return exists(newer) ? { file: newer, args: ['-NoLogo'] } : { file: `${env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, args: ['-NoLogo'] }
  }
  let login
  try { login = user().shell } catch { /* an account without an entry */ }
  // linxiq as a service under an account of its own (host.sh until 0.10.23): nobody's terminal.
  if (/(?:nologin|\/false)$/.test(login ?? '')) throw terminalError('TERMINAL_NO_ACCOUNT', '这台电脑上的灵栖是用一个不能登录的专用账号运行的，打不开终端。要用新的安装方式重新装一次')
  const file = [login, env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh'].find(path => path && exists(path)) ?? '/bin/sh'
  return { file, args: /(?:zsh|bash|fish|ksh)$/.test(file) ? ['-l'] : [] }
}

/** The worker beside the runtime (build.mjs puts it there with node-pty), or in the sources. */
export function workerFile() {
  const beside = process.argv[1] ? join(dirname(process.argv[1]), 'terminal', 'worker.mjs') : ''
  return existsSync(beside) ? beside : join(import.meta.dirname, 'worker.mjs')
}

const size = (value, least, most, otherwise) => Number.isSafeInteger(value) ? Math.max(least, Math.min(most, value)) : otherwise

/**
 * @param {{ spawn?: typeof desktopSpawn, shell?: typeof shellOf, worker?: () => string, log?: (line: string) => void,
 *   told?: (event: 'opened' | 'closed', terminal: object) => void, keepMs?: number }} options
 */
export function createTerminals({ spawn = desktopSpawn, shell = shellOf, worker = workerFile, log = () => {}, told = () => {}, keepMs = KEEP_MS } = {}) {
  const terminals = new Map()

  function of({ id, key } = {}, deviceId) {
    const terminal = terminals.get(id), given = Buffer.from(String(key ?? '')), own = Buffer.from(terminal?.key ?? '')
    if (!terminal || terminal.deviceId !== deviceId || given.length !== own.length || !timingSafeEqual(given, own)) throw terminalError('TERMINAL_GONE', '这个终端已经结束了')
    return terminal
  }
  const order = (terminal, value) => { try { terminal.child.stdin.write(`${JSON.stringify(value)}\n`) } catch { /* it ends: exit says so */ } }
  const hold = (terminal, held) => { if (terminal.held !== held) { terminal.held = held; order(terminal, { p: held }) } }

  /** Sends what the window has not been sent yet. */
  function flow(terminal) {
    terminal.timer = undefined
    const { to } = terminal
    if (!to) return
    while (terminal.sent < terminal.at && terminal.sent - terminal.acked < AHEAD) {
      const from = terminal.sent - terminal.first, piece = terminal.kept.subarray(from, from + PIECE), at = terminal.sent
      terminal.sent += piece.length
      void Promise.resolve(to.send({ id: terminal.id, at, data: piece.toString('base64') })).catch(() => {})
    }
    if (terminal.over && terminal.sent === terminal.at) ended(terminal)
    hold(terminal, terminal.at - terminal.acked > AHEAD)
  }
  function heard(terminal, bytes) {
    terminal.parts.push(bytes); terminal.at += bytes.length
    if (!terminal.to) { keep(terminal); return }
    const now = Date.now()
    // The first at once (an echo of what was typed), what follows on its heels together.
    if (!terminal.timer && now - terminal.flowed > GATHER_MS) { terminal.flowed = now; keep(terminal); flow(terminal) }
    else terminal.timer ??= setTimeout(() => { terminal.flowed = Date.now(); keep(terminal); flow(terminal) }, GATHER_MS)
  }
  /** Joins what came; of more than KEPT the oldest goes, but nothing that is still on its way to a window. */
  function keep(terminal) {
    if (terminal.parts.length) { terminal.kept = Buffer.concat([terminal.kept, ...terminal.parts]); terminal.parts = [] }
    const spare = terminal.kept.length - KEPT
    if (spare <= 0) return
    const cut = terminal.to ? Math.min(spare, Math.max(0, terminal.acked - terminal.first)) : spare
    if (cut > 0) { terminal.kept = Buffer.from(terminal.kept.subarray(cut)); terminal.first += cut }
  }
  function ended(terminal) {
    if (terminal.saidOver || !terminal.to) return
    terminal.saidOver = true
    void Promise.resolve(terminal.to.send({ id: terminal.id, at: terminal.at, over: terminal.over })).catch(() => {})
    forget(terminal)
  }
  function forget(terminal) {
    if (terminals.get(terminal.id) !== terminal) return
    terminals.delete(terminal.id)
    clearTimeout(terminal.leaving); clearTimeout(terminal.timer)
    told('closed', terminal)
  }
  function left(terminal) {
    terminal.to = undefined
    clearTimeout(terminal.timer); terminal.timer = undefined
    keep(terminal)
    hold(terminal, false)
    clearTimeout(terminal.leaving)
    terminal.leaving = setTimeout(() => end(terminal), keepMs); terminal.leaving.unref?.()
  }
  function end(terminal) {
    order(terminal, { k: true })
    try { terminal.child.stdin.end() } catch { /* gone */ }
    const { child } = terminal
    setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, 3000).unref?.()
    forget(terminal)
  }

  return {
    async open({ cols, rows } = {}, to) {
      if ([...terminals.values()].filter(item => item.deviceId === to.deviceId).length >= MOST) throw terminalError('TERMINAL_MANY', `一台电脑最多同时开 ${MOST} 个终端，先关掉几个`)
      const { file, args } = shell()
      const home = desktopSession()?.profile ?? homedir()
      const env = { ...personEnvironment(), TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'linxiq' }
      for (const name of Object.keys(env)) if (/^(?:VSCODE_|TERM_SESSION_ID$|ITERM_|npm_)/.test(name) || name === 'NODE_OPTIONS' || name === 'ELECTRON_RUN_AS_NODE') delete env[name]
      // An app started from the desktop has no language: Chinese file names would show as question marks.
      if (process.platform !== 'win32' && !env.LC_ALL && !env.LC_CTYPE && !env.LANG) env.LC_CTYPE = process.platform === 'darwin' ? 'UTF-8' : 'C.UTF-8'
      const child = spawn(process.execPath, [worker()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, person: true })
      const terminal = { id: randomUUID(), key: randomBytes(24).toString('base64url'), deviceId: to.deviceId, to, child, shell: basename(file), openedAt: Date.now(),
        kept: Buffer.alloc(0), parts: [], first: 0, at: 0, sent: 0, acked: 0, typed: 0, held: false, flowed: 0, asks: new Map(), early: new Map() }
      child.stdin.on('error', () => {})
      const started = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the shell did not start in time')), 15_000)
        child.once('error', reject)
        child.once('exit', code => { reject(new Error(`the terminal ended at once (${code})`)); clearTimeout(timer); terminal.over ??= { exit: code ?? 0 }; for (const answer of terminal.asks.values()) answer(null); setImmediate(() => { keep(terminal); terminal.to ? flow(terminal) : forget(terminal) }) })
        eachLine(child.stderr, line => {
          let value
          try { value = JSON.parse(line) } catch { return log(`terminal: ${line.slice(0, 300)}`) }
          if (value.pid) { clearTimeout(timer); terminal.pid = value.pid; resolve() }
          else if (value.error) { log(`terminal: ${value.error}`); reject(new Error(value.error)) }
          else if (value.busy !== undefined) { terminal.asks.get(value.busy)?.(value.name ?? null); terminal.asks.delete(value.busy) }
          else if (value.exit !== undefined) terminal.over = { exit: value.exit, ...(value.signal ? { signal: value.signal } : {}) }
        })
      })
      child.stdout.on('data', bytes => heard(terminal, bytes))
      terminals.set(terminal.id, terminal)
      order(terminal, { file, args, cwd: home, cols: size(cols, 2, 1000, 80), rows: size(rows, 1, 500, 24) })
      try { await started } catch (error) {
        log(`terminal: ${error.message}`)
        terminals.delete(terminal.id); try { child.kill() } catch { /* gone */ }
        throw terminalError('TERMINAL_FAILED', '这台电脑上的终端没能打开，再试一次')
      }
      told('opened', terminal)
      return { id: terminal.id, key: terminal.key, shell: terminal.shell, at: 0 }
    },
    attach({ id, key, from = 0 }, to) {
      const terminal = of({ id, key }, to.deviceId)
      clearTimeout(terminal.leaving); clearTimeout(terminal.timer); terminal.timer = undefined
      keep(terminal)
      const wanted = size(from, 0, terminal.at, 0), begin = Math.max(terminal.first, wanted)
      Object.assign(terminal, { to, sent: begin, acked: begin })
      terminal.early.clear()
      setImmediate(() => flow(terminal))
      return { at: terminal.at, from: begin, typed: terminal.typed, ...(begin > wanted ? { missed: begin - wanted } : {}) }
    },
    input({ id, key, n, text }, { deviceId }) {
      const terminal = of({ id, key }, deviceId)
      if (typeof text !== 'string' || text.length > TYPED_MOST || !Number.isSafeInteger(n)) throw terminalError('INVALID_ARGUMENT', 'link.terminal input takes n and text')
      // Several are on their way at once, and may come in another order than they were typed in.
      if (n > terminal.typed && n < terminal.typed + 1000) terminal.early.set(n, text)
      for (let next; (next = terminal.early.get(terminal.typed + 1)) !== undefined; order(terminal, { w: next })) terminal.early.delete(++terminal.typed)
      return { typed: terminal.typed }
    },
    resize({ id, key, cols, rows }, { deviceId }) {
      const terminal = of({ id, key }, deviceId)
      order(terminal, { r: [size(cols, 2, 1000, 80), size(rows, 1, 500, 24)] })
      return {}
    },
    ack({ id, key, at }, { deviceId }) {
      const terminal = of({ id, key }, deviceId)
      if (Number.isSafeInteger(at) && at > terminal.acked && at <= terminal.sent) { terminal.acked = at; keep(terminal); if (!terminal.timer) flow(terminal) }
      return {}
    },
    /** What runs in it besides the shell, or null: the window asks before it closes. */
    busy({ id, key }, { deviceId }) {
      const terminal = of({ id, key }, deviceId), n = (terminal.asked = (terminal.asked ?? 0) + 1)
      return new Promise(resolve => {
        const timer = setTimeout(() => { terminal.asks.delete(n); resolve({ name: null }) }, 6000)
        terminal.asks.set(n, name => { clearTimeout(timer); resolve({ name }) })
        order(terminal, { busy: n })
      })
    },
    close({ id, key }, { deviceId }) { end(of({ id, key }, deviceId)); return {} },
    /** A connection is over: its terminals go on, for a while. */
    peerClosed(connectionId) { for (const terminal of terminals.values()) if (terminal.to?.connectionId === connectionId) left(terminal) },
    /** The person here ends it: every terminal, or those of one device. */
    endAll(deviceId) { for (const terminal of [...terminals.values()]) if (!deviceId || terminal.deviceId === deviceId) { const { to } = terminal; end(terminal); void Promise.resolve(to?.send({ id: terminal.id, at: terminal.at, over: { ended: true } })).catch(() => {}) } },
    list: () => [...terminals.values()].map(({ id, deviceId, openedAt, to }) => ({ id, deviceId, openedAt, seen: !!to })),
  }
}
