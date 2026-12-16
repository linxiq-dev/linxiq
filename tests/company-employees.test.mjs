/** Members on computers (company/employees.js), with a real company core, a real keeper and an Agent the test plays. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { hostContract } from '../core/sdk/company/tests/host-contract.mjs'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createEmployees } from '../products/linxiq-computer/company/employees.js'
import { block, DONE, openCompany, pause, until } from './company-bench.mjs'
import { playedAgent } from './played-agent.mjs'

const posix = { skip: process.platform === 'win32' && 'the Agent is reached over a socket file' }
const lost = () => Object.assign(new Error('connection lost: that computer gives no answer'), { code: 'CONNECTION_LOST' })
const TIMES = { wait: 300, retry: 30, retryMost: 200, lookWaiting: 100, look: 100, adopt: 50 }

/** linxiq on the company's computer, and one computer with the Agent on it. */
async function bench(t, options = {}) {
  const played = await playedAgent(options.keeper)
  let handle, there = true, breaking = new AbortController(), number = 0
  const presence = [], asked = []
  async function ask(device, params, signal) {
    if (options.before) await options.before(params)
    if (!there) throw lost()
    asked.push(params)
    const cut = breaking.signal
    return Promise.race([played.keeper.handle(params.action, params, signal), new Promise((_, reject) => cut.addEventListener('abort', () => reject(lost()), { once: true }))])
  }
  const host = () => {
    const employees = createEmployees({ file: join(played.dir, 'employees.json'), ask, company: () => '示例公司', times: { ...TIMES, ...options.times }, log: () => {},
      computers: async () => [{ id: 'demo-pc', name: 'LAB-PC', online: there }], presence: given => { presence.push(given); void handle?.({ action: 'presence', params: given }).catch(() => {}) },
      report: ({ run, update }) => handle({ action: 'run.update', params: { run, ...update }, id: `n${++number}` }) })
    employees.start()
    employees.verify = async ({ approval: { sig, payload, signer }, signers }) => ({ ok: sig === JSON.stringify(payload) && signers.some(one => one.id === signer), user: 'olive', signer })
    return employees
  }
  const it = { played, presence, asked, host: host(), reach: { by: 'computer', device: 'demo-pc', agent: 'demo', cwd: played.cwd, access: 'edit' }, connect(given) { handle = given }, agent: played.agent, forget: played.forget,
    user: 'olive', signer: { kind: 'device', publicKey: 'demo' }, sign: payload => ({ sig: JSON.stringify(payload) }), cut() { there = false; breaking.abort() }, mend() { there = true; breaking = new AbortController() }, async restart() { await it.host.close(); return it.host = host() }, async close() { await it.host.close(); await played.close() } }
  return it
}

if (!posix.skip) hostContract('这台电脑上的灵栖：员工', t => bench(t))

/** The same with a company of ours, for what the contract does not ask. */
async function working(t, options) {
  const b = await bench(t, options)
  const c = await openCompany(t, Object.fromEntries(['runStart', 'runStop', 'runAnswer', 'memberTry'].map(name => [name, given => b.host[name](given)])))
  b.connect(({ action, params }) => c.tell(action, params))
  // Before the company's own end, which the employees still write to.
  t.after(() => b.close())
  return { ...b, b, c, states: () => c.reports.map(one => one.state) }
}

test('答复丢在半路：开始的那一下送到了没有说不清，就一直认这一次，不做第二遍', posix, async t => {
  let times = 0, drop = true
  const { b, c } = await working(t), { handle } = b.played.keeper
  b.agent(async () => { times++; await pause(50); return block(DONE) })
  // The computer takes the start, and the link breaks before its answer is here.
  b.played.keeper.handle = async (action, params, signal) => { const answer = await handle(action, params, signal); if (action === 'start' && drop) { drop = false; b.cut(); throw lost() } return answer }
  await c.hire('小例', b.reach); await c.give('小例')
  await until('说叫不到', () => c.reports.some(one => one.state === 'away'))
  assert.equal(c.reports[0].state, 'accepted', 'it may be at it: nobody else gets the task meanwhile')
  b.mend(); await c.reach('LX-1', 'accepting'); assert.equal(times, 1); assert.equal((await c.task('LX-1')).runs.length, 1)
})

test('派活的那一下灵栖重启了：起来以后找回那一次，接着等', posix, async t => {
  let times = 0, finish; const waiting = new Promise(done => { finish = done })
  const { b, c } = await working(t), { handle } = b.played.keeper
  b.agent(async () => { times++; await waiting; return block(DONE) })
  let reached; const started = new Promise(done => { reached = done })
  b.played.keeper.handle = async (action, params, signal) => { const answer = await handle(action, params, signal); if (action === 'start') { reached(); await new Promise(() => {}) } return answer }
  await c.hire('小例', b.reach); await c.give('小例'); await started
  b.played.keeper.handle = handle
  await b.restart(); await c.reach('LX-1', 'working'); finish(); await c.reach('LX-1', 'accepting')
  assert.equal(times, 1); assert.equal((await c.task('LX-1')).runs.length, 1); assert.equal(typeof JSON.parse(c.reports.at(-1).session)[2], 'string', 'it can be gone on with')
})

test('那台电脑重启：做到一半的说清是断了，再来一次接着原来的对话', posix, async t => {
  const { b, c } = await working(t), got = []
  b.agent(async ({ session, prompt, say }) => { got.push({ session, prompt }); if (got.length === 1) { say('改到一半'); await new Promise(() => {}) } return block(DONE) })
  await c.hire('小例', b.reach); await c.give('小例'); await until('开工', () => got.length)
  await pause(400); b.cut(); await b.played.again(); b.mend()
  await c.reach('LX-1', 'accepting')
  assert.equal(got.length, 2); assert.ok(got[1].session, 'the same conversation'); assert.match(got[1].prompt, /没有收到能用的结果/)
  assert.ok(c.reports.some(one => one.state === 'ended' && one.stop !== 'end' && one.why))
})

test('电脑重启以后，同一次派活再送来，不会再开一个', posix, async t => {
  const played = await playedAgent(); t.after(() => played.close())
  let times = 0; played.agent(async () => { times++; return 'ok' })
  const params = { agent: 'demo', cwd: played.cwd, task: 'a', requestId: 'r1.1.start' }, first = await played.keeper.handle('start', params)
  await until('做完', async () => (await played.keeper.handle('wait', { session: first.session.id })).session.last)
  await played.keeper.handle('send', { session: first.session.id, text: 'b', requestId: 'r2.1.send' }); await until('又做完', () => times === 2)
  await played.again()
  const again = await played.keeper.handle('start', params); assert.equal(again.session.id, first.session.id); assert.equal(again.turn, 1)
  const sent = await played.keeper.handle('send', { session: first.session.id, text: 'b', requestId: 'r2.1.send' }); assert.deepEqual([sent.delivered, sent.turn], ['started', 2])
  await pause(200); assert.equal(times, 2); assert.equal((await played.keeper.handle('sessions')).sessions.length, 1)
})

test('没人登录：说明等登录，登录以后马上送过去', posix, async t => {
  let person = true
  const { b, c, presence } = await working(t, { before: async () => { if (!person) throw Object.assign(new Error('nobody'), { code: 'NO_PERSON' }) } })
  b.agent(async () => block(DONE)); await c.hire('小例', b.reach)
  person = false; await c.give('小例')
  const away = await until('说没人登录', () => c.reports.find(one => one.state === 'away'))
  assert.equal(away.waits, 'login'); assert.match(away.why, /没有人登录/); assert.equal((await c.member('小例')).trouble, '等这台电脑登录')
  assert.ok(!presence.some(one => one.state === 'offline'), 'the computer itself is on')
  const from = Date.now(); person = true; await c.reach('LX-1', 'accepting'); assert.ok(Date.now() - from < 5000, 'not only at the company\'s next try')
})

test('改了权限：原来的对话接着聊，用新的权限；换了文件夹也一样说得清', posix, async t => {
  const { b, c } = await working(t), got = []
  b.agent(async ({ session }) => { got.push(session); return block(DONE) })
  const id = await c.hire('小例', b.reach); await c.give('小例'); await c.reach('LX-1', 'accepting')
  await c.signed('member.update', { member: id, reach: { ...b.reach, access: 'read' }, version: (await c.member('小例')).version })
  await until('又到岗', async () => { await c.core.tick(); return (await c.member('小例')).state === 'active' })
  await c.signed('task.accept', { task: 'LX-1', ok: false, reason: '再看一遍', version: (await c.task('LX-1')).task.version })
  await until('第二轮', () => got.length === 2); await c.reach('LX-1', 'accepting'); assert.ok(got[1])
  const { sessions } = await b.played.keeper.handle('sessions'); assert.deepEqual(sessions.map(one => [one.access, one.state]).sort(), [['edit', 'closed'], ['read', 'idle']])
})

test('还在启动就叫停：起来以后什么也不说，直接停', posix, async t => {
  const { b, c } = await working(t)
  let times = 0; b.agent(async () => { times++; return block(DONE) })
  await c.hire('小例', b.reach)
  b.played.hold(400); await c.give('小例'); await until('送过去了', () => b.asked.some(one => one.action === 'start'))
  await c.ask('task.cancel', { task: 'LX-1', version: (await c.task('LX-1')).task.version })
  await until('停了', async () => (await c.task('LX-1')).runs[0].state === 'stopped'); await pause(600); assert.equal(times, 0)
})

test('活被收回了：下一次回报就知道，把程序停掉，不再报', posix, async t => {
  const { b, c } = await working(t); let stopped = false
  b.agent(({ signal }) => new Promise(() => signal.addEventListener('abort', () => { stopped = true })))
  await c.hire('小例', b.reach); await c.give('小例'); await c.reach('LX-1', 'working')
  const stop = b.host.runStop; b.host.runStop = async () => { throw new Error('not heard') }
  await c.ask('task.cancel', { task: 'LX-1', version: (await c.task('LX-1')).task.version })
  await until('停了', () => stopped); await pause(500); const { length } = c.reports; await pause(500); assert.equal(c.reports.length, length)
  b.host.runStop = stop
})

test('试叫：叫得到才算；叫不到的用人话说为什么；名单里看得到谁在忙', posix, async t => {
  const b = await bench(t); t.after(() => b.close()); b.connect(async () => ({}))
  const tried = more => b.host.memberTry({ member: 'm1', reach: { ...b.reach, ...more } })
  assert.deepEqual(await tried({}), { ok: true })
  for (const [more, words] of [[{ agent: 'codex' }, /LAB-PC上没有装 codex/], [{ cwd: join(b.reach.cwd, 'none') }, /没有这个文件夹/], [{ access: 'folder' }, /还不能“只在文件夹里”/]]) { const answer = await tried(more); assert.equal(answer.ok, false); assert.match(answer.why, words) }
  assert.deepEqual(await b.host.roster(), [{ device: 'demo-pc', name: 'LAB-PC', agents: [{ id: 'demo', name: 'Demo', folder: false }], state: 'online' }])
  b.agent(() => new Promise(() => {})); await b.played.keeper.handle('start', { agent: 'demo', cwd: b.reach.cwd, task: 'x' }); assert.equal((await b.host.roster())[0].state, 'busy')
  b.cut(); const [gone] = await b.host.roster(); assert.equal(gone.state, 'offline'); assert.equal(gone.agents.length, 1); assert.match((await tried({})).why, /连不上LAB-PC/)
})

test('它自己问的：答得对不上就再问一次，不猜', posix, async t => {
  const { b, c } = await working(t); let heard
  b.agent(async ({ ask }) => { heard = await ask('用哪个？', ['蓝', '绿']); return block(DONE) })
  await c.hire('小例', b.reach); await c.give('小例')
  const open = () => until('卡片', async () => (await c.ask('card.list', { state: 'open' })).cards[0])
  await c.ask('card.answer', { card: (await open()).id, values: { answer: '随便' } })
  const again = await open(); assert.match(again.body.question, /对不上/)
  await c.ask('card.answer', { card: again.id, values: { answer: '绿色的吧' } }); await c.reach('LX-1', 'accepting'); assert.equal(heard, '绿')
})

test('灵栖自己的记录里没有任务内容', posix, async t => {
  const { b, c } = await working(t)
  b.agent(async () => block(DONE)); await c.hire('小例', b.reach); await c.give('小例', '很私密的标题'); await c.reach('LX-1', 'accepting')
  const kept = readFileSync(join(b.played.dir, 'employees.json'), 'utf8'); assert.ok(JSON.parse(kept).runs.length); assert.doesNotMatch(kept, /私密|没有问题|LX-1/)
})

test('这台电脑的钟原来快了，重启后调准：之后的回报照样算数', posix, async t => {
  const played = await playedAgent(); t.after(() => played.close()); let ahead = 3_600_000, employees, finish
  const c = await openCompany(t, Object.fromEntries(['runStart', 'runStop', 'runAnswer', 'memberTry'].map(name => [name, given => employees[name](given)])))
  const open = () => { employees = createEmployees({ file: join(played.dir, 'm.json'), ask: (device, params, signal) => played.keeper.handle(params.action, params, signal), computers: async () => [{ id: 'demo-pc', name: 'LAB-PC', online: true }], times: TIMES, now: () => Date.now() + ahead,
    report: ({ run, update }) => c.tell('run.update', { run, ...update }) }); employees.start() }
  open(); t.after(() => employees.close()); played.agent(() => new Promise(done => { finish = () => done(block(DONE)) }))
  await c.hire('小例', { by: 'computer', device: 'demo-pc', agent: 'demo', cwd: played.cwd, access: 'edit' }); await c.give('小例'); await c.reach('LX-1', 'working')
  await employees.close(); ahead = 0; open(); await pause(200); finish(); await c.reach('LX-1', 'accepting')
})

test('晚到的叫停只停它那一次：活又回到同一个 Agent 手里、在同一段对话里接着做，不被它停掉', posix, async t => {
  let slow = false, stops = 0
  const { b, c } = await working(t, { before: async params => { if (slow && params.action === 'stop' && ++stops === 1) await pause(700) } }), ends = []
  b.agent(({ signal }) => new Promise(done => { const mine = ends.push('working') - 1; signal.addEventListener('abort', () => { ends[mine] = 'stopped' }); if (mine) setTimeout(() => { if (ends[mine] === 'working') { ends[mine] = 'done'; done(block(DONE)) } }, 1200) }))
  const version = async () => (await c.task('LX-1')).task.version, other = createOther(b)
  await c.hire('小例', b.reach); await c.give('小例'); await c.reach('LX-1', 'working'); await pause(200); await other(c); slow = true
  await c.ask('task.assign', { task: 'LX-1', to: '小二', version: await version() }); await c.ask('task.assign', { task: 'LX-1', to: '小例', version: await version() })
  await c.reach('LX-1', 'accepting', 15_000); assert.deepEqual(ends, ['stopped', 'done']); assert.ok(stops >= 1)
})
/** A second member, who never begins: the task only passes by. */
const createOther = b => async c => { const { runStart } = b.host; b.host.runStart = async order => order.reach.agent === 'demo' ? runStart(order) : undefined; const { memberTry } = b.host; b.host.memberTry = async () => ({ ok: true }); await c.hire('小二', { ...b.reach, agent: 'codex' }); b.host.memberTry = memberTry }

test('灵栖这边的记录没了（磁盘坏了、换了文件夹）：同一次派活再送来，认得出它已经在做', posix, async t => {
  const { b, c } = await working(t); let times = 0, stopped = false, finish
  b.agent(({ signal }) => new Promise(done => { times++; signal.addEventListener('abort', () => { stopped = true }); finish = () => done(block(DONE)) }))
  await c.hire('小例', b.reach); await c.give('小例'); await c.reach('LX-1', 'working'); await pause(200)
  await b.host.close(); rmSync(join(b.played.dir, 'employees.json')); await b.restart()
  await b.host.runStart({ run: (await c.task('LX-1')).runs[0].id, key: 'k', lease: 1, reach: b.reach, task: { id: 'LX-1', title: '看一看' }, prompt: '看一看', session: null, limits: { ms: 60_000, steps: 100 } })
  await pause(500); assert.deepEqual([times, stopped], [1, false]); finish(); await c.reach('LX-1', 'accepting'); assert.equal(times, 1)
  // With nothing but its number, and known nowhere: it is over, and the company sends it whole.
  await b.host.runStart({ run: 'rnothing', key: 'k', lease: 1, reach: b.reach, task: { id: 'LX-1', title: '看一看' }, session: null, limits: { ms: 60_000, steps: 100 } })
  const last = await until('说没有', () => c.reports.find(one => one.run === 'rnothing')); assert.equal(last.state, 'ended'); assert.equal(last.reply, undefined); assert.equal(times, 1)
})

test('公司说这次不算数的时候正好连不上那台：连上以后补停', posix, async t => {
  const { b, c } = await working(t), { handle } = b.played.keeper; let drop = true, stopped = false
  b.agent(({ signal }) => new Promise(() => signal.addEventListener('abort', () => { stopped = true })))
  b.played.keeper.handle = async (action, params, signal) => { const answer = await handle(action, params, signal); if (action === 'start' && drop) { drop = false; b.cut(); throw lost() } return answer }
  await c.hire('小例', b.reach); await c.give('小例'); await until('说叫不到', () => c.reports.some(one => one.state === 'away'))
  // The company's own "stop" is taken for done; after that only its answer to a report tells.
  const { runStop } = b.host; b.host.runStop = async () => {}
  await c.ask('task.cancel', { task: 'LX-1', version: (await c.task('LX-1')).task.version }); await until('听说了', () => c.reports.some(one => one.answer.stale)); await pause(300); assert.equal(stopped, false)
  b.mend(); await until('停了', () => stopped); b.host.runStop = runStop
})

test('那台电脑答了为什么不行，就不当成连不上：文件夹没了，名字里有 offline 也一样', posix, async t => {
  const { b, c } = await working(t), cwd = join(b.played.dir, 'offline'); mkdirSync(cwd)
  await c.hire('小例', { ...b.reach, cwd }); rmSync(cwd, { recursive: true }); await c.give('小例')
  await until('说清楚', () => c.reports.length); await pause(300); assert.deepEqual(c.reports.map(one => one.state), ['away']); assert.match(c.reports[0].why, /没有这个文件夹/)
})

test('做到一半，本人在那台电脑上关了“执行命令”：看不见它，可它还在做，打开以后接着等', posix, async t => {
  let off = false, finish, stopped = false
  const { b, c } = await working(t, { before: async () => { if (off) throw Object.assign(new Error('没有打开「执行命令」'), { code: 'PERMISSION_DENIED' }) } })
  b.agent(({ signal }) => new Promise(done => { signal.addEventListener('abort', () => { stopped = true }); finish = () => done(block(DONE)) }))
  await c.hire('小例', b.reach); await c.give('小例'); await c.reach('LX-1', 'working'); off = true
  await until('说看不见', () => c.reports.some(one => one.state === 'away' && /执行命令/.test(one.why))); off = false; finish(); await c.reach('LX-1', 'accepting')
  assert.equal(stopped, false); assert.equal((await c.task('LX-1')).runs.length, 1)
})

test('公司不在了（删了、搬走了）：不再一直报', posix, async t => {
  const played = await playedAgent(); t.after(() => played.close()); let reports = 0, finish; played.agent(() => new Promise(done => { finish = () => done(block(DONE)) }))
  const employees = createEmployees({ file: join(played.dir, 'm.json'), ask: (device, params, signal) => played.keeper.handle(params.action, params, signal), computers: async () => [{ id: 'demo-pc', name: 'LAB-PC', online: true }], times: TIMES,
    report: async () => { reports++; throw Object.assign(new Error('没有这家公司'), { status: 404, code: 'COMPANY_NOT_FOUND' }) } }); employees.start(); t.after(() => employees.close())
  await employees.runStart({ run: 'r1', key: 'k', reach: { by: 'computer', device: 'demo-pc', agent: 'demo', cwd: played.cwd, access: 'edit' }, task: { id: 'LX-1', title: 'a' }, prompt: 'a', session: null, limits: { ms: 60_000, steps: 10 } })
  await until('报过', () => reports); await pause(500); assert.equal(reports, 1); finish()
})

test('那台电脑磁盘满了：还没开始的说清楚，不开；已经在做的照样做完，不留下一个一直“在做”的', { skip: posix.skip || process.getuid?.() === 0 && 'root writes everywhere' }, async t => {
  const played = await playedAgent(); t.after(() => played.close()); let times = 0; played.agent(async () => { times++; return 'ok' })
  const start = requestId => played.keeper.handle('start', { agent: 'demo', cwd: played.cwd, task: 'a', requestId }); await played.keeper.handle('agents'); const root = join(played.dir, 'agent-sessions')
  chmodSync(root, 0o500); await assert.rejects(start('r1.1.start'), /EACCES/); chmodSync(root, 0o700); assert.equal((await played.keeper.handle('hello')).busy, 0); assert.equal(times, 0)
  played.hold(300); const begun = start('r2.1.start'); await pause(150); const [id] = readdirSync(root); chmodSync(join(root, id), 0o500); await begun
  const { session } = await played.keeper.handle('wait', { session: id, waitMs: 5000 }); chmodSync(join(root, id), 0o700); assert.equal(session.state, 'idle'); assert.equal(session.last.reply, 'ok'); assert.equal((await played.keeper.handle('hello')).busy, 0)
})

test('那台电脑上会话再多，列出来也不会大到传不过来', posix, async t => {
  const played = await playedAgent(); t.after(() => played.close()); played.agent(async () => `${'长'.repeat(5000)}完`)
  const { session: { id } } = await played.keeper.handle('start', { agent: 'demo', cwd: played.cwd, task: 'a', requestId: 'r1.1.start' }), { session } = await played.keeper.handle('wait', { session: id, waitMs: 5000 }); assert.equal(session.last.reply.length, 5001)
  const { sessions: [listed] } = await played.keeper.handle('sessions'); assert.equal(listed.last.reply.length, 500); assert.match(listed.last.reply, /完$/)
  assert.equal((await played.keeper.handle('sessions', { request: 'r1.' })).sessions.length, 1); assert.equal((await played.keeper.handle('sessions', { request: 'r2.' })).sessions.length, 0)
})

test('它的程序刚起来、话还没说给它的那一刻，跟着看的人看不到“闲着”：不当成没开始就停了，不再派一遍', posix, async t => {
  const played = await playedAgent(); t.after(() => played.close()); played.agent(async () => { await pause(100); return 'ok' })
  await played.keeper.handle('agents'); played.hold(200); const begun = played.keeper.handle('start', { agent: 'demo', cwd: played.cwd, task: 'a', requestId: 'r1.1.start' }), seen = []
  const { sessions: [{ id }] } = await until('有了', async () => { const found = await played.keeper.handle('sessions'); return found.sessions.length && found })
  for (let after = -1; ;) { const { session } = await played.keeper.handle('wait', { session: id, after: Math.max(after, 0), waitMs: 5000 }); seen.push([session.state, session.turns]); if (session.last) break; after = session.signal }
  await begun; assert.deepEqual(seen.filter(([state, turns]) => state === 'idle' && !turns), [])
})

test('“接手了”还没说到公司灵栖就重启，起来又正好连不上那台：先补说接手了，不给别人再做一遍', posix, async t => {
  const { b, c } = await working(t); let times = 0, finish
  b.agent(() => new Promise(done => { times++; finish = () => done(block(DONE)) })); await c.hire('小例', b.reach); await c.give('小例')
  await until('送过去了', () => b.asked.some(one => one.action === 'start')); c.deaf = true; await until('开工', () => times); await pause(100); assert.ok(!c.reports.length, 'nobody heard of it')
  b.cut(); await b.restart(); await pause(100); c.deaf = false; await until('说了看不见', () => c.reports.some(one => one.state === 'away')); assert.equal(c.reports[0].state, 'accepted')
  b.mend(); await c.core.tick(); await pause(300); finish(); await c.reach('LX-1', 'accepting'); assert.equal(times, 1); assert.equal((await c.task('LX-1')).runs.length, 1)
})
