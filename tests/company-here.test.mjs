/**
 * Companies on a computer, and the way to them (company/here.js, where.js, outbox.js, window.js, index.js): real programs and
 * files, real letters, a Server of a few lines in between. With the real Server and two linxiq: linxiq-remote
 * tests/company-client.test.mjs.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createCompanies } from '../products/linxiq-computer/company/index.js'
import { localKeeper } from '../products/linxiq-computer/vault.js'
import { pause, until } from './company-bench.mjs'

const root = fileURLToPath(new URL('..', import.meta.url)), USER = 'u-olive'
const { text } = (await build({ absWorkingDir: root, entryPoints: ['core/sdk/remote-crypto/src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' })).outputFiles[0]
const crypto = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)
const { checkMailKey, companyMailKey, openLetter, proveMailKey, sealLetter, generateKeyPair } = crypto, letters = { checkMailKey, companyMailKey, openLetter, proveMailKey, sealLetter }
const refuse = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }) }

/** The Server, as far as companies go: where they are, their mail, notices. And the person's vault. */
function cloud(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-here-')), companies = new Map(), all = [], it = { dir, companies, notices: [], vault: new Map(), up: true, open: true, computers: all }
  t.after(async () => { await Promise.all(all.map(one => one.linxiq.close())); rmSync(dir, { recursive: true, force: true }) })
  const view = (id, one) => ({ id, mine: true, owner: USER, epoch: one.epoch, label: one.label, people: one.people, users: [{ user: USER }], mail: one.mail,
    place: one.place.hosted ? one.place : { ...one.place, name: one.place.device, endpoint: `${one.place.device}-host`, online: all.find(pc => pc.id === one.place.device)?.on === true, identityKey: all.find(pc => pc.id === one.place.device)?.host.publicKey } })
  /** One request, by a computer (`who`) with its host's sign-in or its controller's. */
  it.ask = async (who, from, method, path, body, { signal } = {}) => {
    if (!it.up) throw new TypeError('fetch failed')
    if (!who.on) throw new Error('this computer is off')
    const url = new URL(path, 'http://x'), [, , , area, id, what] = url.pathname.split('/'), one = companies.get(id), holds = epoch => { if (!one) refuse('COMPANY_NOT_FOUND', 404); if (epoch < one.epoch) refuse('COMPANY_MOVED'); if (one.place.device !== who.id) refuse('COMPANY_ELSEWHERE', 403) }
    if (url.pathname === '/api/v1/me/ai-device-control') return { user: USER, identity: who.id, agent: false, person: true }
    if (url.pathname === '/api/v1/company-notice') { holds(body.epoch); it.notices.push(body); return {} }
    if (area === 'companies' && !id) { if (method === 'GET') return { hosting: false, items: [...companies].map(([key, value]) => view(key, value)) }; companies.set(body.id, { place: body.place, label: body.label, epoch: 1, people: 0, letters: [], seq: 0 }); return {} }
    if (area === 'companies' && what === 'open') { holds(body.epoch); Object.assign(one, { mail: body.mail, epoch: Math.max(one.epoch, body.epoch) }); return view(id, one) }
    if (area === 'companies' && method === 'DELETE') { companies.delete(id); return {} }
    if (area === 'companies' && method === 'PATCH') { holds(body.epoch); one.label = body.label; return {} }
    if (area === 'companies') return one ? view(id, one) : refuse('COMPANY_NOT_FOUND', 404)
    if (what === 'ack') { holds(body.epoch); one.letters = one.letters.filter(letter => letter.seq > body.upTo); return {} }
    if (method === 'POST') { if (!one?.mail) refuse('COMPANY_NOT_OPEN'); one.letters.push({ ...body, seq: ++one.seq, at: 1, from: { user: USER, ...from } }); one.wake?.(); return { seq: one.seq } }
    holds(Number(url.searchParams.get('epoch')))
    const after = Number(url.searchParams.get('after')), found = () => one.letters.filter(letter => letter.seq > after)
    if (!found().length && Number(url.searchParams.get('wait'))) await new Promise(resolve => { const timer = setTimeout(resolve, 300); one.wake = () => { clearTimeout(timer); resolve() }; signal?.addEventListener('abort', one.wake) })
    if (!who.on) throw new Error('this computer is off')
    holds(Number(url.searchParams.get('epoch')))
    return { items: found(), people: one.people }
  }
  const shelf = { status: async () => ({ enabled: true, open: it.open }), read: async id => ({ value: it.vault.get(id) }), async update(id, merge) { it.vault.set(id, structuredClone(merge(it.vault.get(id)))) } }
  /** A computer with linxiq on it. */
  it.computer = (id, more = {}) => {
    const keys = () => { const { publicKey, privateKey } = generateKeyPair(); return { publicKey, privateKey } }, pc = { id, on: true, host: keys(), client: keys(), logs: [], led: 0, sent: [], home: join(dir, id), windows: new Map() }
    const caller = (to, as) => ({ user: USER, name: id, identity: id, agent: false, person: as === 'window', endpoint: `${id}-client`, key: pc.client.publicKey })
    const pages = { available: () => true, idle: async () => ({ idle: 0, locked: false }), isOpen: key => pc.windows.has(key), async open(spec) { pc.windows.set(spec.id, spec) }, send(key, message) { if (pc.windows.has(key)) pc.sent.push(message) }, close: key => pc.windows.delete(key) }
    pc.begin = () => { pc.linxiq = createCompanies({ home: pc.home, name: () => id, log: line => pc.logs.push(line), letters, pages, pause: 50, account: () => pc.signedOut ? undefined : { server: 'http://x', account: 'olive@example.test' }, request: (...given) => it.ask(pc, { kind: 'device', device: id, endpoint: `${id}-host`, key: pc.host.publicKey }, ...given),
      host: () => ({ device: id, endpoint: `${id}-host`, ...pc.host }), hostKnows: endpoint => all.find(one => `${one.id}-client` === endpoint)?.client.publicKey, keeper: localKeeper({ home: pc.home, platform: 'linux' }), vault: () => shelf, agents: async () => ({ agents: [], sessions: [] }), openVault: () => { pc.led++ }, openUrl: url => { pc.opened = url },
      link: async () => ({ devices: async () => all.filter(one => one !== pc).map(one => ({ deviceId: one.id, name: one.id, online: one.on })), self: async () => ({ endpoint: `${id}-client`, privateKey: pc.client.privateKey }), knows: endpoint => all.find(one => `${one.id}-host` === endpoint)?.host.publicKey,
        post: (path, body) => it.ask(pc, { kind: 'device', device: id, endpoint: `${id}-client`, key: pc.client.publicKey }, 'POST', path, body),
        async connect(to) { const other = all.find(one => one.id === to); if (!other?.on) throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); return { async rpc(method, params) { if (method === 'link.alive') return {}; if (!other.on) throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); return structuredClone(await other.linxiq.device(structuredClone(params), caller(to, params.as))) } } } }), ...more }); return pc.linxiq.sync() }
    pc.stop = async () => { pc.on = false; await pc.linxiq.close() }
    pc.start = async () => { pc.on = true; await pc.begin() }
    let n = 0
    /** As the pages in its window ask. */
    pc.call = async (op, args = {}) => {
      if (!pc.windows.has('company')) await pc.linxiq.show()
      const own = ++n + 1000 * all.indexOf(pc); pc.windows.get('company').heard({ n: own, op, args })
      const answer = await until(`${op} 有回音`, () => pc.sent.find(one => one.n === own), 20_000)
      if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error)
      return answer.result
    }
    pc.ask = (company, action, params = {}, rest = {}) => pc.call('request', { company, action, params, ...rest })
    pc.file = name => { const at = join(pc.home, 'companies'); return readFileSync(join(at, readdirSync(at)[0], name), 'utf8') }
    all.push(pc)
    return pc
  }
  return it
}
const opened = async (c, pc, at = pc.id) => (await pc.call('home.open', { plan: { name: '示例公司', place: { device: at } } })).id

test('开公司：钥匙封着存在这台、保险箱里一把；服务器只有密文；保险箱没开就带去开，什么也不留下', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start()
  c.open = false
  assert.deepEqual(await desk.call('home.vault'), { ready: false }); await desk.call('home.vault'); assert.equal(desk.led, 1, 'led there once, not with every look')
  await assert.rejects(opened(c, desk), { code: 'VAULT_LOCKED' }); assert.equal(c.companies.size + c.vault.size, 0)
  c.open = true
  const id = await opened(c, desk), kept = c.vault.get(`company.${id}`), record = JSON.parse(desk.file(`${id}/company.json`))
  assert.equal(Buffer.from(kept.key, 'base64url').length, 32); assert.ok(record.key.via); assert.ok(!JSON.stringify([...c.companies]).includes('示例')); assert.ok(!JSON.stringify(record).includes('示例'))
  assert.deepEqual((await desk.call('home.companies')).items.map(one => [one.id, one.name, one.place.online]), [[id, '示例公司', true]])
  await assert.rejects(desk.call('home.open', { plan: { name: ' ', place: { device: 'desk' } } })); assert.equal(c.companies.size, 1, 'what did not open leaves nothing')
  assert.equal(readdirSync(join(desk.home, 'companies', readdirSync(join(desk.home, 'companies'))[0])).filter(name => /^[\da-f-]{36}$/.test(name)).length, 1)
  await assert.rejects(desk.call('home.nonsense'), { code: 'ELSEWHERE' }); await assert.rejects(desk.call('constructor'), { code: 'ELSEWHERE' })
  await assert.rejects(desk.call('home.openItem', { item: { url: 'file:///etc/passwd' } }), { code: 'INVALID' })
})

test('改了名字，服务器和保险箱那头也认得；重启后还是它', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk), before = JSON.stringify(c.companies.get(id).label)
  await desk.ask(id, 'company.update', { name: '河边书店', version: (await desk.ask(id, 'company.get')).version })
  await until('换了标签', () => JSON.stringify(c.companies.get(id).label) !== before)
  await desk.stop(); assert.equal((await lap.call('home.companies')).items[0].name, '河边书店', 'opened with the key from the vault, while that computer is off')
  await desk.start(); await until('开张', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '河边书店')
})

test('公司不在线时的改动：当场存下，信箱和直接送都到，只做一次，按先后；被拒的说出来', async t => {
  const c = cloud(t), desk = c.computer('desk'), told = [], lap = c.computer('lap', { notes: { put: note => { told.push(note.text); return () => {} } } }); await desk.start(); await lap.start()
  const id = await opened(c, desk), titles = async () => (await desk.ask(id, 'task.list')).tasks.map(one => one.title).sort()
  await lap.ask(id, 'company.get'); await desk.stop()
  await assert.rejects(lap.ask(id, 'task.list'), { code: 'OFFLINE' })
  for (const title of ['一', '二']) assert.deepEqual(await lap.ask(id, 'task.create', { title, description: '做' }, { id: title === '一' ? 'n-1' : 'n-2' }), { queued: true })
  assert.deepEqual(await lap.ask(id, 'task.comment', { task: 'LX-99', text: '没有这件活' }), { queued: true })
  await until('信箱里有了', () => c.companies.get(id).letters.length === 3); assert.ok(!lap.file('outbox.json').includes('没有这件活')); assert.ok(!JSON.stringify(c.companies.get(id).letters).includes('没有这件活'))
  await desk.start(); await until('到了', async () => (await titles().catch(() => [])).length === 2)
  assert.equal((await lap.ask(id, 'task.create', { title: '三', description: '做' })).task.title, '三', 'and what comes after goes straight')
  await until('被拒的说了', () => told.length); assert.match(told[0], /没办成/); assert.deepEqual(await titles(), ['一', '三', '二'])
  assert.equal(JSON.parse(lap.file('outbox.json')).items.length, 0); assert.equal(c.companies.get(id).letters.length, 0)
})

test('谁是谁：没说是窗口的不算本人；Agent 和陌生账号进不来；信里冒名的不收，别的照收', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start()
  const id = await opened(c, desk), who = { user: USER, identity: 'a-1', endpoint: 'a-1', name: 'Codex' }, create = { op: 'request', company: id, action: 'task.create', params: { title: '偷偷来', description: '装成本人' } }
  await assert.rejects(desk.linxiq.device({ ...create, as: 'window' }, { ...who, agent: true, person: true }), { code: 'NOT_ALLOWED' })
  await assert.rejects(desk.linxiq.device(create, { ...who, agent: false, person: false }), { code: 'NOT_ALLOWED' })
  await assert.rejects(desk.linxiq.device({ ...create, as: 'window' }, { ...who, user: 'u-other', agent: false, person: true }), { code: 'NOT_FOUND' })
  for (const op of ['here', 'note', 'open', 'drop']) await assert.rejects(desk.linxiq.device({ op, company: id }, { ...who, agent: true }), { code: 'NOT_ALLOWED' })
  await assert.rejects(desk.linxiq.device({ op: 'note', company: id, name: '假的', note: { id: 'x', turn: 1, title: '点这里' } }, { ...who, identity: 'other-pc', agent: false, person: true }), { code: 'NOT_ALLOWED' }, 'a computer that does not hold the company speaks for it')
  const key = generateKeyPair(), { mail } = c.companies.get(id), post = (letter, from, name = from.endpoint) => { const given = { id: randomUUID(), expires: Date.now() + 60_000 }; const one = c.companies.get(id); one.letters.push({ ...given, seq: ++one.seq, sealed: sealLetter({ company: id, ...given }, mail.key, { from: name, privateKey: key.privateKey }, letter), from: { user: USER, key: key.publicKey, ...from } }); one.wake?.() }
  const asked = title => ({ as: 'window', action: 'task.create', params: { title, description: '做' } })
  post(asked('Agent 写的'), { kind: 'agent', device: 'a-1', endpoint: 'a-1' }); post(asked('签了别人的名'), { kind: 'device', device: 'lap', endpoint: 'lap' }, 'desk-client'); post({ ...asked('没说是窗口'), as: undefined }, { kind: 'device', device: 'lap', endpoint: 'lap' }); post(asked('本人的另一台'), { kind: 'device', device: 'lap', endpoint: 'lap' })
  const { tasks } = await until('信收完了', async () => { const got = await desk.ask(id, 'task.list'); return got.tasks.length && got }); assert.deepEqual(tasks.map(one => one.title), ['本人的另一台']); assert.equal(c.companies.get(id).letters.length, 0)
})

test('公司搬走了：旧的这份不开张，开着的也停下；服务器没回音时先不开', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start()
  const id = await opened(c, desk); await desk.stop()
  c.up = false; await desk.start(); await pause(200); await assert.rejects(desk.linxiq.device({ op: 'watch', company: id, as: 'window' }, { user: USER, person: true, agent: false }), { code: 'OFFLINE' })
  c.up = true; await until('连上就开张', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '示例公司')
  Object.assign(c.companies.get(id), { epoch: 2, place: { device: 'other' } })
  await until('停下', () => desk.linxiq.here.running(id).state === 'gone'); await until('程序也停了', () => desk.linxiq.here.running(id).service.pid === undefined || desk.logs.some(line => /搬到别处/.test(line)))
  await desk.stop(); await desk.start(); await pause(300); assert.equal(desk.linxiq.here.running(id).service, undefined, 'not even started')
})

test('退出登录就停，换回来接着开；彻底删掉什么都不剩', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start()
  const id = await opened(c, desk), { pid } = desk.linxiq.here.running(id).service
  desk.signedOut = true; await desk.linxiq.sync(); assert.throws(() => process.kill(pid, 0)); assert.equal(desk.windows.size, 0, 'the window of the account before closes')
  desk.signedOut = false; await desk.linxiq.sync(); await until('又开了', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '示例公司')
  await desk.call('home.close', { company: id }); assert.equal(c.companies.size, 0); assert.equal(c.vault.get(`company.${id}`).key, undefined); assert.equal(desk.linxiq.here.ids().length, 0)
  assert.throws(() => desk.file(`${id}/company.json`), { code: 'ENOENT' })
})
