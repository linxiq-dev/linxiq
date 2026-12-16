import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPages } from '../products/linxiq-computer/company/pages.js'
import { createNotes, noteOf, ON_SCREEN } from '../products/linxiq-computer/notes.js'
import { createPointers } from '../products/linxiq-computer/pointer.js'
import { inputAnywhere, isOwnApp, ownUiGuard } from '../products/linxiq-computer/own-ui.js'
import { createConnectors } from '../products/linxiq-computer/connectors.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'

const turn = () => new Promise(resolve => setTimeout(resolve, 30))
const until = async test => { while (!test()) await turn() }
/** linxiq-pages as its lines say (pages/src/main.rs), without windows. */
function program() {
  const made = { runs: [], lines: [], open: new Map(), mute: false }
  made.spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4000 + made.runs.length })
    const say = line => child.stdout.write(JSON.stringify(line) + '\n')
    let buffer = ''
    child.stdin.on('data', data => {
      buffer += data
      for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
        const line = JSON.parse(buffer.slice(0, end))
        made.lines.push(line)
        if ('hide' in line) say({ hidden: line.hide })
        else if ('deaf' in line) say({ deaf: line.deaf })
        else if (line.find) say({ found: true, id: line.id, window: 9, pid: 3, app: 'Notes', rect: [0, 0, 800, 600] })
        else if (line.open) { if (!made.mute) { made.open.set(line.id, line); say({ ready: true, id: line.id, window: 70 + made.open.size, rect: [1, 2, 3, 4] }) } }
        else if (line.close) { if (made.open.delete(line.id)) say({ closed: true, id: line.id, by: 'host' }) }
      }
    })
    child.stdin.on('finish', () => child.emit('exit', 0))
    child.say = say
    child.crash = () => { made.open.clear(); child.emit('exit', 101) }
    made.runs.push(child)
    setImmediate(() => say({ ready: true }))
    return child
  }
  made.say = line => made.runs.at(-1).say(line)
  return made
}
const pagesOf = (made, more = {}) => createPages({ data: () => '/data', binary: () => 'linxiq-pages', spawn: made.spawn, ...more })
const CODEX = { deviceId: 'codex', name: 'Codex' }, CLAUDE = { deviceId: 'claude', name: 'Claude Code' }
function fixture(more = {}) {
  const made = program(), pages = pagesOf(made)
  const notes = createNotes({ pages, doneMs: 1, ...more })
  const call = async (args, options = { caller: CODEX }) => JSON.parse((await notes.call(args, options)).text)
  const shown = id => [...made.open.keys()].find(key => JSON.parse(key)[1] === id)
  const press = (id, message) => made.say({ from: true, id: shown(id), message })
  return { made, pages, notes, call, shown, press }
}

test('one sentence makes a note, and its answer comes back to who waits', async () => {
  const { made, call, press } = fixture()
  const told = await call({ text: '测试都过了。' })
  assert.equal(told.shown, true)
  assert.equal(told.hint, undefined, 'nothing to answer')
  const line = [...made.open.values()][0]
  assert.deepEqual([line.kind, line.from, line.text], ['note', 'Codex', '测试都过了。'])
  const asked = call({ id: 'go', text: '可以发布了吗？', buttons: ['发布', '先等等'], wait: 5 })
  await turn()
  press('go', { button: '删除一切' })
  press('go', { button: '发布', index: 0 })
  assert.deepEqual(await asked, { id: 'go', shown: true, button: '发布' })
  await turn()
  assert.equal(made.open.size, 1, 'an answered note goes')
  assert.deepEqual(await call({ id: 'go', wait: 0 }), { id: 'go', button: '发布' }, 'an answer lost on the way is given again')
})

test('an answer given after the Agent has gone waits for it, for it alone', async () => {
  const { notes, call, press } = fixture()
  await call({ id: 'a', text: '用哪一张封面？', ask: '写一句' })
  press('a', { text: '  第二张‮ ' })
  await turn()
  assert.equal(notes.news({ deviceId: 'claude', key: 'claude:1' }), undefined)
  assert.match(notes.news({ deviceId: 'codex', key: 'codex:2' }), /用哪一张封面.*第二张/)
  assert.equal(notes.news({ deviceId: 'codex', key: 'codex:2' }), undefined, 'told once')
  assert.deepEqual(await call({ id: 'a' }), { id: 'a', reply: '第二张' })
  assert.equal((await call({ id: 'a' }, { caller: CLAUDE })).unknown, true)
  assert.equal((await call({})).answers[0].reply, '第二张')
})

test('five are on the screen, the sixth comes when one goes; the same matter stays one note', async () => {
  const { made, call, shown } = fixture()
  for (let i = 0; i < ON_SCREEN; i++) await call({ id: `n${i}`, text: `第 ${i} 件` })
  const sixth = await call({ id: 'n5', text: '第 5 件' })
  assert.deepEqual([sixth.shown, sixth.waitingForPlace, made.open.size], [false, true, 5])
  await call({ id: 'n1', text: '第 1 件，改过' })
  assert.equal(made.open.size, 5)
  assert.equal(made.open.get(shown('n1')).text, '第 1 件，改过')
  made.say({ closed: true, id: shown('n0'), by: 'person' }); made.open.delete(shown('n0'))
  await turn()
  assert.ok(shown('n5'))
  for (let i = 6; i < 11; i++) await call({ id: `n${i}`, text: `第 ${i} 件` })
  await assert.rejects(call({ id: 'n11', text: '太多' }), /already wait/)
})

test('waiting ends when the person closes the note, the Agent takes it back, or the time is up', async () => {
  const { made, call, shown } = fixture()
  const closed = call({ id: 'a', text: '好吗？', buttons: ['好'], wait: 5 }); await turn()
  made.say({ closed: true, id: shown('a'), by: 'person' })
  assert.deepEqual(await closed, { id: 'a', shown: true, closed: true })
  const taken = call({ id: 'b', text: '好吗？', buttons: ['好'], wait: 5 }); await turn()
  assert.deepEqual(await call({ id: 'b', close: true }), { id: 'b', closed: true })
  assert.deepEqual(await taken, { id: 'b', shown: true, closed: true, by: 'agent' })
  assert.equal((await call({ id: 'c', text: '好吗？', buttons: ['好'], wait: 0.01 })).timeout, true)
  // An Agent whose call is cut off: the note stays.
  const cut = new AbortController(), gone = call({ id: 'd', text: '好吗？', buttons: ['好'], wait: 5 }, { caller: CODEX, signal: cut.signal }); await turn()
  cut.abort(); assert.equal((await gone).cancelled, true); assert.ok(shown('d'))
})

test('notes and answers are there again after a restart, in a file of the person alone', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'linxiq-notes-')), 'notes.json')
  const before = fixture({ file })
  await before.call({ id: 'open', text: '还没回答', buttons: ['好'] })
  await before.call({ id: 'done', text: '回答过', buttons: ['好'] }); before.press('done', { button: '好' }); await turn()
  before.notes.put({ id: 'company', text: '有一件活等你验收' })
  before.notes.close(); before.pages.stop()
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /验收/, 'linxiq asks again by itself')
  const after = fixture({ file })
  assert.equal(after.made.runs.length, 0)
  after.notes.ready(); await turn(); await turn()
  assert.ok(after.shown('open'))
  assert.deepEqual(await after.call({ id: 'done' }), { id: 'done', button: '好' })
})

test('closing them all from the tray answers nothing', async () => {
  const { made, notes, call } = fixture()
  const asked = call({ id: 'a', text: '发布？', buttons: ['发布'], wait: 5 }); await turn()
  for (let i = 0; i < 6; i++) await call({ text: `第 ${i} 件` })
  const control = new OwnerControl({ home: tmpdir(), version: 'test', settings: {}, writeSettings: () => {}, runtime: () => undefined })
  control.audit = () => {}; control.notes = notes
  assert.equal(notes.count(), 7)
  assert.deepEqual(await control.handle('closeNotes'), { closed: 7 })
  assert.equal((await asked).closed, true)
  await turn()
  assert.deepEqual([made.open.size, notes.count()], [0, 0])
})

test('linxiq’s own note: urgent before the others, answered once, taken back', async () => {
  const { made, notes, call, shown, press } = fixture()
  for (let i = 0; i < 6; i++) await call({ id: `n${i}`, text: `第 ${i} 件` })
  const heard = []
  notes.put({ id: 'task', from: '灵栖', text: '有一件活等你验收', buttons: ['打开'], urgent: true, heard: answer => heard.push(answer) })
  await call({ id: 'n0', close: true }); await turn()
  assert.ok(shown('task')); assert.equal(shown('n5'), undefined)
  press('task', { button: '打开' }); press('task', { button: '打开' }); await turn(); await turn()
  assert.deepEqual(heard, [{ button: '打开' }])
  assert.ok(shown('n5'))
  const take = notes.put({ id: 'other', text: '公司离线了' }); take(); await turn()
  assert.equal(shown('other'), undefined)
})

test('what a note may say', () => {
  assert.throws(() => noteOf({ text: '  ' }), /text/)
  assert.throws(() => noteOf({ text: '字'.repeat(401) }), /400/)
  assert.throws(() => noteOf({ text: 'x', buttons: ['a', 'b', 'c', 'd'] }), /three/)
  assert.throws(() => noteOf({ text: 'x', buttons: ['a', 'a'] }), /own/)
  assert.throws(() => noteOf({ text: 'x', ask: '请输入登录密码' }), /password/)
  assert.deepEqual(noteOf({ text: '一\u0007\n\n\n\n二‮', buttons: [' 好\n的 '] }), { text: '一\n\n二', buttons: ['好 的'] })
})

test('an arrow at a control named as it reads; the note keeps off it; a name not found is said', async () => {
  const pointers = createPointers({ point: () => {}, lookup: async (window, query) => query.label === '发布' ? { x: 100, y: 200, w: 80, h: 30 } : undefined })
  const op = { key: 'codex:1' }
  const { made, call } = fixture({ locate: (who, place) => pointers.locate(who, place) })
  const options = { caller: CODEX, op }
  assert.equal((await call({ text: '点这里就行。', point: '发布' }, options)).pointing, true)
  const [note, mark] = [...made.open.values()]
  assert.deepEqual([mark.kind, mark.at, mark.shape, mark.ms], ['point', [100, 200, 80, 30], 'arrow', 8000])
  assert.deepEqual([note.keep, note.near], [[[100, 200, 80, 30]], { window: 9 }])
  const missed = await call({ text: '点这里。', point: { name: '没有的', seconds: 3 } }, options)
  assert.equal(missed.shown, true); assert.match(missed.pointing, /not found/)
  await assert.rejects(call({ point: '没有的' }, options), /not found/)
  // A place in a window's screenshot, and a row of a read.
  const answer = (text, data) => ({ message: { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, text, data }) }] } } })
  pointers.seen(op, { action: 'get_window_state', args: { pid: 3, window_id: 9 } }, answer('window_id=9 pid=3 snapshot_id=s1\n[2] Button "存"',
    { window_bounds: { x: 10, y: 20, width: 400, height: 300 }, screenshot_scale: 2, elements: [{ element_index: 2, frame: { x: 12, y: 23, w: 60, h: 40 } }] }))
  assert.deepEqual(await pointers.locate(op, { element_token: 's1:2' }), { x: 12, y: 23, w: 60, h: 40, window: 9 })
  await call({ point: { pid: 3, window_id: 9, x: 100, y: 50, shape: 'circle', label: '这个数不对' } }, options)
  const ring = [...made.open.values()].at(-1)
  assert.deepEqual([ring.at, ring.shape, ring.label], [[48, 33, 24, 24], 'circle', '这个数不对'])
})

test('the program is started once, again after a crash with the notes there, and not for ever', async () => {
  const made = program(), lines = [], pages = pagesOf(made, { log: line => lines.push(line) }), by = []
  await Promise.all([pages.open({ id: 'a', kind: 'note', text: '一', closed: how => by.push(how) }), pages.open({ id: 'b', kind: 'point', at: [0, 0, 1, 1], closed: how => by.push(how) })])
  assert.equal(made.runs.length, 1)
  made.runs[0].crash(); await turn()
  assert.deepEqual(by, ['crash'], 'a mark belongs to its moment')
  assert.equal(made.runs.length, 2); assert.equal(made.open.get('a').text, '一')
  for (let i = 0; i < 3; i++) { made.runs.at(-1).crash(); await turn() }
  assert.deepEqual([made.runs.length, by], [4, ['crash', 'crash']])
  // Asked again by someone: it is tried again.
  await pages.open({ id: 'c', kind: 'note', text: '二' })
  assert.equal(made.runs.length, 5)
  pages.stop()
  await assert.rejects(pages.open({ id: 'd', kind: 'note', text: '三' }), /退出/)
})

test('without the program, or when it cannot show the window, the caller hears why', async () => {
  await assert.rejects(createPages({ data: () => '', binary: () => undefined }).open({ id: 'a', kind: 'note' }), /linxiq-pages/)
  const made = program(), pages = pagesOf(made); made.mute = true
  const opening = pages.open({ id: 'a', kind: 'note' }); await until(() => made.lines.length)
  made.say({ error: true, id: 'a', text: 'no web control' })
  await assert.rejects(opening, /no web control/)
  assert.equal(pages.isOpen('a'), false)
})

test('marks are out of a screenshot, and notes take no input, for as long as any run needs it', async () => {
  const made = program(), pages = pagesOf(made)
  const steps = () => made.lines.filter(line => 'hide' in line || 'deaf' in line).map(line => JSON.stringify(line))
  assert.equal(await pages.unseen(async () => 1), 1)
  assert.equal(made.runs.length, 0, 'nothing is started for it')
  await pages.open({ id: 'n', kind: 'note', text: '一' })
  await pages.unseen(async () => {})
  assert.deepEqual(steps(), [], 'a note stays in the picture')
  const first = Promise.withResolvers()
  const long = pages.deaf(() => first.promise); await new Promise(resolve => setTimeout(resolve, 60))
  await pages.deaf(async () => assert.equal(steps().at(-1), '{"deaf":true}'))
  assert.equal(steps().at(-1), '{"deaf":true}', 'the longer one still runs')
  first.resolve(); await long; await turn()
  assert.equal(steps().at(-1), '{"deaf":false}')
  await assert.rejects(pages.deaf(async () => { throw new Error('refused') }), /refused/); await turn()
  assert.equal(steps().at(-1), '{"deaf":false}')
})

test('the computer connector takes its pictures without the marks, and keeps whole-screen input from the notes', async () => {
  const seen = [], aside = name => async () => { seen.push(name); return { ok: true, text: '', data: {} } }
  const connectors = createConnectors({ notes: { call: async (args, options) => ({ text: JSON.stringify({ args, by: options.caller.name }) }) }, pages: { unseen: aside('unseen'), deaf: aside('deaf') } })
  assert.ok(connectors.connectors.get('computer').tools.has('note'))
  assert.equal(createConnectors({}).connectors.get('computer').tools.has('note'), false)
  await connectors.call('computer', 'computer', { action: 'get_desktop_state', args: {} })
  await connectors.call('computer', 'computer', { action: 'click', args: { x: 10, y: 10, capture_id: 'c' } })
  await connectors.call('computer', 'computer', { action: 'press_key', args: { key: 'return', scope: 'desktop' } })
  assert.deepEqual(seen, ['unseen', 'deaf', 'deaf'], 'input that names no window is kept from the notes')
  assert.equal(JSON.parse((await connectors.call('computer', 'note', { text: '一' }, { caller: CODEX })).text).by, 'Codex')
  await assert.rejects(connectors.call('computer', 'note', { text: '一' }, { caller: CODEX, grantId: 'g' }), /not available/, 'not for someone from outside the account')
})

test('an Agent cannot press a note: not by its process, and a note does not hold up whole-screen input', async () => {
  for (const name of ['linxiq-pages', 'linxiq-pages.exe', '灵栖', '灵栖远程']) assert.equal(isOwnApp(name), true, name)
  const row = (pid, window_id, app_name) => ({ pid, window_id, app_name, is_on_screen: true })
  const rows = [row(500, 71, 'linxiq-pages'), row(3, 9, 'Notes')]
  const guard = ownUiGuard(async () => ({ text: JSON.stringify({ data: { windows: rows } }) }), { owns: pid => pid === 600, note: id => id === 71 })
  const whole = { action: 'click', args: { x: 5, y: 5, scope: 'desktop' } }
  assert.ok(await guard({ action: 'click', args: { pid: 500, window_id: 71, x: 1, y: 1 } }))
  assert.ok(await guard({ action: 'click', args: { pid: 600, window_id: 1, x: 1, y: 1 } }), 'also where the driver does not list it')
  assert.equal(inputAnywhere({ tool: 'click', args: whole.args }), true)
  assert.equal(inputAnywhere({ tool: 'call', driverTool: 'click', driverArgs: { x: 1, y: 1 } }), true)
  assert.equal(inputAnywhere({ tool: 'click', args: { pid: 3, x: 1, y: 1 } }), false)
  assert.equal(inputAnywhere({ tool: 'list_windows' }), false)
  assert.equal(await guard(whole), false, 'the note takes no input meanwhile (pages.deaf)')
  rows.push(row(500, 72, 'linxiq-pages'))
  assert.ok(await guard(whole), 'the company’s window is a window of linxiq like the others')
})
