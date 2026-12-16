/**
 * A small program of linxiq's own for this user only, reached over a pipe in its home: the Agents' keeper (keeper-main.mjs),
 * and what waits for work beside an Agent (../online.js). A request is a JSON line; it ends with its connection.
 */
import { createHash } from 'node:crypto'
import { chmodSync, linkSync, renameSync, rmSync, statSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

const taken = () => Object.assign(new Error('Already running'), { code: 'EADDRINUSE' })
let made = 0
/**
 * Gives the socket `own` the name everybody knows, to one of several that start at once: a link is made only where nothing
 * stands. (Removing what a killed one left and listening there oneself let two of them run, the second unknown to all.)
 */
async function claim(own, path) {
  const aside = `${own}o`, { ino } = statSync(own), mine = () => statSync(path, { throwIfNoEntry: false })?.ino === ino
  for (;;) {
    try { linkSync(own, path) } catch (error) {
      // A file system without links: the one that starts last has the name.
      if (error.code !== 'EEXIST') { if (await isServed(path)) throw taken(); return renameSync(own, path) }
    }
    if (mine()) {
      // Another may just have taken it for the one left behind (below), and a third be faster than its giving back.
      await new Promise(resolve => setTimeout(resolve, 50))
      if (mine()) return
      continue
    }
    if (await isServed(path)) throw taken()
    try { renameSync(path, aside) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    // Left by one that was killed; or by now that of another who was faster, and it gets it back.
    const served = await isServed(aside)
    if (served) try { linkSync(aside, path) } catch { /* yet another one has the name */ }
    rmSync(aside, { force: true })
    if (served) throw taken()
  }
}

/** Answers requests there: handle(method, params, signal) → its result. Resolves the server; rejects when another is there already. */
export async function servePipe(path, handle) {
  if (await isServed(path)) throw taken()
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
  const windows = process.platform === 'win32', own = windows ? path : join(dirname(path), `.${process.pid.toString(36)}${(made++ % 36).toString(36)}`)
  const mask = process.umask(0o077)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(own, resolve) }).finally(() => process.umask(mask))
  if (windows) return server
  chmodSync(own, 0o600)
  const { ino } = statSync(own), close = server.close.bind(server)
  try { await claim(own, path) } catch (error) { close(); throw error } finally { rmSync(own, { force: true }) }
  // Node takes away the name it listened on; this one is taken away here, unless it is another's by now.
  server.close = done => { try { if (statSync(path).ino === ino) rmSync(path) } catch { /* gone already */ } return close(done) }
  return server
}
