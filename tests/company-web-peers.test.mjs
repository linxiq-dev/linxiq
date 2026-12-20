// Pages in browsers at a company on this computer (company/web-peers.js): the real company core with a real file, the real
// line (remote-crypto), passkeys as a phone makes them. The Server in between is hostile where it says so: it keeps
// everything it passes on, changes it, repeats it, stands between the two, writes in somebody's name.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createWebPeers } from '../products/linxiq-computer/company/web-peers.js'
import { verifyApproval } from '../products/linxiq-computer/company/sign.js'
import { createCompany } from '../core/sdk/company/company.js'
import { canonical } from '../core/sdk/company/canonical.js'
import { pause, until } from './company-bench.mjs'

// remote-crypto is TypeScript with parameter properties: built as linxiq itself builds it.
const out = mkdtempSync(join(tmpdir(), 'lxc-crypto-')), root = fileURLToPath(new URL('..', import.meta.url))
await build({ absWorkingDir: root, entryPoints: ['core/sdk/remote-crypto/src/index.ts'], outfile: join(out, 'crypto.mjs'), bundle: true, format: 'esm', platform: 'node', logLevel: 'error' })
const crypto = await import(pathToFileURL(join(out, 'crypto.mjs')).href)
test.after(() => rmSync(out, { recursive: true, force: true }))

const ORIGIN = 'https://linxiq.example', OWNER = 'u-olive', sha256 = data => createHash('sha256').update(data).digest()
/** A phone's passkey: what navigator.credentials gives, for our page or for one that only looks like it. */
function passkey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }), credential = randomBytes(16).toString('base64url')
  return { credential, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    over(challenge, { origin = ORIGIN, flags = 5 } = {}) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: Buffer.from(challenge).toString('base64url'), origin, crossOrigin: false })), authenticatorData = Buffer.concat([sha256(new URL(origin).hostname), Buffer.from([flags, 0, 0, 0, 1])])
      return { credential, clientDataJSON: clientDataJSON.toString('base64url'), authenticatorData: authenticatorData.toString('base64url'), signature: sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey).toString('base64url') }
    } }
}

/** The company, its computer, and the Server between it and whoever comes: `wire` is everything that passed through it. */
async function bench(t, { limits, now = Date.now, home, disk } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lxc-web-')), key = randomBytes(32), id = randomUUID(), computer = crypto.generateKeyPair(), mail = crypto.companyMailKey(key), wire = [], logs = [], calls = [], phone = passkey()
  const desk = generateKeyPairSync('ed25519')
  const core = await createCompany({ file: join(dir, 'company.db'), key, host: { async notify() {}, async unnotify() {}, verify: async given => verifyApproval(given, ORIGIN) },
    create: { id, name: '示例公司', owner: { user: OWNER, name: '阿榄' }, signer: { kind: 'device', publicKey: desk.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), label: '这台电脑' } } })
  const call = async ({ op, company, action, params = {}, approval, id: number, after = 0, waitMs = 0, ...rest }, { user, person }, signal) => {
    assert.equal(company, id); assert.equal(person, true); calls.push({ op, action, user, params })
    if (op === 'disk') return disk(rest, user)
    if (op === 'watch') { await new Promise(done => { const timer = setTimeout(done, waitMs); signal.addEventListener('abort', () => { clearTimeout(timer); calls.push({ op: 'stopped' }); done() }) }); return { seq: after } }
    return core.handle({ actor: { kind: 'person', user }, action, params: op === 'preview' ? { ...params, preview: true } : params, ...(approval ? { approval } : {}), ...(number ? { id: number } : {}) })
  }
  const web = createWebPeers({ identity: () => computer, origin: async () => ORIGIN, crypto, mailKey: async company => company === id ? mail : undefined, call, home, log: line => logs.push(line), now, limits })
  core.on('change', ({ kinds }) => { if (kinds.includes('signers') || kinds.includes('members')) void web.changed(id) })
  const ask = (action, params = {}, approval) => core.handle({ actor: { kind: 'person', user: OWNER }, action, params, ...(approval ? { approval } : {}) })
  /** The owner at the computer, with its own key. */
  const atDesk = async (action, params) => { const { payload } = await ask(action, { ...params, preview: true }), signer = (await ask('company.get')).signers.find(one => one.kind === 'device'); return ask(action, params, { payload, signer: signer.id, sig: sign(null, Buffer.from(canonical(payload)), desk.privateKey).toString('base64url') }) }
  const answerCard = async ok => { const [card] = (await ask('card.list', { state: 'open' })).cards.filter(one => one.kind === 'approval'); return { card, done: await atDesk('card.answer', { card: card.id, values: { ok }, version: card.version }) } }
  t.after(async () => { web.close(); await core.close(); rmSync(dir, { recursive: true, force: true }) })

  /** A page: the line through the Server, and what it hears on it. `through` may change, drop or repeat a frame. */
  async function page({ user = OWNER, company = id, keys = crypto.generateKeyPair(), to = computer.publicKey, through = frame => [frame] } = {}) {
    const opening = crypto.openPageLine({ company, user }, to, keys), heard = [], waiting = []
    let line, code
    let sends = Promise.resolve()
    const arrive = frame => { wire.push(Buffer.from(frame)); if (!line) line = opening.finish(frame); else { const whole = line.read(frame); if (whole) { heard.push(whole.message); for (const look of waiting.splice(0)) look() } } }
    // In the order they were given, and not at once: as the Host sends them (SerialSend).
    const peer = web.open({ company, user, send: frame => sends = sends.then(async () => { await new Promise(setImmediate); arrive(frame) }), close(why) { code = why ?? 'CLOSED'; for (const look of waiting.splice(0)) look() } })
    const put = frame => { for (const one of through(Buffer.from(frame))) { wire.push(one); peer.data(new Uint8Array(one)) } }
    put(opening.first)
    const next = async good => { for (const end = Date.now() + 5000; Date.now() < end;) { const at = heard.findIndex(good); if (at >= 0) return heard.splice(at, 1)[0]; if (code) throw Object.assign(new Error(`closed: ${code}`), { code }); await Promise.race([new Promise(done => waiting.push(done)), pause(200)]) } throw new Error(`heard nothing like it: ${JSON.stringify(heard)}`) }
    const { hello } = await next(message => message.hello)
    let count = 0
    const me = { peer, heard, next, hello, keys, put, get line() { return line }, get code() { return code },
      send: message => { for (const frame of line.write(message)) put(frame) },
      async login(key = phone, { at = now(), hash = line.hash, key: pageKey = keys.publicKey, over, source = 'phone' } = {}) { me.send({ login: { at, source, assertion: key.over(crypto.pageChallenge({ company, user, key: pageKey, hash, at }), over) } }); return next(message => message.in || message.out) },
      async digits() { const mine = crypto.pageNumber(); me.send({ number: mine }); const { number, out } = await next(message => message.number || message.out); if (out) throw Object.assign(new Error(out.message), out); assert.equal(crypto.pageCommitment(line.hash, number), hello.commit); return crypto.pageDigits(line.hash, mine, number) },
      async register(key = phone, on = 'iphone') { me.send({ register: { publicKey: key.publicKey, credential: key.credential, on } }); return next(message => message.asked || message.out) },
      async resume({ ticket, secret }, hash = line.hash) { me.send({ resume: { ticket, proof: crypto.proveTicket(secret, hash), source: 'phone' } }); return next(message => message.in || message.out) },
      async call(op, args = {}) { const n = ++count; me.send({ n, op, args }); const { result, error } = await next(message => message.n === n); if (error) throw Object.assign(new Error(error.message), error); return result },
      request: (action, params = {}, more) => me.call('request', { id: randomUUID(), action, params, ...more }) }
    return me
  }
  /** A phone that was registered before. */
  const registered = async (key = phone) => { const one = await page(); await one.digits(); await one.register(key); await answerCard(true); await one.next(message => message.agreed === true); return one }
  return { id, web, core, ask, atDesk, answerCard, page, registered, phone, wire, logs, calls, computer, mail }
}

test('手机只能按登录人的身份列和取公司盘，接微信要回到插件电脑确认', async t => {
  const path = '资料/示例/说明.txt', url = 'https://files.example.com/item', seen = []
  const { registered, id } = await bench(t, {
    home(op, args, caller) {
      assert.equal(op, 'home.groups')
      assert.deepEqual(args, { company: id })
      assert.equal(caller.user, OWNER)
      return { items: [{ name: '示例群' }] }
    },
    disk(request, user) {
      assert.equal(user, OWNER)
      seen.push(request)
      return { items: [{ path }], more: null, url, expires: 123, headers: {}, log: 'private' }
    },
  })
  const page = await registered()
  await page.login()
  const args = { company: 'other', run: 'another', act: 'put', user: 'other', path, continuation: 'next' }
  assert.deepEqual(await page.call('home.groups', args), { items: [{ name: '示例群' }] })
  const connected = await page.request('channel.connect', { kind: 'wechat', device: 'desk', plugin: 'wechat', account: 'a', chat: '*', name: '我的私聊' })
  assert.ok(connected.channel.private)
  assert.match(connected.note, /插件/)
  assert.deepEqual(await page.call('home.disk.list', args), { items: [{ path }], more: null })
  assert.deepEqual(await page.call('home.disk.open', args), { url, expires: 123 })
  for (const op of ['home.disk.connect', 'home.disk.put', 'disk', 'secret']) await assert.rejects(page.call(op, args), { code: 'ELSEWHERE' })
  assert.deepEqual(seen, [{ act: 'list', path, continuation: 'next' }, { act: 'get', path }])
})

test('a new phone: until somebody agrees on the computer it can only ask; the same digits stand on the card and in what is signed', async t => {
  const { page, phone, ask, atDesk, answerCard, calls, id, mail } = await bench(t), one = await page()
  assert.equal(crypto.checkCompany(mail.publicKey, id, one.line.hash, one.hello.proof), true); assert.equal(one.hello.key, mail.publicKey)
  const digits = await one.digits()
  assert.deepEqual(await one.register(), { asked: true })
  // Asked, but nobody's word yet: neither signing in nor anything else works.
  assert.equal((await one.login()).out.code, 'WAITING')
  const other = await page(); other.send({ n: 1, op: 'request', args: { action: 'company.get', params: {} } }); await until('closed', () => other.code)
  assert.ok(!calls.some(call => call.action && !['company.get', 'signer.add'].includes(call.action)))
  const { card } = { card: (await ask('card.list', { state: 'open' })).cards[0] }, { shown } = await ask('card.answer', { card: card.id, values: { ok: true }, version: card.version, preview: true })
  assert.ok(card.title.includes(`iPhone，校验码 ${digits}`), card.title); assert.ok(shown.includes(digits), shown)
  await answerCard(true); assert.deepEqual(await one.next(message => 'agreed' in message), { agreed: true })
  assert.ok((await one.login()).in.ticket)
  // In: the person's own view, changes in their name, marked as from a phone; an approval by the same passkey.
  assert.equal((await one.request('company.get')).me.access, 'owner')
  const { task } = await one.request('task.create', { title: '换一张图', description: '门口那张', source: 'window' }); assert.equal(task.source, 'phone')
  const limit = { name: '小例', role: '示例', description: '看一看', reach: { by: 'online', identity: 'a-1' } }, { member } = await one.request('member.propose', limit), params = { member: member.id, yes: true }
  const { payload } = await one.call('preview', { action: 'member.approve', params }), signer = (await ask('company.get')).signers.find(each => each.kind === 'passkey'), { credential: _, ...sig } = phone.over(sha256(canonical(payload)))
  assert.equal((await one.request('member.approve', params, { approval: { payload, signer: signer.id, sig } })).member.state !== 'proposed', true)
  // Taken off the list: out at once, and the ticket is worth nothing.
  await atDesk('signer.remove', { signer: signer.id }); await until('put out', () => one.code); assert.equal(one.code, 'REMOVED')
})

test('a colleague who only looks on opens it on their phone as well, as themselves and no more', async t => {
  const { page, ask, atDesk, answerCard } = await bench(t), theirs = passkey(), user = 'u-fig'
  await assert.rejects((async () => { const one = await page({ user }); await one.digits(); const { out } = await one.register(theirs); throw Object.assign(new Error(out.message), out) })(), { code: 'NOT_ALLOWED' })
  const { member } = await ask('member.propose', { name: '阿无', role: '同事', description: '看看', reach: { by: 'person', user }, access: 'viewer' }); await atDesk('member.approve', { member: member.id, yes: true })
  const one = await page({ user }), digits = await one.digits(); assert.ok((await one.register(theirs, 'android')).asked)
  const { card } = await answerCard(true); assert.ok(card.title.includes(`安卓手机，校验码 ${digits}`), card.title); await one.next(message => message.agreed === true)
  assert.ok((await one.login(theirs)).in); assert.equal((await one.request('company.get')).me.access, 'viewer'); await assert.rejects(one.request('task.create', { title: 'x', description: 'y' }), { code: 'NOT_ALLOWED' })
  assert.equal((await (await page()).login(theirs)).out.code, 'UNKNOWN', 'it is nobody else\'s')
})

test('declined on the computer: it is said, and nothing of it stays', async t => {
  const { page, answerCard, ask } = await bench(t), one = await page()
  await one.digits(); await one.register(); await answerCard(false)
  assert.deepEqual(await one.next(message => 'agreed' in message), { agreed: false }); assert.equal((await one.login()).out.code, 'UNKNOWN')
  assert.equal((await ask('company.get')).signers.length, 1)
})

test('a hostile Server reads: not one word of it, neither what is asked nor what is answered', async t => {
  const { registered, wire, id } = await bench(t), one = await registered(); await one.login()
  const { task } = await one.request('task.create', { title: '收购河边书店', description: '先别告诉任何人 '.repeat(2400) }); await one.request('task.get', { task: task.id })
  const all = Buffer.concat(wire); assert.ok(all.length > 60_000)
  for (const word of ['收购', '河边书店', '任何人', 'task.create', 'LX-1', '示例公司', '阿榄', 'request', 'ticket', id]) { assert.ok(!all.includes(word), word); assert.ok(!all.toString('latin1').includes(Buffer.from(word).toString('base64').slice(0, 10)), word) }
})

test('a hostile Server joins: as the owner, with everything it has seen pass, with a passkey of its own, with one made elsewhere', async t => {
  const { page, registered, phone, calls, logs } = await bench(t), seen = [], one = await registered()
  await one.login(); calls.length = 0
  // It knows the account, the company, the keys, the credential's ID; it has no finger.
  const join = await page()
  assert.equal((await join.login(passkey())).out.code, 'UNKNOWN', 'a passkey the company does not have')
  const forged = passkey(); assert.equal((await join.login({ over: (...given) => ({ ...forged.over(...given), credential: phone.credential }) })).out.code, 'UNKNOWN', 'under the name of one it has')
  // What the person signed for other purposes or elsewhere.
  for (const [what, given] of Object.entries({ 'for another line': { hash: one.line.hash }, 'for letters only': { hash: null }, 'for another page': { key: one.keys.publicKey }, 'on a page of another site': { over: { origin: 'https://linxiq.example.evil' } }, 'with nobody there': { over: { flags: 1 } } }))
    assert.equal((await join.login(phone, given)).out.code, 'UNKNOWN', what)
  assert.ok(logs.some(line => line.includes('https://linxiq.example.evil') && line.includes(ORIGIN)), 'the log says where it was signed, and where it would count')
  assert.equal((await join.resume({ ticket: 'x'.repeat(22), secret: randomBytes(32).toString('base64url') })).out.code, 'RESUME')
  assert.ok(calls.every(call => call.action === 'company.get'), 'nothing was asked of the company but who may sign'); assert.deepEqual(seen, [])
  // Not let in, everything else ends the line.
  for (const message of [{ n: 1, op: 'watch', args: {} }, { cancel: 1 }, { in: {} }, [], null, 'x', { register: { publicKey: 'x', credential: 'y' } }]) { const other = await page(); other.send(message); await until(JSON.stringify(message), () => other.code) }
  // As somebody else of the account's company: the passkey is the owner's alone.
  const stranger = await page({ user: 'u-nobody' }); assert.equal((await stranger.login(phone)).out.code, 'NOT_ALLOWED')
})

test('a hostile Server repeats and changes: the same frame twice, one left out, one altered, a whole visit played again', async t => {
  const { page, registered, phone, core, id, web } = await bench(t), first = await registered(); await first.login(); await first.request('task.create', { title: '一次就好', description: '不能两次' })
  for (const [what, through] of Object.entries({ twice: frame => [frame, frame], altered: frame => { const other = Buffer.from(frame); other[other.length - 3] ^= 4; return [other] }, 'left out': () => [] })) {
    let on = false
    const one = await page({ through: frame => on ? through(frame) : [frame] }); await one.login(phone); on = true
    one.send({ n: 1, op: 'request', args: { id: 'r-1', action: 'task.create', params: { title: what, description: '试试' } } }); on = false
    if (what === 'left out') one.send({ n: 2, op: 'watch', args: {} })
    await until(what, () => one.code); assert.equal(one.code, 'INVALID')
  }
  const titles = (await core.handle({ actor: { kind: 'person', user: OWNER }, action: 'task.list', params: {} })).tasks.map(task => task.title)
  assert.deepEqual(titles.filter(title => title !== '一次就好'), ['twice'], 'what came whole the first time was asked once')
  // Everything one visit sent, sent again from the start: the computer answers with a new key, and the second frame means nothing.
  const kept = [], visit = await page({ through: frame => { kept.push(frame); return [frame] } }); await visit.login(phone); await visit.request('task.create', { title: '录下来的', description: '再放一遍' })
  let over; const again = web.open({ company: id, user: OWNER, async send() {}, close(code) { over = code } }); for (const frame of kept) again.data(new Uint8Array(frame))
  await until('over', () => over); assert.equal(over, 'INVALID')
  assert.equal((await core.handle({ actor: { kind: 'person', user: OWNER }, action: 'task.list', params: {} })).tasks.filter(task => task.title === '录下来的').length, 1)
})

test('a hostile Server stands between with keys of its own: the passkey, the ticket and the digits all give it away', async t => {
  const { page, registered, phone, computer, mail, id } = await bench(t), before = await registered(), { in: ticket } = await before.login(phone)
  const middle = crypto.generateKeyPair(), keys = crypto.generateKeyPair()
  // Towards the page it is the computer; towards the computer, a page with a key of its own.
  const opening = crypto.openPageLine({ company: id, user: OWNER }, middle.publicKey, keys), { answer, line: left } = crypto.acceptPageLine({ company: id, user: OWNER }, middle, opening.first), victim = opening.finish(answer), right = await page()
  // The company's proof it heard on the right does not hold on the left: the page asks for no finger.
  assert.equal(crypto.checkCompany(right.hello.key, id, victim.hash, right.hello.proof), false)
  // With a company of its own it has a good proof, but the passkey names another company on another computer.
  const own = crypto.companyMailKey(randomBytes(32)), proof = crypto.proveCompany(own, id, left.hash); assert.equal(crypto.checkCompany(own.publicKey, id, victim.hash, proof), true)
  const handle = crypto.pageHandle(computer.publicKey, mail.publicKey)
  assert.equal(crypto.handleNames(handle, { computerKey: victim.computerKey, companyKey: own.publicKey }), false); assert.equal(crypto.handleNames(handle, { computerKey: computer.publicKey, companyKey: right.hello.key }), true)
  // Should the page sign all the same, it signed for the left line: the computer does not take it on the right.
  assert.equal((await right.login(phone, { hash: victim.hash, key: keys.publicKey })).out.code, 'UNKNOWN'); assert.equal((await right.login(phone, { hash: victim.hash })).out.code, 'UNKNOWN')
  // The ticket's proof likewise; and the page's own key is asked for with it.
  assert.equal((await right.resume(ticket, victim.hash)).out.code, 'RESUME'); assert.equal((await right.resume(ticket)).out.code, 'RESUME', 'the ticket itself, from a page with another key')
  // A new phone on the left, its passkey asked for on the right: different digits, which is what the person is asked to look at.
  const mine = crypto.pageNumber(), theirs = crypto.pageNumber(), onPhone = crypto.pageDigits(victim.hash, mine, theirs), onCard = await right.digits()
  assert.notEqual(onPhone, onCard)
  // It cannot try other numbers until they fit: a second one ends the line.
  right.send({ number: crypto.pageNumber() }); await until('over', () => right.code); assert.equal(right.code, 'INVALID')
})

test('a hostile Server draws digits until they are those on the phone: after ten lines in an hour the computer names no more numbers', async t => {
  const { page } = await bench(t)
  // It never asks for a passkey: what it is after comes before that.
  for (let i = 0; i < 10; i++) { const one = await page(); assert.match(await one.digits(), /^\d{3} \d{3}$/); one.peer.closed() }
  const more = await page(); await assert.rejects(more.digits(), { code: 'LIMIT' })
  await assert.rejects((await page({ user: 'u-nobody' })).digits(), { code: 'LIMIT' }, 'nor under another name')
})

test('long answers and short ones at once: each arrives whole', async t => {
  const { registered, phone } = await bench(t), one = await registered(); await one.login(phone)
  await one.request('task.create', { title: '长的', description: '很长的说明 '.repeat(3000) })
  const asked = Array.from({ length: 12 }, (_, i) => 500 + i)
  for (const n of asked) one.send({ n, op: 'request', args: n % 2 ? { action: 'company.get', params: {} } : { action: 'task.get', params: { task: 'LX-1' } } })
  for (const n of asked) assert.ok((await one.next(message => message.n === n)).result)
})

test('an answer is measured in what it takes on the line, not in letters: what the page would refuse is said, and the line stays', async t => {
  const { registered, phone } = await bench(t, { limits: { answer: 60_000 } }), one = await registered(); await one.login(phone)
  await one.request('task.create', { title: '长的', description: '汉字三个字节'.repeat(3300) })      // 20 000 letters, 60 000 bytes
  await assert.rejects(one.request('task.get', { task: 'LX-1' }), { code: 'LIMIT' }); assert.equal((await one.request('company.get')).name, '示例公司')
})

test('the clock of the computer is set back an hour: nobody is too fast because of it', async t => {
  let shift = 0
  const { registered, phone } = await bench(t, { now: () => Date.now() + shift }), one = await registered(); await one.login(phone); await one.request('company.get')
  shift = -3600_000; for (let i = 0; i < 5; i++) await one.request('company.get')
})

test('back within ten minutes without another touch, on a new line; later, or with the passkey taken away, not', async t => {
  let late = 0
  const { page, registered, phone, atDesk, ask } = await bench(t, { now: () => Date.now() + late }), one = await registered(), { in: ticket } = await one.login(phone)
  assert.equal(ticket.minutes, 10); one.peer.closed()
  late = 9 * 60_000; const two = await page({ keys: one.keys }); assert.equal((await two.resume(ticket)).in.ticket, ticket.ticket); assert.equal((await two.request('company.get')).name, '示例公司')
  // A phone that changed networks: the computer has not heard yet that the old line is gone.
  const three = await page({ keys: one.keys }); assert.ok((await three.resume(ticket)).in); assert.equal(two.code, 'REPLACED')
  three.peer.closed(); late += 11 * 60_000; const four = await page({ keys: one.keys }); assert.equal((await four.resume(ticket)).out.code, 'RESUME')
  const { in: next } = await four.login(phone); four.peer.closed()
  const signer = (await ask('company.get')).signers.find(each => each.kind === 'passkey'); await atDesk('signer.remove', { signer: signer.id })
  const five = await page({ keys: one.keys }); assert.equal((await five.resume(next)).out.code, 'RESUME'); assert.equal((await five.login(phone)).out.code, 'UNKNOWN')
})

test('a letter written while the company was away counts only with the passkey behind its key', async t => {
  const { registered, phone, web, id, mail } = await bench(t); await (await registered()).login(phone)
  const keys = crypto.generateKeyPair(), at = Date.now(), head = { company: id, id: randomUUID(), expires: at + 60_000 }
  const from = { kind: 'web', user: OWNER, key: keys.publicKey }, grant = (hash, more) => ({ grant: { hash, at, ...more }, assertion: phone.over(crypto.pageChallenge({ company: id, user: OWNER, key: keys.publicKey, hash, at })) })
  const write = (body, signer = keys, name = OWNER) => crypto.openLetter(head, crypto.sealLetter(head, mail.publicKey, { from: name, privateKey: signer.privateKey }, body), mail, { from: OWNER, key: signer.publicKey }).body
  const good = write({ ...grant(null), action: 'task.create', params: { title: '回来再做', description: 'x', source: 'window' }, source: 'phone' })
  assert.deepEqual(await web.letter(id, { from }, good), { action: 'task.create', params: { title: '回来再做', description: 'x', source: 'phone' } })
  // The Server writes one itself: its own key under the owner's name, with a word that was given for another key.
  const its = crypto.generateKeyPair(), refused = { code: 'NOT_ALLOWED' }
  await assert.rejects(web.letter(id, { from: { ...from, key: its.publicKey } }, write({ action: 'task.create', params: {} }, its)), refused)
  await assert.rejects(web.letter(id, { from: { ...from, key: its.publicKey } }, write(good, its)), refused)
  await assert.rejects(web.letter(id, { from: { ...from, user: 'u-nobody' } }, good)); await assert.rejects(web.letter(id, { from }, { ...good, grant: { hash: null, at: at - 1 } }), refused)
  await assert.rejects(web.letter(id, { from }, { ...good, ...(() => { const old = at - 9 * 86_400_000; return { grant: { hash: null, at: old }, assertion: phone.over(crypto.pageChallenge({ company: id, user: OWNER, key: keys.publicKey, hash: null, at: old })) } })() }), refused)
  await assert.rejects(web.letter(id, { from }, null), refused)
})

test('limits: how long the door stays open, how many ask, how much and how fast; one page is never the others\' trouble', async t => {
  const { page, registered, phone, calls, web, logs } = await bench(t, { limits: { loginMs: 400, asked: 2, burst: 20, perSecond: 1, pending: 3 } }), one = await registered(); await one.login(phone)
  const idle = await page(); await until('closed', () => idle.code); assert.equal(idle.code, 'TIME'); await pause(200); assert.equal(one.code, undefined)
  // Waiting does not hold up the rest; what nobody waits for any more is stopped; a fourth at once is refused, not ended.
  const n = [101, 102, 103]; for (const each of n) one.send({ n: each, op: 'watch', args: { after: 1, waitMs: 60_000 } })
  await until('three wait', () => calls.filter(call => call.op === 'watch').length === 3); await assert.rejects(one.request('company.get'), { code: 'LIMIT' })
  one.send({ cancel: 101 }); await until('stopped', () => calls.some(call => call.op === 'stopped')); assert.equal((await one.request('company.get')).name, '示例公司')
  let refused = 0; for (let i = 0; i < 25; i++) await one.request('company.get').catch(error => { assert.equal(error.code, 'LIMIT'); refused++ }); assert.ok(refused > 5, `${refused}`)
  one.peer.closed(); await until('all stopped', () => calls.filter(call => call.op === 'stopped').length === 3)
  // Files, commands, screens: there is no such thing here.
  const two = await page(); await two.login(phone); for (const op of ['home.open', 'home.move', 'files', 'run', 'online', 'letter', 'constructor']) await assert.rejects(two.call(op, {}), { code: 'ELSEWHERE' }, op)
  // New passkeys waiting, for one person.
  for (let i = 0; i < 2; i++) { const asks = await page(); await asks.digits(); assert.ok((await asks.register(passkey())).asked); asks.peer.closed() }
  const more = await page(); await more.digits(); assert.equal((await more.register(passkey())).out.code, 'LIMIT')
  // A company that is not here; more than fits before the person is known.
  let code; web.open({ company: randomUUID(), user: OWNER, async send() {}, close(why) { code = why } }).data(crypto.openPageLine({ company: 'x', user: OWNER }, crypto.generateKeyPair().publicKey).first); await until('not here', () => code); assert.equal(code, 'NOT_HERE')
  const long = await page(); long.send({ login: { text: 'x'.repeat(20_000) } }); await until('too long', () => long.code); assert.ok(logs.length)
})
