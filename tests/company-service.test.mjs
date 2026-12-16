// The company's program on this computer (company/service.js, program.mjs): real processes and a real file, ended in every way.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { startCompany } from '../products/linxiq-computer/company/service.js'

const windows = process.platform === 'win32'
const OWNER = { kind: 'person', user: 'u-olive' }, create = { id: 'co-demo', name: '示例公司', owner: { user: 'u-olive', name: '阿榄' }, signer: { kind: 'device', publicKey: 'demo', label: '示例' } }
const until = async (check, what, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end;) { const value = await check(); if (value) return value; await pause(20) } throw new Error(`timed out: ${what}`) }
function setUp(t, more = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-company-')), logs = [], key = randomBytes(32), file = join(dir, 'company.db')
  const start = (options = {}) => startCompany({ file, key, log: line => logs.push(line), pauses: [50, 100], ...more, ...options })
  const all = []
  t.after(async () => { await Promise.all(all.map(one => one.close())); rmSync(dir, { recursive: true, force: true }) })
  return { dir, logs, key, file, start: options => { const one = start(options); all.push(one); return one } }
}
const ask = (company, action, params = {}, id) => company.handle({ actor: OWNER, action, params, ...(id ? { id } : {}) })

test('killed in the middle: it comes back by itself, what was asked is done once, nothing is lost', async t => {
  const { start, logs } = setUp(t), company = start({ create })
  await company.ready(); await company.begin()
  for (let round = 0; round < 5; round++) {
    const asked = Promise.all(Array.from({ length: 20 }, (_, at) => ask(company, 'task.create', { title: `第 ${round}-${at} 件`, description: '做一下' }, `r${round}-${at}`)))
    await pause(round * 3)
    process.kill(company.pid, 'SIGKILL')
    const made = await asked
    assert.equal(new Set(made.map(one => one.task.id)).size, 20)
    // The answer was lost, perhaps: asked again it is the same task.
    assert.equal((await ask(company, 'task.create', { title: `第 ${round}-0 件`, description: '做一下' }, `r${round}-0`)).task.id, made[0].task.id)
  }
  assert.equal((await ask(company, 'task.list', { limit: 200 })).tasks.length, 100)
  assert.ok(logs.some(line => /重新启动/.test(line)))
})

test('what the company asks of its host, and what the host answers; changes are heard', async t => {
  const told = [], { start } = setUp(t), company = start({ create, host: { async notify(given) { told.push(given) }, async unnotify() {}, async verify() { return { ok: false } } } }), changes = []
  company.on('change', change => changes.push(change))
  await company.ready(); await company.begin()
  const { member } = await ask(company, 'member.propose', { name: '小例', role: '示例', description: '看一看', reach: { by: 'online', identity: 'a-1' } })
  await until(() => told.length, 'the person is told')
  assert.equal(told[0].kind, 'approval'); assert.equal(told[0].user, 'u-olive')
  assert.ok(changes.some(({ kinds }) => kinds.includes('members'))); assert.ok(changes.every(({ seq }, at) => !at || seq > changes[at - 1].seq))
  await assert.rejects(ask(company, 'member.approve', { member: member.id, yes: true }), { code: 'APPROVAL_NEEDED' })
  await assert.rejects(ask(company, 'task.update', { task: 'LX-9', version: 1 }), error => typeof error.code === 'string' && /[一-鿿]/.test(error.message))
})

test('text from a web page, with the line ends only JavaScript knows: it arrives whole, and the program lives', async t => {
  const { start, logs } = setUp(t), company = start({ create }), title = '第一行\u2028第二行', description = '一\u2029二\r三'
  await company.ready(); const { pid } = company, { task } = await ask(company, 'task.create', { title, description: `${description}${'长'.repeat(15_000)}` })
  assert.ok((await ask(company, 'task.get', { task: task.id })).task.description.startsWith(description)); assert.equal(company.pid, pid); assert.deepEqual(logs, [])
})

test('killed after it wrote and before it said so: whoever watches hears that something changed', async t => {
  const { start, file, key } = setUp(t), company = start({ create }), changes = []
  await company.ready(); await company.begin()
  const { pid } = company; process.kill(pid, 'SIGKILL')
  // What the old one had written last, unknown to everybody.
  const { createCompany } = await import('../core/sdk/company/company.js')
  for (;;) { try { const core = await createCompany({ file, key }); await core.handle({ actor: OWNER, action: 'task.create', params: { title: '没说出来的', description: '做' } }); await core.close(); break } catch (error) { if (error.code !== 'BUSY') throw error; await pause(5) } }
  company.on('change', change => changes.push(change))
  await until(() => changes.length, 'told after the restart'); const { seq } = await company.changes({ limit: 1 })
  assert.deepEqual(changes.at(-1), { seq, kinds: [] }); assert.ok(seq > 1)
})

test('a program that grows over its limit, or no longer answers, is started again', async t => {
  const { start, logs } = setUp(t), small = start({ create, limitMb: 1 })
  await small.ready(); const first = small.pid
  await small.begin()
  await until(() => small.pid && small.pid !== first, 'started again'); assert.ok(logs.some(line => /超过 1 MB/.test(line)))
  await small.close()
  if (windows) return // Nothing there holds a process still.
  const hung = start({ silentMs: 400 })
  await hung.ready(); await hung.begin(); const pid = hung.pid
  process.kill(pid, 'SIGSTOP')
  await until(() => hung.pid && hung.pid !== pid, 'ended and started again')
  assert.equal((await ask(hung, 'company.get')).name, '示例公司'); await hung.close()
  // Also one that hangs before it has opened.
  const stuck = start({ silentMs: 2_000 }), before = stuck.pid; process.kill(before, 'SIGSTOP')
  await stuck.ready(); assert.notEqual(stuck.pid, before)
})

test('a wrong key, a damaged file, a second program: said as they are, not tried for ever', async t => {
  const { start, file, dir } = setUp(t), company = start({ create })
  await company.ready()
  const second = start({ waitMs: 500 })
  await assert.rejects(second.ready(500), { code: 'OFFLINE' }); await second.close()
  await company.close()
  const wrong = start({ key: randomBytes(32) })
  await assert.rejects(wrong.ready(), { code: 'BAD_KEY' }); assert.equal(wrong.state, 'broken')
  await pause(300); assert.equal(wrong.pid, undefined, 'no program left')
  writeFileSync(join(dir, 'other.db'), 'this is no database at all, and long enough to be looked at as one'.repeat(40))
  await assert.rejects(start({ file: join(dir, 'other.db') }).ready(), { code: 'DAMAGED' })
  await assert.rejects(start({ file: join(dir, 'bad.db'), create: { ...create, name: '' } }).ready(), { code: 'INVALID' })
  assert.ok(file)
})

test('killed while the key is changed, at any moment: changed once, and it opens with the new one alone', async t => {
  const { start, file, key } = setUp(t, { pauses: [20] }), company = start({ create }); await company.ready(); await company.begin()
  for (let n = 0; n < 30; n++) await ask(company, 'task.create', { title: `第 ${n} 件`, description: '做'.repeat(200) })
  let last = key, between = 0
  for (let at = 0; at < 24; at++) {
    const next = randomBytes(32), changed = company.rekey(next), { pid } = company; changed.catch(() => {}); await pause(at); process.kill(pid, 'SIGKILL'); await changed
    // The journal begins with the change of key: once for each.
    const { changes } = await company.changes({ after: 0, limit: 200 }), { seq } = await company.changes({ limit: 1 }); assert.ok(changes.length <= 3, `${changes.length} lines`); between += company.pid !== pid; assert.ok(seq > 30 + at)
    last = next
  }
  assert.equal(between, 24); assert.equal((await ask(company, 'task.list', { limit: 200 })).tasks.length, 30); await company.close()
  await assert.rejects(start({ key }).ready(), { code: 'BAD_KEY' }); const again = start({ file, key: last }); await again.ready(); assert.equal((await ask(again, 'company.get')).name, '示例公司')
})

test('killed after the file has the new key and before that was said: it goes on with the new one', { skip: windows && 'nothing there holds a process still' }, async t => {
  const { start, file, key } = setUp(t, { pauses: [400] }), company = start({ create }), next = randomBytes(32), { createCompany } = await import('../core/sdk/company/company.js'); await company.ready(); await company.begin()
  const { pid } = company; process.kill(pid, 'SIGSTOP'); const changed = company.rekey(next); changed.catch(() => {}); process.kill(pid, 'SIGKILL')
  for (;;) try { const core = await createCompany({ file, key }); await core.rekey(next); await core.close(); break } catch (error) { if (error.code !== 'BUSY') throw error; await pause(5) }
  await changed; assert.equal((await ask(company, 'company.get')).name, '示例公司'); assert.equal((await company.changes({ after: 0 })).changes.filter(one => one.seq > 1).length, 1, 'changed once')
})

test('its file breaks while it is open: whoever has it open hears that it cannot be opened any more', async t => {
  const lost = [], { start, file } = setUp(t), company = start({ create, lost: error => lost.push(error.code) }); await company.ready(); await company.begin(); const { pid } = company
  process.kill(pid, 'SIGKILL'); for (const end of ['-wal', '-shm']) rmSync(file + end, { force: true, maxRetries: 40, retryDelay: 25 }); writeFileSync(file, 'this is no database at all, and long enough to be looked at as one'.repeat(40))
  await until(() => lost.length, 'told'); assert.deepEqual(lost, ['DAMAGED'])
})

test('closed: the program ends, and so does one whose linxiq went away', async t => {
  const { start, file, key } = setUp(t), company = start({ create })
  await company.ready(); const { pid } = company
  await company.close()
  assert.throws(() => process.kill(pid, 0)); await assert.rejects(ask(company, 'company.get'), { code: 'CLOSED' })
  const parent = spawn(process.execPath, ['--input-type=module', '-e', `import { startCompany } from ${JSON.stringify(new URL('../products/linxiq-computer/company/service.js', import.meta.url).href)}
const company = startCompany({ file: process.argv[1], key: Buffer.from(process.argv[2], 'hex') }); await company.ready(); console.log(company.pid); setInterval(() => {}, 1000)`, file, key.toString('hex')], { stdio: ['ignore', 'pipe', 'inherit'] })
  const child = Number(String((await once(parent.stdout, 'data'))[0]).trim())
  parent.kill('SIGKILL')
  await until(() => { try { process.kill(child, 0); return false } catch { return true } }, 'the company ends with its linxiq')
})
