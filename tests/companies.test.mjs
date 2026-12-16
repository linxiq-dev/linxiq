// Backup, recovery and moving of the AI companies, as linxiq does it on its computers (products/linxiq-computer/company):
// their keys here and in the vault, the copies kept for other computers, what the pages and the command line ask. How a company
// comes back and moves, killed at every step: linxiq-remote tests/company-backup.test.mjs; between two whole linxiq:
// tests/companies-elsewhere.test.mjs there.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { changeKeys, createCompanyKeys } from '../products/linxiq-computer/company/keys.js'
import { companyText, runCompanyCli } from '../products/linxiq-computer/company/backup.js'
import { createSigner } from '../products/linxiq-computer/company/sign.js'
import { localKeeper } from '../products/linxiq-computer/vault.js'
import { pause, until } from './company-bench.mjs'
import { USER, cloud, crypto, opened, programOf, stateOf } from './company-cloud.mjs'

const ID = '5f16a03b-04bf-479a-8a76-ff9835a562f0', DAY = 86_400_000
const folderOf = t => { const dir = mkdtempSync(join(tmpdir(), 'linxiq-companies-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }
/** A vault both computers have open, as far as keys.js uses it. */
const sharedVault = () => { const items = {}; return { items, locked: false, isOpen() { return !this.locked }, async read(id) { return { value: items[id] } }, async update(id, merge) { return items[id] = structuredClone(merge(items[id])) } } }
const keysOn = (dir, name, vault) => createCompanyKeys({ folder: () => join(dir, name), vault: () => vault, keeper: localKeeper({ home: join(dir, name), platform: 'linux' }), vaultVersion: async () => 3 })

test('公司钥匙：本机一份，保险箱一份，另一台打开保险箱就拿得到；保险箱没打开，公司开不了', async t => {
  const dir = folderOf(t), vault = sharedVault(), desk = keysOn(dir, 'desk', vault), mac = keysOn(dir, 'mac', vault), key = Buffer.alloc(32, 1)
  vault.locked = true
  await assert.rejects(desk.keep(ID, key), { code: 'VAULT_LOCKED', message: /保险箱/ })
  assert.equal(existsSync(join(dir, 'desk', ID, 'key.json')), false)
  vault.locked = false
  await desk.keep(ID, key)
  assert.deepEqual(await desk.list(ID), [key]); assert.deepEqual(await mac.list(ID), []); assert.deepEqual(await mac.recover(ID), [key])
  // Started again, without the vault: this computer goes on by itself.
  vault.locked = true
  assert.deepEqual(await keysOn(dir, 'desk', vault).list(ID), [key])
  // Opened here by the person at another computer, who has put the key into the vault: here it need not be open.
  await mac.keep(ID, key, { given: true }); assert.deepEqual(await mac.list(ID), [key])
  await desk.forget(ID)
  assert.deepEqual(await keysOn(dir, 'desk', vault).list(ID), []); assert.ok(vault.items[`company.${ID}`], 'the vault keeps it')
  vault.locked = false; await desk.erase(ID); assert.deepEqual(vault.items[`company.${ID}`], { version: 1, company: ID, closed: true }); assert.deepEqual(await mac.recover(ID), [])
  await desk.give(ID, key); assert.deepEqual(await mac.recover(ID), [key], 'another begins under the same number')
})

test('换钥匙：新的先记在两处才用，中途断了接着用同一把；旧的再留七天', async t => {
  const dir = folderOf(t), vault = sharedVault(), keys = keysOn(dir, 'desk', vault), old = Buffer.alloc(32, 1)
  await keys.keep(ID, old)
  const next = await keys.next(ID)
  assert.equal(vault.items[`company.${ID}`].next, next.toString('base64url'), 'in the vault before anything is sealed with it')
  assert.deepEqual(await keysOn(dir, 'desk', vault).next(ID), next, 'killed in between: the same one')
  assert.deepEqual(await keys.list(ID), [old, next], 'the file may be under either')
  await keys.done(ID, next)
  assert.deepEqual(await keys.list(ID), [next, old]); assert.deepEqual(await keys.recover(ID), [next, old])
  const later = changeKeys(vault.items[`company.${ID}`], { keep: Buffer.alloc(32, 9).toString('base64url') }, Date.now() + 8 * DAY)
  assert.deepEqual([later.key, ...later.before.map(one => one.key)].map(key => Buffer.from(key, 'base64url')[0]), [9, next[0]])
  assert.equal(await keys.stamp(), 3)
  // Killed after the vault had a new one and before this computer did: what is used is what the vault has.
  vault.items[`company.${ID}`].next = Buffer.alloc(32, 5).toString('base64url')
  const other = await keysOn(dir, 'desk', vault).next(ID)
  assert.equal(vault.items[`company.${ID}`].next, other.toString('base64url'))
})

test('本人的签名钥匙：一台电脑一把，重开还是它', async t => {
  const dir = folderOf(t), keeper = localKeeper({ home: dir, platform: 'linux' }), make = () => createSigner({ file: join(dir, 'signer.json'), seal: bytes => keeper.keep(bytes), unseal: kept => keeper.take(kept), label: () => 'DESK-PC' }), first = await make().signer()
  assert.deepEqual(await make().signer(), first); assert.equal(first.label, 'DESK-PC')
})

const asPerson = { user: USER, agent: false, person: true, endpoint: 'other-client' }
/** A company on desk, what is in it, and how the pages see its backup. */
const tasksOf = async (pc, id) => (await pc.ask(id, 'task.list')).tasks.map(one => one.title).sort()
const add = (pc, id, title) => pc.ask(id, 'task.create', { title, description: '做' })
const synced = (pc, id, names) => until(`备份到 ${names.join('、')}`, async () => { const got = await pc.call('home.backup', { company: id }); return got.copies.length === names.length && got.copies.every(one => names.includes(one.name)) && got.behind === 0 && got.whole && got })
/** A move, or bringing back, as the page follows it. → { steps, checked | error } */
async function followed(pc, op, args) {
  const { job } = await pc.call(op, args), steps = []
  for (let after; ;) { const now = await pc.call('home.moving', { job, after }); steps.push(now.step); if (now.error || now.step === 'done') return { ...now, steps }; after = now.step }
}

test('替另一台电脑存备份：只能接在末尾，原样取回；旧机器的编号小了就不收；名字里混进路径的不收；Agent 不行', async t => {
  const c = cloud(t), pc = c.computer('lab'); c.companies.set(ID, { place: { device: 'desk' }, epoch: 2, people: 0, letters: [] }); await pc.start()
  const desk = { ...asPerson, person: false, identity: 'desk' }, ask = (act, more = {}) => pc.linxiq.device({ op: 'copy', act, company: ID, epoch: 2, ...more }, desk), data = Buffer.from('sealed').toString('base64')
  assert.deepEqual(await ask('list'), { items: [] })
  assert.deepEqual(await ask('append', { file: 'c.2.1.k', offset: 0, data }), { size: 6, taken: true })
  assert.deepEqual(await ask('append', { file: 'c.2.1.k', offset: 0, data }), { size: 6, taken: true })
  assert.deepEqual(await ask('append', { file: 'c.2.1.k', offset: 3, data }), { size: 6, taken: false })
  assert.equal(Buffer.from((await ask('read', { file: 'c.2.1.k', offset: 2, length: 99 })).data, 'base64').toString(), 'aled')
  assert.equal((await ask('append', { epoch: 1, file: 'c.1.9.k', offset: 0, data })).error.code, 'COMPANY_MOVED')
  for (const file of ['../../settings.json', 'epoch', 'c.2.1.k/../x', '']) assert.ok((await ask('append', { file, offset: 0, data })).error, file)
  await assert.rejects(pc.linxiq.device({ op: 'copy', act: 'list', company: '../x' }, asPerson), { code: 'INVALID' })
  await assert.rejects(ask('wipe'), { code: 'INVALID' })
  for (const op of ['copy', 'look', 'how', 'take', 'home.backup', 'home.keepOn', 'home.confirm']) {
    await assert.rejects(pc.linxiq.device({ op, act: 'list', company: ID }, { ...asPerson, agent: true }), { code: 'NOT_ALLOWED' }, op)
    await assert.rejects(pc.linxiq.device({ op, act: 'list', company: ID }, { ...asPerson, user: 'u-other' }), { code: 'NOT_ALLOWED' }, op)
  }
  // What its owner decides takes their window, not just any program of theirs.
  for (const op of ['take', 'home.keepOn', 'home.confirm']) await assert.rejects(pc.linxiq.device({ op, company: ID }, { ...asPerson, person: false }), { code: 'NOT_ALLOWED' }, op)
  // Another computer of theirs, where Agents may have the run of it, reads what is sealed and touches nothing; from the moment
  // the company is on it, it writes.
  for (const act of ['append', 'drop', 'forget']) await assert.rejects(pc.linxiq.device({ op: 'copy', act, company: ID, epoch: 99, file: 'c.99.1.k', offset: 0, data, files: ['c.2.1.k'] }, { ...desk, identity: 'rented' }), { code: 'NOT_ALLOWED' }, act)
  assert.equal((await pc.linxiq.device({ op: 'copy', act: 'list', company: ID }, { ...desk, identity: 'rented' })).items.length, 1)
  Object.assign(c.companies.get(ID), { place: { device: 'rented' }, epoch: 3 }); assert.equal((await pc.linxiq.device({ op: 'copy', act: 'append', company: ID, epoch: 3, file: 'c.3.1.k', offset: 0, data }, { ...desk, identity: 'rented' })).taken, true)
  Object.assign(c.companies.get(ID), { place: { device: 'desk' }, epoch: 4 }); await ask('drop', { epoch: 4, files: ['c.2.1.k', 'c.3.1.k'] })
  assert.deepEqual(await ask('list'), { items: [] })
})

test('接不接得了当场答：保险箱没打开的、由小帮手保管的，都先说清楚，公司不会先关掉', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const id = await opened(c, desk), { pid } = programOf(desk, id); c.open = false
  const refused = await followed(desk, 'home.move', { company: id, to: { device: 'lab' } }); assert.equal(refused.error.code, 'VAULT_LOCKED'); assert.match(refused.error.message, /lab 上的保险箱没打开/)
  c.open = true; c.guarded = true
  assert.equal((await followed(desk, 'home.move', { company: id, to: { device: 'lab' } })).error.code, 'VAULT_CONFIRM')
  const { device } = lab.linxiq; lab.linxiq.device = async () => { throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' }) }
  assert.match((await followed(desk, 'home.move', { company: id, to: { device: 'lab' } })).error.message, /那台电脑上的灵栖太旧/); lab.linxiq.device = device
  // At that computer the person types their password, and then it comes.
  await assert.rejects(lab.call('home.move', { company: id, to: { device: 'lab' } }), { code: 'PASSWORD_NEEDED' }); await assert.rejects(lab.call('home.restore', { company: id }), { code: 'PASSWORD_NEEDED' })
  assert.equal(programOf(desk, id).pid, pid, 'nothing was closed for it')
  assert.equal((await followed(lab, 'home.move', { company: id, to: { device: 'lab' }, password: '错的' })).error.code, 'PASSWORD_INVALID')
  assert.equal((await followed(lab, 'home.move', { company: id, to: { device: 'lab' }, password: c.guarded_password })).step, 'done')
})

test('两家公司同时搬到装了小帮手的 Mac：各用各的密码；命令行写这台电脑自己的名字，也先要密码', async t => {
  const c = cloud(t), desk = c.computer('desk'), mac = c.computer('mac'); await desk.start(); await mac.start(); const ids = [await opened(c, desk), await opened(c, desk)]; c.guarded = true
  const asks = [], means = { audit() {}, confirmStep: async step => { asks.push(step) } }; assert.deepEqual(await mac.linxiq.command({ op: 'move', which: ids[0], to: 'mac' }, means), { needs: 'password' }); assert.equal(asks.length, 0)
  const got = await Promise.all(ids.map((company, n) => followed(mac, 'home.move', { company, to: { device: 'mac' }, password: n ? '错的' : c.guarded_password })))
  assert.deepEqual(got.map(one => one.error?.code ?? one.step), ['done', 'PASSWORD_INVALID']); assert.deepEqual(ids.map(id => c.companies.get(id).place.device), ['mac', 'desk'])
})

test('上一次没搬成的话，不会算到这一次头上；没办完的说没办完，连上了马上自己接着办', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const id = await opened(c, desk), move = () => followed(desk, 'home.move', { company: id, to: { device: 'lab' } }), { ask } = c; await add(desk, id, '一'); await synced(desk, id, ['灵栖服务器'])
  const meddle = check => { c.ask = async (who, from, method, path, ...rest) => { if (who === lab) await check(method, path); return ask(who, from, method, path, ...rest) } }
  meddle((method, path) => { if (/\/want$/.test(path)) throw Object.assign(new Error('这次不行'), { code: 'INVALID', status: 400 }) }); assert.match((await move()).error.message, /这次不行/)
  // The Server takes its time: meanwhile the other computer still says what it last said.
  let first = true; meddle(async (method, path) => { if (first && method === 'GET' && path.endsWith(id)) { first = false; await pause(1500) } }); const again = await move(); assert.equal(again.step, 'done', JSON.stringify(again))

  // It is this computer's already, and then the line goes: it says so, and goes on as soon as there is one.
  await synced(lab, id, ['灵栖服务器']); await lab.stop(); let cut = false
  c.ask = async (who, from, method, path, ...rest) => { if (cut && who === desk) throw Object.assign(new Error('连不上灵栖服务器'), { code: 'SERVER_AWAY' }); const got = await ask(who, from, method, path, ...rest); if (who === desk && path.endsWith('/move')) cut = true; return got }
  const back = await followed(desk, 'home.restore', { company: id }); assert.equal(back.error.code, 'UNFINISHED'); assert.match(back.error.message, /自己接着办/)
  cut = false; c.ask = ask; await desk.linxiq.sync(); await until('接着开了', () => stateOf(desk, id).open, 900); assert.deepEqual(await tasksOf(desk, id), ['一'])
})

test('搬到另一台，在那边卡住了：不让人一直等，说它自己会接着办；后来真的办完', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const id = await opened(c, desk), { ask } = c; await add(desk, id, '一'); await synced(desk, id, ['灵栖服务器']); let stuck = false
  c.ask = async (who, from, method, path, ...rest) => { if (stuck && who === lab && /company-backup/.test(path)) throw Object.assign(new Error('连不上灵栖服务器'), { code: 'SERVER_AWAY' }); const got = await ask(who, from, method, path, ...rest); if (who === lab && path.endsWith('/move')) stuck = true; return got }
  const got = await followed(desk, 'home.move', { company: id, to: { device: 'lab' } }); assert.equal(got.error.code, 'UNFINISHED', JSON.stringify(got)); assert.match(got.error.message, /那台电脑上还没办完/)
  stuck = false; await until('办完了', () => stateOf(lab, id).open); assert.deepEqual(await tasksOf(desk, id), ['一'])
})

test('要搬去的那台刚重启过，原来那条线其实已经断了：换一条再问，只接一次，不让人干等', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const id = await opened(c, desk); await synced(desk, id, ['灵栖服务器']); const { device } = lab.linxiq, asked = []
  // The first request arrives, and its answer does not; nor does anything else on that line.
  lab.linxiq.device = async (params, ...rest) => { asked.push(params.op); if (params.op === 'take' && !lab.begun) { lab.begun = 2; await device(params, ...rest); return new Promise(() => {}) } return device(params, ...rest) }
  const from = Date.now(), got = await followed(desk, 'home.move', { company: id, to: { device: 'lab' } }); assert.equal(got.step, 'done', JSON.stringify(got)); assert.ok(Date.now() - from < 20_000)
  assert.equal(asked.filter(op => op === 'take').length, 2); assert.equal(c.companies.get(id).epoch, 2); assert.ok(!lab.logs.some(line => /没有搬过来/.test(line)), lab.logs.join('\n'))
})

test('删公司时，存备份的那台没有回音：不因为它删不掉', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const id = await opened(c, desk); await desk.call('home.keepOn', { company: id, device: 'lab' }); await synced(desk, id, ['灵栖服务器', 'lab'])
  lab.hung = true; const from = Date.now(); await desk.call('home.close', { company: id }); assert.ok(Date.now() - from < 10_000); assert.equal(c.companies.size, 0); assert.equal(stateOf(desk, id).state, undefined)
})

test('页面上的备份和搬家：一步步报到哪了，搬完说核对了什么；在哪台电脑上点都行；搬走以后接着往原来那台备份', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'), lap = c.computer('lap'); for (const pc of [desk, lab, lap]) await pc.start()
  const id = await opened(c, desk); await add(desk, id, '一')
  await synced(desk, id, ['灵栖服务器'])
  await assert.rejects(desk.call('home.keepOn', { company: id, device: 'desk' }), { code: 'INVALID' }); await assert.rejects(desk.call('home.keepOn', { company: id, device: 'nobody' }), { code: 'NOT_FOUND' })
  // Chosen from the laptop, which holds nothing: the computer with the company does it.
  await lap.call('home.keepOn', { company: id, device: 'lab' })
  for (const pc of [desk, lap]) assert.deepEqual((await synced(pc, id, ['灵栖服务器', 'lab'])).also, { id: 'lab', name: 'lab' })

  const { pid } = programOf(desk, id), went = await followed(desk, 'home.move', { company: id, to: { device: 'lab' } })
  assert.equal(went.step, 'done', JSON.stringify(went)); assert.match(went.checked, /\d+ 条改动逐条核对过/)
  assert.throws(() => process.kill(pid, 0), 'its program here has ended'); assert.equal(stateOf(desk, id).state, 'gone')
  // Asked at any computer it is the same company, at once.
  for (const pc of [desk, lab, lap]) assert.deepEqual(await tasksOf(pc, id), ['一'], pc.id)
  assert.deepEqual((await desk.call('home.companies')).items.map(one => [one.name, one.place.name]), [['示例公司', 'lab']])
  const after = await synced(lab, id, ['灵栖服务器', 'desk']); assert.equal(after.old, 'desk'); assert.deepEqual(after.also, { id: 'desk', name: 'desk' }, 'copied to the one it came from')

  // Sent on from the laptop; then the copies left behind may go, also that of the time before.
  const on = await followed(lap, 'home.move', { company: id, to: { device: 'desk' } }); assert.equal(on.step, 'done', JSON.stringify(on))
  await add(lap, id, '二'); assert.deepEqual(await tasksOf(desk, id), ['一', '二']); assert.equal((await lap.call('home.backup', { company: id })).old, 'lab')
  const files = pc => readdirSync(join(pc.home, 'companies'), { recursive: true }).filter(name => name.includes(id) && /\.db$/.test(name)).map(name => basename(name)).sort()
  assert.deepEqual([files(desk), files(lab)], [['company.db', 'company.epoch-1.db'], ['company.epoch-2.db']])
  await lap.call('home.dropOld', { company: id }); await until('lab 那份也删了', () => files(lab).length === 0); assert.deepEqual(files(desk), ['company.db'])
  assert.equal((await desk.call('home.backup', { company: id })).old, undefined)
  await assert.rejects(desk.call('home.moving', { job: 'nothing' }), { code: 'NOT_FOUND' })

  // Closed for good, from a computer it was never on: nothing of it stays anywhere.
  assert.ok(readdirSync(join(lab.home, 'company-copies'), { recursive: true }).some(name => name.includes(id)))
  await lap.call('home.close', { company: id })
  for (const pc of [desk, lab, lap]) for (const folder of ['companies', 'company-copies']) if (existsSync(join(pc.home, folder))) assert.equal(readdirSync(join(pc.home, folder), { recursive: true }).some(name => name.includes(id)), false, `${pc.id} ${folder}`)
  assert.equal(c.vault.get(`company.${id}`).key, undefined)
})

test('那台电脑坏了：页面说它不在线、能在这台接着开；点一下就开，说清缺没缺；它回来，多做的几条只给页面看，命令行只说有几条', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const id = await opened(c, desk); await add(desk, id, '一'); await synced(desk, id, ['灵栖服务器'])
  // It goes on alone for a moment, its line cut.
  const { ask } = c; c.ask = (who, ...rest) => who === desk && desk.cut ? Promise.reject(new TypeError('fetch failed')) : ask(who, ...rest)
  desk.cut = true; await add(desk, id, '不给别人看的事'); await desk.stop()
  const away = await lab.call('home.backup', { company: id }); assert.deepEqual([away.rescue, away.copies], [true, []]); assert.match(away.away, /不在线|连不上/)
  const back = await followed(lab, 'home.restore', { company: id }); assert.equal(back.step, 'done', JSON.stringify(back)); assert.match(back.checked, /恢复到第 \d+ 条/)
  assert.deepEqual(await tasksOf(lab, id), ['一']); assert.equal((await synced(lab, id, ['灵栖服务器'])).old, 'desk')
  // Signed here from now on, without being registered by the old one.
  const look = await lab.call('preview', { company: id, action: 'signer.add', params: { kind: 'device', publicKey: 'another', label: '书房' } }); assert.ok(await lab.call('sign', { company: id, ...look }))
  desk.cut = false; await desk.start(); await until('旧的停下了', () => stateOf(desk, id).stray !== undefined)
  assert.equal(programOf(desk, id), undefined); assert.deepEqual(await tasksOf(desk, id), ['一'], 'the window there shows the one that counts')
  const { stray } = await desk.call('home.backup', { company: id }); assert.equal(stray.count, 1); assert.deepEqual(stray.records.map(one => one.task), ['LX-2'])
  const status = await desk.linxiq.command({ op: 'status' }, {}); assert.equal(status.companies[0].here.stray.count, 1); assert.equal(JSON.stringify(status).includes(stray.records[0].text), false)
  assert.equal(JSON.stringify(await lab.linxiq.device({ op: 'how', company: id }, { ...asPerson, person: false })).includes(stray.records[0].text), false)
  await desk.call('home.dropOld', { company: id }); assert.equal(stateOf(desk, id).state, 'left')
})

test('公司的文件坏了：在这台上用备份接着开；程序一直没停过的，别处写的信照样收到', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk); await add(lap, id, '一'); await synced(desk, id, ['灵栖服务器']); await desk.stop()
  for (const name of readdirSync(join(desk.home, 'companies'))) for (const end of ['', '-wal', '-shm']) rmSync(join(desk.home, 'companies', name, id, `company.db${end}`), { force: true })
  await desk.start(); await until('说不见了', () => stateOf(desk, id).trouble?.code === 'DAMAGED')
  assert.deepEqual(await lap.ask(id, 'task.create', { title: '二', description: '做' }), { queued: true })
  const got = await lap.call('home.backup', { company: id }); assert.equal(got.rescue, true); assert.match(got.trouble, /不见了.*恢复/)
  const back = await followed(desk, 'home.restore', { company: id }); assert.equal(back.step, 'done', JSON.stringify(back))
  await until('信也到了', async () => (await tasksOf(desk, id).catch(() => [])).length === 2, 20_000); assert.deepEqual(await tasksOf(lap, id), ['一', '二'])
})

test('公司换钥匙：在开着它的那个程序里换，程序被杀掉也只换一次；先前封好的信照样打得开，备份跟着换', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk), item = () => c.vault.get(`company.${id}`), home = await desk.linxiq.here.home(id), seen = []; await add(desk, id, '一'); await synced(desk, id, ['灵栖服务器'])
  const keyOf = () => item().key, head = { id: randomUUID(), expires: Date.now() + 60_000 }, { mail } = c.companies.get(id), was = keyOf()
  const letter = { ...head, from: { kind: 'device', window: true, user: USER, device: 'lap', endpoint: 'lap-client', key: lap.client.publicKey }, sealed: crypto.sealLetter({ company: id, ...head }, mail.key, { from: 'lap-client', privateKey: lap.client.privateKey }, { as: 'window', action: 'task.create', params: { title: '换之前封的', description: '做' } }) }
  const { pid } = programOf(desk, id); await home.rekey()
  assert.equal(programOf(desk, id).pid, pid, 'the same program goes on'); assert.notEqual(keyOf(), was); assert.notEqual(c.companies.get(id).mail.key, mail.key)
  const one = c.companies.get(id); one.letters.push({ ...letter, seq: ++one.seq }); one.wake?.()
  await until('旧信收下了', async () => (await tasksOf(desk, id)).length === 2)
  // The vault has other keys now (a computer was taken out of it): the company follows by itself. Killed right in the middle.
  for (let round = 0; round < 3; round++) {
    const before = keyOf(), changed = home.rekey(); changed.catch(() => {})
    await pause(round * 15); const program = programOf(desk, id); try { process.kill(program?.pid, 'SIGKILL') } catch { /* between two */ }
    await changed; assert.notEqual(keyOf(), before); seen.push(keyOf()); assert.equal((await tasksOf(desk, id)).length, 2 + round); await add(desk, id, `第 ${round} 次`)
  }
  assert.equal(new Set(seen).size, 3); await synced(desk, id, ['灵栖服务器'])
  await until('备份都用最后一把', () => new Set([...c.companies.get(id).files.keys()].filter(name => /^[wc]/.test(name)).map(name => name.split('.').at(-1))).size === 1)
  await desk.stop(); const back = await followed(lap, 'home.restore', { company: id }); assert.equal(back.step, 'done', JSON.stringify(back)); assert.equal((await tasksOf(lap, id)).length, 5)
})

test('开公司的半路上服务器没了回音：说清楚，不用再开一次；它回来公司自己开张，只有一家', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start(); const { ask } = c
  for (const when of ['before', 'after']) {
    c.ask = async (who, from, method, path, ...rest) => { if (c.cut || path === '/api/v1/companies' && method === 'POST') { if (!c.cut && when === 'after') await ask(who, from, method, path, ...rest); c.cut = true; throw new TypeError('fetch failed') } return ask(who, from, method, path, ...rest) }
    await assert.rejects(opened(c, desk), { code: 'OFFLINE', message: /不用再开一次/ })
    c.ask = ask; c.cut = false
    const [{ id }] = await until('自己开张', async () => { const { items } = await desk.call('home.companies'); return items.length === 1 && stateOf(desk, items[0].id).open && items })
    assert.equal((await desk.ask(id, 'company.get')).name, '示例公司'); await desk.call('home.close', { company: id })
  }
})

test('刚登录时几处同时来问、断线马上又连上：公司只开一份，不会自己和自己抢文件', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start(); const id = await opened(c, desk)
  for (let n = 0; n < 3; n++) { void desk.linxiq.here.home(id).then(home => home.look()); desk.signedOut = true; void desk.linxiq.sync(); desk.signedOut = false; await Promise.all([desk.linxiq.sync(), desk.linxiq.here.home(id), desk.linxiq.sync()]) }
  await until('开着', () => stateOf(desk, id).open); assert.equal(stateOf(desk, id).trouble, undefined); assert.equal(desk.linxiq.here.homes().length, 1); assert.ok(!desk.logs.some(line => /另一个程序/.test(line)), desk.logs.join('\n'))
})

test('另一台电脑不通：备份那一处写明差几条，不耽误服务器那一处（状态的文字）', () => {
  const at = Date.parse('2026-12-16T13:05:00Z')
  const text = companyText({ keeps: [], companies: [{ id: ID, name: '示例公司', place: { here: true, device: 'd' }, here: { state: 'here', open: true, backup: [{ name: '灵栖服务器', seq: 12, behind: 0, copies: 2, syncedAt: at, wholeAt: at },
    { name: 'MacBook', seq: 9, behind: 3, copies: 1, syncedAt: at, wholeAt: at, error: { message: '连不上' } }], stray: { count: 2, from: { seq: 8, at }, to: { seq: 9, at }, } }, left: { place: { device: 'x' }, name: 'DESK-PC', epoch: 1 } }] })
  for (const part of [/示例公司/, /备份到灵栖服务器：第 12 条，一条不差；最后一次 2026\/12\/16 21:05:00/, /备份到MacBook：没传上（连不上），差 3 条/, /2 条改动别处没有（第 8 到第 9 条/, /原来那份还留在DESK-PC/]) assert.match(text, part)
})

test('linxiq company：写错了给用法；要本人同意的先说；装了小帮手的 Mac 再问一次密码', async () => {
  const asked = [], said = [], run = (args, answers) => runCompanyCli({ args, print: line => said.push(line), password: async () => 'typed', request: async params => { asked.push(params); return answers.shift() } }), none = { companies: [] }
  assert.equal(await run(['move', '示例公司'], []), 1); assert.equal(await run(['sell'], []), 1); assert.equal(asked.length, 0); assert.match(said[0], /company move/)
  assert.equal(await run([], [none]), 0); assert.deepEqual(asked.at(-1), { op: 'status', which: undefined })
  assert.equal(await run(['move', '示例公司', '--to', 'MacBook'], [none]), 0)
  assert.deepEqual(asked.at(-1), { op: 'move', which: '示例公司', to: 'MacBook' }); assert.match(said.at(-2), /本人同意/)
  assert.equal(await run(['restore', '示例公司'], [{ needs: 'password' }, none]), 0)
  assert.equal(asked.at(-1).password, 'typed'); assert.equal(asked.at(-2).password, undefined)
  assert.equal(await run(['backup', '--whole'], [{ places: [{ name: '灵栖服务器', error: { message: '连不上' }, behind: 4 }] }]), 1)
  assert.deepEqual(asked.at(-1), { op: 'backup', which: undefined, whole: true }); assert.match(said.at(-1), /差 4 条/)
  assert.equal(await run(['backup', '--on', 'off'], [{ copies: [] }]), 0); assert.equal(asked.at(-1).on, null)
  await assert.rejects(run(['status'], [null]), /没有在这台电脑上运行/)
})

test('服务器不通：状态照样说得出这台电脑知道的；没登录就说没登录', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start(); const status = () => desk.linxiq.command({ op: 'status' }, {})
  assert.deepEqual(await status(), { companies: [], keeps: [] })
  const id = await opened(c, desk); c.up = false
  const { away, companies } = await status(); assert.ok(away.code); assert.deepEqual(companies.map(one => [one.id, one.here.open]), [[id, true]])
  desk.signedOut = true; await desk.linxiq.sync(); await assert.rejects(status(), { code: 'AUTH_REQUIRED' })
})

test('linxiq company 那头：要本人点头的先问，没点头什么都不做；做的是点头时说的那一家', async t => {
  const c = cloud(t), desk = c.computer('desk'), lab = c.computer('lab'); await desk.start(); await lab.start()
  const asked = [], audits = [], means = { audit: entry => audits.push(entry.event), confirmStep: async step => { asked.push(step); if (!means.yes) throw Object.assign(new Error('没有同意'), { code: 'DENIED' }) } }, run = params => desk.linxiq.command(params, means)
  await assert.rejects(run({ op: 'create', name: '示例公司' }), { code: 'DENIED' }); assert.equal(c.companies.size, 0)
  means.yes = true; const { id } = await run({ op: 'create', name: '示例公司' }); await synced(desk, id, ['灵栖服务器']); means.yes = false
  for (const params of [{ op: 'restore' }, { op: 'move', to: 'lab' }, { op: 'confirm' }, { op: 'keepOn', on: 'lab' }]) { await assert.rejects(run(params), { code: 'DENIED' }, params.op); assert.match(asked.at(-1).title, /示例公司/) }
  assert.equal(c.companies.get(id).epoch, 1); assert.deepEqual(audits, ['company-create'])
  means.yes = true
  assert.equal((await run({ op: 'backup', which: '示例', whole: true }).catch(error => error)).code, 'NOT_FOUND'); assert.equal((await run({ op: 'backup', which: '示例公司', whole: true })).places[0].behind, 0)
  await run({ op: 'keepOn', on: 'lab' }); await synced(desk, id, ['灵栖服务器', 'lab'])
  const { companies: [moved] } = await run({ op: 'move', which: id.slice(0, 8), to: 'lab' }); assert.equal(moved.place.device, 'lab'); assert.ok(programOf(lab, id)); assert.equal(moved.left.place.device, 'desk')
  await run({ op: 'move', to: 'here' }); assert.ok(programOf(desk, id)); await run({ op: 'confirm' }); await until('另一台也清了', () => stateOf(lab, id).state === 'left')
  await assert.rejects(run({ op: 'sell' }), /linxiq company status/)
})
