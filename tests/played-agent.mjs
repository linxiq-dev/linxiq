/** The test's end of played-acp-agent.mjs, and a keeper (agent-runtime/) that has it as its one Agent, "demo". */
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { connectAgent } from '../products/linxiq-computer/agent-runtime/connection.js'
import { createKeeper } from '../products/linxiq-computer/agent-runtime/keeper.js'

const PROGRAM = fileURLToPath(new URL('./played-acp-agent.mjs', import.meta.url))

/** → { dir, cwd, keeper, agent(play), forget(), again(), close() }; play as in company/tests/host-contract.mjs. */
export async function playedAgent({ agents = agent => [agent], ...options } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lxp-'))), cwd = join(dir, 'work'), socket = join(dir, 'play.sock'), known = new Set()
  mkdirSync(cwd)
  let play = async () => '', held = 0
  const server = createServer(connection => {
    connection.on('error', () => {})
    const control = new AbortController(), asks = [], say = line => connection.writable && connection.write(JSON.stringify(line) + '\n')
    createInterface({ input: connection }).on('error', () => {}).on('line', async text => {
      const line = JSON.parse(text)
      if (line.known) return say({ known: known.has(line.known) })
      if (line.stop) return control.abort()
      if (Object.hasOwn(line, 'heard')) return asks.shift()?.(line.heard)
      const session = known.has(line.session) ? line.session : null
      known.add(line.session)
      try {
        const answer = await play({ prompt: line.prompt, session, signal: control.signal, say: words => say({ say: words }), step: () => say({ step: true }), ask: (question, options) => new Promise(done => { asks.push(done); say({ ask: question, options }) }) })
        if (!control.signal.aborted) say({ answer })
      } catch { say({ crash: true }) }
    })
  })
  await new Promise(done => server.listen(socket, done))
  const start = () => createKeeper({ home: dir, version: 'test', environment: async () => ({ PATH: process.env.PATH, PLAYED_BY: socket }), adapter: async () => { throw new Error('no adapter wanted') },
    agents: () => agents({ id: 'demo', name: 'Demo', command: process.execPath, args: [PROGRAM], modes: { edit: 'accept-edits' } }),
    async connect(how) { const ms = held; held = 0; await new Promise(done => setTimeout(done, ms)); return connectAgent(how) }, ...options })
  const it = { dir, cwd, keeper: start(), agent(given) { play = given }, /** Its records of every conversation are gone. */
    async forget() { known.clear(); await it.again() },
    /** Its next start takes so much longer. */
    hold(ms) { held = ms },
    /** The computer started again: another keeper finds what the first had on disk. */
    async again() { await it.keeper.close(); it.keeper = start() },
    async close() { await it.keeper.close(); server.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } }
  return it
}
