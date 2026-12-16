// The AI companies on a computer: their keys here and in the vault, the copies kept for other computers, the command line
// (products/linxiq-computer/company). How a company comes back and moves: linxiq-remote tests/company-backup.test.mjs, and
// between two whole linxiq tests/companies-elsewhere.test.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeKeys, createKeysHere } from '../products/linxiq-computer/company/backup-keys.js'
import { companyText, createKeeping, runCompanyCli } from '../products/linxiq-computer/company/backup.js'
import { createSigner } from '../products/linxiq-computer/company/sign.js'
import { localKeeper } from '../products/linxiq-computer/vault.js'

const ID = '5f16a03b-04bf-479a-8a76-ff9835a562f0', DAY = 86_400_000
const folderOf = t => { const dir = mkdtempSync(join(tmpdir(), 'linxiq-companies-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }
/** A vault both computers have open, as far as backup-keys.js uses it. */
const sharedVault = () => { const items = {}; return { items, locked: false, isOpen() { return !this.locked }, async read(id) { return { value: items[id] } }, async update(id, merge) { return items[id] = structuredClone(merge(items[id])) } } }
const keysOn = (dir, name, vault) => createKeysHere({ folder: join(dir, name), vault: () => vault, keeper: localKeeper({ home: join(dir, name), platform: 'linux' }), vaultVersion: async () => 3 })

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
  await desk.forget(ID)
  assert.deepEqual(await keysOn(dir, 'desk', vault).list(ID), []); assert.ok(vault.items[`company.${ID}`], 'the vault keeps it')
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
})

test('本人的签名钥匙：一台电脑一把，重开还是它', async t => {
  const dir = folderOf(t), keeper = localKeeper({ home: dir, platform: 'linux' }), make = () => createSigner({ file: join(dir, 'signer.json'), seal: bytes => keeper.keep(bytes), label: () => 'DESK-PC' }), first = await make().signer()
  assert.deepEqual(await make().signer(), first); assert.equal(first.label, 'DESK-PC')
})

function companiesOn(t, dir, more = {}) {
  const companies = createKeeping({ home: dir, account: () => ['https://example.test', 'alex@example.test'], origin: () => 'http://127.0.0.1:9', auth: async () => ({}), name: () => 'LAB-PC', vault: sharedVault, keeper: localKeeper({ home: dir, platform: 'linux' }),
    mail: async () => ({}), computers: async () => [], ask: async () => { throw new Error('nobody') }, ...more })
  t.after(() => companies.close())
  return companies
}

test('替另一台电脑存备份：只能接在末尾，原样取回；旧机器的编号小了就不收；名字里混进路径的不收', async t => {
  const dir = folderOf(t), it = companiesOn(t, dir), ask = (act, more = {}) => it.fromComputer({ op: 'copy', act, company: ID, epoch: 2, ...more }), data = Buffer.from('sealed').toString('base64')
  assert.deepEqual(await ask('list'), { items: [] })
  assert.deepEqual(await ask('append', { file: 'c.2.1.k', offset: 0, data }), { size: 6, taken: true })
  assert.deepEqual(await ask('append', { file: 'c.2.1.k', offset: 0, data }), { size: 6, taken: true })
  assert.deepEqual(await ask('append', { file: 'c.2.1.k', offset: 3, data }), { size: 6, taken: false })
  assert.equal(Buffer.from((await ask('read', { file: 'c.2.1.k', offset: 2, length: 99 })).data, 'base64').toString(), 'aled')
  assert.equal((await ask('append', { epoch: 1, file: 'c.1.9.k', offset: 0, data })).error.code, 'COMPANY_MOVED')
  for (const file of ['../../settings.json', 'epoch', 'c.2.1.k/../x', '']) assert.ok((await ask('append', { file, offset: 0, data })).error, file)
  await assert.rejects(it.fromComputer({ op: 'copy', act: 'list', company: '../x' }), { code: 'INVALID' })
  await assert.rejects(ask('wipe'), { code: 'INVALID' })
  await ask('drop', { files: ['c.2.1.k'] })
  assert.deepEqual(await ask('list'), { items: [] })
})

test('接不接得了当场答：保险箱没打开的、由小帮手保管的，都先说清楚，公司不会先关掉', async t => {
  const dir = folderOf(t), vault = sharedVault(), it = companiesOn(t, dir, { vault: () => vault })
  vault.locked = true
  await assert.rejects(it.fromComputer({ op: 'take', company: ID }), { code: 'VAULT_LOCKED' })
  vault.locked = false; vault.companyKeys = async () => null
  await assert.rejects(it.fromComputer({ op: 'take', company: ID }), { code: 'VAULT_CONFIRM', message: /LAB-PC/ })
})

test('另一台电脑不通：备份那一处写明差几条，不耽误服务器那一处（状态的文字）', () => {
  const at = Date.parse('2026-12-16T13:05:00Z')
  const text = companyText({ keeps: [], companies: [{ id: ID, name: '示例公司', place: { here: true, device: 'd' }, here: { state: 'here', open: true, backup: [{ name: '灵栖服务器', seq: 12, behind: 0, copies: 2, syncedAt: at, wholeAt: at },
    { name: 'MacBook', seq: 9, behind: 3, copies: 1, syncedAt: at, wholeAt: at, error: { message: '连不上' } }], stray: { count: 2, from: { seq: 8, at }, to: { seq: 9, at }, records: [{ at, task: 'LX-3', text: '建了活' }] } }, left: { place: { device: 'x' }, name: 'DESK-PC', epoch: 1 } }] })
  for (const part of [/示例公司/, /备份到灵栖服务器：第 12 条，一条不差；最后一次 2026\/12\/16 21:05:00/, /备份到MacBook：没传上（连不上），差 3 条/, /2 条改动别处没有（第 8 到第 9 条/, /LX-3 建了活/, /原来那份还留在DESK-PC/]) assert.match(text, part)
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

test('服务器不通：状态照样说得出这台电脑知道的；登录换了人，前一个人的不再开着', async t => {
  const dir = folderOf(t), server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ hosting: false, user: 'u', device: 'd', items: [] })) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close())
  let who = ['https://example.test', 'alex@example.test'], at = `http://127.0.0.1:${server.address().port}`
  const it = companiesOn(t, dir, { account: () => who, origin: () => at })
  assert.deepEqual(await it.status(), { companies: [], keeps: [] })
  at = 'http://127.0.0.1:9'
  assert.equal((await it.status()).away.code, 'SERVER_AWAY')
  who = null
  await assert.rejects(it.status(), { code: 'AUTH_REQUIRED' })
})
