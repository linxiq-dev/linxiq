/** Members that wait for work by themselves, at the company's computer (company/online.js): with a real company core. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createAgentCompanies } from '../products/linxiq-computer/company/agent.js'
import { createOnline } from '../products/linxiq-computer/company/online.js'
import { DONE, openCompany, pause, until } from './company-bench.mjs'

const TIMES = { wait: 400, again: 150, give: 600, away: 500, silent: 200, back: 400, look: 40 }
const CALLER = { identity: 'cloud-1', agent: true, name: 'cloud' }

async function bench(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lxo-')), asked = []
  let online
  const c = await openCompany(t, Object.fromEntries(['runStart', 'runStop', 'runAnswer', 'memberTry'].map(name => [name, given => online[name](given)])))
  const make = () => {
    online = createOnline({ ...(options.now ? { now: options.now } : {}), file: join(dir, 'online.json'), company: () => c.name, times: { ...TIMES, ...options.times }, log: line => c.logs.push(line),
      report: ({ run, update }) => c.tell('run.update', { run, ...update }), presence: given => void c.tell('presence', given).catch(() => {}),
      look: (action, params) => c.ask(action, params), knows: (run, key) => c.handle({ actor: { kind: 'run', run, key }, action: 'company.get' }),
      confirm: step => { asked.push(step); return options.confirm?.(step) ?? new Promise(() => {}) } })
    online.start()
  }
  make()
  t.after(async () => { await online.close(); rmSync(dir, { recursive: true, force: true }) })
  /** The program beside an Agent: waits, says what it has, and keeps it. */
  function agent(session, { caller = CALLER, holds = () => [], takeOver, take = () => ({}), listening = true } = {}) {
    const got = [], stop = new AbortController(); let done = [], gone, refused
    const loop = (async () => {
      while (!stop.signal.aborted) {
        const sent = done; done = []
        try {
          const { items, replaced } = await online.online(caller, { session, done: sent, waitMs: 400, holds: holds(), listening, ...(takeOver?.() ? { takeOver: true } : {}) }, stop.signal)
          if (replaced) { gone = true; return }
          for (const item of items) { got.push(item); done.push({ id: item.id, ok: true, ...take(item) }) }
        } catch (error) { refused = error; await pause(50) }
      }
    })()
    const it = { got, get replaced() { return gone }, get refused() { return refused }, runs: () => got.filter(item => item.type === 'run'), async stop() { stop.abort(); await loop }, say: (item, update) => online.run(caller, { run: item.run, key: item.key, update }),
      result: (item, result = DONE) => c.handle({ actor: { kind: 'run', run: item.run, key: item.key }, action: 'task.result', params: { result } }) }
    t.after(it.stop)
    return it
  }
  return { c, agent, asked, get online() { return online }, async again() { await online.close(); make() }, hire: () => c.hire('云上', { by: 'online', identity: 'cloud-1' }) }
}

test('上线就算到岗；来活立刻送到；接了才算在做；交了就完', async t => {
  const { c, agent, hire } = await bench(t), one = agent('session-a'); await hire()
  const from = Date.now(); await c.give('云上'); await until('送到', () => one.runs().length); assert.ok(Date.now() - from < 1000)
  const [item] = one.runs(); assert.equal(item.name, '示例公司'); assert.match(item.prompt, /link_company/)
  assert.equal(await c.state('LX-1'), 'sent'); await one.say(item, { state: 'accepted' }); assert.equal(await c.state('LX-1'), 'working')
  await one.result(item); assert.equal(await c.state('LX-1'), 'accepting'); await pause(300); assert.equal(one.runs().length, 1, 'given once')
})

test('断了一分钟算离线，活替它存着；回来马上补送', async t => {
  const { c, agent, hire } = await bench(t), one = agent('session-a'); await hire(); await one.stop()
  await until('离线', async () => (await c.member('云上')).presence === 'offline')
  await c.give('云上'); await pause(200); assert.equal((await c.task('LX-1')).runs.length, 0); assert.match((await c.task('LX-1')).task.held, /不在线/)
  const two = agent('session-b'); await until('补送', () => two.runs().length)
})

test('没说收到就再送，同一个编号；接不了的说为什么', async t => {
  let times = 0
  const { c, agent, hire } = await bench(t), one = agent('session-a', { take: item => item.type === 'run' && ++times === 1 ? { id: 'lost' } : { ok: false, why: '它正在做别家公司的活' } }); await hire()
  await c.give('云上'); await until('说接不了', () => c.reports.some(report => report.state === 'away' && /别家公司/.test(report.why))); assert.ok(times >= 2); assert.equal(new Set(one.runs().map(item => item.run)).size, 1)
})

test('同一个 Agent 又开一处：闲着的直接换；在干活的不让换，本人同意了才换，原来那份不再认', async t => {
  let allow
  const { c, agent, hire, asked } = await bench(t, { confirm: () => new Promise(done => { allow = done }) })
  const one = agent('session-a'); await hire(); const two = agent('session-b')
  await until('换了', () => one.replaced); await c.give('云上'); await until('给了新的', () => two.runs().length); assert.equal(one.runs().length, 0)
  const [item] = two.runs(); await two.say(item, { state: 'accepted' })
  let over = false; const three = agent('session-c', { takeOver: () => over })
  await until('拦下', () => three.refused); assert.equal(three.refused.code, 'BUSY_ELSEWHERE'); assert.match(three.refused.message, /LX-1/); assert.equal(asked.length, 0); assert.equal(two.replaced, undefined)
  over = true; await until('问本人', () => asked.length); await pause(300); assert.equal(asked.length, 1, 'asked once'); assert.equal(await c.state('LX-1'), 'working'); assert.equal(three.runs().length, 0)
  allow(); await until('接过来', () => three.runs().length); assert.ok(two.replaced)
  assert.notEqual(three.runs()[0].key, item.key)
  await assert.rejects(two.result(item), { code: 'STALE' }); await three.say(three.runs()[0], { state: 'accepted' }); await three.result(three.runs()[0]); assert.equal(await c.state('LX-1'), 'accepting')
})

test('机器换新了：新的那台说没有这件，就把原来那一次再给它；它自己还留着的不再给', async t => {
  const { c, agent, hire } = await bench(t), one = agent('session-a'); await hire(); await c.give('云上'); await until('送到', () => one.runs().length)
  const [item] = one.runs(); await one.say(item, { state: 'accepted' }); await one.stop(); await pause(250)
  const two = agent('session-b', { holds: () => [item.run] }); await pause(500); assert.equal(two.runs().length, 0); await two.stop(); await pause(250)
  const three = agent('session-c'); await until('再给', () => three.runs().length); assert.equal(three.runs()[0].run, item.run); assert.equal(three.runs()[0].again, true)
  await three.result(three.runs()[0]); assert.equal(await c.state('LX-1'), 'accepting'); assert.equal((await c.task('LX-1')).runs.length, 1)
})

test('公司那边的灵栖重启：没回来的标成离线；回来的接着，不丢不重', async t => {
  const b = await bench(t), { c, agent, hire } = b, one = agent('session-a'); await hire(); await c.give('云上'); await until('送到', () => one.runs().length)
  const [item] = one.runs(); await one.say(item, { state: 'accepted' })
  await b.again(); await pause(700); assert.equal((await c.member('云上')).presence, 'online'); assert.equal(one.runs().length, 1)
  await one.result(item); assert.equal(await c.state('LX-1'), 'accepting')
  await one.stop(); await b.again(); await until('离线', async () => (await c.member('云上')).presence === 'offline')
})

test('公司那边重启，正好又来了另一处：在做的那个还没连回来，也不顶掉它；没接的活直接给新来的', async t => {
  const b = await bench(t), { c, agent, hire } = b, one = agent('session-a'); await hire(); await c.give('云上'); await until('送到', () => one.runs().length); await one.say(one.runs()[0], { state: 'accepted' })
  await one.stop(); await b.again(); const two = agent('session-b'); await until('先等等', () => two.refused); assert.equal(two.refused.code, 'BUSY_ELSEWHERE'); assert.equal(await c.state('LX-1'), 'working')
  const back = agent('session-a', { holds: () => [one.runs()[0].run] }); await pause(600); assert.equal(back.replaced, undefined); assert.equal(two.runs().length, 0); await back.result(one.runs()[0]); await two.stop(); await back.stop()
  await b.again(); await c.give('云上'); const three = agent('session-c'); await until('给新来的', () => three.runs().length, 3000)
})

test('收回了会告诉它；钥匙不对的回报不收；人不能来等活', async t => {
  const b = await bench(t), { c, agent, hire } = b, one = agent('session-a'); await hire(); await c.give('云上'); await until('送到', () => one.runs().length)
  const [item] = one.runs(); await one.say(item, { state: 'accepted' })
  await assert.rejects(b.online.run(CALLER, { run: item.run, key: 'x'.repeat(27), update: { state: 'ended' } }), { code: 'NOT_ALLOWED' }); assert.equal(await c.state('LX-1'), 'working')
  await assert.rejects(b.online.run(CALLER, { run: item.run, key: item.key, update: { state: 'limit' } }), { code: 'INVALID' })
  await c.ask('task.cancel', { task: 'LX-1', version: (await c.task('LX-1')).task.version }); await until('告诉它', () => one.got.some(given => given.type === 'stop' && given.run === item.run))
  assert.deepEqual(await one.say(item, { state: 'ended' }), { stale: true })
  await assert.rejects(b.online.online({ identity: 'p', agent: false }, { session: 'session-z' }), { code: 'NOT_ALLOWED' })
})

test('没人接的收回以后，又有人在等了：不等下一次重试，马上再给', async t => {
  const { c, agent, hire } = await bench(t); let listening = false
  await agent('session-0').stop()
  const one = agent('session-a', { get listening() { return listening } }); await hire(); await c.times({ pick: 5000 })
  await c.give('云上'); await until('送到', () => one.runs().length)
  await until('没人接，收回', async () => { await c.core.tick(); return (await c.member('云上')).trouble }, 9000); await one.stop()
  const two = agent('session-b'); await until('再给', () => two.runs().length, 3000)
})

test('那个 Agent 的钟快一小时，机器又换了：公司那边说的话照样算数，活重新给一份完整的', async t => {
  const b = await bench(t), { c, agent, hire } = b, one = agent('session-a'); await hire(); await c.give('云上'); await until('送到', () => one.runs().length)
  await one.say(one.runs()[0], { state: 'accepted', n: Date.now() + 3_600_000 }); await one.stop()
  // Nobody here has its words any more either.
  await b.again(); await pause(450); const two = agent('session-b'); await until('再给一份', () => two.runs().length)
  assert.notEqual(two.runs()[0].run, one.runs()[0].run); assert.ok(two.runs()[0].prompt)
})

test('接管问过本人：说了不同意，同一件活不再问第二遍', async t => {
  const b = await bench(t, { confirm: async () => { throw Object.assign(new Error('本人拒绝了'), { refused: true }) } }), { c, agent, hire, asked } = b, one = agent('session-a'); await hire(); await c.give('云上'); await until('送到', () => one.runs().length); await one.say(one.runs()[0], { state: 'accepted' })
  const two = agent('session-b', { takeOver: () => true }); await until('知道了', () => /不同意/.test(two.refused?.message)); await pause(300); assert.equal(asked.length, 1); assert.equal(await c.state('LX-1'), 'working')
})

test('放公司的电脑把钟拨回去一天：走了的照样算离线', async t => {
  let shift = 0
  const b = await bench(t, { now: () => Date.now() + shift }), { c, agent, hire } = b, one = agent('session-a'); await hire(); await one.stop(); shift = -86_400_000
  await until('离线', async () => (await c.member('云上')).presence === 'offline', 3000)
})

test('放公司的电脑断电，连接不会说自己断了：云端这边丢掉它，在新的连接上接着问', { timeout: 15_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'lxa-')), links = []; let link
  const open = () => { const mine = { dead: links.length === 0, rpc: async method => mine.dead ? method === 'link.alive' ? Promise.reject(new Error('timed out')) : new Promise(() => {}) : { ok: true } }; links.push(mine); return mine }
  const companies = createAgentCompanies({ home, connect: async () => link ??= open(), drop: () => { link = undefined },
    server: async () => ({ items: [{ id: 'c1', place: { device: 'demo-pc', endpoint: 'demo-pc', name: 'DESK-PC', online: true } }] }) })
  t.after(() => { companies.close(); rmSync(home, { recursive: true, force: true }) })
  assert.deepEqual(await companies.request('c1', { action: 'task.get', params: { task: 'LX-1' } }), { ok: true }); assert.equal(links.length, 2)
})
