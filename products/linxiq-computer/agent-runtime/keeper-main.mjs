/**
 * The keeper's process (keeper.js): one per linxiq home, started by linxiq when an Agent is first wanted, and on its own
 * from then on. It ends when nobody has asked anything for a while and no Agent is running.
 *
 *   node linxiq-agent-keeper.mjs <home>
 *
 * Requests come over <home>/agents.sock (a named pipe on Windows), a JSON line each as on linxiq's control pipe; a request
 * ends with its connection. Only this user's programs can open it.
 */
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createAdapters } from './adapters.js'
import { createDistribution } from '../plugins/catalog.js'
import { createEnvironment } from './environment.js'
import { createKeeper } from './keeper.js'
import { isServed, keeperPath, servePipe } from './pipe.js'

const VERSION = typeof __LINXIQ_VERSION__ === 'string' ? __LINXIQ_VERSION__ : 'dev'
const IDLE_MS = 10 * 60_000

const home = process.argv[2]
if (!home) { console.error('Usage: linxiq-agent-keeper <home>'); process.exit(64) }
mkdirSync(home, { recursive: true, mode: 0o700 })
const path = keeperPath(home)

if (await isServed(path)) process.exit(0)

const adapters = createAdapters({ bundled: join(dirname(process.argv[1]), 'adapters'), home })
const builtinKeys = createDistribution().builtinKeys
const keeper = createKeeper({ home, version: VERSION, builtinKeys, environment: createEnvironment(), adapter: adapters.path, log: line => console.error(line) })
let last = Date.now(), open = 0

const server = await servePipe(path, async (method, params, signal) => {
  open++
  try {
    if (method === 'quit') { setImmediate(() => void quit()); return { quitting: true } }
    return await keeper.handle(method, params, signal)
  } finally { open--; last = Date.now() }
}).catch(error => { console.error(error.message); process.exit(error.code === 'EADDRINUSE' ? 0 : 1) })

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
