/**
 * The program of one company on this computer: the company core (core/sdk/company) in a process of its own, so that its
 * memory has a limit and an error in it takes nothing else down. service.js starts it and speaks with it over standard
 * input and output, one JSON a line; its key comes in the first line, never as an argument or in the environment.
 *
 *   in    { id, call: open (host: what its host can do) | handle | tick | changes | snapshot | restore | rekey, params }, { answer: n, result | error }
 *   out   { id, result | error }, { ask: n, name, params } (what the company asks of its host), { change: { seq, kinds } },
 *         { log }, { alive: bytes of memory } with every round of checks
 *
 * Every 20 seconds it looks after the company by itself (tick), from the first tick it is told on. It ends when its input
 * does: without linxiq there is nobody to do things through.
 */
import { createInterface } from 'node:readline'
import { createCompany } from '../../../core/sdk/company/company.js'

const TICK_MS = 20_000
const write = line => process.stdout.write(`${JSON.stringify(line)}\n`)
const said = error => ({ code: typeof error?.code === 'string' ? error.code : 'BROKEN', message: String(error?.message ?? error), ...(error?.details ? { details: error.details } : {}) })

const asked = new Map()
let count = 0, company, timer
const ask = (name, params) => new Promise((resolve, reject) => { asked.set(++count, { resolve, reject }); write({ ask: count, name, params }) })

async function round() {
  clearTimeout(timer)
  try { await company.tick() } finally {
    write({ alive: process.memoryUsage.rss() })
    if (!process.stdin.destroyed) timer = setTimeout(() => round().catch(error => write({ log: `检查时出错：${error.message}` })), TICK_MS)
  }
}
const calls = {
  async open({ file, key, create, host = [] }) {
    company = await createCompany({ file, key: Buffer.from(key, 'base64url'), ...(create ? { create } : {}), log: line => write({ log: line }),
      host: Object.fromEntries(host.map(name => [name, params => ask(name, params)])) })
    company.on('change', change => write({ change }))
    return { id: company.id, empty: company.empty, seq: (await company.changes({ limit: 1 })).seq }
  },
  handle: request => company.handle(request),
  tick: round,
  changes: request => company.changes(request),
  snapshot: ({ path }) => company.snapshot(path),
  restore: ({ path, changes, signer }) => company.restore(path, changes, { signer }),
  rekey: ({ key }) => company.rekey(Buffer.from(key, 'base64url')),
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async text => {
  const line = JSON.parse(text)
  if (line.answer !== undefined) {
    const one = asked.get(line.answer)
    asked.delete(line.answer)
    if (line.error) one?.reject(Object.assign(new Error(line.error.message), { code: line.error.code })); else one?.resolve(line.result)
    return
  }
  try { write({ id: line.id, result: await calls[line.call](line.params) ?? null }) } catch (error) { write({ id: line.id, error: said(error) }) }
}).on('close', async () => { clearTimeout(timer); try { await company?.close() } finally { process.exit(0) } })
