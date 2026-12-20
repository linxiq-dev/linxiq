/**
 * The runtime of a Windows service install and its session host (owner, 2026-11-21: linxiq is a system service that
 * starts at boot and keeps watch around the clock, like UU 远程).
 *
 * The service (windows/service, SYSTEM) runs this runtime in session 0, where there is no desktop. What needs the
 * person's desktop runs in their session instead: the service starts `linxiq.mjs session-host` there as that user,
 * and the session host starts those programs for the runtime (the desktop driver, card windows, commands, speech) and
 * gives the tray its control pipe. A second one, the screen host, runs as SYSTEM in the session on the screen, signed in
 * or not: the screen streamer runs there, so a remote person sees and operates the sign-in screen, the lock screen and
 * UAC prompts (the secure desktop) too. Each talks over a loopback connection that only a process given the token (by
 * the service) can open.
 *
 * Frames: u32 length (big-endian), u8 kind, payload. Kind 0: a JSON message. Kind 1: bytes of a child's stream —
 * u32 child id, u8 stream (0 stdin, 1 stdout, 2 stderr), bytes.
 *
 *   runtime → host  { type: 'spawn', id, file, args, cwd?, env?, detached?, person?, verbatim? } | { type: 'end', id } | { type: 'kill', id, signal? }
 *                   (person: the person's environment without linxiq's own variables, person-env.js; verbatim: Windows
 *                   arguments as given, a cmd.exe command line)
 *                   { type: 'call', id, name, args }: run one of the host's handlers as the person (their file access)
 *                   { type: 'control-reply', cid, line }
 *   host → runtime  { type: 'hello', token, role ('person' | 'screen'), session, user, pid, folders } | { type: 'spawned', id, pid } | { type: 'error', id, message, code }
 *                   { type: 'exit', id, code, signal } | { type: 'result', id, value } | { type: 'failure', id, message, code }
 *                   { type: 'control', cid, line }
 */
import { spawn as spawnLocal } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { personEnvironment } from './person-env.js'

const JSON_FRAME = 0, DATA_FRAME = 1
const MAX_FRAME = 16 * 1024 * 1024
/** The tray's control pipe in a service install (the session host serves it in the person's session). */
export const SESSION_CONTROL_PIPE = process.platform === 'win32' ? '\\\\.\\pipe\\linxiq-control' : '/tmp/linxiq-session-control.sock'

function frame(kind, payload) {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(payload.length + 1, 0); head.writeUInt8(kind, 4)
  return Buffer.concat([head, payload])
}
const message = value => frame(JSON_FRAME, Buffer.from(JSON.stringify(value), 'utf8'))
function data(id, stream, bytes) {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(id, 0); head.writeUInt8(stream, 4)
  return frame(DATA_FRAME, Buffer.concat([head, bytes]))
}

/** Calls [onMessage] and [onData] for each frame arriving on [socket]. */
function readFrames(socket, { onMessage, onData, onBad }) {
  let pending = Buffer.alloc(0)
  socket.on('data', chunk => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0)
      if (length < 1 || length > MAX_FRAME) { onBad?.(); socket.destroy(); return }
      if (pending.length < 4 + length) break
      const kind = pending.readUInt8(4), payload = pending.subarray(5, 4 + length)
      pending = pending.subarray(4 + length)
      if (kind === JSON_FRAME) {
        let value
        try { value = JSON.parse(payload.toString('utf8')) } catch { onBad?.(); socket.destroy(); return }
        onMessage(value)
      } else if (kind === DATA_FRAME && payload.length >= 5) onData(payload.readUInt32BE(0), payload.readUInt8(4), payload.subarray(5))
    }
  })
}

/** Variables of [env] that differ from this process's own: the session host applies them over the person's environment. */
export function environmentChanges(env, own = process.env) {
  if (!env) return undefined
  const changes = {}
  for (const [name, value] of Object.entries(env)) if (typeof value === 'string' && own[name] !== value) changes[name] = value
  return Object.keys(changes).length ? changes : undefined
}

/** A child the session host runs, as the runtime sees it: the parts of a ChildProcess that callers use. */
class RemoteChild extends EventEmitter {
  constructor(id, send) {
    super()
    this.id = id; this.pid = undefined; this.exitCode = null; this.signalCode = null; this.killed = false
    this.stdout = new PassThrough(); this.stderr = new PassThrough()
    this.stdin = new Writable({
      write: (chunk, _encoding, done) => { send(data(id, 0, Buffer.from(chunk))); done() },
      final: done => { send(message({ type: 'end', id })); done() },
    })
    this.send = send
  }
  kill(signal = 'SIGTERM') { if (this.exitCode !== null || this.signalCode !== null) return false; this.killed = true; this.send(message({ type: 'kill', id: this.id, signal })); return true }
  unref() { return this }
  ref() { return this }
  exited(code, signal) {
    if (this.exitCode !== null || this.signalCode !== null) return
    this.exitCode = code ?? null; this.signalCode = signal ?? null
    this.stdout.end(); this.stderr.end()
    this.emit('exit', this.exitCode, this.signalCode)
    setImmediate(() => this.emit('close', this.exitCode, this.signalCode))
  }
  failed(error) {
    this.emit('error', error)
    this.exited(-1, null)
  }
}

/**
 * The runtime's end. Writes `{ port, token }` to [linkFile] for the service, which gives them to the hosts it starts.
 * One host of each role at a time: a newer one (the person signed in again, the screen changed sessions) replaces it.
 * A program spawned with `screen: true` runs on the screen host when there is one, everything else on the person's.
 *
 * @returns {{ available(): boolean, host(options): object|null, spawn(file, args, options): RemoteChild, onControl(fn), close() }}
 */
export async function createSessionLink({ linkFile, log = () => {}, token = randomBytes(32).toString('hex'), screenGraceMs = 30_000 }) {
  let nextId = 1, control = async () => { throw new Error('No control handler') }, pluginNotify = () => {}, companyWechat
  const hosts = { person: null, screen: null }
  // A screen program waits for the screen host while one is expected (the runtime just started, or the screen is
  // moving to another session): run as the person instead, it would not follow the screen onto the secure desktop.
  let screenExpectedUntil = Date.now() + screenGraceMs
  const hostFor = (options = {}) => options.screen ? hosts.screen ?? (Date.now() < screenExpectedUntil ? null : hosts.person) : hosts.person
  const children = new Map(), calls = new Map()
  const events = new EventEmitter()
  const server = createServer(socket => {
    socket.setNoDelay(true)
    let hello = null
    const send = bytes => { if (!socket.destroyed) socket.write(bytes) }
    const timer = setTimeout(() => { if (!hello) socket.destroy() }, 10_000)
    readFrames(socket, {
      onMessage: async value => {
        if (!hello) {
          const given = Buffer.from(String(value?.token ?? ''), 'utf8'), expected = Buffer.from(token, 'utf8')
          if (value?.type !== 'hello' || given.length !== expected.length || !timingSafeEqual(given, expected)) { socket.destroy(); return }
          clearTimeout(timer)
          const text = field => typeof field === 'string' && field.length < 1024 ? field : null
          const folders = Object.fromEntries(['profile', 'desktop', 'localAppData', 'temp'].map(name => [name, text(value.folders?.[name])]))
          hello = { role: value.role === 'screen' ? 'screen' : 'person', session: value.session ?? null, user: text(value.user), pid: value.pid ?? null, folders, socket, send }
          const previous = hosts[hello.role]
          hosts[hello.role] = hello
          if (previous && previous.socket !== socket) previous.socket.destroy()
          log(`${hello.role === 'screen' ? 'screen' : 'session'} host connected (session ${hello.session}, ${hello.user ?? 'unknown user'})`)
          events.emit('change', hello)
          return
        }
        if (value?.type === 'spawned') { const child = children.get(value.id); if (child?.host === hello) { child.pid = value.pid; child.emit('spawn') } }
        else if (value?.type === 'exit') { const child = children.get(value.id); if (child?.host === hello) { children.delete(value.id); child.exited(value.code, value.signal) } }
        else if (value?.type === 'result' || value?.type === 'failure') {
          const call = calls.get(value.id)
          if (call?.host === hello) { calls.delete(value.id); value.type === 'result' ? call.resolve(value.value) : call.reject(Object.assign(new Error(value.message), { code: value.code })) }
        }
        else if (value?.type === 'error') { const child = children.get(value.id); if (child?.host === hello) { children.delete(value.id); child.failed(Object.assign(new Error(value.message), { code: value.code })) } }
        else if (value?.type === 'plugin-notify') {
          try { Promise.resolve(pluginNotify(value.event)).catch(() => {}) } catch {}
        }
        else if (value?.type === 'company-wechat' && hello === hosts.person && Number.isSafeInteger(value.id)) {
          // A delivery has to be acknowledged by the company. The tray control pipe and screen
          // host cannot call this handler. Never carry an acknowledgement across a session switch.
          const current = () => hosts.person === hello && !socket.destroyed
          let state = 'unavailable'
          try {
            const answer = await companyWechat?.(value.envelope, current)
            if (['accepted', 'ignored', 'allowed'].includes(answer?.state)) state = answer.state
          } catch { /* no acknowledgement */ }
          if (current()) send(message({ type: 'company-wechat-result', id: value.id, state }))
        }
        else if (value?.type === 'control') {
          let reply
          try {
            const request = JSON.parse(value.line)
            try { reply = { id: request.id, result: await control(request.method, request.params) } } catch (error) { reply = { id: request.id, error: String(error?.message ?? error) } }
          } catch { return }
          send(message({ type: 'control-reply', cid: value.cid, line: JSON.stringify(reply) }))
        }
      },
      onData: (id, stream, bytes) => { const child = children.get(id); if (child?.host !== hello) return; (stream === 2 ? child.stderr : child.stdout).write(bytes) },
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      clearTimeout(timer)
      if (!hello) return
      // Its calls went with it, also when a newer host (the person signed in again) took its place already.
      for (const [id, call] of calls) if (call.host === hello) { calls.delete(id); call.reject(Object.assign(new Error('The session host went away'), { code: 'NO_SESSION', sent: true })) }
      if (hosts[hello.role]?.socket !== socket) return
      hosts[hello.role] = null
      if (hello.role === 'screen') screenExpectedUntil = Date.now() + screenGraceMs
      log(`${hello.role === 'screen' ? 'screen' : 'session'} host disconnected`)
      // So did its children.
      for (const [id, child] of children) if (child.host === hello) { children.delete(id); child.exited(null, 'SIGKILL') }
      events.emit('change', null)
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  mkdirSync(dirname(linkFile), { recursive: true })
  writeFileSync(linkFile, JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 })
  return {
    port,
    available: () => hosts.person !== null,
    /**
     * The person and folders of the host a program spawned with [options] runs on, for files it keeps (a window's data,
     * a recording, GStreamer's registry).
     */
    host: options => { const host = hostFor(options); return host && { role: host.role, session: host.session, user: host.user, pid: host.pid, ...host.folders } },
    onChange: fn => { events.on('change', fn); return () => events.off('change', fn) },
    onControl: fn => { control = fn },
    onPluginNotify: fn => { pluginNotify = fn },
    onCompanyWechat: fn => { companyWechat = fn },
    spawn(file, args = [], options = {}) {
      const id = nextId++
      const host = hostFor(options)
      const child = new RemoteChild(id, bytes => host?.send(bytes))
      child.host = host
      if (!host) {
        const message = options.screen && Date.now() < screenExpectedUntil ? '这台电脑的屏幕正在切换会话，稍后再试' : '这台电脑现在没有人登录，或登录的桌面不在屏幕上'
        setImmediate(() => child.failed(Object.assign(new Error(message), { code: 'NO_SESSION' })))
        return child
      }
      children.set(id, child)
      host.send(message({ type: 'spawn', id, file: String(file), args: args.map(String), cwd: options.cwd, env: environmentChanges(options.env), detached: options.detached === true, person: options.person === true,
        ...(options.windowsVerbatimArguments === true ? { verbatim: true } : {}) }))
      return child
    },
    /** Run the host's [name] handler with [args] as the person; rejects with NO_SESSION when nobody is signed in. */
    call(name, args) {
      const host = hosts.person
      if (!host) return Promise.reject(Object.assign(new Error('这台电脑现在没有人登录，或登录的桌面不在屏幕上'), { code: 'NO_SESSION' }))
      const id = nextId++
      return new Promise((resolve, reject) => { calls.set(id, { resolve, reject, host }); host.send(message({ type: 'call', id, name, args })) })
    },
    close() { server.close(); for (const host of Object.values(hosts)) host?.socket.destroy(); rmSync(linkFile, { force: true }) },
  }
}

/**
 * The session host (`linxiq session-host`, started by the service in the person's session as that person): runs the
 * runtime's programs here and serves the tray's control pipe. Ends when the runtime goes away; the service starts it
 * again.
 */
export async function runSessionHost({ port, token, role = 'person', session = null, user = null, folders = {}, handlers = {}, setupHandlers, controlPipe = SESSION_CONTROL_PIPE, onReady = () => {}, log = () => {} }) {
  const socket = connect({ host: '127.0.0.1', port })
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setNoDelay(true)
  const send = bytes => { if (!socket.destroyed) socket.write(bytes) }
  const notifyPlugin = event => send(message({ type: 'plugin-notify', event }))
  const wechatReplies = new Map()
  let wechatId = 0
  const forwardCompanyWechat = envelope => new Promise(resolve => {
    if (role !== 'person' || socket.destroyed || wechatReplies.size >= 32) return resolve({ state: 'unavailable' })
    const id = ++wechatId
    const timer = setTimeout(() => finish('unavailable'), 14_000).unref()
    function finish(state) { clearTimeout(timer); wechatReplies.delete(id); resolve({ state }) }
    wechatReplies.set(id, finish)
    send(message({ type: 'company-wechat', id, envelope }))
  })
  socket.once('close', () => { for (const finish of wechatReplies.values()) finish('unavailable') })
  const resolvedHandlers = setupHandlers ? { ...handlers, ...setupHandlers({ notifyPlugin, forwardCompanyWechat }) } : handlers
  send(message({ type: 'hello', token, role, session, user, pid: process.pid, folders: { localAppData: process.env.LOCALAPPDATA ?? null, temp: tmpdir(), ...folders } }))
  const children = new Map()
  const replies = new Map()
  let nextControl = 1
  readFrames(socket, {
    onMessage: value => {
      if (value?.type === 'spawn') {
        let child
        try {
          const env = value.env ? { ...process.env, ...value.env } : process.env
          child = spawnLocal(value.file, value.args ?? [], { cwd: value.cwd, env: value.person === true ? personEnvironment(env) : env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: value.detached === true,
            // A command line cmd.exe reads as it is (a stdio MCP service: service-stdio.js).
            windowsVerbatimArguments: value.verbatim === true })
        } catch (error) { send(message({ type: 'error', id: value.id, message: String(error?.message ?? error), code: error?.code })); return }
        children.set(value.id, child)
        child.once('spawn', () => send(message({ type: 'spawned', id: value.id, pid: child.pid })))
        child.stdout.on('data', bytes => send(data(value.id, 1, bytes)))
        child.stderr.on('data', bytes => send(data(value.id, 2, bytes)))
        child.stdin.on('error', () => {})
        child.once('error', error => { children.delete(value.id); send(message({ type: 'error', id: value.id, message: String(error?.message ?? error), code: error?.code })) })
        child.once('close', (code, signal) => { if (children.delete(value.id)) send(message({ type: 'exit', id: value.id, code, signal })) })
      } else if (value?.type === 'company-wechat-result') {
        wechatReplies.get(value.id)?.(value.state)
      } else if (value?.type === 'call') {
        const handler = Object.hasOwn(resolvedHandlers, value.name) ? resolvedHandlers[value.name] : null
        Promise.resolve().then(() => { if (!handler) throw Object.assign(new Error(`No ${value.name} here`), { code: 'UNKNOWN_CALL' }); return handler(value.args) })
          .then(result => send(message({ type: 'result', id: value.id, value: result ?? null })), error => send(message({ type: 'failure', id: value.id, message: String(error?.message ?? error), code: error?.code })))
      } else if (value?.type === 'end') children.get(value.id)?.stdin.end()
      else if (value?.type === 'kill') { try { children.get(value.id)?.kill(value.signal || 'SIGTERM') } catch {} }
      else if (value?.type === 'control-reply') { const reply = replies.get(value.cid); if (reply) { replies.delete(value.cid); reply(value.line) } }
    },
    onData: (id, stream, bytes) => { if (stream === 0) children.get(id)?.stdin.write(bytes) },
  })
  // The screen host runs programs only; the person's host serves the tray.
  if (role === 'screen') { await new Promise(resolve => socket.once('close', resolve)); for (const child of children.values()) { try { child.kill() } catch {} } return }
  // The tray's requests (one JSON line each) go to the runtime's owner control.
  if (process.platform !== 'win32') rmSync(controlPipe, { force: true })
  const pipe = createServer(client => {
    client.on('error', () => {})
    let buffer = ''
    client.on('data', chunk => {
      buffer += chunk.toString('utf8')
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        const cid = nextControl++
        replies.set(cid, reply => { if (!client.destroyed) client.write(reply + '\n') })
        send(message({ type: 'control', cid, line }))
      }
    })
  })
  await new Promise(resolve => { pipe.once('error', error => { log(`control pipe: ${error.message}`); resolve() }); pipe.listen(controlPipe, resolve) })
  onReady()
  await new Promise(resolve => socket.once('close', resolve))
  pipe.close()
  for (const child of children.values()) { try { child.kill() } catch {} }
}
