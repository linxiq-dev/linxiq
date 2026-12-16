/**
 * A small program of linxiq's own for this user only, reached over a pipe in its home: the Agents' keeper (keeper-main.mjs),
 * and what waits for work beside an Agent (../online.js). A request is a JSON line; it ends with its connection.
 */
import { createHash } from 'node:crypto'
import { chmodSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 16)
/** Where it is: a named pipe on Windows, else a socket in its folder (in the temporary one where that name would be too long). */
export function pipePath(folder, name) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\linxiq-${name}-${digest(folder.toLowerCase())}`
  const path = join(folder, `${name}.sock`)
  return Buffer.byteLength(path) < 100 ? path : join(tmpdir(), `linxiq-${name}-${digest(folder)}.sock`)
}
export const keeperPath = home => process.platform === 'win32' ? pipePath(home, 'agents') : join(home, 'agents.sock')

/** Resolves its result; errors keep their code; KEEPER_GONE when nobody is there (or it went away before answering). */
export const askKeeper = (home, method, params, signal) => askPipe(keeperPath(home), method, params, signal)
export function askPipe(path, method, params = {}, signal) {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    const finish = (settle, value) => { signal?.removeEventListener('abort', abort); socket.destroy(); settle(value) }
    const gone = () => finish(reject, Object.assign(new Error('linxiq is not keeping Agents here'), { code: 'KEEPER_GONE' }))
    const abort = () => finish(reject, Object.assign(new Error('The request was cancelled'), { code: 'CANCELLED' }))
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('error', gone)
    socket.once('close', gone)
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    createInterface({ input: socket }).on('error', () => {}).once('line', line => {
      let reply
      try { reply = JSON.parse(line) } catch { return gone() }
      if (reply.error) finish(reject, Object.assign(new Error(reply.error), { code: reply.code }))
      else finish(resolve, reply.result)
    })
  })
}

/** Whether somebody answers there. */
export const isServed = path => new Promise(resolve => {
  const socket = connect(path)
  socket.once('connect', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})

/** Answers requests there: handle(method, params, signal) → its result. Resolves the server; rejects when another is there already. */
export async function servePipe(path, handle) {
  if (await isServed(path)) throw Object.assign(new Error('Already running'), { code: 'EADDRINUSE' })
  if (process.platform !== 'win32') rmSync(path, { force: true })
  const server = createServer(socket => {
    const closed = new AbortController()
    socket.on('error', () => {})
    socket.once('close', () => closed.abort())
    createInterface({ input: socket, crlfDelay: Infinity }).on('error', () => {}).on('line', async line => {
      let request
      try { request = JSON.parse(line) } catch { return }
      const answer = value => { if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, ...value }) + '\n') }
      try { answer({ result: await handle(request.method, request.params ?? {}, closed.signal) ?? null }) }
      catch (error) { answer({ error: String(error?.message ?? error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }) }
    })
  })
  const mask = process.umask(0o077)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) }).finally(() => process.umask(mask))
  if (process.platform !== 'win32') chmodSync(path, 0o600)
  return server
}
