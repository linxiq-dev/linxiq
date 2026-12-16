/** Waiting for work beside an Agent (online.js, company-tool.js), with a real company core behind its computer's side (company/online.js). */
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callCompany, callOnline, createNews, goingOut, howLong, runOnlineCli, standing } from '../products/linxiq-computer/company-tool.js'
import { createOnline } from '../products/linxiq-computer/company/online.js'
import { deskClient, hookScript, installDesk, isMissing, lookOnce, openDesk, uninstallDesk, unitText } from '../products/linxiq-computer/online.js'
import { DONE, openCompany, pause, until } from './company-bench.mjs'

const CALLER = { identity: 'cloud-1', agent: true, name: 'cloud' }, SIDE = { wait: 400, again: 150, give: 800, away: 600, silent: 200, look: 40 }
const DESK = { retry: 40, heard: 500, seize: 60, beat: 50, idle: 300, stale: 400, places: 60_000 }

async function bench(t, { desk: more = {}, confirm, start = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'lxd-')), asked = []
  let online, there = true, desk
  const c = await openCompany(t, Object.fromEntries(['runStart', 'runStop', 'runAnswer', 'memberTry'].map(name => [name, given => online[name](given)])))
  online = createOnline({ file: join(home, 'side.json'), company: () => c.name, times: SIDE, log: line => c.logs.push(line), report: ({ run, update }) => c.tell('run.update', { run, ...update }), presence: given => void c.tell('presence', given).catch(() => {}),
    look: (action, params) => c.ask(action, params), knows: (run, key) => c.handle({ actor: { kind: 'run', run, key }, action: 'company.get' }), confirm: step => { asked.push(step); return confirm?.() ?? new Promise(() => {}) } })
  online.start()
  const off = () => { if (!there) throw Object.assign(new Error('DESK-PC 不在线'), { code: 'OFFLINE' }) }
  const final = error => { if (['NOT_ALLOWED', 'NOT_FOUND', 'INVALID'].includes(error.code)) error.status = 403; throw error }
  /** As company/agent.js has it, without a link. */
  const companies = { list: async () => [{ id: c.id, name: c.name, online: there }],
    async request(id, { id: number, action, params = {}, run }) { off(); const [at, key] = run?.split('.') ?? []; return c.handle({ actor: run ? { kind: 'run', run: at, key } : { kind: 'agent', identity: 'cloud-1' }, action, params, ...(number ? { id: number } : {}) }) } }
  const places = async () => [{ id: c.id, company: c.id, name: c.name, async ask({ op, ...body }, signal) { off(); return op === 'wait' ? online.online(CALLER, { ...body, waitMs: Math.min(body.waitMs, 400) }, signal) : online.run(CALLER, body).catch(final) } }]
  const stored = [], open = options => openDesk({ home, places, look: ({ company, run, key, task }) => companies.request(company, { action: 'task.get', params: { task: task.id }, run: `${run}.${key}` }), keep: async (company, request) => { stored.push(request); return { queued: true } }, stored: () => stored.length, times: { ...DESK, ...more }, log: line => c.logs.push(line), ...options })
  const client = deskClient({ home, here: async () => desk = await open(), startMs: 10 })
  if (start) desk = await open()
  t.after(async () => { await desk?.close(); await online.close(); rmSync(home, { recursive: true, force: true }) })
  const b = { c, home, companies, client, stored, asked, online, open, off(value) { there = !value }, get desk() { return desk }, async again() { await desk.close(); desk = await open() },
    hire: () => c.hire('云上', { by: 'online', identity: 'cloud-1' }), result: (work, result = DONE) => companies.request(c.id, { action: 'task.result', params: { result }, run: `${work.run}.${work.key}` }),
    company: (args, options) => callCompany(args, { companies, desk: client, keep: client.store, ...options }).then(answer => ({ said: answer.content[0].text, error: answer.isError === true })),
    online_: (args, options) => callOnline(args, { desk: client, conversation: 'chat-a', ...options }).then(answer => answer.content[0].text) }
  return b
}

test('等着，来活就给；交了再等，给下一件；派活文字里有怎么接着等', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({}); await b.hire(); await c.give('云上', '第一件')
  const { work } = await first; assert.equal(work.task.id, 'LX-1'); assert.equal(await c.state('LX-1'), 'working')
  await b.result(work); const second = client.wait({ after: work.run }); await pause(100); await c.give('云上', '第二件'); assert.equal((await second).work.task.id, 'LX-2')
  const [cli] = [[]]; const printed = []
  await b.result((await client.ask('work')).taken[0]); const third = runOnlineCli({ args: ['--after', 'r'], name: 'muse', home: b.home, command: 'linxiq', desk: client, print: line => printed.push(line), tell: () => cli.push(1) })
  await c.give('云上', '第三件'); assert.equal(await third, 0); assert.match(printed[0], /^有活了：LX-3 第三件（示例公司）[\s\S]*link_company[\s\S]*linxiq online --after r\w+ --as muse/)
})

test('没交就又来等：先提醒一次，带着怎么交；再来就由公司重新派，说清楚没收到', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({}); await b.hire(); await c.give('云上'); const { work } = await first
  const { remind } = await client.wait({ after: work.run }); assert.equal(remind.run, work.run)
  const said = await b.online_({ after: `${work.run}.${work.key}` }); assert.match(said, /^有活了：LX-1[\s\S]*没有收到能用的结果/)
  await assert.rejects(b.result(work), { code: 'STALE' }); const [now] = (await client.ask('work')).taken; assert.notEqual(now.run, work.run); await b.result(now); assert.equal(await c.state('LX-1'), 'accepting')
})

test('另一个对话来接活：有人在做就说有人在做，不抢；做完了它就能接', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); const { work } = await first
  for (const who of [{ conversation: 'chat-b' }, {}]) assert.equal((await client.wait(who)).busy.task.id, 'LX-1')
  assert.equal(await c.state('LX-1'), 'working'); await b.result(work)      // the desk is not told: it asks the company
  const other = client.wait({ conversation: 'chat-b' }); await c.give('云上'); assert.equal((await other).work.task.id, 'LX-2')
})

test('要接管，问了本人，点头才换；原来那个交的不再认', async t => {
  let allow
  const b = await bench(t, { confirm: () => new Promise(done => { allow = done }) }), { c, client } = b, first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); const { work } = await first
  assert.equal((await client.wait({ conversation: 'chat-b', takeOver: true, waitMs: 50 })).busy.why.includes('本人'), true); assert.equal(b.asked.length, 1); assert.equal(await c.state('LX-1'), 'working')
  const taking = client.wait({ conversation: 'chat-b', takeOver: true }); await pause(150); allow(); const got = (await taking).work; assert.equal(got.task.id, 'LX-1')
  await assert.rejects(b.result(work), { code: 'STALE' }); await b.result(got); assert.equal(await c.state('LX-1'), 'accepting')
})

test('等活的程序被杀、重启：手上的、没人接的都还在，等的人接着等，不丢也不重给', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({}); await b.hire(); await c.give('云上'); const { work } = await first
  await b.again(); assert.equal((await client.wait({ after: work.run })).remind.run, work.run); await b.result(work)
  const waiting = client.wait({ after: work.run }); await pause(100); await b.again(); await pause(100); await c.give('云上', '第二件'); assert.equal((await waiting).work.task.id, 'LX-2')
  await b.result((await client.ask('work')).taken[0]); await c.give('云上', '没人接'); await until('存下', async () => (await client.ask('news')).waiting.length); await b.again()
  assert.equal((await client.wait({})).work.task.title, '没人接'); assert.equal((await c.task('LX-3')).runs.length, 1)
})

test('“接了”那一句没说到公司，程序就停了：起来以后补说，不会再派一遍', async t => {
  const b = await bench(t), { c, client } = b, { run } = b.online; await b.hire()
  b.online.run = async () => { throw Object.assign(new Error('没送到'), { code: 'OFFLINE' }) }
  const first = client.wait({}); await c.give('云上'); const { work } = await first; assert.equal(await c.state('LX-1'), 'sent')
  b.online.run = run; await b.again(); await until('补说', async () => await c.state('LX-1') === 'working'); await b.result(work); assert.equal((await c.task('LX-1')).runs.length, 1)
})

test('同一台电脑上又来一个等的：旧的空着，让给新的', async t => {
  const b = await bench(t), { client } = b, one = client.wait({ conversation: 'chat-a' }); await until('等着', async () => (await client.ask('hello')).waiting)
  const two = client.wait({ conversation: 'chat-b' }); assert.deepEqual(await one, { replaced: true, here: true }); await b.hire(); await b.c.give('云上'); assert.ok((await two).work)
})

test('钩子只看本机文件：没活说 silent，有活说一次 wake；重派了再说；脚本和命令说的一样', { skip: process.platform === 'win32' && 'a script of sh' }, async t => {
  const b = await bench(t, { desk: { stale: 60_000 } }), { c, client } = b, script = join(b.home, 'hook.sh'); await b.hire()
  writeFileSync(script, hookScript({ home: b.home, command: 'false', name: 'muse' })); chmodSync(script, 0o755)
  const run = () => execFileSync('/bin/sh', [script], { encoding: 'utf8' }).trim()
  assert.equal(run(), 'silent'); await c.give('云上'); await until('存下', () => readFileSync(join(b.home, 'online', 'wake'), 'utf8'))
  assert.equal(run(), 'wake LX-1'); assert.equal(run(), 'silent'); assert.deepEqual(lookOnce(b.home), [])
  const { work } = await client.wait({}); await b.result(work, { status: 'ask', question: '用哪个？', options: ['甲', '乙'] }); assert.equal(run(), 'silent')
  const { cards: [card] } = await c.ask('card.list', { state: 'open' }); await c.ask('card.answer', { card: card.id, values: { answer: '甲' } }); await until('又派', () => readFileSync(join(b.home, 'online', 'wake'), 'utf8')); assert.equal(lookOnce(b.home).join(), 'LX-1')
})

test('没人等、也没活，自己退出；手上有活就一直连着，公司看它在线；装成常驻的不退', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({}); await b.hire(); await c.give('云上'); const { work } = await first
  await pause(1500); assert.equal((await c.member('云上')).presence, 'online'); await b.result(work); await client.ask('over', { run: work.run })
  const looking = setInterval(() => void client.peek('hello'), 50); await Promise.race([b.desk.done, pause(3000).then(() => assert.fail('still there'))]).finally(() => clearInterval(looking)); await until('离线', async () => (await c.member('云上')).presence === 'offline')
  const stays = await b.open({ stay: true }); t.after(() => stays.close()); await pause(1000); assert.ok((await client.ask('hello')).stay)
  assert.equal(isMissing(b.home), false); writeFileSync(join(b.home, 'online', 'installed.json'), '{"how":"process"}'); assert.equal(isMissing(b.home), false)
  await stays.close(); const old = new Date(Date.now() - 600_000), beat = join(b.home, 'online', 'beat'); if (existsSync(beat)) utimesSync(beat, old, old); assert.equal(isMissing(b.home), true)
})

test('公司不在线：等着，回来就接上；这时候交的先存下', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({}); await b.hire(); await c.give('云上'); const { work } = await first
  b.off(true); const answer = await b.company({ action: 'task.result', run: `${work.run}.${work.key}`, result: DONE }); assert.match(answer.said, /已存下/); assert.equal(answer.error, false); assert.equal(b.stored[0].action, 'task.result'); assert.equal(b.stored[0].run, `${work.run}.${work.key}`)
  assert.match((await b.company({ action: 'task.list' })).said, /不在线/)
  const next = client.wait({ after: work.run }); await pause(200); b.off(false); await b.result(work); await c.give('云上'); assert.equal((await next).work.task.id, 'LX-2')
})

test('link_company：手上有什么；交错了当场说；没有 run 的不收；灵栖启动的不用写 run', async t => {
  const b = await bench(t), { c } = b, first = b.online_({}); await b.hire(); await c.give('云上'); const run = /"run":"([^"]+)"/.exec(await first)[1]
  const work = await b.company({ action: 'work' }); assert.match(work.said, /你是 云上/); assert.match(work.said, /LX-1 看一看（进行中）/); assert.match(work.said, /怎么交/)
  assert.match((await b.company({ action: 'task.result', result: DONE })).said, /要带上派活文字里的 run/)
  const wrong = await b.company({ action: 'task.result', run, result: { status: 'done', summary: '好了', deliverables: [] } }); assert.equal(wrong.error, true); assert.equal(await c.state('LX-1'), 'working')
  const right = await b.company({ action: 'task.result', run, result: JSON.stringify(DONE) }, { next: id => `再等 ${id}` }); assert.equal(right.error, false, right.said); assert.match(right.said, /再等 r/); assert.equal(await c.state('LX-1'), 'accepting')
  assert.equal((await b.client.ask('work')).taken.length, 0)
  const made = await b.company({ action: 'task.create', title: '顺手建的', description: '本人说要做的' }); assert.equal(made.error, false, made.said); assert.equal((await c.task('LX-2')).task.source, 'agent')
  // As an Agent that linxiq started, whose run its keeper knows.
  const other = b.online_({ after: run }); await c.give('云上'); const second = /"run":"([^"]+)"/.exec(await other)[1]
  const own = await callCompany({ action: 'task.result', result: DONE }, { companies: b.companies, desk: { peek: async () => undefined }, mine: async () => ({ company: c.id, run: second }) }); assert.ok(!own.isError, own.content[0].text); assert.equal(await c.state('LX-3'), 'accepting')
})

test('没在等的 Agent，用别的工具时顺带告诉它有活；同样的话不重复说', async t => {
  const b = await bench(t, { start: false }), { c } = b, desk = { peek: async () => undefined }, news = createNews({ companies: b.companies, desk, every: 0 })
  const here = await b.open(); await b.hire(); await here.close(); await until('离线', async () => (await c.member('云上')).presence === 'offline')
  await c.give('云上'); await news(); await pause(200); assert.match(await news(), /有 1 件活在等你（LX-1），调用 link_online 接/); await pause(100); assert.equal(await news(), undefined)
  const again = await b.open(); t.after(() => again.close()); const { work } = await b.client.wait({}), told = createNews({ companies: b.companies, desk: b.client })
  assert.equal(await told(), undefined); await c.ask('task.cancel', { task: 'LX-1', version: (await c.task('LX-1')).task.version })
  await until('说不用做了', async () => /LX-1 不用再做了/.test(await told() ?? '')); assert.ok(work)
})

test('对外发的东西：先记后发；发过的不再发；不知道成没成就停下来问人；收回了不放行', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); const { work } = await first
  const sent = [], step = { kind: 'wechat_send', args: { chat: '示例群', text: '你好' }, where: 'LAB-PC', conversation: 'chat-a' }, send = async () => { sent.push(1); return { content: [{ type: 'text', text: 'ok' }] } }
  const go = (more, write = send) => goingOut({ ...step, ...more }, write, { companies: b.companies, desk: client })
  assert.equal((await go()).content[0].text, 'ok'); assert.match((await go()).content[0].text, /已经做成过了/); assert.equal(sent.length, 1)
  assert.ok((await c.ask('records.list', { task: 'LX-1' })).records.some(one => /对外：wechat_send，对 示例群，LAB-PC/.test(one.text)))
  await go({ conversation: 'chat-b' }); assert.equal(sent.length, 2, 'another conversation is not at work for it')
  await go({ args: { chat: '示例群', text: '没发成' } }, async () => ({ isError: true, content: [{ type: 'text', text: '没找到这个群' }] })); assert.equal(await c.state('LX-1'), 'working')
  const unsure = await go({ args: { chat: '示例群', text: '超时' } }, async () => ({ isError: true, content: [{ type: 'text', text: '操作已经交给插件，但不知道有没有做成。' }] })); assert.match(unsure.content.at(-1).text, /停下来等人看/)
  assert.equal(await c.state('LX-1'), 'unclear'); const refused = await go({ args: { chat: '示例群', text: '再来' } }); assert.equal(refused.isError, true); assert.match(refused.content[0].text, /LX-1 已经不用你做了/); assert.equal(sent.length, 2); assert.ok(work)
})

test('说得清等得有没有用：还没招、够不着、都好', async t => {
  const b = await bench(t), { client } = b, told = []; const wait = client.wait({}); await until('连上', async () => (await client.ask('hello')).online)
  assert.match(standing(await client.ask('hello')).join(), /示例公司：还没有把你招进去/); await b.hire(); await until('招了', async () => !standing(await client.ask('hello')).length)
  b.off(true); await until('够不着', async () => /现在够不着（DESK-PC 不在线）/.test(standing(await client.ask('hello')).join()))
  await runOnlineCli({ args: ['--status'], name: 'muse', home: b.home, command: 'linxiq', desk: client, print: line => told.push(line), tell() {} }); assert.match(told[0], /^在等活[\s\S]*够不着/)
  b.off(false); await b.c.give('云上'); assert.ok((await wait).work)
})

test('等多久：几小时，或者等到几点', () => {
  const now = new Date(2026, 0, 2, 17, 30)
  assert.equal(howLong({ hours: 1.5 }), 5_400_000); assert.equal(howLong({ until: '18:00' }, now), 1_800_000); assert.equal(howLong({ until: '17:00' }, now), 23.5 * 3_600_000); assert.equal(howLong({}), undefined)
  for (const bad of [{ hours: 0 }, { hours: 'x' }, { until: '25:00' }]) assert.throws(() => howLong(bad), { code: 'INVALID' })
})

test('本机的文件只有本人能读', { skip: process.platform === 'win32' && 'no modes there' }, async t => {
  const b = await bench(t), first = b.client.wait({}); await b.hire(); await b.c.give('云上'); await first
  assert.equal(statSync(join(b.home, 'online', 'work.json')).mode & 0o777, 0o600); assert.equal(statSync(join(b.home, 'online')).mode & 0o777, 0o700); assert.equal(statSync(b.desk.path).mode & 0o777, 0o600)
})

test('常驻：能装成系统服务就装，不能就装成用户服务，都没有就在后台跑；重装的办法留在自己的文件夹里', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lxi-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const install = async (works, more = {}) => {
    const ran = [], files = {}; let started = 0
    const done = await installDesk({ home: join(dir, 'lx', 'agents', 'muse'), baseHome: join(dir, 'lx'), name: 'muse', node: '/opt/my node/bin/node', script: '/opt/lx/linxiq.mjs', user: 'me', userHome: dir, isRoot: false, start: () => { started++ },
      run: async (file, args, input) => { const line = [file, ...args].join(' '); ran.push(line); if (input) files[args.at(-1)] = input; return { code: works(line) ? 0 : 1, out: '' } }, ...more })
    return { ...done, ran, files, started }
  }
  const system = await install(() => true); assert.equal(system.how, 'system'); assert.equal(system.started, 0)
  const unit = system.files['/etc/systemd/system/linxiq-online-muse.service']; assert.match(unit, /User=me\n[\s\S]*ExecStart="\/opt\/my node\/bin\/node" \/opt\/lx\/linxiq\.mjs online --desk --stay --as muse\nRestart=always/); assert.match(unit, /WantedBy=multi-user\.target/)
  assert.ok(system.ran.every(line => /^(?:systemctl --version|sudo -n )/.test(line)), system.ran.join('\n'))
  const user = await install(line => !line.startsWith('sudo')); assert.equal(user.how, 'user'); assert.match(readFileSync(join(dir, '.config/systemd/user/linxiq-online-muse.service'), 'utf8'), /WantedBy=default\.target/); assert.ok(user.ran.includes('loginctl enable-linger me'))
  const none = await install(() => false); assert.equal(none.how, 'process'); assert.equal(none.started, 1)
  const up = readFileSync(none.up, 'utf8'); assert.match(up, /LINXIQ_HOME='[^']+lx' exec '\/opt\/my node\/bin\/node' '\/opt\/lx\/linxiq\.mjs' online --install --as muse/); assert.equal(isMissing(join(dir, 'lx', 'agents', 'muse')), true)
  // As root there is no sudo.
  assert.ok((await install(() => true, { isRoot: true })).ran.every(line => !line.startsWith('sudo')))
  const ran = []; await uninstallDesk({ home: join(dir, 'lx', 'agents', 'muse'), name: 'muse', userHome: dir, isRoot: true, run: async (file, args) => { ran.push([file, ...args].join(' ')); return { code: 0 } } })
  assert.ok(ran.includes('systemctl disable --now linxiq-online-muse.service')); assert.equal(isMissing(join(dir, 'lx', 'agents', 'muse')), false)
  assert.match(unitText({ name: 'muse', node: '/a%b/node', script: '/x$y.mjs', baseHome: '/h' }), /"\/a%%b\/node" "\/x\$\$y\.mjs"/)
})

test('它那台电脑磁盘满了：新来的活不收，说清为什么；已经收下的照样交到等的人手里', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'it writes there all the same' }, async t => {
  const b = await bench(t), { c, client, home } = b, folder = join(home, 'online'); await b.hire(); chmodSync(folder, 0o500)
  try {
  await c.give('云上'); await until('说了为什么', () => c.reports.some(one => one.state === 'away' && /存不下来/.test(one.why))); assert.deepEqual((await client.ask('work')).waiting, [])
  chmodSync(folder, 0o700); await b.off(false); const found = client.wait({ conversation: 'chat-a' }); await c.core.tick()
  const { work } = await Promise.race([found, pause(8000).then(() => ({}))]); assert.equal(work?.task.id, 'LX-1')
  // Full again just when the next one is handed over.
  await b.result(work); await c.give('云上'); await until('收下了', async () => (await client.ask('work')).waiting.length); chmodSync(folder, 0o500)
  assert.equal((await client.wait({ conversation: 'chat-a', after: work.run })).work.task.id, 'LX-2')
  } finally { chmodSync(folder, 0o700) }
})

test('没交就又来接活，“这一轮完了”还没说到公司，程序就被杀了：起来以后补说，活马上重派', async t => {
  const b = await bench(t), { c, client } = b; const first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); const { work } = await first
  assert.ok((await client.wait({ conversation: 'chat-a' })).remind); b.off(true); const next = client.wait({ conversation: 'chat-a' }); await until('记下了', async () => !(await client.ask('work')).taken.length)
  await b.again(); b.off(false); const given = await next; assert.ok(given.work, JSON.stringify(given)); const again = given.work; assert.equal(again.task.id, 'LX-1'); assert.notEqual(again.run, work.run)
})

test('命令行接的活被收回了：这个对话接着用插件发消息，第一次也拦下', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({}); await b.hire(); await c.give('云上'); await first
  await c.ask('task.cancel', { task: 'LX-1', version: (await c.task('LX-1')).task.version }); await until('知道了', async () => !(await client.ask('work')).taken.length)
  let sent = 0; const go = () => goingOut({ kind: 'wechat_send', args: { text: '你好' }, where: 'LAB-PC', conversation: 'chat-a' }, async () => { sent++; return { content: [] } }, { companies: b.companies, desk: client })
  assert.match((await go()).content[0].text, /已经不用你做了/); assert.equal(sent, 0); await go(); assert.equal(sent, 1)
})

test('对外发之前那句话的回音丢了：没有发，再来一次照样能发，只发一次；结果报不上去的，告诉它怎么补报', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); await first
  let sent = 0, drop = 'external.begin'
  const companies = { ...b.companies, async request(id, request) { const answer = request.action === 'external.end' && drop === request.action ? undefined : await b.companies.request(id, request); if (drop === request.action) { if (drop === 'external.begin') drop = undefined; throw Object.assign(new Error('连不上'), { code: 'OFFLINE' }) } return answer } }
  const go = (text, desk = client) => goingOut({ kind: 'wechat_send', args: { text }, where: 'LAB-PC', conversation: 'chat-a' }, async () => { sent++; return { content: [{ type: 'text', text: 'ok' }] } }, { companies, desk })
  assert.match((await go('你好')).content[0].text, /没有发出去/); assert.equal(sent, 0)
  assert.equal((await go('你好')).content[0].text, 'ok'); assert.equal(sent, 1)
  // A hosted company: nobody keeps it for later.
  drop = 'external.end'; const left = (await go('再见', { ...client, store: async () => { throw Object.assign(new Error('连不上'), { code: 'OFFLINE' }) } })).content.at(-1).text
  const [given] = /\{.*\}/.exec(left); drop = undefined; assert.match(await b.company(JSON.parse(given)).then(answer => `${answer.error} ${answer.said}`), /^false/); assert.equal((await go('再见')).content[0].text, '这个已经做成过了，没有再做一遍。')
})

test('编号里夹着别的东西的活不收：它要写进命令和钩子里', async t => {
  const b = await bench(t, { start: false }); let given = [{ id: 'run:x', type: 'run', run: 'r1; rm -rf ~', key: 'k', task: { id: 'LX-1', title: 'a' }, prompt: 'a' }]; const done = []
  const desk = await b.open({ places: async () => [{ id: 'hosted', name: '托管', async ask(body) { done.push(...body.done ?? []); await pause(20); const items = given; given = []; return { items } } }] }); t.after(() => desk.close())
  await until('答了', () => done.length); assert.equal(done[0].ok, false); assert.deepEqual(desk.actions.work().waiting, [])
})

test('交的先存下了，公司那边和这边又都重启：不当成没人做，等存下的送到，不重派', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); const { work } = await first
  b.off(true); assert.match((await b.company({ action: 'task.result', run: `${work.run}.${work.key}`, result: DONE })).said, /已存下/); await b.again()
  const wait = new AbortController(), next = client.wait({ conversation: 'chat-a' }, wait.signal); b.off(false); await pause(700)
  const { runs } = await c.task('LX-1'); assert.equal(runs.length, 1); assert.equal(runs[0].live, true)
  const { params, run } = b.stored.pop(); await b.companies.request(c.id, { action: 'task.result', params, run }); assert.equal(await c.state('LX-1'), 'accepting'); wait.abort(); assert.deepEqual(await next, { gone: true })
})

test('活已经交出来，可是它的程序先放弃了那次等待：同一个对话再来等，拿到的是全文', async t => {
  const b = await bench(t), { c, client } = b, first = client.wait({ conversation: 'chat-a' }); await b.hire(); await c.give('云上'); const { work } = await first
  const said = await b.online_({}); assert.match(said, /还在你手上/); assert.ok(said.includes(work.text)); assert.doesNotMatch(await b.online_({}), /还在你手上/)
})

test('等活的程序换了（另一个版本把它叫停了）：先来等的那个再连上，也不把后来的挤掉', async t => {
  const b = await bench(t), { c, client, home } = b, stop = AbortSignal.timeout(4000), older = client.wait({ conversation: 'chat-a' }, stop); await b.hire(); await pause(50)
  const other = deskClient({ home, version: 'other', here: async () => b.open({ version: 'other' }).then(desk => { t.after(() => desk.close()); return desk }), startMs: 10 }), newer = other.wait({ conversation: 'chat-b' }, stop)
  assert.deepEqual(await older, { replaced: true, here: true }); await c.give('云上'); assert.equal((await newer).work?.task.id, 'LX-1')
})
