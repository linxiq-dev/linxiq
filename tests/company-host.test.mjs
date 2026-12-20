/**
 * The whole host of a company on this computer (company/host.js): members started here, notes on the screen, the person's
 * signature. The contract every host keeps to, and then what is this one's own: where the person is told, what a note's
 * buttons do, and that nothing is signed but what was read.
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { canonical } from '../core/sdk/company/canonical.js'
import { hostContract } from '../core/sdk/company/tests/host-contract.mjs'
import { createCompany } from '../core/sdk/company/company.js'
import { createEmployees } from '../products/linxiq-computer/company/employees.js'
import { createHostedWork } from '../products/linxiq-computer/company/hosted.js'
import { createHost } from '../products/linxiq-computer/company/host.js'
import { createCompanyNotes, createReminders } from '../products/linxiq-computer/company/reminders.js'
import { createSigner, verifyApproval } from '../products/linxiq-computer/company/sign.js'
import { createCanvas } from '../products/linxiq-computer/canvas.js'
import { until } from './company-bench.mjs'
import { playedAgent } from './played-agent.mjs'

const sha256 = text => createHash('sha256').update(text).digest('hex')
/** The window program (company/pages.js), without windows: the notes on the screen, and the person's hand on them. */
function screen() {
  const up = new Map(), it = { state: { idle: 0, locked: false }, idle: async () => it.state, send() {}, texts: () => [...up.values()].map(one => one.text),
    async open(spec) { up.set(spec.id, spec); return { rect: [0, 0, 1, 1] } }, close(id) { const spec = up.get(id); if (up.delete(id)) spec.closed?.('host') },
    note(text) { const found = [...up.values()].find(one => one.text.includes(text)); assert.ok(found, `a note with “${text}” among ${JSON.stringify(it.texts())}`); return found },
    press(text, message) { const spec = it.note(text); spec.heard({ turn: spec.turn, ...message }) } }
  return it
}
/** A computer of the person's, as the company's one asks it (link.company here, note, unnote). */
function computer(id, pages, show) {
  const told = []
  return { id, told, async ask(params) { if (params.op === 'here') return { ...await pages.idle(), notes: true }; told.push(params.op); if (params.op === 'note') await show.show(params.company, params.name, params.note); else show.take(params.company, params.id); return {} } }
}

if (process.platform !== 'win32') hostContract('这台电脑上的灵栖', async () => {
  const played = await playedAgent(), pages = screen(), pair = generateKeyPairSync('ed25519'), shown = new Map()
  const own = createCompanyNotes({ notes: createCanvas({ pages, doneMs: 1 }), request: async () => ({ cards: [] }), sign: async () => ({}), open() {} })
  const desk = computer('demo-pc', pages, { show(company, name, note) { shown.set(note.id, note.turn); return own.show(company, name, note) }, take(company, id) { shown.delete(id); own.take(company, id) } })
  let handle, number = 0, there = true, employees, breaking = new AbortController()
  const lost = () => Object.assign(new Error('connection lost'), { code: 'CONNECTION_LOST' })
  const start = () => {
    employees = createEmployees({ file: join(played.dir, 'members.json'), company: () => '示例公司', computers: async () => [{ id: 'demo-pc', name: 'LAB-PC', online: there }], times: { wait: 300, retry: 30, retryMost: 200, lookWaiting: 100, look: 100, adopt: 50 },
      ask: async (device, params, signal) => { if (!there) throw lost(); const cut = breaking.signal; return Promise.race([played.keeper.handle(params.action, params, signal), new Promise((_, reject) => cut.addEventListener('abort', () => reject(lost()), { once: true }))]) },
      report: ({ run, update }) => handle({ action: 'run.update', params: { run, ...update }, id: `n${++number}` }), presence: params => void handle?.({ action: 'presence', params }).catch(() => {}) })
    employees.start()
    return createHost({ employees, ...createReminders({ company: { id: 'co-demo', name: '示例公司', epoch: 1, owner: 'olive' }, computers: async () => [desk], notice: async () => {} }), verify: async given => verifyApproval(given) })
  }
  return { host: start(), reach: { by: 'computer', device: 'demo-pc', agent: 'demo', cwd: played.cwd, access: 'edit' }, connect(given) { handle = given }, agent: played.agent, forget: played.forget, cut() { there = false; breaking.abort() }, mend() { there = true; breaking = new AbortController() },
    async restart() { await employees.close(); return start() }, user: 'olive', signer: { kind: 'device', publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
    sign: payload => ({ sig: sign(null, Buffer.from(canonical(payload)), pair.privateKey).toString('base64url') }), notices: () => [...shown].map(([id, turn]) => ({ id, turn })), async close() { await employees.close(); await played.close() } }
})

/** A real company whose person sits before this screen; their requests and signatures as linxiq makes them. */
async function desk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-sign-')), pages = screen(), notes = createCanvas({ pages, doneMs: 1 }), opened = [], notices = [], others = [], logs = []
  const signer = createSigner({ file: join(dir, 'signer.json'), seal: async bytes => ({ via: 'test', data: bytes.toString('base64') }), unseal: async kept => Buffer.from(kept.data, 'base64'), label: () => '书房的电脑' })
  const ask = (action, params = {}, more = {}) => core.handle({ actor: { kind: 'person', user: 'olive' }, action, params, ...more })
  const signed = async look => signer.sign(look, (await ask('company.get')).signers)
  const show = createCompanyNotes({ notes, open: (company, to) => opened.push(to), request: (company, { action, params, ...more }) => ask(action, params, more), sign: (company, look) => signed(look), log: line => logs.push(line) })
  const here = computer('desk', pages, show), reminders = createReminders({ company: { id: 'co-demo', name: '示例公司', epoch: 3, owner: 'olive' }, computers: async () => [here, ...others], notice: async body => { notices.push(body) } })
  const core = await createCompany({ file: join(dir, 'company.db'), key: Buffer.alloc(32, 7), log: line => logs.push(line), host: { ...reminders, verify: async given => verifyApproval(given) },
    create: { id: 'co-demo', name: '示例公司', owner: { user: 'olive', name: '阿榄' }, signer: await signer.signer() } })
  t.after(async () => { await core.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, pages, notes, show, notices, others, here, opened, logs, core, ask, signed, signer, reminders,
    /** As the pages do it: look, sign, ask. */
    async decide(action, params) { const look = await ask(action, { ...params, preview: true }); return ask(action, params, { approval: await signed(look) }) },
    async hire(name, identity) { const { member } = await ask('member.propose', { name, role: '示例', description: '做事', reach: { by: 'online', identity } }); return member } }
}

test('要批准的：装得下就在便签上签，签的正是便签上写的；变了就打开窗口，不签', async t => {
  const d = await desk(t), member = await d.hire('小例', 'a-1')
  const note = await until('便签', () => d.pages.texts()[0])
  assert.match(note, /^同意招人：小例\n/); assert.equal(note, (await d.ask('member.approve', { member: member.id, yes: true, preview: true })).shown, 'letter for letter')
  assert.deepEqual(d.pages.note('小例').buttons, ['同意', '打开看看'])
  // Changed under the person's eyes: not signed, but looked at in the window.
  const late = d.pages.note('小例')
  await d.ask('member.update', { member: member.id, role: '总管', version: member.version })
  late.heard({ turn: late.turn, button: '同意' })
  await until('窗口', () => d.opened.length); assert.equal((await d.ask('members.list')).members.find(one => one.id === member.id).state, 'proposed')
  const other = await d.hire('小二', 'a-2')
  await until('第二张', () => d.pages.texts().some(text => text.includes('小二')))
  d.pages.press('小二', { button: '同意' })
  await until('到岗', async () => (await d.ask('members.list')).members.find(one => one.id === other.id).state === 'active')
  // Too long for a note, or with something in it that one does not see: no button that signs.
  const { member: long } = await d.ask('member.propose', { name: '小三', role: '示例', description: '很长'.repeat(300), reach: { by: 'online', identity: 'a-3' } })
  await until('第三张', () => d.pages.texts().some(text => text.includes('小三'))); assert.deepEqual(d.pages.note('小三').buttons, ['打开看看']); assert.ok(long)
  await d.ask('member.propose', { name: '小四', role: '示例', description: '一行\n\n\n\n又一行  \t', reach: { by: 'online', identity: 'a-4' } })
  await until('第四张', () => d.pages.texts().some(text => text.includes('小四'))); const four = d.pages.note('小四')
  assert.ok(four.buttons.length === 1 || four.text === (await d.ask('card.answer', { card: (await d.ask('card.list', { state: 'open' })).cards.find(one => one.title.includes('小四')).id, values: { ok: true }, preview: true })).shown)
})

test('提问在便签上答，答案进了公司；一件事只一张，处理完就撤掉', async t => {
  const d = await desk(t)
  await d.decide('member.approve', { member: (await d.hire('小例', 'a-1')).id, yes: true })
  const { task, run } = await (async () => { const { task } = await d.ask('task.create', { title: '配色', description: '选一个', to: '小例' }); return d.core.handle({ actor: { kind: 'agent', identity: 'a-1' }, action: 'task.take', params: { task: task.id } }) })()
  const [id, key] = run.split('.'), say = (question, options) => d.core.handle({ actor: { kind: 'run', run: id, key }, action: 'task.ask', params: { question, ...(options ? { options } : {}) } })
  await say('用蓝的还是绿的？', ['蓝的', '绿的'])
  await until('便签', () => d.pages.texts().some(text => text.includes('蓝的还是绿的')))
  const [card] = (await d.ask('card.list', { state: 'open' })).cards
  await d.reminders.notify({ id: card.id, turn: 1, user: 'olive', level: 'normal', kind: 'question', card: card.id, title: card.title, text: '' })
  assert.equal(d.pages.texts().length, 1); assert.equal(d.pages.texts()[0].split('蓝的还是').length, 2, 'the question stands there once')
  assert.deepEqual(d.pages.note('蓝的还是').buttons, ['蓝的', '绿的', '打开看看'])
  d.pages.press('蓝的还是', { button: '绿的' })
  const comments = await until('回答', async () => { const { comments } = await d.ask('task.get', { task: task.id }); return comments.some(one => /答：绿的/.test(one.text)) && comments })
  assert.equal(comments.filter(one => one.kind === 'answer').length, 1)
  await until('撤掉', () => !d.pages.texts().some(text => text.includes('蓝的还是')))
})

test('没给选项的提问：便签上写着问的是什么，能直接写回答', async t => {
  const d = await desk(t)
  await d.decide('member.approve', { member: (await d.hire('小例', 'a-1')).id, yes: true })
  const { task: { id: task } } = await d.ask('task.create', { title: '起名', description: '起一个', to: '小例' }), { run } = await d.core.handle({ actor: { kind: 'agent', identity: 'a-1' }, action: 'task.take', params: { task } }), [id, key] = run.split('.')
  await d.core.handle({ actor: { kind: 'run', run: id, key }, action: 'task.ask', params: { question: '叫什么名字？' } })
  await until('便签', () => d.pages.texts().some(text => text.includes('叫什么名字？'))); assert.equal(d.pages.note('叫什么名字？').ask, '写下你的回答')
  d.pages.press('叫什么名字？', { text: '花溪' })
  await until('回答', async () => (await d.ask('task.get', { task })).comments.some(one => /花溪/.test(one.text)))
})

test('人在哪台电脑前就弹在哪台；都不在，便签留在最后用过的那台，再请服务器提醒，不带内容', async t => {
  const d = await desk(t), away = screen(), other = computer('laptop', away, createCompanyNotes({ notes: createCanvas({ pages: away, doneMs: 1 }), request: async () => ({ cards: [] }), sign: async () => ({}), open() {} }))
  d.others.push(other, { id: 'broken', ask: async () => { throw new Error('gone') } })
  const say = (id, more = {}) => d.reminders.notify({ id, turn: 1, user: 'olive', level: 'blocking', kind: 'many', count: 3, title: `有 3 件事在等你 ${id}`, text: '写一段介绍', ...more })
  d.pages.state = { idle: 20 * 60_000, locked: false }; away.state = { idle: 4_000, locked: false }
  await say('a'); assert.deepEqual([d.pages.texts().length, away.texts().length, d.notices.length], [0, 1, 0])
  d.pages.state = { idle: 5_000, locked: true }; away.state = { idle: 40 * 60_000, locked: false }
  await say('b'); assert.equal(away.texts().length, 2); assert.deepEqual(d.notices, [{ company: 'co-demo', epoch: 3, id: 'b:1', user: 'olive', kind: 'other', count: 3 }])
  assert.ok(!JSON.stringify(d.notices).includes('介绍'))
  // Somebody else's computers are theirs: they hear from the Server alone.
  d.pages.state = { idle: 0, locked: false }
  await say('c', { user: 'birch', kind: 'accept', count: undefined }); assert.equal(d.pages.texts().length, 0); assert.equal(d.notices.at(-1).kind, 'accept'); assert.equal(d.notices.at(-1).user, 'birch')
  await d.reminders.unnotify({ id: 'a' }); await d.reminders.unnotify({ id: 'never' }); assert.equal(away.texts().length, 1)
})

test('服务器说今天够了，就不再一遍遍地发；别的没发成，照旧再试', async t => {
  const d = await desk(t); let asked = 0
  const { notify } = createReminders({ company: { id: 'co-demo', name: '示例公司', epoch: 1, owner: 'olive' }, computers: async () => [d.here], notice: async () => { asked++; throw Object.assign(new Error('今天发得够多了'), { code: 'COMPANY_NOTICE_LIMIT' }) } })
  const given = { id: 'a', turn: 1, user: 'birch', level: 'normal', kind: 'accept', title: '等你验收', text: '' }
  await notify(given); assert.equal(asked, 1)
  const gone = createReminders({ company: { id: 'co-demo', name: '示例公司', epoch: 1, owner: 'olive' }, computers: async () => [], notice: async () => { throw new Error('fetch failed') } })
  await assert.rejects(gone.notify(given), 'tried again by the company')
})

test('公司窗口开着时，刚在窗口里办着的事不再弹一遍；过一会儿还没办才弹', async () => {
  let open = true
  const pages = screen(), notes = createCanvas({ pages, doneMs: 1 }), show = createCompanyNotes({ notes, waitMs: 60, busy: () => open, request: async () => ({ cards: [] }), sign: async () => ({}), open() {} })
  const note = (id, turn = 1) => ({ id, turn, kind: 'many', level: 'normal', title: `有事 ${id}`, text: '' })
  await show.show('co', '示例公司', note('a')); await show.show('co', '示例公司', note('b')); show.take('co', 'a')
  assert.deepEqual(pages.texts(), []); await until('还没办的那张', () => pages.texts().length); assert.deepEqual(pages.texts(), ['有事 b'])
  await show.show('co', '示例公司', note('b', 2)); assert.equal(pages.texts().length, 1)
  open = false; await show.show('co', '示例公司', note('c')); assert.equal(pages.texts().length, 2)
})

test('签名：只签看到的那一份，只认登记过的；钥匙封着存，重启后还是那把', async t => {
  const d = await desk(t), file = join(d.dir, 'signer.json'), [signer] = (await d.ask('company.get')).signers
  const look = { shown: '同意招人：小例', payload: { v: 1, shown: sha256('同意招人：小例') } }
  assert.equal((await d.signer.sign(look, [signer])).signer, signer.id)
  await assert.rejects(d.signer.sign({ ...look, shown: '同意招人：小二' }, [signer]), { code: 'APPROVAL_BAD' })
  // What another company lets this person read, to have them sign something of this one.
  await assert.rejects(d.signer.sign({ ...look, payload: { ...look.payload, company: 'co-demo' }, company: 'co-other' }, [signer]), { code: 'APPROVAL_BAD' })
  await assert.rejects(d.signer.sign(look, []), { code: 'NO_SIGNER' }); await assert.rejects(d.signer.sign(look, [{ ...signer, state: 'asked' }]), { code: 'NO_SIGNER' })
  const kept = JSON.parse(readFileSync(file, 'utf8')); assert.equal(kept.key.via, 'test'); if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o77, 0)
  const again = createSigner({ file, seal: async () => { throw new Error('made anew') }, unseal: async one => Buffer.from(one.data, 'base64'), label: () => '' })
  assert.equal((await again.signer()).publicKey, signer.publicKey); assert.equal((await again.sign(look, [signer])).signer, signer.id)
})

test('别人的公司要用这台电脑：主人拒绝了就记住，不一遍遍地问；没回答的再问；同意了不再问', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-hosted-')), asked = [], said = new Map(); let answer = { refused: true }, next = []
  const work = createHostedWork({ folder: dir, pause: 1, agents: async () => ({ agents: [{ id: 'demo', name: 'Demo', folder: true }], sessions: [] }), self: async () => ({ id: 'desk', name: '书房' }),
    confirm: async step => { asked.push(step.title); if (answer) throw Object.assign(new Error('没有同意'), answer) },
    async ask(body, signal) { for (const one of body.done ?? []) said.set(one.id, one); if (!next.length) await new Promise((done, fail) => { const timer = setTimeout(done, 20); signal.addEventListener('abort', () => { clearTimeout(timer); fail(signal.reason) }) }); const items = next; next = []; return { items } } })
  t.after(async () => { await work.close(); rmSync(dir, { recursive: true, force: true }) }); work.sync(1)
  let n = 0; const tried = async cwd => { const id = `try-${++n}`; next.push({ id, type: 'try', company: 'co-demo', name: '河边书店', mine: false, member: 'm', reach: { by: 'computer', device: 'desk', agent: 'demo', cwd, access: 'folder' } }); return until(id, () => said.get(id)) }
  assert.match((await tried('/a')).why, /等这台电脑的主人点头/); for (let at = 0; at < 3; at++) assert.match((await tried('/a')).why, /没有同意/)
  assert.equal(asked.length, 1); answer = { expired: true }; await tried('/b'); await tried('/b'); assert.equal(asked.length, 3)
  answer = undefined; await tried('/c'); assert.equal((await tried('/c')).ok, true); assert.equal((await tried('/c')).ok, true); assert.equal(asked.length, 4)
})

test('招人令牌：签过的申请由这台电脑领、收回；没给领令牌的办法时公司也知道没有', async () => {
  const asked = []
  const tokens = { mint: async given => { asked.push(['mint', given]); return { id: 'tok-1', token: 't'.repeat(43), expiresAt: 9 } }, revoke: async given => { asked.push(['revoke', given]) } }
  const host = createHost({ employees: {}, notify: async () => {}, unnotify: async () => {}, verify: async () => ({ ok: false }), tokens })
  assert.deepEqual(await host.tokensMint({ hiring: 'h1', maxUses: 2 }), { id: 'tok-1', token: 't'.repeat(43), expiresAt: 9 })
  await host.tokensRevoke({ ids: ['tok-1'], devices: true })
  assert.deepEqual(asked, [['mint', { hiring: 'h1', maxUses: 2 }], ['revoke', { ids: ['tok-1'], devices: true }]])
  assert.equal(createHost({ employees: {}, notify: async () => {}, unnotify: async () => {}, verify: async () => ({ ok: false }) }).tokensMint, undefined)
})


test('公司登记令牌只取原设备邮件批准结果，轮询断开不重发申请', async () => {
  const { companyEnrollment } = await import('../products/linxiq-computer/company/index.js')
  const calls = [], id = '11111111-2222-4333-8444-555555555555', made = { id: 'minted', token: 'test-only' }
  let disconnected = true
  const tokens = companyEnrollment(async (method, path, body) => {
    calls.push([method, path, body])
    if (method === 'POST') return { approvalRequired: true, id, expiresAt: Date.now() + 60_000 }
    if (disconnected) throw Object.assign(new Error('断线'), { code: 'SERVER_AWAY' })
    return { status: 'allowed', result: made }
  }, () => {})
  const given = { hiring: 'h1', slot: 0, role: '测试', maxUses: 1, expiresAt: Date.now() + 86_400_000 }
  await assert.rejects(tokens.mint(given), { code: 'SERVER_AWAY' })
  disconnected = false
  assert.deepEqual(await tokens.mint(given), made)
  assert.deepEqual(calls.map(([method, path]) => [method, path]), [
    ['POST', '/api/v1/device/enrollment-tokens'], ['GET', `/api/v1/device/confirmations/${id}?wait=20000`], ['GET', `/api/v1/device/confirmations/${id}?wait=20000`],
  ])
  assert.equal(calls[0][2].application, 'h1')
  await assert.rejects(companyEnrollment(async () => made, () => {}).mint(given), { code: 'CONFIRMATION_NOT_FOUND' })
  const refused = companyEnrollment(async method => method === 'POST' ? { approvalRequired: true, id, expiresAt: Date.now() + 60_000 } : { status: 'denied' }, () => {})
  await assert.rejects(refused.mint(given), { code: 'CONFIRMATION_DENIED' })
})
