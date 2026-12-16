/**
 * Twenty tasks while everything around them breaks again and again: none is lost, none is done twice. SEED=<n> repeats a run.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployees } from '../products/linxiq-computer/company/employees.js'
import { createOnline } from '../products/linxiq-computer/company/online.js'
import { deskClient, openDesk } from '../products/linxiq-computer/online.js'
import { block, DONE, openCompany, pause, until } from './company-bench.mjs'
import { playedAgent } from './played-agent.mjs'

const TASKS = 20
function dice(t) {
  const seed = Number(process.env.SEED) || Math.floor(Math.random() * 1e9); t.diagnostic(`SEED=${seed}`)
  let state = seed; return most => { state = state * 1103515245 + 12345 & 0x7fffffff; return state % most }
}
const lost = () => Object.assign(new Error('connection lost: that computer gives no answer'), { code: 'CONNECTION_LOST' })
/** Accepted, every one, with one result each. */
async function allDone(c, done) {
  await until('都交了', async () => { await c.core.tick().catch(() => {}); return (await c.ask('task.list', { state: ['accepting'], limit: 100 }).catch(() => ({ tasks: [] }))).tasks.length === TASKS }, 60_000)
    .catch(async error => { const { tasks } = await c.ask('task.list', { limit: 100 }); throw new Error(`${error.message}\n${tasks.filter(one => one.state !== 'accepting').map(one => `${one.id} ${one.state}`).join('\n')}\n${c.logs.slice(-20).join('\n')}`) })
  const records = []; for (let n = 1; n <= TASKS; n++) { const { deliverables, runs } = await c.task(`LX-${n}`); assert.equal(deliverables.length, 1, `LX-${n}`); records.push(runs.length) }
  return { done, records }
}

test('电脑上的员工：链路断、公司那边和公司程序重启，二十件活一件不丢，没有一件做两遍', { skip: process.platform === 'win32' && 'the Agent is reached over a socket file', timeout: 120_000 }, async t => {
  const roll = dice(t), played = await playedAgent(), times = new Map()
  let there = true, wild = false, breaking = new AbortController(), employees, n = 0
  const ask = async (device, params, signal) => {
    if (!there) throw lost()
    const cut = breaking.signal, answer = await Promise.race([played.keeper.handle(params.action, params, signal), new Promise((_, reject) => cut.addEventListener('abort', () => reject(lost()), { once: true }))])
    // Done there, and the answer does not arrive.
    if (wild && roll(12) === 0) throw lost()
    return answer
  }
  const c = await openCompany(t, Object.fromEntries(['runStart', 'runStop', 'runAnswer', 'memberTry'].map(name => [name, given => employees[name](given)])), { times: { pick: 5000 } })
  const open = () => { employees = createEmployees({ file: join(played.dir, 'm.json'), ask, company: () => c.name, computers: async () => [{ id: 'demo-pc', name: 'LAB-PC', online: there }], times: { wait: 100, retry: 20, retryMost: 100, look: 100, lookWaiting: 50, adopt: 30, starting: 2000 }, log: line => c.logs.push(line),
    report: ({ run, update }) => c.tell('run.update', { run, ...update }), presence: given => void c.tell('presence', given).catch(() => {}) }); employees.start() }
  open(); t.after(async () => { await employees.close(); await played.close() })
  played.agent(async ({ prompt }) => { const id = /LX-\d+/.exec(prompt)[0]; times.set(id, (times.get(id) ?? 0) + 1); await pause(20 + roll(120)); return block(DONE) })
  const names = []; for (let at = 1; at <= 4; at++) { await c.hire(`小${at}`, { by: 'computer', device: 'demo-pc', agent: 'demo', cwd: played.cwd, access: 'edit' }); names.push(`小${at}`) }
  wild = true
  for (let at = 0; at < TASKS; at++) await c.give(names[at % 4], `第 ${at + 1} 件`)
  let stop = false
  const chaos = (async () => { while (!stop) { await pause(60 + roll(150)); n++
    switch (roll(4)) { case 0: there = false; breaking.abort(); await pause(roll(200)); breaking = new AbortController(); there = true; break
      case 1: await employees.close(); open(); break
      case 2: c.deaf = true; await pause(roll(150)); c.deaf = false; break
      case 3: await c.restart(); await c.core.tick(); break } } })()
  try { await allDone(c) } finally { stop = true; await chaos }
  t.diagnostic(`${n} breaks`); assert.deepEqual([...times].filter(([, count]) => count !== 1), [], 'each done once')
})

test('自己上线的员工：等活的程序、公司那边、公司程序随便停，二十件活一件不丢，交过的不再给', { timeout: 120_000 }, async t => {
  const roll = dice(t), home = mkdtempSync(join(tmpdir(), 'lxh-')), handed = new Map(), CALLER = { identity: 'cloud-1', agent: true }
  let online, there = true, desk, n = 0
  const c = await openCompany(t, Object.fromEntries(['runStart', 'runStop', 'runAnswer', 'memberTry'].map(name => [name, given => online[name](given)])), { times: { pick: 5000 } })
  const side = () => { online = createOnline({ file: join(home, 'side.json'), company: () => c.name, times: { wait: 200, again: 80, give: 400, away: 2000, silent: 100, back: 200, look: 40 }, log: line => c.logs.push(line), report: ({ run, update }) => c.tell('run.update', { run, ...update }),
    presence: given => void c.tell('presence', given).catch(() => {}), look: (action, params) => c.ask(action, params), knows: (run, key) => c.handle({ actor: { kind: 'run', run, key }, action: 'company.get' }) }); online.start() }
  side()
  const off = () => { if (!there) throw Object.assign(new Error('不在线'), { code: 'OFFLINE' }) }
  const places = async () => [{ id: c.id, company: c.id, name: c.name, async ask({ op, ...body }, signal) {
    off(); const answer = await (op === 'wait' ? online.online(CALLER, { ...body, waitMs: Math.min(body.waitMs, 200) }, signal) : online.run(CALLER, body)); off()
    if (roll(15) === 0) throw Object.assign(new Error('答复丢了'), { code: 'OFFLINE' }); return answer } }]
  const request = (run, action, params) => { off(); return c.handle({ actor: { kind: 'run', run: run.run, key: run.key }, action, params }) }
  const open = async () => { desk = await openDesk({ home, places, look: run => request(run, 'task.get', { task: run.task.id }), times: { retry: 20, heard: 200, beat: 50, idle: 60_000, places: 60_000 }, log: line => c.logs.push(line) }) }
  await open(); const client = deskClient({ home, here: async () => { throw Object.assign(new Error('not yet'), { code: 'EADDRINUSE' }) } })
  t.after(async () => { await desk.close(); await online.close(); rmSync(home, { recursive: true, force: true }) })
  await c.hire('云上', { by: 'online', identity: 'cloud-1' })
  for (let at = 0; at < TASKS; at++) await c.give('云上', `第 ${at + 1} 件`)
  let stop = false
  const agent = (async () => { for (let after; !stop;) {
    const { work } = await client.wait({ ...(after ? { after } : {}), waitMs: 2000 }).catch(() => ({}))
    if (!work) continue
    await pause(roll(60))
    for (;;) try { await request(work, 'task.result', { result: DONE }); handed.set(work.task.id, (handed.get(work.task.id) ?? 0) + 1); break } catch (error) { if (stop || ['STALE', 'INVALID', 'NOT_ALLOWED'].includes(error.code)) break; await pause(30) }
    after = work.run } })()
  const chaos = (async () => { while (!stop) { await pause(80 + roll(200)); n++
    switch (roll(4)) { case 0: there = false; await pause(roll(200)); there = true; break
      case 1: await desk.close(); await open(); break
      case 2: await online.close(); side(); break
      case 3: await c.restart(); await c.core.tick(); break } } })()
  try { await allDone(c) } finally { stop = true; await Promise.all([chaos, agent]) }
  t.diagnostic(`${n} breaks`); assert.deepEqual([...handed].filter(([, count]) => count !== 1), [], 'each handed in once')
})
