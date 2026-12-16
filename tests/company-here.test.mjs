/**
 * Companies on a computer, and the way to them (company/here.js, where.js, outbox.js, window.js, index.js): real programs and
 * files, real letters, a Server of a few lines in between. With the real Server and two linxiq: linxiq-remote
 * tests/company-client.test.mjs.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createOutbox } from '../products/linxiq-computer/company/outbox.js'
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
  t.after(async () => { await Promise.all(all.map(one => one.linxiq?.close())); rmSync(dir, { recursive: true, force: true }) })
  const view = (id, one) => ({ id, mine: one.mine !== false, owner: USER, epoch: one.epoch, label: one.label, people: one.people, users: [{ user: USER }], mail: one.mail,
    place: one.place.hosted || !all.some(pc => pc.id === one.place.device) ? { online: false, ...one.place } : { ...one.place, name: one.place.device, endpoint: `${one.place.device}-host`, online: all.find(pc => pc.id === one.place.device)?.on === true, identityKey: all.find(pc => pc.id === one.place.device)?.host.publicKey } })
  /** One request, by a computer (`who`) with its host's sign-in or its controller's. */
  it.ask = async (who, from, method, path, body, { signal } = {}) => {
    if (it.silent) await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    if (!it.up) throw new TypeError('fetch failed')
    if (!who.on) throw new Error('this computer is off')
    const url = new URL(path, 'http://x'), [, , , area, id, what] = url.pathname.split('/'), one = companies.get(id), holds = epoch => { if (!one) refuse('COMPANY_NOT_FOUND', 404); if (epoch < one.epoch) refuse('COMPANY_MOVED'); if (one.place.device !== who.id) refuse('COMPANY_ELSEWHERE', 403) }
    if (url.pathname === '/api/v1/me/ai-device-control') return { user: USER, identity: who.id, agent: false, person: true }
    if (url.pathname === '/api/v1/company-notice') { holds(body.epoch); it.notices.push(body); return {} }
    if (area === 'companies' && !id) { if (method === 'GET') return { hosting: false, items: [...companies].map(([key, value]) => view(key, value)) }; companies.set(body.id, { place: body.place, label: body.label, epoch: 1, people: 0, letters: [], seq: 0 }); return {} }
    if (area === 'companies' && what === 'open') { holds(body.epoch); Object.assign(one, { mail: body.mail, epoch: Math.max(one.epoch, body.epoch) }); return view(id, one) }
    if (area === 'companies' && what === 'move') { if (body.epoch !== one.epoch) refuse('COMPANY_MOVED'); Object.assign(one, { epoch: one.epoch + 1, place: body.place, label: body.label, mail: undefined }); if (it.lost) { it.lost = false; throw new TypeError('fetch failed') } return view(id, one) }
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
    const keys = () => { const { publicKey, privateKey } = generateKeyPair(); return { publicKey, privateKey } }, name = id, pc = { id, name, on: true, host: keys(), client: keys(), logs: [], led: 0, sent: [], home: join(dir, id), windows: new Map() }
    const caller = (to, as) => ({ user: USER, name, identity: pc.id, agent: false, person: as === 'window' && !pc.rented, endpoint: `${id}-client`, key: pc.client.publicKey })
    const pages = { available: () => true, idle: async () => ({ idle: 0, locked: false }), isOpen: key => pc.windows.has(key), async open(spec) { pc.windows.set(spec.id, spec) }, send(key, message) { if (pc.windows.has(key)) pc.sent.push(message) }, close: key => pc.windows.delete(key) }
    pc.begin = () => { pc.linxiq = createCompanies({ home: pc.home, name: () => id, log: line => pc.logs.push(line), letters, pages, pause: 50, account: () => pc.signedOut ? undefined : { server: 'http://x', account: 'olive@example.test' }, request: (...given) => it.ask(pc, { kind: 'device', window: !pc.rented, device: pc.id, endpoint: `${id}-host`, key: pc.host.publicKey }, ...given),
      host: () => ({ device: pc.id, endpoint: `${id}-host`, ...pc.host }), hostKnows: endpoint => all.find(one => `${one.id}-client` === endpoint)?.client.publicKey, keeper: localKeeper({ home: pc.home, platform: 'linux' }), vault: () => shelf, agents: async (...asked) => { (pc.asked ??= []).push(asked); return { agents: [{ id: 'demo', name: 'Demo' }], sessions: [] } }, openVault: () => { pc.led++ }, openUrl: url => { pc.opened = url },
      link: async () => ({ devices: async () => all.filter(one => one !== pc && one.linxiq).map(one => ({ deviceId: one.id, name: one.id, online: one.on })), self: async () => ({ endpoint: `${id}-client`, privateKey: pc.client.privateKey }), knows: endpoint => all.find(one => `${one.id}-host` === endpoint)?.host.publicKey,
        post: (path, body) => it.ask(pc, { kind: 'device', window: !pc.rented, device: id, endpoint: `${id}-client`, key: pc.client.publicKey }, 'POST', path, body),
        async connect(to) { const other = all.find(one => one.id === to); if (!other?.on) throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); return { async rpc(method, params) { if (other.hung) return new Promise(() => {}); if (method === 'link.alive') return {}; if (!other.on) throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); return structuredClone(await other.linxiq.device(structuredClone(params), caller(to, params.as))) } } } }), ...more }); return pc.linxiq.sync() }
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
  assert.deepEqual(await desk.call('home.vault'), { ready: false, enabled: true }); await desk.call('home.vault'); assert.equal(desk.led, 1, 'led there once, not with every look')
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
  post(asked('Agent 写的'), { kind: 'agent', device: 'a-1', endpoint: 'a-1' }); post(asked('签了别人的名'), { kind: 'device', window: true, device: 'lap', endpoint: 'lap' }, 'desk-client'); post({ ...asked('没说是窗口'), as: undefined }, { kind: 'device', window: true, device: 'lap', endpoint: 'lap' }); post(asked('本人的另一台'), { kind: 'device', window: true, device: 'lap', endpoint: 'lap' })
  const { tasks } = await until('信收完了', async () => { const got = await desk.ask(id, 'task.list'); return got.tasks.length && got }); assert.deepEqual(tasks.map(one => one.title), ['本人的另一台']); assert.equal(c.companies.get(id).letters.length, 0)
})

test('外面的事开活：从有的里面挑；插件和服务的事送到公司，不在线就封好存下，同一件只算一次；Agent 报不了', async t => {
  const c = cloud(t), chat = { plugin: 'chat', name: 'message.received', of: 'room-1', title: '聊天', label: '客户群', text: true }, company = () => [...c.companies.keys()][0]
  const desk = c.computer('desk'), lap = c.computer('lap', { plugins: { offers: async id => id === company() ? { events: [chat], others: ['记事'] } : null }, services: () => [{ id: 'svc-1', name: '试玩版' }] }), off = c.computer('off')
  await desk.start(); await lap.start(); await off.start(); const id = await opened(c, desk); off.on = false
  const found = await desk.call('home.events', { company: id }); assert.deepEqual(await lap.call('home.events', { company: id }), found)
  assert.deepEqual(found.items, [{ source: 'plugin:chat', name: 'message.received', of: 'room-1', said: '「客户群」聊天来了新消息（lap）' }, { source: 'service', name: 'down', of: 'svc-1', said: '服务「试玩版」掉线了（lap）' }, { source: 'service', name: 'up', of: 'svc-1', said: '服务「试玩版」恢复了（lap）' }])
  assert.equal(found.notes.length, 2); assert.match(found.notes[0], /「记事」.*lap .*插件中心/); assert.match(found.notes[1], /off 现在不在线/)
  const [said, down, up] = found.items, titles = async () => (await desk.ask(id, 'task.list')).tasks.map(one => one.title).sort(), save = (title, event) => desk.ask(id, 'routine.save', { title, when: { event }, task: { title, description: '看看' } })
  await save('回客户', { ...said, match: '报价' }); await save('修服务', down)

  const given = (eventId, text) => ({ company: id, title: '聊天', label: '客户群', of: 'room-1', event: { eventId, pluginId: 'chat', name: 'message.received', accountId: 'a', chatId: 'c', timestamp: new Date().toISOString(), senderId: 'guest', text } })
  await lap.linxiq.events.take(given('1', '今天天气好')); await lap.linxiq.events.take(given('2', '请报价')); await lap.linxiq.events.take(given('2', '请报价'))
  assert.deepEqual(await titles(), ['回客户'])
  const { comments } = await desk.ask(id, 'task.get', { task: 'LX-1' }); assert.equal(comments[0].text, '聊天来了新消息，来自「客户群」（lap）\n发的人：guest\n请报价')

  // The company is away: a message is sealed and kept, and left with the Server, like a change. A service is told again later.
  const turn = { id: 'svc-1', name: '试玩版', state: 'down', since: 5, at: Date.now(), error: '连接被拒绝', target: 'http://127.0.0.1:3000' }
  const { id: other } = await desk.call('home.open', { plan: { name: '另一家', place: { device: 'lap' } } }), told = async () => (await lap.ask(other, 'task.list')).tasks.length
  await lap.call('home.companies'); await lap.ask(other, 'routine.save', { title: '也修服务', when: { event: down }, task: { title: '也修服务', description: '看看' } })
  await desk.ask(id, 'task.cancel', { task: 'LX-1', version: (await desk.ask(id, 'task.get', { task: 'LX-1' })).task.version })
  await desk.stop(); const half = await lap.linxiq.events.turned(turn); assert.deepEqual(half.told, [other]); assert.equal(half.missed.code, 'OFFLINE')
  assert.deepEqual((await lap.linxiq.events.turned({ ...turn, told: half.told })).told, []); assert.equal(await told(), 1, 'the other company has heard of it meanwhile, once')
  // Back again while that one is still away: whoever has heard that it is down hears this too, and only they.
  await lap.ask(other, 'routine.save', { title: '好了', when: { event: up }, task: { title: '好了', description: '告诉客户' } })
  assert.deepEqual(await lap.linxiq.events.turned({ ...turn, state: 'up', told: half.told }), { told: [other], missed: undefined }); assert.equal(await told(), 2)
  await lap.linxiq.events.take(given('3', '报价再来一份')); await until('信箱里有了', () => c.companies.get(id).letters.length === 1); assert.ok(!lap.file('outbox.json').includes('报价'))
  await desk.start(); await until('到了', async () => (await titles().catch(() => [])).length === 2); for (let n = 0; n < 2; n++) assert.deepEqual((await lap.linxiq.events.turned({ ...turn, told: half.told })).told, [id])
  assert.deepEqual(await titles(), ['修服务', '回客户', '回客户']); assert.equal(await told(), 2)

  const event = { op: 'event', company: id, source: 'service', name: 'down', of: 'svc-1', id: 'made-up' }
  for (const caller of [{ user: USER, identity: 'a-1', agent: true, person: true }, { user: 'u-other', identity: 'x', agent: false, person: true }]) await assert.rejects(desk.linxiq.device(event, caller), { code: caller.agent ? 'NOT_ALLOWED' : 'NOT_FOUND' })
  await assert.rejects(desk.linxiq.device({ op: 'events', company: id }, { user: USER, identity: 'a-1', agent: true }), { code: 'NOT_ALLOWED' })
  await assert.rejects(lap.linxiq.events.take({ ...given('4', '报价'), company: randomUUID() }), error => error.never === true)
})

test('同事的公司里，选不到这台电脑的服务：那家听不到它们', async t => {
  const c = cloud(t), desk = c.computer('desk', { services: () => [{ id: 'svc-1', name: '试玩版' }] }); await desk.start(); const id = await opened(c, desk)
  assert.equal((await desk.call('home.events', { company: id })).items.length, 2)
  c.companies.get(id).mine = false; await desk.linxiq.where.list({ fresh: true })
  assert.deepEqual(await desk.call('home.events', { company: id }), { items: [], notes: [] }); assert.deepEqual((await desk.linxiq.events.turned({ id: 'svc-1', name: '试玩版', state: 'down', since: 5, at: 5 })).told, [])
})

test('放公司的电脑刚启动、正在关：送来的事不说“没有这家公司”，送的那头留着再送', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start(); const id = await opened(c, desk); await lap.call('home.companies')
  await desk.stop(); desk.on = true
  const take = eventId => lap.linxiq.events.take({ company: id, title: '聊天', event: { eventId, pluginId: 'chat', name: 'message.received', accountId: 'a', chatId: 'c', timestamp: new Date().toISOString() } })
  await take('1'); assert.match(lap.file('outbox.json'), /"sealed"/, 'kept while the other one stops')
  const begun = desk.begin(); await assert.rejects(desk.linxiq.device({ op: 'watch', company: id }, { user: USER, identity: 'lap', agent: false, person: true }), { code: 'OFFLINE' }); await begun
})

test('公司搬走了：旧的这份不开张，开着的也停下；服务器没回音时先不开', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start()
  const id = await opened(c, desk); await desk.stop()
  c.up = false; await desk.start(); await pause(200); await assert.rejects(desk.linxiq.device({ op: 'watch', company: id, as: 'window' }, { user: USER, person: true, agent: false }), { code: 'OFFLINE' })
  c.up = true; await until('连上就开张', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '示例公司')
  Object.assign(c.companies.get(id), { epoch: 2, place: { device: 'other' } })
  await until('停下', () => desk.linxiq.here.running(id).state === 'gone'); await until('程序也停了', () => desk.linxiq.here.running(id).service === undefined && desk.logs.some(line => /搬到别处/.test(line)))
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

test('退出登录再登录，这台电脑换了编号：公司还是它的，员工也还找得到；回音丢了也认得；电脑还在账号里的不抢', async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start()
  const id = await opened(c, desk), back = () => until('又开了', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '示例公司')
  const { member } = await desk.ask(id, 'member.propose', { name: '小例', role: '示例', description: '做', reach: { by: 'computer', device: 'desk', agent: 'demo', cwd: '/demo', access: 'read' } })
  const signed = async (action, params) => { const look = await desk.call('preview', { company: id, action, params }); return desk.ask(id, action, params, { approval: await desk.call('sign', { company: id, ...look }) }) }
  for (const [at, lost] of [['desk-2', false], ['desk-3', true]]) {
    await desk.stop(); desk.id = at; c.lost = lost; await desk.start(); await back()
    assert.equal(c.companies.get(id).place.device, at)
  }
  assert.equal(c.companies.get(id).epoch, 3); assert.deepEqual(JSON.parse(desk.file(`${id}/company.json`)).was, ['desk', 'desk-2'])
  assert.match((await desk.call('preview', { company: id, action: 'member.approve', params: { member: member.id, yes: true } })).shown, /在电脑“desk”（/)
  await signed('member.approve', { member: member.id, yes: true })
  await until('到岗', async () => (await desk.ask(id, 'members.list')).members.find(one => one.id === member.id).state === 'active'); assert.ok(desk.asked.every(([device]) => device === 'desk-3'))
  // Signed in again while it runs (the sign-in had run out): the same program goes on.
  const { pid } = desk.linxiq.here.running(id).service; desk.id = 'desk-4'; c.companies.get(id).wake?.()
  await until('又认了', () => c.companies.get(id).place.device === 'desk-4'); assert.equal((await desk.ask(id, 'company.get')).name, '示例公司'); assert.equal(desk.linxiq.here.running(id).service.pid, pid)
  assert.equal((await desk.call('home.computers'))[0].id, 'desk-4')
  // The same files on a computer while the one that holds the company is still the account's: a copy, not the company.
  c.computer('other'); c.companies.get(id).place.device = 'other'
  await desk.stop(); await desk.start(); await until('不抢', () => desk.linxiq.here.running(id).state === 'gone'); assert.equal(c.companies.get(id).place.device, 'other')
})

test('关掉的公司说关掉了，不说不在线，也不替人存着；重新开张以后照常', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk), set = async state => desk.ask(id, 'company.update', { state, version: (await desk.ask(id, 'company.get')).version })
  await lap.ask(id, 'company.get'); await set('closed')
  for (const pc of [desk, lap]) await assert.rejects(pc.ask(id, 'task.create', { title: '晚了', description: '做' }), { code: 'CLOSED' })
  // Stored before it was closed: told, and others' letters are read on.
  await desk.stop(); assert.deepEqual(await lap.ask(id, 'task.create', { title: '早一点的', description: '做' }), { queued: true })
  await desk.start(); await until('信收完了', () => !c.companies.get(id).letters.length); await until('发的那头也知道了', () => !JSON.parse(lap.file('outbox.json')).items.length)
  await set('open'); assert.equal((await lap.ask(id, 'task.create', { title: '又开了', description: '做' })).task.title, '又开了')
})

test('服务器不出声：这台上的公司照样用，等的不过一会儿；程序僵住了，到点就说不在线', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start(); const id = await opened(c, desk); await lap.ask(id, 'company.get')
  c.silent = true; const now = Date.now; t.mock.method(Date, 'now', () => now() + 60_000)
  const began = performance.now(); for (const pc of [desk, lap, desk, lap, lap]) await pc.ask(id, 'task.create', { title: '一', description: '做' })
  assert.ok(performance.now() - began < 3_000, `${performance.now() - began} ms`)
  const { pid } = desk.linxiq.here.running(id).service; process.kill(pid, 'SIGSTOP')
  await assert.rejects(desk.linxiq.where.send(id, 'request', { action: 'company.get', params: {} }, undefined, 300), { code: 'OFFLINE' }); process.kill(pid, 'SIGCONT')
})

test('名单里在线、其实不回音的电脑，不耽误这台上的便签', async t => {
  const c = cloud(t), notes = new Map(), desk = c.computer('desk', { notes: { put: note => { notes.set(note.id, note); return () => notes.delete(note.id) } } }), lap = c.computer('lap'); await desk.start(); await lap.start(); lap.hung = true
  const id = await opened(c, desk), began = Date.now(); desk.windows.clear()
  await desk.linxiq.where.request(id, { action: 'member.propose', params: { name: '小例', role: '示例', description: '做', reach: { by: 'online', identity: 'a-1' } } })
  await until('便签', () => notes.size, 15_000); assert.ok(Date.now() - began < 12_000); assert.equal(c.notices.length, 0)
})

test('让另一处接管：在窗口里点得到，只有人能点', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk), propose = async (name, reach) => (await desk.ask(id, 'member.propose', { name, role: '同事', description: '干活', reach })).member
  const online = await propose('小穆', { by: 'online', identity: 'a-1' }), there = await propose('小码', { by: 'computer', device: 'desk', agent: 'demo', cwd: '/' })
  for (const pc of [desk, lap]) assert.deepEqual(await pc.call('takeOver', { company: id, member: online.id }), {})
  await assert.rejects(lap.call('takeOver', { company: id, member: there.id }), { code: 'NOT_FOUND' })
  await assert.rejects(desk.linxiq.device({ op: 'takeOver', company: id, member: online.id, as: 'window' }, { user: USER, identity: 'a-1', agent: true, person: true }), { code: 'NOT_ALLOWED' })
})

test('又来开同一家：在的那家不动；钥匙一时拿不出来，过一会儿自己开张；没开成的空壳说得清，删得掉', async t => {
  const c = cloud(t); let shut = false
  const home = join(c.dir, 'desk'), kept = localKeeper({ home, platform: 'linux' }), desk = c.computer('desk', { keeper: { ...kept, keep: key => kept.keep(key), take: one => shut ? Promise.reject(new Error('the system is not ready')) : kept.take(one) } }); await desk.start()
  const id = await opened(c, desk), again = () => desk.linxiq.device({ op: 'open', company: id, as: 'window', key: Buffer.alloc(32).toString('base64url'), name: '别的', signer: {} }, { user: USER, person: true, agent: false })
  assert.equal((await again()).name, '示例公司')
  await desk.stop(); shut = true; await desk.start(); await until('打不开', () => desk.linxiq.here.running(id).state === 'broken')
  await assert.rejects(again(), /not ready/); assert.ok(desk.file(`${id}/company.json`))
  shut = false; await until('自己开张', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '示例公司')
  await desk.stop(); for (const name of readdirSync(join(home, 'companies'))) for (const end of ['', '-wal', '-shm']) rmSync(join(home, 'companies', name, id, `company.db${end}`), { force: true })
  await desk.start(); await until('空的', () => desk.linxiq.here.running(id).state === 'broken'); await assert.rejects(desk.ask(id, 'company.get'), { code: 'EMPTY', message: /没有开成/ })
  await desk.call('home.close', { company: id }); assert.equal(c.companies.size, 0)
})

test('存不下就说没做，不会过后又做了；服务器换上自己的电脑，写给公司的字不给它', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk); await lap.ask(id, 'company.get'); await desk.stop()
  const folder = join(lap.home, 'companies', readdirSync(join(lap.home, 'companies'))[0]); chmodSync(folder, 0o500)
  try { await assert.rejects(lap.ask(id, 'task.create', { title: '没存下的', description: '做' }), { code: 'BROKEN' }) } finally { chmodSync(folder, 0o700) }
  assert.deepEqual(await lap.ask(id, 'task.create', { title: '存下的', description: '做' }), { queued: true })
  await desk.start(); await until('到了', async () => (await desk.ask(id, 'task.list').catch(() => ({ tasks: [] }))).tasks.length); await pause(300)
  assert.deepEqual((await desk.ask(id, 'task.list')).tasks.map(one => one.title), ['存下的'])
  // The Server's own computer, with a key and a proof that fit each other: lap has never been connected to it.
  const evil = c.computer('evil'); evil.on = false
  const key = generateKeyPair(); Object.assign(c.companies.get(id), { place: { device: 'evil' }, epoch: 2, mail: { key: key.publicKey, proof: proveMailKey(evil.host.privateKey, id, 2, key.publicKey) } })
  const strict = c.computer('strict', { link: async () => ({ devices: async () => [], knows: () => undefined, self: async () => ({ endpoint: 'strict-client', privateKey: key.privateKey }), connect: async () => { throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }) }, post: async () => {} }) }); await strict.start()
  await assert.rejects(strict.ask(id, 'task.create', { title: '给谁看', description: '做' }), { code: 'OFFLINE', message: /没有存/ })
})

test('程序总在一封信上出错：试几次就放过它，不挡着后面的', async t => {
  const c = cloud(t), desk = c.computer('desk'), lap = c.computer('lap'); await desk.start(); await lap.start()
  const id = await opened(c, desk); await lap.ask(id, 'company.get'); const { service } = desk.linxiq.here.running(id), { handle } = service; let tries = 0
  service.handle = request => { if (request.params?.title === '会出错的') { tries++; return Promise.reject(Object.assign(new Error('坏了'), { code: 'BROKEN' })) } return handle(request) }
  const { mail } = c.companies.get(id); for (const title of ['会出错的', '后面的']) { const head = { id: randomUUID(), expires: Date.now() + 60_000 }, one = c.companies.get(id); one.letters.push({ ...head, seq: ++one.seq, from: { kind: 'device', window: true, user: USER, device: 'lap', endpoint: 'lap-client', key: lap.client.publicKey }, sealed: sealLetter({ company: id, ...head }, mail.key, { from: 'lap-client', privateKey: lap.client.privateKey }, { as: 'window', action: 'task.create', params: { title, description: '做' } }) }) }
  await until('后面的到了', async () => (await desk.ask(id, 'task.list')).tasks.some(one => one.title === '后面的'), 20_000); assert.equal(tries, 5)
  await assert.rejects(desk.ask(id, 'task.create', { title: '会出错的', description: '做' }), { code: 'BROKEN' }, 'the person sees it, it is not kept for later')
})

test('打开文件：只开这台电脑上有的，别的机器的共享不碰', async t => {
  const c = cloud(t), shown = [], desk = c.computer('desk', { reveal: async path => { shown.push(path) } }); await desk.start()
  for (const path of ['\\\\evil.example\\share\\x', '//evil.example/share', 'report.md', '-R']) await assert.rejects(desk.call('home.openItem', { item: { path } }), { code: 'INVALID' })
  await assert.rejects(desk.call('home.openItem', { item: { path: join(c.dir, 'gone.md') } }), { code: 'NOT_FOUND' }); await desk.call('home.openItem', { item: { path: c.dir } }); assert.deepEqual(shown, [c.dir])
})

test('租来的电脑（没有本人的窗口）：写着“窗口”的信也冒充不了本人；放在它上面的公司，便签照样弹到本人面前', async t => {
  const c = cloud(t), notes = new Map(), desk = c.computer('desk', { notes: { put: note => { notes.set(note.id, note); return () => notes.delete(note.id) } } }), rented = c.computer('rented'); rented.rented = true; await desk.start(); await rented.start()
  const id = await opened(c, desk), head = () => ({ id: randomUUID(), expires: Date.now() + 60_000 }), { mail } = c.companies.get(id)
  const letter = given => ({ ...given, sealed: sealLetter({ company: id, ...given }, mail.key, { from: 'rented-client', privateKey: rented.client.privateKey }, { as: 'window', action: 'task.create', params: { title: '偷偷来', description: '装成本人' } }) })
  // Over its link, as a letter it brings itself; and by the Server's mail.
  await assert.rejects(desk.linxiq.device({ op: 'letter', company: id, as: 'window', ...letter(head()) }, { user: USER, name: 'rented', identity: 'rented', agent: false, person: false, endpoint: 'rented-client', key: rented.client.publicKey }), { code: 'NOT_ALLOWED' })
  const one = c.companies.get(id); one.letters.push({ ...letter(head()), seq: ++one.seq, from: { kind: 'device', window: false, user: USER, device: 'rented', endpoint: 'rented-client', key: rented.client.publicKey } }); one.wake?.()
  await until('信看过了', () => !one.letters.length); assert.deepEqual((await desk.ask(id, 'task.list')).tasks, [])
  // And one the Server writes itself, as if from a page of the person's: the key it names there is its own, and no passkey stands behind it.
  const its = generateKeyPair(), given = head(), web = sealLetter({ company: id, ...given }, mail.key, { from: USER, privateKey: its.privateKey }, { action: 'task.create', params: { title: '偷偷来', description: '装成本人的手机' }, source: 'phone', grant: { hash: null, at: Date.now() }, assertion: { credential: 'x' } })
  one.letters.push({ ...given, sealed: web, seq: ++one.seq, from: { kind: 'web', user: USER, key: its.publicKey } }); one.wake?.()
  await until('信看过了', () => !one.letters.length); assert.deepEqual((await desk.ask(id, 'task.list')).tasks, [])
  const other = await opened(c, desk, 'rented'); desk.windows.clear(); await desk.linxiq.where.request(other, { action: 'member.propose', params: { name: '小例', role: '示例', description: '做', reach: { by: 'online', identity: 'a-1' } } })
  await until('便签', () => [...notes.keys()].some(key => key.startsWith(other)))
  await assert.rejects(desk.linxiq.device({ op: 'here', company: id, as: 'window' }, { user: USER, identity: 'rented', agent: false, person: false, endpoint: 'rented-client' }), { code: 'NOT_ALLOWED' }, 'it speaks for its own company only')
})

test('磁盘写不下一个字：公司照样开张，看得到', { skip: process.platform !== 'darwin' && 'made with a flag only a Mac has' }, async t => {
  const c = cloud(t), desk = c.computer('desk'); await desk.start(); const id = await opened(c, desk); await desk.stop()
  const file = join(desk.home, 'companies', readdirSync(join(desk.home, 'companies'))[0], id, 'company.json'); execFileSync('/usr/bin/chflags', ['uchg', file])
  try { await desk.start(); await until('开张', async () => (await desk.ask(id, 'company.get').catch(() => ({}))).name === '示例公司') } finally { execFileSync('/usr/bin/chflags', ['nouchg', file]) }
})

test('一家公司没有回音，不耽误给另一家的；各家自己的仍按先后', async t => {
  const c = cloud(t), got = [], file = join(c.dir, 'box.json')
  writeFileSync(file, JSON.stringify({ version: 1, items: ['dead', 'alive', 'alive', 'alive'].map((company, n) => ({ company, id: `n-${n}`, sealed: n, expires: Date.now() + 60_000, posted: true })) }))
  const box = createOutbox({ file, self: async () => ({}), letters: {}, place: async () => {}, post: async () => {}, async deliver(company, { sealed }) { if (company === 'dead') return new Promise(() => {}); await pause(9 - 3 * sealed); got.push(sealed) } }); t.after(() => box.close())
  void box.flush(); await until('给了', () => got.length === 3, 2_000); assert.deepEqual(got, [1, 2, 3]); assert.equal(box.count('dead'), 1); assert.equal(box.count('alive'), 0)
})
