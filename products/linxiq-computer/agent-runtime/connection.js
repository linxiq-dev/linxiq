/**
 * One Agent's process, spoken to in ACP (Agent Client Protocol) over its standard input and output. Every message goes
 * to `onMessage(from, message)` as it came, both ways; what the Agent asks for goes to `onRequest(method, params,
 * signal)`. linxiq adds nothing to the protocol and drops nothing from it.
 */
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

/** How long the Agent may take to start. The first start of the day loads its MCP servers. */
const START_MS = 90_000
/** Its last words on standard error, for a start that fails. */
const ERROR_TEXT = 4000

export const failure = (message, code) => Object.assign(new Error(message), { code })

/** The protocol's own error as one line: its message, and what it says in `data`. */
export function agentError(error) {
  const detail = typeof error?.data === 'string' ? error.data : error?.data?.details ?? error?.data?.message
  return [error?.message, typeof detail === 'string' && detail !== error?.message ? detail : ''].filter(Boolean).join(': ').slice(0, 600) || 'unknown error'
}

function tapped(stream, onMessage) {
  const heard = from => new TransformStream({ transform(message, controller) {
    const { jsonrpc, ...rest } = message
    onMessage(from, rest)
    controller.enqueue(message)
  } })
  const outgoing = heard('client')
  void outgoing.readable.pipeTo(stream.writable).catch(() => {})
  return { readable: stream.readable.pipeThrough(heard('agent')), writable: outgoing.writable }
}

/**
 * Starts it and introduces linxiq. Resolves { initialized, request(method, params), notify(method, params), stop(), closed }.
 * `closed` resolves with what ended it.
 */
export async function connectAgent({ command, args = [], cwd, env, version = 'dev', onMessage = () => {}, onRequest, startMs = START_MS }) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
  let errors = ''
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-ERROR_TEXT) })
  child.stdin.on('error', () => {})
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ error: error.code === 'ENOENT' ? 'not found' : error.message }))
    child.once('exit', (code, signal) => resolve({ code, signal, error: errors.trim().split('\n').slice(-3).join(' ').slice(0, 400) }))
  })
  const kill = signal => { try { process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal) } catch { /* gone */ } }
  // Its own programs (a Codex app-server, shells) are in its process group: they go with it.
  const stop = async () => {
    child.stdin.end()
    const gone = await Promise.race([closed.then(() => true), new Promise(resolve => setTimeout(resolve, 2000, false))])
    kill('SIGTERM')
    if (!gone) { await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))]); kill('SIGKILL') }
  }
  const connection = client({ name: 'linxiq' })
    .onRequest('*', ({ method, params, signal }) => onRequest(method, params, signal))
    .onNotification('*', () => {})
    .connect(tapped(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)), onMessage))
  const agent = connection.agent
  const ended = end => failure(`The Agent's program ended${end.error ? `: ${end.error}` : ''}`, 'AGENT_GONE')
  // A request may fail because the program is ending: that, and its last words, is then what went wrong.
  const request = (method, params) => Promise.race([agent.request(method, params), closed.then(end => { throw ended(end) })]).catch(async error => {
    if (error.code === 'AGENT_GONE') throw error
    const end = await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 300))])
    throw end ? ended(end) : error
  })
  let timer
  try {
    const initialized = await Promise.race([
      request('initialize', { protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'linxiq', title: 'linxiq', version },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } } }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(failure('The Agent did not answer in time', 'AGENT_TIMEOUT')), startMs) }),
    ])
    return { initialized, request, notify: (method, params) => agent.notify(method, params), stop, closed, pid: child.pid }
  } catch (error) {
    await stop()
    throw error
  } finally { clearTimeout(timer) }
}
