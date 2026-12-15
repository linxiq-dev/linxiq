/**
 * The keeper's process (keeper.js): one per linxiq home, started by linxiq when an Agent is first wanted, and on its own
 * from then on. It ends when nobody has asked anything for a while and no Agent is running.
 *
 *   node linxiq-agent-keeper.mjs <home>
 *
 * Requests come over <home>/agents.sock (a named pipe on Windows), a JSON line each as on linxiq's control pipe; a request
 * ends with its connection. Only this user's programs can open it.
 */
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { createAdapters } from './adapters.js'
import { createEnvironment } from './environment.js'
import { createKeeper } from './keeper.js'
import { keeperPath } from './pipe.js'

const VERSION = typeof __LINXIQ_VERSION__ === 'string' ? __LINXIQ_VERSION__ : 'dev'
const IDLE_MS = 10 * 60_000

const home = process.argv[2]
if (!home) { console.error('Usage: linxiq-agent-keeper <home>'); process.exit(64) }
mkdirSync(home, { recursive: true, mode: 0o700 })
const path = keeperPath(home)

const alreadyThere = await new Promise(resolve => {
  const socket = connect(path)
  socket.once('connect', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})
if (alreadyThere) process.exit(0)
if (process.platform !== 'win32') rmSync(path, { force: true })

const adapters = createAdapters({ bundled: join(dirname(process.argv[1]), 'adapters'), home })
const keeper = createKeeper({ home, version: VERSION, environment: createEnvironment(), adapter: adapters.path, log: line => console.error(line) })
let last = Date.now(), open = 0

const server = createServer(socket => {
  const closed = new AbortController()
  socket.on('error', () => {})
  socket.once('close', () => closed.abort())
  createInterface({ input: socket, crlfDelay: Infinity }).on('error', () => {}).on('line', async line => {
    let request
    try { request = JSON.parse(line) } catch { return }
    open++
    try {
      if (request.method === 'quit') { socket.write(JSON.stringify({ id: request.id, result: { quitting: true } }) + '\n'); return void quit() }
      const result = await keeper.handle(request.method, request.params, closed.signal)
      if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, result }) + '\n')
    } catch (error) {
      if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, error: String(error?.message ?? error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }) + '\n')
    } finally { open--; last = Date.now() }
  })
})
server.once('error', error => { console.error(error.message); process.exit(error.code === 'EADDRINUSE' ? 0 : 1) })
const mask = process.umask(0o077)
server.listen(path, () => { process.umask(mask); if (process.platform !== 'win32') chmodSync(path, 0o600) })

async function quit() {
  // This takes its pipe away at once: the next keeper may have its own there before the Agents here have ended.
  server.close()
  await keeper.close()
  process.exit(0)
}
setInterval(() => { if (!open && !keeper.live && Date.now() - last > IDLE_MS) void quit() }, 30_000).unref()
process.on('SIGTERM', quit)
process.on('SIGINT', quit)
// One Agent's trouble is not the others'.
process.on('unhandledRejection', error => console.error('unhandled:', error?.message ?? error))
