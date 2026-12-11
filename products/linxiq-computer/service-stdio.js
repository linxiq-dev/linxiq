/**
 * A stdio MCP server published as a service (`linxiq service publish <名称> --command "<命令>"`): visitors reach it
 * over MCP's Streamable HTTP, and each MCP session runs its own copy of the command on this computer, as the person
 * (the environment of link_command: person-env.js; in a Windows service install, in their session), JSON-RPC one
 * message per line on its stdin and stdout. The gateway (service-gateway.js) hands the service's requests here.
 *
 *   POST    initialize, no Mcp-Session-Id    starts the command; the answer carries the session's Mcp-Session-Id
 *   POST    other messages                     to the command; requests answered as server-sent events (or JSON,
 *                                              when the client accepts only that); responses and notifications: 202
 *   GET     Accept: text/event-stream          the command's own requests and notifications that answer no request
 *   DELETE  the session ends, and its command
 *
 * Any path is the endpoint (/, /mcp). A session idle for 30 minutes ends; at most 8 run at once (the longest idle
 * one makes room). The last lines the command wrote on stderr say why it stopped.
 */
import { randomUUID } from 'node:crypto'
import { spawn as spawnHere } from 'node:child_process'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { desktopSession, desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { personEnvironment } from './person-env.js'

const IDLE_MS = 30 * 60_000
const MAX_SESSIONS = 8
const MAX_BODY = 4 * 1024 * 1024
/** Comments on a waiting event stream, so that no proxy on the way (Cloudflare: 100 s) takes it for dead. */
const KEEPALIVE_MS = 20_000
/** The command's own messages kept for a GET stream that is not open yet. */
const KEPT = 200
const STOP_MS = 2_000
const STDERR_KEPT = 4096
const PROTOCOL = '2025-06-18'

const fail = (message, code) => Object.assign(new Error(message), { code })

/** What a person or an Agent gives: one line, the command as they would type it in a terminal here. */
export function stdioCommand(command, cwd) {
  const text = typeof command === 'string' ? command.trim() : ''
  if (!text || text.length > 4096 || /[\0\r\n]/.test(text)) throw fail('命令要写在一行里（不超过 4096 个字），例如 npx -y @modelcontextprotocol/server-filesystem ~/Documents', 'INVALID_ARGUMENT')
  if (cwd === undefined || cwd === null || cwd === '') return { command: text }
  if (typeof cwd !== 'string' || cwd.length > 1024 || cwd.includes('\0')) throw fail('工作目录不对', 'INVALID_ARGUMENT')
  return { command: text, cwd }
}

/** The command in a shell, as link_command runs one (computer/operations.js), but with its stdin and stdout kept open. */
export function startCommand({ command, cwd }) {
  const win = process.platform === 'win32'
  return desktopSpawn(win ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh', win ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command], {
    cwd: cwd ?? desktopSession({})?.profile ?? homedir(), env: personEnvironment(), stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true, windowsVerbatimArguments: true, detached: !win, person: true,
  })
}

/** Ends a command and what it started: its stdin closed first (MCP's own way to stop a stdio server), then signals. */
function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try { child.stdin.end() } catch {}
  const signal = name => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      if (process.platform === 'win32' && child.pid) spawnHere('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
      else if (child.pid && !child.host) process.kill(-child.pid, name)
      else child.kill(name)
    } catch { try { child.kill(name) } catch {} }
  }
  const term = setTimeout(() => signal('SIGTERM'), STOP_MS), kill = setTimeout(() => signal('SIGKILL'), STOP_MS * 3)
  term.unref?.(); kill.unref?.()
  child.once('exit', () => { clearTimeout(term); clearTimeout(kill) })
}

/**
 * What the command wrote on stderr, as text: UTF-8, except cmd.exe's own messages on Windows, which come in the
 * system's code page (GBK on a Chinese Windows).
 */
export function stderrText(bytes) {
  const text = new TextDecoder('utf-8').decode(bytes)
  if (process.platform !== 'win32' || (text.match(/\uFFFD/g) ?? []).length < 2) return text
  try { return new TextDecoder('gb18030').decode(bytes) } catch { return text }
}

const idKey = id => JSON.stringify(id)
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
const accepts = (req, type) => String(req.headers.accept ?? '').toLowerCase().includes(type)

function reply(res, status, body, headers = {}) {
  if (res.headersSent) { res.end(); return }
  const text = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, { ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }), 'cache-control': 'no-store', ...headers })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) { reject(fail('too large', 'TOO_LARGE')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** A request's answers going back: as server-sent events (the command's own messages may come along) or one JSON body. */
function eventStream(res, headers) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', ...headers })
  res.flushHeaders?.()
  const keep = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
  keep.unref?.()
  return {
    live: true,
    send: message => res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`),
    end: () => { clearInterval(keep); res.end() },
    drop: () => clearInterval(keep),
  }
}
function jsonAnswer(res, headers) {
  const answers = []
  return { live: false, send: message => answers.push(message), end: () => reply(res, 200, answers.length === 1 ? answers[0] : answers, headers), drop() {} }
}

const PAGE = '<!doctype html><meta charset="utf-8"><title>MCP 服务</title><body style="font:15px/1.6 system-ui;margin:3em auto;max-width:36em;padding:0 1em">'
  + '<h2>这是一个 MCP 服务</h2><p>它由灵栖从这台电脑上的命令（stdio）发布，用 MCP 客户端连接：把这个地址填进客户端的远程 MCP 服务里；'
  + '账号里的电脑也可以用 <code>linxiq service mcp &lt;服务名&gt;</code>。</p></body>'

/**
 * @param {{ command: string, cwd?: string, spawn?: (run: { command: string, cwd?: string }) => import('node:child_process').ChildProcess,
 *   log?: (line: string) => void, idleMs?: number, maxSessions?: number }} options
 */
export function createStdioService({ command, cwd, spawn = startCommand, log = () => {}, idleMs = IDLE_MS, maxSessions = MAX_SESSIONS }) {
  const sessions = new Map()
  /** Why the command did not come up last time (cleared once it answers initialize). */
  let lastError
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const session of [...sessions.values()]) if (!session.streams.size && !session.listener && now - session.usedAt > idleMs) end(session, '会话空闲太久，已结束')
  }, Math.min(60_000, idleMs))
  sweep.unref?.()

  function open() {
    if (sessions.size >= maxSessions) {
      const idle = [...sessions.values()].filter(session => !session.streams.size && !session.listener).sort((a, b) => a.usedAt - b.usedAt)[0]
      if (!idle) return undefined
      end(idle, '为新的会话腾出位置，这个会话已结束')
    }
    const session = { id: randomUUID(), streams: new Set(), waiting: new Map(), listener: undefined, kept: [], usedAt: Date.now(), stderr: Buffer.alloc(0), ended: false, ready: false }
    sessions.set(session.id, session)
    let child
    try { child = spawn({ command, ...(cwd ? { cwd } : {}) }) } catch (error) { setImmediate(() => finish(session, error)); return session }
    session.child = child
    child.on('error', error => finish(session, error))
    child.on('exit', (code, signal) => finish(session, undefined, code, signal))
    child.stdin.on('error', () => {})
    child.stderr.on('data', bytes => { session.stderr = Buffer.concat([session.stderr, bytes]).subarray(-STDERR_KEPT) })
    let noted = false
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (!line.trim()) return
      let message
      try { message = JSON.parse(line) } catch {
        if (!noted) { noted = true; log(`stdio service: the command wrote something that is not JSON-RPC on stdout: ${line.slice(0, 120)}`) }
        return
      }
      for (const item of Array.isArray(message) ? message : [message]) fromCommand(session, item)
    })
    return session
  }

  /** The command's message: an answer goes to the request waiting for it; its own requests and notifications to a stream. */
  function fromCommand(session, message) {
    if (!message || typeof message !== 'object') return
    if (!('method' in message) && ('result' in message || 'error' in message)) {
      const key = idKey(message.id), stream = session.waiting.get(key)
      if (!stream) return
      if (stream.initialize && message.result) { session.ready = true; lastError = undefined }
      deliver(session, stream, key, message)
      return
    }
    const stream = [...session.streams].reverse().find(item => item.live)
    if (stream) stream.send(message)
    else if (session.listener) session.listener.send(message)
    else { session.kept.push(message); if (session.kept.length > KEPT) session.kept.shift() }
  }

  function deliver(session, stream, key, message) {
    session.waiting.delete(key)
    stream.ids.delete(key)
    stream.send(message)
    if (!stream.ids.size) { session.streams.delete(stream); stream.end() }
  }

  /** The command is gone (it exited, or never started): every request still waiting is answered with why. */
  function finish(session, error, code, signal) {
    if (session.finished) return
    session.finished = true
    sessions.delete(session.id)
    let text = session.endedBecause
    if (!text) {
      const why = error ? (error.code === 'ENOENT' ? '命令没能启动（找不到程序）' : `命令没能启动：${error.message}`)
        : `命令已退出（${signal ? `信号 ${signal}` : `退出码 ${code}`}）`
      const detail = stderrText(session.stderr).trim().split(/\r?\n/).slice(-5).join(' / ')
      text = detail ? `${why}：${detail}` : why
      if (!session.ready) lastError = { at: Date.now(), message: text.slice(0, 400) }
      log(`stdio service: ${text}`)
    }
    for (const stream of [...session.streams]) for (const key of [...stream.ids]) deliver(session, stream, key, rpcError(JSON.parse(key), -32000, text))
    session.listener?.end(); session.listener = undefined
    stop(session.child)
  }

  /** Ends a session on purpose (DELETE, idle, room for another, the service stopped). */
  function end(session, because) {
    if (session.finished) return
    session.endedBecause = because
    finish(session)
  }

  function write(session, message) {
    try { session.child?.stdin.write(JSON.stringify(message) + '\n') } catch {}
  }

  async function post(req, res) {
    let body
    try { body = JSON.parse(await readBody(req)) } catch (error) { reply(res, error.code === 'TOO_LARGE' ? 413 : 400, rpcError(null, -32700, 'Parse error')); return }
    const messages = Array.isArray(body) ? body : [body]
    if (!messages.length || messages.some(item => !item || typeof item !== 'object' || item.jsonrpc !== '2.0')) { reply(res, 400, rpcError(null, -32600, 'Invalid Request')); return }
    const asked = req.headers['mcp-session-id'], initialize = messages.find(item => item.method === 'initialize')
    let session
    if (initialize && !asked) {
      if (messages.length > 1) { reply(res, 400, rpcError(null, -32600, 'initialize must be sent alone')); return }
      session = open()
      if (!session) { reply(res, 503, rpcError(initialize.id ?? null, -32000, `同时打开的会话太多（最多 ${maxSessions} 个），请稍后再试`)); return }
    } else if (!asked) { reply(res, 400, rpcError(null, -32000, 'Bad Request: Mcp-Session-Id header is required')); return }
    else {
      session = sessions.get(String(asked))
      if (!session) { reply(res, 404, rpcError(null, -32001, 'Session not found')); return }
    }
    session.usedAt = Date.now()
    const headers = initialize ? { 'mcp-session-id': session.id } : {}
    const requests = messages.filter(item => typeof item.method === 'string' && item.id !== undefined && item.id !== null)
    if (!requests.length) {
      for (const item of messages) write(session, item)
      reply(res, 202, undefined, headers)
      return
    }
    const stream = accepts(req, 'text/event-stream') ? eventStream(res, headers) : jsonAnswer(res, headers)
    stream.ids = new Set(requests.map(item => idKey(item.id)))
    stream.initialize = !!initialize
    for (const key of stream.ids) session.waiting.set(key, stream)
    session.streams.add(stream)
    res.on('close', () => {
      if (!stream.ids.size) return
      for (const key of stream.ids) if (session.waiting.get(key) === stream) session.waiting.delete(key)
      stream.ids.clear(); session.streams.delete(stream); stream.drop()
      session.usedAt = Date.now()
    })
    for (const item of messages) write(session, item)
  }

  function get(req, res) {
    const asked = req.headers['mcp-session-id']
    if (!asked) {
      if (accepts(req, 'text/html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return }
      reply(res, 405, rpcError(null, -32000, 'Method Not Allowed: open a session with POST initialize'), { allow: 'POST, GET, DELETE' })
      return
    }
    const session = sessions.get(String(asked))
    if (!session) { reply(res, 404, rpcError(null, -32001, 'Session not found')); return }
    if (!accepts(req, 'text/event-stream')) { reply(res, 406, rpcError(null, -32000, 'Not Acceptable: GET needs Accept: text/event-stream')); return }
    session.listener?.end()
    const listener = eventStream(res, {})
    session.listener = listener
    for (const message of session.kept.splice(0)) listener.send(message)
    res.on('close', () => { listener.drop(); if (session.listener === listener) session.listener = undefined; session.usedAt = Date.now() })
  }

  return {
    /** The gateway's request for this service (already let in by linxiq's access check). */
    handle(req, res) {
      const method = req.method ?? 'GET'
      if (method === 'POST') { void post(req, res).catch(error => { log(`stdio service: ${error.message}`); reply(res, 500, rpcError(null, -32603, 'Internal error')) }); return }
      if (method === 'GET') { get(req, res); return }
      if (method === 'DELETE') {
        const session = sessions.get(String(req.headers['mcp-session-id'] ?? ''))
        if (!session) { reply(res, 404, rpcError(null, -32001, 'Session not found')); return }
        end(session, '客户端结束了会话')
        reply(res, 200, undefined)
        return
      }
      reply(res, 405, rpcError(null, -32000, 'Method Not Allowed'), { allow: 'POST, GET, DELETE' })
    },
    /**
     * Before publishing: the command starts and answers MCP's initialize within `timeoutMs`. Resolves with its
     * serverInfo, rejects with why not (code TIMEOUT when it only took too long: a first npx download).
     */
    async probe(timeoutMs = 60_000) {
      const session = open()
      if (!session) throw fail(`同时打开的会话太多（最多 ${maxSessions} 个）`, 'SERVICE_BUSY')
      let timer
      try {
        const answer = await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(fail(`命令 ${Math.round(timeoutMs / 1000)} 秒内没有回答 MCP 的 initialize`, 'TIMEOUT')), timeoutMs)
          const stream = { ids: new Set([idKey('linxiq-probe')]), initialize: true, live: false, send: resolve, end() {}, drop() {} }
          session.waiting.set(idKey('linxiq-probe'), stream); session.streams.add(stream)
          write(session, { jsonrpc: '2.0', id: 'linxiq-probe', method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'linxiq', version: '1' } } })
        })
        if (answer.error) throw fail(answer.error.message || '命令没有按 MCP 回答', 'SERVICE_COMMAND_FAILED')
        return { server: answer.result?.serverInfo ?? null }
      } finally { clearTimeout(timer); end(session, '检查完毕') }
    },
    /** For the heartbeat: fine unless the command failed to come up last time and no session runs now. */
    check() {
      return lastError && ![...sessions.values()].some(session => session.ready) ? { ok: false, error: lastError.message.slice(0, 100) } : { ok: true }
    },
    status: () => ({ sessions: sessions.size, ...(lastError ? { error: lastError.message } : {}) }),
    /** Every session ends, and its command. */
    close() {
      clearInterval(sweep)
      for (const session of [...sessions.values()]) end(session, '服务已停止')
    },
  }
}
