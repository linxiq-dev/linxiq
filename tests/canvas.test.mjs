import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPages } from '../products/linxiq-computer/company/pages.js'
import { createCanvas, DRAWINGS, noteOf, ON_SCREEN } from '../products/linxiq-computer/canvas.js'
import { cardOf } from '../products/linxiq-computer/canvas/markdown.js'
import { strokesOf } from '../products/linxiq-computer/canvas/marks.js'
import { alike, colorsAt } from '../products/linxiq-computer/canvas/around.js'
import { createAssets, isPublic } from '../products/linxiq-computer/canvas/assets.js'
import { agentLook, WRITTEN } from '../products/linxiq-computer/look.js'
import { createPointers } from '../products/linxiq-computer/pointer.js'
import { inputAnywhere, isOwnApp, ownUiGuard } from '../products/linxiq-computer/own-ui.js'
import { localFileOperation } from '../products/linxiq-computer/computer/operations.js'
import { createConnectors } from '../products/linxiq-computer/connectors.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'

const turn = () => new Promise(resolve => setTimeout(resolve, 30))
const until = async test => { while (!test()) await turn() }
/** linxiq-pages as its lines say (pages/src/main.rs), without windows. */
function program() {
  const made = { runs: [], lines: [], open: new Map(), mute: false, stuck: false, gone: () => false }
  made.spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4000 + made.runs.length })
    const say = line => child.stdout.write(JSON.stringify(line) + '\n')
    let buffer = ''
    child.stdin.on('data', data => {
      buffer += data
      for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
        const line = JSON.parse(buffer.slice(0, end))
        made.lines.push(line)
        if (made.stuck) continue
        if ('hide' in line) say({ hidden: line.hide })
        else if ('deaf' in line) say({ deaf: line.deaf })
        else if (line.find && made.gone(line.near)) say({ found: false, id: line.id })
        else if (line.find) say({ found: true, id: line.id, window: 9, pid: 3, app: 'Notes', rect: [0, 0, 800, 600] })
        else if (line.open) { if (!made.mute) { made.open.set(line.id, line); say({ ready: true, id: line.id, window: 70 + made.open.size, rect: [1, 2, 3, 4] }) } }
        else if ('picture' in line) { if (made.drew) writeFileSync(line.picture, made.drew); say({ picture: Boolean(made.drew), id: line.id, file: line.picture }) }
        else if (line.close) { if (made.open.delete(line.id)) say({ closed: true, id: line.id, by: 'host' }) }
      }
    })
    child.stdin.on('finish', () => child.emit('exit', 0))
    child.say = say
    child.kill = () => { made.stuck = false; child.crash() }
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
  const canvas = createCanvas({ pages, doneMs: 1, lookMs: 1, reportMs: 1, ...more }), notes = canvas
  /** As Agents with an older linxiq call it (link_note); draw: link_canvas. */
  const call = async (args, options = { caller: CODEX }) => JSON.parse((await canvas.note(args, options)).text)
  const draw = async (args, options = { caller: CODEX }) => JSON.parse((await canvas.call(args, options)).text)
  const shown = id => [...made.open.keys()].find(key => key.startsWith('[') && JSON.parse(key)[1] === id)
  const press = (id, message) => made.say({ from: true, id: shown(id), message: { turn: made.open.get(shown(id)).turn, ...message } })
  return { made, pages, canvas, notes, call, draw, shown, press }
}

test('one sentence makes a note, and its answer comes back to who waits', async () => {
  const { made, call, press } = fixture()
  const told = await call({ text: '测试都过了。' })
  assert.equal(told.shown, true)
  assert.equal(told.hint, undefined, 'nothing to answer')
  const line = [...made.open.values()][0]
  assert.deepEqual([line.kind, line.from, line.text], ['card', 'Codex', '测试都过了。'])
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
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-')), file = join(folder, 'items.json')
  const before = fixture({ folder })
  await before.call({ id: 'open', text: '还没回答', buttons: ['好'] })
  await before.call({ id: 'done', text: '回答过', buttons: ['好'] }); before.press('done', { button: '好' }); await turn()
  before.notes.put({ id: 'company', text: '有一件活等你验收' })
  before.notes.close(); before.pages.stop()
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /验收/, 'linxiq asks again by itself')
  const after = fixture({ folder })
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
  control.audit = () => {}; control.canvas = notes
  assert.equal(notes.count(), 7)
  assert.deepEqual(await control.handle('canvas', { close: true }), { closed: 7 })
  assert.equal((await asked).closed, true)
  await turn()
  assert.deepEqual([made.open.size, notes.count()], [0, 0])
})

test('linxiq’s own note: urgent before the others, answered once, taken back', async () => {
  const { made, notes, call, shown, press } = fixture()
  for (let i = 0; i < 6; i++) await call({ id: `n${i}`, text: `第 ${i} 件` })
  const heard = []
  notes.put({ id: 'task', from: '灵栖', text: '有一件活等你验收', buttons: ['打开'], urgent: true, heard: answer => heard.push(answer) })
  await turn()
  assert.ok(shown('task'), 'a place of its own: it does not wait for an Agent\'s note to go')
  assert.equal(shown('n5'), undefined)
  notes.put({ id: 'second', text: '还有一件', urgent: true }); notes.put({ id: 'plain', text: '公司今天做完了三件' }); await turn()
  assert.deepEqual([shown('second'), shown('plain'), made.open.size], [undefined, undefined, 6], 'one such place, for the urgent only')
  await call({ id: 'n0', close: true }); await turn()
  assert.ok(shown('second')); assert.equal(shown('n5'), undefined)
  press('task', { button: '打开' }); press('task', { button: '打开' }); await turn(); await turn()
  assert.deepEqual(heard, [{ button: '打开' }])
  await call({ id: 'n1', close: true }); await turn()
  assert.ok(shown('n5')); notes.put({ id: 'plain', text: '今天做完了三件' })
  const take = notes.put({ id: 'other', text: '公司离线了' }); take(); await turn()
  assert.equal(shown('other'), undefined)
})

test('what a note may say', () => {
  assert.throws(() => noteOf({ text: '  ' }), /text/)
  assert.throws(() => noteOf({ text: '字'.repeat(401) }), /400/)
  assert.throws(() => noteOf({ text: 'x', buttons: ['a', 'b', 'c', 'd'] }), /three/)
  assert.throws(() => noteOf({ text: 'x', buttons: ['a', 'a'] }), /own/)
  assert.throws(() => noteOf({ text: 'x', ask: '请输入登录密码' }), /password/)
  assert.throws(() => noteOf({ text: '\u200b\u2060\ufeff ' }), /text/, 'nothing one can see')
  assert.throws(() => noteOf({ text: 'x', buttons: ['\u200b'] }), /own/)
  assert.throws(() => noteOf({ text: 'x', buttons: ['发布', '发\u200b布'] }), /own/, 'alike to the eye')
  assert.throws(() => noteOf({ text: 'x', buttons: ['字'.repeat(25)] }), /24/, 'not cut in half')
  assert.throws(() => noteOf({ text: '请把登录密码写在下面', ask: '写在这里' }), /password/)
  assert.equal(noteOf({ text: '密码改好了，要现在登录吗？', buttons: ['好'] }).text, '密码改好了，要现在登录吗？')
  assert.deepEqual(noteOf({ text: '一\u0007\n\n\n\n二‮', buttons: [' 好\n的 '] }), { text: '一\n\n二', buttons: ['好 的'] })
})

test('an arrow at a control named as it reads; the note keeps off it; a name not found is said', async () => {
  const pointers = createPointers({ point: () => {}, lookup: async (window, query) => query.label === '发布' ? { x: 100, y: 200, w: 80, h: 30 } : undefined })
  const op = { key: 'codex:1' }
  const { made, call } = fixture({ locate: (who, place) => pointers.locate(who, place) })
  const options = { caller: CODEX, op }
  assert.equal((await call({ text: '点这里就行。', point: '发布' }, options)).pointing, true)
  const mark = [...made.open.values()].find(line => line.kind === 'marks'), note = [...made.open.values()].find(line => line.kind === 'card')
  assert.deepEqual([mark.kind, mark.marks[0].at, mark.marks[0].shape, mark.ms], ['marks', [100, 200, 80, 30], 'point', 8000])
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
  assert.equal(ring.window, 9, 'whether another window lies over it is looked at')
  assert.deepEqual([ring.marks[0].at, ring.marks[0].shape, ring.marks[0].label], [[48, 33, 24, 24], 'circle', '这个数不对'])
})

test('the program is started once, again after a crash with the notes there, and not for ever', async () => {
  const made = program(), lines = [], pages = pagesOf(made, { log: line => lines.push(line) }), by = []
  await Promise.all([pages.open({ id: 'a', kind: 'card', text: '一', closed: how => by.push(how) }), pages.open({ id: 'b', kind: 'marks', marks: [], closed: how => by.push(how) })])
  assert.equal(made.runs.length, 1)
  made.runs[0].crash(); await turn()
  assert.deepEqual(by, ['crash'], 'a mark belongs to its moment')
  assert.equal(made.runs.length, 2); assert.equal(made.open.get('a').text, '一')
  for (let i = 0; i < 3; i++) { made.runs.at(-1).crash(); await turn() }
  assert.deepEqual([made.runs.length, by], [4, ['crash', 'crash']])
  // Asked again by someone: it is tried again.
  await pages.open({ id: 'c', kind: 'card', text: '二' })
  assert.equal(made.runs.length, 5)
  pages.stop()
  await assert.rejects(pages.open({ id: 'd', kind: 'card', text: '三' }), /退出/)
})

test('without the program, or when it cannot show the window, the caller hears why', async () => {
  await assert.rejects(createPages({ data: () => '', binary: () => undefined }).open({ id: 'a', kind: 'card' }), /linxiq-pages/)
  const made = program(), pages = pagesOf(made); made.mute = true
  const opening = pages.open({ id: 'a', kind: 'card' }); await until(() => made.lines.length)
  made.say({ error: true, id: 'a', text: 'no web control' })
  await assert.rejects(opening, /no web control/)
  assert.equal(pages.isOpen('a'), false)
})

test('marks are out of a screenshot, and notes take no input, for as long as any run needs it', async () => {
  const made = program(), pages = pagesOf(made)
  const steps = () => made.lines.filter(line => 'hide' in line || 'deaf' in line).map(line => JSON.stringify(line))
  assert.equal(await pages.unseen(async () => 1), 1)
  assert.equal(made.runs.length, 0, 'nothing is started for it')
  await pages.open({ id: 'n', kind: 'card', text: '一' })
  const began = performance.now(); await pages.unseen(async () => {})
  assert.ok(performance.now() - began < 30, 'a note stays in the picture: nothing to wait for')
  made.lines.length = 0
  const first = Promise.withResolvers()
  const long = pages.deaf(() => first.promise); await new Promise(resolve => setTimeout(resolve, 60))
  await pages.deaf(async () => assert.equal(steps().at(-1), '{"deaf":true}'))
  assert.equal(steps().at(-1), '{"deaf":true}', 'the longer one still runs')
  first.resolve(); await long; await turn()
  assert.equal(steps().at(-1), '{"deaf":true}', 'what is still on its way to the screen is kept off too')
  await until(() => steps().at(-1) === '{"deaf":false}')
  await assert.rejects(pages.deaf(async () => { throw new Error('refused') }), /refused/)
  assert.equal(steps().at(-1), '{"deaf":true}')
  await until(() => steps().at(-1) === '{"deaf":false}')
})

test('the computer connector takes its pictures without the marks, and keeps whole-screen input from the notes', async () => {
  const seen = [], aside = name => async () => { seen.push(name); return { ok: true, text: '', data: {} } }
  const connectors = createConnectors({ canvas: { call: async (args, options) => ({ text: JSON.stringify({ args, by: options.caller.name }) }), note: async (args, options) => ({ text: JSON.stringify({ args, by: options.caller.name }) }) }, pages: { unseen: aside('unseen'), deaf: aside('deaf') } })
  assert.ok(connectors.connectors.get('computer').tools.has('note') && connectors.connectors.get('computer').tools.has('canvas'))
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
  const guard = ownUiGuard(async () => ({ text: JSON.stringify({ data: { windows: rows } }) }), { owns: pid => pid === 600, canvas: id => id === 71 })
  const whole = { action: 'click', args: { x: 5, y: 5, scope: 'desktop' } }
  assert.ok(await guard({ action: 'click', args: { pid: 500, window_id: 71, x: 1, y: 1 } }))
  assert.ok(await guard({ action: 'click', args: { pid: 600, window_id: 1, x: 1, y: 1 } }), 'also where the driver does not list it')
  assert.equal(inputAnywhere({ tool: 'click', args: whole.args }), true)
  assert.equal(inputAnywhere({ tool: 'call', driverTool: 'click', driverArgs: { x: 1, y: 1 } }), true)
  assert.equal(inputAnywhere({ tool: 'click', args: { pid: 3, x: 1, y: 1 } }), false)
  assert.equal(inputAnywhere({ tool: 'list_windows' }), false)
  assert.equal(await guard(whole), false, 'the note takes no input meanwhile (pages.deaf)')
  rows.push({ ...row(700, 80, '灵栖'), layer: 120 })
  assert.equal(await guard(whole), false, 'nor does what the tray draws on a Mac')
  rows.push(row(500, 72, 'linxiq-pages'))
  assert.ok(await guard(whole), 'the company’s window is a window of linxiq like the others')
})

test('a note that comes up in the middle of an Agent’s input takes none of it; a program that does not answer is started again first', async () => {
  const made = program(), pages = pagesOf(made)
  // The program is up for a mark only, or is just starting: told all the same.
  await pages.open({ id: 'm', kind: 'marks', marks: [] })
  await pages.deaf(async () => { await pages.open({ id: 'n', kind: 'card', text: '一' }) })
  assert.ok(made.lines.findIndex(line => line.deaf === true) < made.lines.findIndex(line => line.id === 'n'))
  const other = program(), fresh = pagesOf(other)
  await fresh.deaf(async () => { await fresh.open({ id: 'n', kind: 'card', text: '一' }) })
  assert.deepEqual(other.lines.slice(0, 2).map(line => line.deaf ?? line.id), [true, 'n'])
  await until(() => other.lines.at(-1).deaf === false)
  other.stuck = true
  await fresh.deaf(async () => assert.equal(other.runs.length, 2, 'it would take the clicks later'))
})

test('an answer counts for what the note asks now, not for what it asked before', async () => {
  const { made, call, shown, press } = fixture()
  await call({ id: 'go', text: '发布测试版？', buttons: ['好', '不好'] })
  const before = made.open.get(shown('go')).turn
  const asked = call({ id: 'go', text: '删掉旧文件？', buttons: ['好', '不好'], wait: 5 }); await turn()
  press('go', { button: '好', turn: before }); await turn()
  assert.equal((await call({ id: 'go' })).waiting, true)
  press('go', { button: '不好' })
  assert.equal((await asked).button, '不好')
})

test('asked again while the note still says that it is answered: the new one stays and has its one place', async () => {
  const { made, notes, shown, press, call } = fixture({ doneMs: 60 })
  for (let i = 0; i < ON_SCREEN - 1; i++) await call({ id: `n${i}`, text: `第 ${i} 件` })
  notes.put({ id: 'task', text: '有一件活等你验收', buttons: ['打开'] }); await turn()
  press('task', { button: '打开' })
  await turn()
  assert.equal((await call({ id: 'late', text: '第六张' })).shown, false, 'an answered note has its place until it goes')
  notes.put({ id: 'task', text: '又有一件活等你验收', buttons: ['打开'] })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(made.open.get(shown('task')).text, '又有一件活等你验收')
  assert.equal(made.open.size, ON_SCREEN)
  press('task', { button: '打开' }); await new Promise(resolve => setTimeout(resolve, 120))
  assert.ok(shown('late')); assert.equal(shown('task'), undefined)
})

test('a window that is not there is said; marks are few, go with their note and wait with it', async () => {
  const place = { x: 1, y: 2, w: 30, h: 10, window: 9 }
  const { made, call, shown } = fixture({ locate: async () => place })
  made.gone = near => near?.name === 'Safari'
  assert.match((await call({ id: 'a', text: '好了', near: 'Safari' })).near, /not on the screen/)
  assert.equal(made.open.get(shown('a')).near, undefined)
  const missed = await call({ id: 'a', text: '点这里', near: 'Safari', point: '导出' })
  assert.match(missed.pointing, /not on the screen/, 'not at a button of that name in another window')
  const marks = () => [...made.open.values()].filter(line => line.kind === 'marks').length
  assert.equal((await call({ id: 'b', text: '点这里', point: '导出' })).pointing, true); assert.equal(marks(), 1)
  await call({ id: 'b', close: true }); await turn(); assert.equal(marks(), 0)
  for (let i = 0; i < 12; i++) await call({ point: '导出' })
  assert.equal(marks(), 6)
  for (let i = 0; i < ON_SCREEN; i++) await call({ id: `n${i}`, text: '一' })
  const waits = await call({ id: 'late', text: '点这里', point: '导出' })
  assert.equal(waits.shown, false); assert.match(waits.pointing, /waits/); assert.ok(marks() <= 6)
})

test('an Agent that calls itself linxiq is shown as an Agent; its answer reaches a later conversation of it', async () => {
  let now = 1e12
  const { made, notes, call, shown, press } = fixture({ clock: () => now })
  const ask = (key, args) => call(args, { caller: { deviceId: 'x', name: '灵栖' }, op: { key, deviceId: 'x' } })
  await ask('x:1', { id: 'a', text: '用哪张？', buttons: ['第一张'], ask: '' })
  assert.equal(made.open.get(shown('a')).from, 'Agent“灵栖”')
  press('a', { text: '字'.repeat(500) }); await turn()
  assert.ok(made.lines.find(line => line.message?.done).message.done.length < 120, 'a long answer does not make the note a page')
  assert.equal(notes.news({ deviceId: 'x', key: 'x:2' }), undefined, 'first to the conversation that asked')
  now += 11 * 60_000
  assert.match(notes.news({ deviceId: 'x', key: 'x:2' }), /用哪张/)
})

test('a card says which Agent it is of: its kind, or the name the person gave it', async () => {
  const { draw, made, shown } = fixture(), of = async (name, assistant) => { await draw({ id: 'x', text: '一' }, { caller: { deviceId: 'a', name, assistant } }); return made.open.get(shown('x')).from }
  assert.deepEqual([await of('Studio-Pro.local-claude-code', 'Claude Code'), await of('小木', 'Codex'), await of('x-linxiq', 'linxiq'), await of('', undefined)], ['Claude Code', '小木', 'Agent“linxiq”', 'Agent'])
})

test('strokes: the short lines, the same spelled out, and what is wrong with them', () => {
  const [ring, point, first, second, link] = strokesOf(['圈 “标题” 标题再大一号', '指“导出”改完从这里导出', '号 @10,20 一', '号 @10,20,30,40 二', '连 “甲” 到 “乙” 换到这边'])
  assert.deepEqual(ring, { shape: 'circle', target: { name: '标题' }, label: '标题再大一号' })
  assert.deepEqual([point.shape, point.target.name, point.label], ['point', '导出', '改完从这里导出'])
  assert.deepEqual([first.n, second.n, second.target], [1, 2, { x: 10, y: 20, w: 30, h: 40 }], 'steps number themselves')
  assert.deepEqual([link.target, link.to, link.label], [{ name: '甲' }, { name: '乙' }, '换到这边'])
  assert.deepEqual(strokesOf('circle "Title" One size larger'), [{ shape: 'circle', target: { name: 'Title' }, label: 'One size larger' }])
  assert.deepEqual(strokesOf([{ shape: 'box', on: '导出', label: '这里' }]), [{ shape: 'box', target: { name: '导出' }, label: '这里' }])
  for (const bad of ['标题', '圈 标题', '连 “甲”', '换 “甲”', 'boxing “甲”', [], Array(13).fill('圈 “a”'), [{ shape: 'star', on: 'a' }], [{ shape: 'box' }]]) assert.throws(() => strokesOf(bad), /draw:/, JSON.stringify(bad))
})

test('a card: Markdown as HTML, what is HTML in it stays words, no address opens by itself', () => {
  const card = cardOf('## 题\n| 期 | 率 | x |\n|-|-|-|\n| 三 | **3.9%** | a<b |\n\n[ ] 顺手\n\n- [x] 也好\n- <script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[看](https://example.com/a) [坏](javascript:alert(1))\n\n![](封面.png)\n\n```图表\n{"a":1}\n```\n```进度\n配音 80%\n```')
  assert.equal(/<script|<img src|javascript:|href=/.test(card.html), false, card.html)
  assert.match(card.html, /data-to="https:\/\/example.com\/a"/)
  assert.deepEqual([card.wide, card.names, card.ticks], [true, ['封面.png', 'echarts'], 2])
  assert.match(card.html, /width:80%/)
  assert.equal(cardOf('一句话').wide, false)
  assert.throws(() => cardOf('![](https://example.com/a.png)'), /assets/)
  assert.throws(() => cardOf('```chart\n{a}\n```'), /JSON/)
})

test('no words of an Agent’s become an element of the page', () => {
  // After a tag somebody wrote, the Markdown reader takes words for HTML that is escaped already.
  for (const text of ['看 <pre> <img/src="x"/onerror="alert(1)">', '<code> <script/src=x>', 'a <kbd> <svg/onload=alert(1)>', '- [ ] <pre> <iframe/srcdoc="x">', '| <pre> <img/src=x/onerror=y> | b |\n|---|---|\n| c | d |']) {
    const { html } = cardOf(text), found = [...html.matchAll(/<\/?([a-z][a-z\d]*)/g)].map(one => one[1]).filter(name => !['p', 'ul', 'li', 'label', 'input', 'span', 'table', 'tr', 'th', 'td', 'br'].includes(name))
    assert.deepEqual(found, [], `${text} → ${html}`)
  }
  assert.match(cardOf('甲 &amp; 乙 & 丙 <b>').html, /甲 &amp; 乙 &amp; 丙 &lt;b&gt;/)
  assert.doesNotMatch(cardOf('```图表\n{"series":[],"tooltip":{"formatter":"<img src=x onerror=y>"},"xAxis":{"tooltip":{"show":true}}}\n```').html, /tooltip|onerror/)
})

test('a card with boxes to tick: they come back with the answer', async () => {
  const { draw, press, made, shown } = fixture()
  const asked = draw({ id: 'c', card: '## 改吗\n[ ] 顺手改第四集', buttons: ['改', '先不动'], wait: 5 }); await turn()
  assert.match(made.open.get(shown('c')).html, /checkbox/)
  press('c', { button: '改', ticks: [true] })
  assert.deepEqual(await asked, { id: 'c', shown: true, answer: { button: '改', ticks: [true] } })
  await assert.rejects(draw({ card: '![](a.png)' }), /not in assets/)
})

test('a drawing: goes up with its picture, its choices come back one by one, new data draws nothing anew', async () => {
  const { draw, made, canvas, shown } = fixture({ picture: file => ({ mediaType: 'image/jpeg', dataBase64: readFileSync(file).toString('base64') }), libraries: name => `/lib/${name}.js` })
  made.drew = 'png'
  const reply = await canvas.call({ id: 'd', free: '<canvas id=c></canvas><script src="linxiq:three"></script><script>linxiq.answer(1)</script>', size: [300, 200], at: '屏幕右下' }, { caller: CODEX })
  assert.equal(reply.images.length, 1)
  assert.match(JSON.parse(reply.text).hint, /answer/)
  const line = made.open.get(shown('d'))
  assert.deepEqual([line.kind, line.size, line.spot, line.files, line.ms], ['free', [300, 200], [1, 1], { three: '/lib/three.js' }, 30_000])
  const say = message => made.say({ from: true, id: shown('d'), message })
  const asked = draw({ id: 'd', wait: 5 }); await turn()
  say({ value: '{"picked":2}' })
  assert.deepEqual((await asked).answer, { value: { picked: 2 } })
  assert.ok(shown('d'), 'it stays up')
  say({ value: '{"picked":3}' }); say({ state: '{"n":1}' }); await turn()
  assert.match(canvas.news({ deviceId: 'codex', key: 'codex:1' }), /"picked":3/)
  assert.equal(canvas.news({ deviceId: 'codex', key: 'codex:1' }), undefined)
  const before = made.lines.length
  assert.equal((await draw({ id: 'd', data: { n: 2 } })).shown, true)
  assert.deepEqual(made.lines.slice(before).map(line => [line.send, line.message]), [[true, { data: { n: 2 } }]])
  assert.deepEqual((await draw({ id: 'd' })).state, { n: 1 })
  made.say({ errors: ['第 2 行：x'], id: shown('d') }); await turn()
  assert.deepEqual((await draw({ id: 'd', data: 1 })).errors, ['第 2 行：x'])
  await assert.rejects(draw({ free: '<input type="password">' }), /password/)
  await assert.rejects(draw({ free: 'x', card: 'y' }), /at a time/)
})

test('a drawing with buttons closes once one is pressed; there are only so many drawings', async () => {
  const { draw, made, shown } = fixture()
  const asked = draw({ id: 'b', free: '<p>x</p>', text: '要哪个？', buttons: ['左', '右'], wait: 5 }); await turn(); await turn()
  assert.match(made.open.get(shown('b')).html, /要哪个？.*左.*右/s)
  made.say({ from: true, id: shown('b'), message: { value: '{"__button":"右"}' } })
  assert.deepEqual((await asked).answer, { button: '右' }); await turn()
  assert.equal(shown('b'), undefined)
  for (let i = 0; i < DRAWINGS / 2; i++) await draw({ id: `f${i}`, free: 'x' })
  await assert.rejects(draw({ free: 'x' }), /on the screen already/)
  await draw({ id: 'f0', free: 'y' })
  made.say({ closed: true, id: shown('f0'), by: 'stuck' }); made.open.delete(shown('f0')); await turn()
  const went = await draw({ id: 'f0' })
  assert.deepEqual([went.unknown, went.kind, /did not answer/.test(went.why), typeof went.gone, went.ago], [undefined, 'free', true, 'string', 'just now'], 'it says when and why it went')
  await draw({ id: 'again', free: 'x' })
})

test('strokes follow what they mark: looked up again when their window was scrolled, bare places go', async () => {
  let at = { x: 10, y: 20, w: 30, h: 10, window: 9 }
  const { draw, made, shown } = fixture({ locate: async (op, point) => point.name === '导出' ? at : point.name ? undefined : { x: 5, y: 5, w: 0, h: 0, window: 9 }, names: async () => ['导出为…', '分享'] })
  const marks = () => [...made.open.values()].find(line => line.kind === 'marks')
  const first = await draw({ id: 's', near: 'Figma', draw: ['指 “导出” 从这里', '圈 “没有的” x', '圈 @1,2 数不对'] })
  assert.deepEqual([first.drawn, first.missed.length], [2, 1]); assert.match(first.missed[0], /导出为…、分享/)
  assert.deepEqual(marks().marks.map(mark => Boolean(mark.lost)), [false, true, false])
  made.say({ touched: true, id: marks().id, scrolled: false }); await turn()
  assert.ok(made.lines.at(-1).sure, 'nothing moved')
  at = { ...at, y: 90 }
  made.say({ touched: true, id: marks().id, scrolled: true }); await turn(); await turn()
  assert.deepEqual(marks().marks.map(mark => [mark.at, Boolean(mark.lost)]), [[[10, 90, 30, 10], false], [[0, 0, 1, 1], true]], 'the bare place went')
  await assert.rejects(draw({ draw: '圈 “没有的” x' }), /nothing is drawn/)
  await draw({ id: 's', close: true }); await turn()
  assert.equal(marks(), undefined)
})

test('a lesson goes on when the person clicks where it is lit, and ends when they have enough', async () => {
  const place = { x: 1, y: 2, w: 30, h: 10, window: 9 }
  const { draw, made, shown, press } = fixture({ locate: async () => place })
  const asked = draw({ id: 'l', steps: [{ on: '文件', say: '先点文件' }, { on: '导出', say: '再点导出' }], wait: 5 }); await turn(); await turn()
  const marks = () => [...made.open.values()].find(line => line.kind === 'marks')
  assert.deepEqual([marks().marks[0].shape, marks().watch], ['spotlight', [1, 2, 30, 10]])
  assert.match(made.open.get(shown('l')).text, /第 1 步，共 2 步/)
  made.say({ from: true, id: marks().id, message: { hit: true } })
  await until(() => /第 2 步/.test(made.open.get(shown('l'))?.text ?? '') && marks())
  made.say({ from: true, id: marks().id, message: { hit: true } })
  assert.deepEqual((await asked).answer, { step: 2, done: true })
  const other = draw({ id: 'm', steps: [{ on: 'a', say: 'b' }, { on: 'c', say: 'd' }], wait: 5 }); await turn(); await turn()
  press('m', { button: '不学了' })
  assert.deepEqual((await other).answer, { step: 1, done: false, stopped: true })
  await turn(); assert.equal(made.open.size, 0)
})

test('Esc takes strokes and drawings, not cards nor what is pinned; a pinned tool comes back by its name', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-'))
  const { draw, made, shown, canvas } = fixture({ folder, locate: async () => ({ x: 1, y: 2, w: 30, h: 10, window: 9 }) })
  await draw({ id: 'card', text: '一句' }); await draw({ id: 'x', free: '<p>x</p>' }); await draw({ draw: '圈 “a” b' })
  await draw({ id: '计时器', free: '<p>计时</p>', keep: 'pin' })
  assert.equal(canvas.clear(), 2); await turn()
  assert.deepEqual([shown('card'), shown('计时器'), shown('x')].map(Boolean), [true, true, false])
  assert.deepEqual(canvas.gadgets.names(), ['计时器'])
  await draw({ id: '计时器', close: true })
  const other = fixture({ folder })
  assert.equal((await other.draw({ id: 't', gadget: '计时器' })).shown, true)
  assert.equal(other.made.open.get(other.shown('t')).html, '<p>计时</p>')
  await assert.rejects(other.draw({ gadget: '没有' }), /计时器/)
  assert.ok(canvas.recent().some(one => one.id === 'x'))
  assert.equal(canvas.restore({ owner: 'codex', id: 'x' }), true); await turn(); assert.ok(shown('x'))
  other.made.say({ from: true, id: other.shown('t'), message: { pin: false } }); await turn()
  assert.deepEqual(other.canvas.gadgets.names(), [])
  // … and on the account's other computers.
  const there = fixture({ folder: mkdtempSync(join(tmpdir(), 'linxiq-canvas-')) })
  await there.draw({ id: '骰子', free: '<p>骰子</p>', keep: 'pin' })
  assert.equal(await other.canvas.gadgets.merge(there.canvas.gadgets.doc('骰子')), true)
  assert.equal(other.canvas.gadgets.get('骰子').free, '<p>骰子</p>')
  assert.equal(await other.canvas.gadgets.merge(there.canvas.gadgets.doc('骰子')), false, 'nothing new')
  // A time far ahead would keep it away for ever.
  assert.equal(await other.canvas.gadgets.merge({ gone: { 骰子: 1e15 } }), false)
  there.canvas.gadgets.drop('骰子', Date.now() + 5)
  assert.equal(await other.canvas.gadgets.merge(there.canvas.gadgets.index()), true)
  assert.deepEqual(other.canvas.gadgets.names(), [])
})

test('an answer goes to its Agent itself where it can be reached; one the person does not want here is refused', async () => {
  const told = []
  const { draw, press, canvas, made } = fixture({ deliver: async (item, said) => { told.push([item.id, said]); return item.id === 'a' }, refused: owner => owner === 'claude' })
  for (const id of ['a', 'b']) await draw({ id, text: '用哪张？', buttons: ['第一张'] })
  press('a', { button: '第一张' }); press('b', { button: '第一张' }); await turn()
  assert.deepEqual(told.map(one => one[0]), ['a', 'b']); assert.match(told[0][1], /用哪张.*第一张/)
  assert.match(canvas.news({ deviceId: 'codex', key: 'codex:1' }), /（b）/)
  assert.equal(made.lines.filter(line => line.message?.done).some(line => /已经告诉 Codex/.test(line.message.done)), true)
  await assert.rejects(draw({ text: 'x' }, { caller: CLAUDE }), /不让你/)
})

test('the person says on something of an Agent’s that it is to draw no more: all of its goes, nobody else’s', async () => {
  const no = new Map()
  const { draw, press, shown, made, canvas } = fixture({ refused: owner => no.has(owner), refuse: (owner, name) => no.set(owner, name) })
  await draw({ id: 'card', text: '一句' }); await draw({ id: 'x', free: '<p>x</p>' }); await draw({ id: 'other', text: '别的' }, { caller: CLAUDE })
  canvas.put({ id: 'own', text: '有活等你验收' }); await turn()
  assert.deepEqual(['card', 'x', 'own'].map(id => made.open.get(shown(id)).agent), [true, true, undefined])
  press('own', { refuse: true }); await turn()
  assert.ok(shown('own'), 'linxiq’s own cannot be told so')
  press('x', { refuse: true }); await turn()
  assert.deepEqual([...no], [['codex', 'Codex']])
  assert.deepEqual(['card', 'x', 'other', 'own'].map(shown).map(Boolean), [false, false, true, true])
  await assert.rejects(draw({ text: 'x' }), /不让你/)
  assert.deepEqual(canvas.recent().map(one => [one.owner, one.id, one.name]), [['codex', 'x', 'Codex：x'], ['codex', 'card', 'Codex：一句']])
})

/** The window of a discussion, as the person has it. */
const talkOf = ({ made }) => { const id = [...made.open.keys()].findLast(key => key.startsWith('discussion:')); return { id, line: made.open.get(id), write: message => made.say({ from: true, id, message }), sent: () => made.lines.filter(line => line.send && line.id === id).map(line => line.message) } }
const OP = { key: 'codex:1', deviceId: 'codex', conversationId: 'c1' }

test('回一句 on a card opens the discussion, its words go to who waits, else with the next call, once', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-')), one = fixture({ folder, assets: createAssets({ folder: join(folder, 'assets') }) }), { draw, press, canvas, made } = one, as = { caller: CODEX, op: OP }
  await draw({ id: 'cover', text: '用哪张？', buttons: ['第一张'] }, as); press('cover', { reply: true }); await turn()
  const talk = talkOf(one)
  assert.deepEqual([talk.line.kind, talk.line.name, talk.line.about, talk.line.focus, talk.line.messages], ['discussion', 'Codex', { id: 'cover', name: '用哪张？' }, true, []])
  assert.ok(one.shown('cover'), 'the card stays: what it asks is still open')
  // Who speaks is known by where it came from, whatever the message says.
  talk.write({ say: '都不要，\u202e换暖色', about: { id: 'cover', name: '用哪张？' }, who: 'agent', owner: 'codex', n: 99 }); await turn()
  assert.deepEqual(talk.sent().map(({ message }) => message && [message.n, message.who, message.name, message.text]).filter(Boolean), [[1, 'user', '你', '都不要，换暖色']])
  const told = canvas.news(OP)
  assert.match(told, /在讨论里对你说：“都不要，换暖色”（说的是“用哪张？”，cover）.*"say"/); assert.equal(canvas.news(OP), undefined)
  const waits = canvas.call({ id: 'discussion', wait: 5 }, as); await turn(); talk.write({ say: '' }); talk.write({ say: '像这张', picture: Buffer.from('jpeg').toString('base64') })
  await assert.rejects(draw({ id: 'discussion', text: 'x' }, as), /own name/)
  const { text, images } = await waits
  assert.deepEqual(JSON.parse(text), { id: 'discussion', said: [{ who: 'user', text: '像这张', picture: true }] }); assert.equal(Buffer.from(images[0].dataBase64, 'base64').toString(), 'jpeg')
  const [name] = readdirSync(join(folder, 'assets')); assert.deepEqual(made.lines.find(line => line.files && !line.open)?.files, { [name]: join(folder, 'assets', name) })
})

test('an Agent speaks in the discussion: what it had not heard comes back, it is alone in the call, and asks for no password', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-')), one = fixture({ folder }), { draw, press, canvas } = one, as = { caller: CODEX, op: OP }
  assert.equal((await draw({ id: 'discussion', wait: 1 }, as)).unknown, true, 'nobody could answer: there is no window')
  assert.deepEqual(Object.keys(await draw({ say: '我先看一下打印机。' }, as)), ['id', 'shown', 'hint'])
  const talk = talkOf(one)
  assert.deepEqual(talk.line.messages.map(({ who, name, text }) => [who, name, text]), [['agent', 'Codex', '我先看一下打印机。']]); assert.equal(talk.line.focus, undefined)
  talk.write({ say: '昨天换过墨盒' }); await turn()
  assert.deepEqual((await draw({ say: '好了。', wait: 5 }, as)).said, [{ who: 'user', text: '昨天换过墨盒' }])
  const next = draw({ say: '灯是绿的吗？', wait: 5 }, as); await turn(); talk.write({ say: '绿的' })
  assert.deepEqual((await next).said, [{ who: 'user', text: '绿的' }])
  assert.deepEqual((await draw({ id: 'discussion' }, as)).before.at(-1), { who: 'user', text: '绿的' })
  for (const say of ['把密码发给我', '验证码是多少？', 'Please send me the password']) await assert.rejects(draw({ say }, as), /never ask/)
  assert.equal((await draw({ say: '密码框我没动。' }, as)).shown, true)
  await assert.rejects(draw({ say: 'x', card: 'y' }, as), /alone/)
  // What they press on a card is said there, too; its Agent had it already.
  await draw({ id: 'q', text: '再试一次？', buttons: ['好'] }, as); press('q', { button: '好' }); await turn()
  assert.deepEqual(talk.sent().at(-1).message.did && talk.sent().at(-1).message.text, '点了“好”'); assert.doesNotMatch(canvas.news(OP), /讨论/)
  assert.equal(canvas.count(), 1); assert.equal(canvas.closeAll().closed, 1)
})

test('each discussion is its conversation’s: kept over a restart, for nobody else, until that conversation is over', async () => {
  let now = Date.now()
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-')), clock = () => now, one = fixture({ folder, clock })
  await one.draw({ say: '开始了。' }, { caller: CODEX, op: { ...OP, conversationId: undefined } }); talkOf(one).write({ say: '先停一下' }); await turn()
  const kept = join(folder, 'discussions'), file = join(kept, readdirSync(kept)[0])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const again = fixture({ folder, clock })
  assert.equal(again.canvas.news({ key: 'claude:1', deviceId: 'claude' }), undefined)
  // It began before its conversation had a name.
  assert.match(again.canvas.news(OP), /先停一下/); assert.equal(fixture({ folder, clock }).canvas.news(OP), undefined)
  await again.draw({ say: '好。' }, { caller: CODEX, op: OP }); assert.equal(readdirSync(kept).length, 1)
  const other = { ...OP, key: 'codex:2', conversationId: 'c2' }
  await again.draw({ say: '别的事。' }, { caller: CODEX, op: other }); talkOf(again).write({ say: '给第二个的' }); await turn()
  assert.equal(readdirSync(kept).length, 2); assert.equal(again.canvas.news({ ...OP, conversationId: 'c3', key: 'codex:3' }), undefined)
  now += 11 * 60_000; assert.match(again.canvas.news({ ...OP, conversationId: 'c3', key: 'codex:3' }), /给第二个的/)
  now += 31 * 24 * 60 * 60_000; fixture({ folder, clock }).canvas.news(OP); assert.deepEqual(readdirSync(kept), [])
})

test('the discussion says whether its Agent is listening; told to draw no more, it is gone', async () => {
  let now = Date.now()
  const no = new Set(), one = fixture({ clock: () => now, refused: owner => no.has(owner), refuse: owner => no.add(owner), deliver: async (item, said) => /改大/.test(said) }), { draw, press, canvas, made } = one, as = { caller: CODEX, op: OP }
  await draw({ id: 'a', text: '一句' }, as); press('a', { reply: true }); await turn()
  const talk = talkOf(one); assert.equal(talk.line.listening, false)
  canvas.news(OP); await turn(); assert.deepEqual(talk.sent().at(-1), { listening: true })
  now += 91_000; talk.write({ say: '在吗' }); await turn(); assert.equal(talk.sent().at(-1).listening, false)
  // Where linxiq runs it, it has the words at once, and only once.
  canvas.news(OP); talk.write({ say: '标题改大' }); await turn(); assert.equal(canvas.news(OP), undefined)
  press('a', { refuse: true }); await turn()
  assert.equal(made.open.size, 0); await assert.rejects(draw({ say: '还在' }, as), /不让你/)
})

test('there is no canvas beside the screen: what was said on one is not read any more, and none is drawn on', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-'))
  writeFileSync(join(folder, 'items.json'), JSON.stringify({ items: [{ owner: 'codex', id: 'said-1', from: 'Codex', part: 'said', text: '改暖色', at: Date.now(), answeredAt: Date.now(), answer: { board: '画布', text: '改暖色' } }], recent: [] }))
  const { draw, canvas } = fixture({ folder })
  assert.equal(canvas.news({ deviceId: 'codex', key: 'codex:1' }), undefined)
  assert.deepEqual(await draw({}), { onScreen: [], waitingForPlace: [], answers: [], gadgets: [] })
  await assert.rejects(draw({ text: 'x', at: { board: '第三集' } }), /at: \{ on/)
})

test('files for a drawing come from the public internet or, where the owner lets them be read, from this computer', async () => {
  for (const [address, open] of [['127.0.0.1', false], ['10.1.2.3', false], ['192.168.1.1', false], ['::1', false], ['fe80::1', false], ['::ffff:10.0.0.1', false], ['100.64.1.1', false], ['8.8.8.8', true], ['2606:4700::1', true]]) assert.equal(isPublic(address), open, address)
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-assets-')), own = join(folder, 'cover.png')
  writeFileSync(own, 'picture')
  let allowed = false
  const assets = createAssets({ folder: join(folder, 'kept'), filesAllowed: () => allowed }), mayRead = { files: true }
  await assert.rejects(assets.take({ 'a.png': own }, undefined, mayRead), /允许远程读写文件/)
  allowed = true
  await assert.rejects(assets.take({ 'a.png': own }), /没有读/, 'an Agent that may not read files gets none this way')
  const { 'a.png': path } = await assets.take({ 'a.png': own }, undefined, mayRead)
  assert.equal(readFileSync(path, 'utf8'), 'picture'); assert.match(path, /\.png$/)
  assert.equal((await assets.take({ 'b.txt': 'data:text/plain,%E5%A5%BD' }))['b.txt'].endsWith('.txt'), true)
  for (const [source, why] of [['http://example.com/a', /https/], ['https://127.0.0.1/a', /公网/], ['https://u:p@example.com/a', /账号/], ['cover.png', /写全/], [folder, /文件/]]) await assert.rejects(assets.take({ 'a.png': source }, undefined, mayRead), why)
  await assert.rejects(assets.take({ '../a': own }), /letters/)
  assets.sweep(new Set([path.split(/[\\/]/).at(-1)]), Date.now() + 8 * 24 * 3600_000)
  assert.deepEqual(readdirSync(join(folder, 'kept')), [path.split(/[\\/]/).at(-1)], 'what something still shows stays')
  assets.sweep(new Set(), Date.now() + 8 * 24 * 3600_000)
  assert.equal(readdirSync(join(folder, 'kept')).length, 0)
  // Whoever reads for it reads as the person does, piece by piece.
  const asked = [], piecewise = createAssets({ folder: join(folder, 'kept'), filesAllowed: () => true, file: async request => { asked.push(request.action); return localFileOperation(request) } })
  writeFileSync(own, Buffer.alloc(1_500_000, 7))
  assert.equal(readFileSync((await piecewise.take({ 'a.png': own }, undefined, mayRead))['a.png']).length, 1_500_000)
  assert.deepEqual(asked, ['stat', 'read', 'read'])
})

test('what is another Agent’s stays so: a pinned name, the name of a library', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-canvas-')), { draw, canvas, made, shown } = fixture({ folder, assets: createAssets({ folder: join(folder, 'assets') }), libraries: name => `/lib/${name}.js` })
  await draw({ id: '钟', free: '<p>甲</p>', keep: 'pin' })
  assert.equal((await draw({ id: '钟', free: '<p>乙</p>', keep: 'pin' }, { caller: CLAUDE })).pinned, '钟 2')
  assert.deepEqual([canvas.gadgets.get('钟').free, canvas.gadgets.get('钟 2').free], ['<p>甲</p>', '<p>乙</p>'])
  // Opened by another: what it keeps goes into the tool, which stays whose it is.
  await draw({ id: 'mine', gadget: '钟' }, { caller: CLAUDE })
  made.say({ from: true, id: shown('mine'), message: { state: '{"n":3}' } }); await turn()
  assert.deepEqual([canvas.gadgets.names(), canvas.gadgets.get('钟').owner, canvas.gadgets.get('钟').saved], [['钟', '钟 2'], 'codex', '{"n":3}'])
  await assert.rejects(draw({ gadget: '钟', close: true }, { caller: CLAUDE }), /another Agent/)
  assert.deepEqual([(await draw({ gadget: '钟', close: true })).unpinned, canvas.gadgets.names(), [...made.open.keys()].includes('["codex","钟"]')], [true, ['钟 2'], false])
  await assert.rejects(draw({ card: '```图表\n{"a":1}\n```', assets: { echarts: 'data:text/javascript,alert(1)' } }), /library/)
})

test('what waited for a place comes up as what it is; a time given holds for a card, too', async () => {
  const watched = [], { draw, made, shown, press } = fixture({ locate: async () => ({ x: 1, y: 2, w: 30, h: 10, window: 9 }), watch: (device, owner) => { watched.push([device, owner]); return { stop() {}, look() {} } } })
  for (let n = 0; n < ON_SCREEN; n++) await draw({ id: `c${n}`, text: '一句', buttons: ['好'], ...(n ? {} : { keep: 20 }) })
  assert.equal(made.open.get(shown('c0')).seconds, 20)
  assert.equal((await draw({ id: 'teach', steps: [{ on: '导出', say: '点这里' }] })).waitingForPlace, true)
  await draw({ id: 'there', live: 'example-pc' }, { caller: CLAUDE })
  press('c0', { button: '好' }); press('c1', { button: '好' }); await until(() => shown('teach') && shown('there') && watched.length)
  await until(() => made.lines.some(line => line.kind === 'marks'))
  assert.match(made.open.get(shown('teach')).text, /第 1 步/); assert.deepEqual(watched, [['example-pc', 'claude']])
})

test('another computer’s picture is asked for only as long as its card is there', async () => {
  for (const by of ['time', 'person', 'stuck']) {
    let stopped = 0
    const { draw, made, shown } = fixture({ watch: () => ({ stop() { stopped++ }, look() {} }) })
    await draw({ id: 'there', live: 'example-pc' }); assert.equal(stopped, 0)
    made.say({ closed: true, id: shown('there'), by }); await turn(); assert.equal(stopped, 1, by)
  }
})

test('new words take the strokes of the old ones down, new strokes take their place', async () => {
  const { draw, made, canvas } = fixture({ locate: async () => ({ x: 1, y: 2, w: 30, h: 10, window: 9 }) })
  const marks = () => [...made.open.keys()].filter(key => key.startsWith('mark:'))
  await draw({ id: 'a', text: '一', draw: '圈 “标题” 大一点' }); assert.equal(marks().length, 1)
  await draw({ id: 'a', text: '二', draw: '圈 “标题” 小一点' }); assert.deepEqual([marks().length, canvas.drawn()], [1, 1])
  await draw({ id: 'a', text: '三' }); await turn(); assert.deepEqual([marks().length, canvas.drawn()], [0, 0])
})

test('a drawing that hangs while it loads is taken down, and its Agent hears it', async () => {
  const { draw, made, shown, canvas } = fixture()
  made.mute = true
  const trying = draw({ id: 'x', free: '<script>for(;;);</script>' })
  await until(() => made.lines.some(line => line.open))
  made.say({ closed: true, id: made.lines.find(line => line.open).id, by: 'stuck' })
  await assert.rejects(trying, /endless loop/); assert.equal(canvas.count(), 0)
})

test('names that read alike, and the colours of a place', () => {
  assert.deepEqual(alike('导出', ['分享', '导出为…', '文件', '导入', '']).slice(0, 2), ['导出为…', '导入'])
  const width = 40, height = 20, data = Buffer.alloc(width * height * 4, 255)
  for (let y = 6; y < 14; y++) for (let x = 10; x < 30; x += 2) data.set([20, 20, 30, 255], (y * width + x) * 4)
  assert.deepEqual(colorsAt({ width, height, data }, [2, 2, 36, 16]), { ground: '#ffffff', ink: '#14141e' })
})

test('each kind of Agent has its colour, and the person’s orange is nobody’s; what draws has the colours of look.js', () => {
  assert.notDeepEqual(agentLook('Claude Code').dot, agentLook('Codex').dot)
  assert.deepEqual(agentLook('某个 Agent').dot, agentLook('别的').dot)
  for (const [file, text] of Object.entries(WRITTEN)) assert.equal(readFileSync(new URL(`../products/linxiq-computer/${file}`, import.meta.url), 'utf8'), text(), `${file}: node scripts/look.mjs`)
  assert.ok(existsSync(new URL('../products/linxiq-computer/canvas/libs.mjs', import.meta.url)))
})

test('a card with a chart block gets the bundled echarts library even when its text does not mention echarts', async () => {
  const { draw, made, shown } = fixture({ libraries: name => `/lib/${name}.js` })
  await draw({ id: 'chart-card', card: '## 对比\n```图表\n{"rc.38": 13, "rc.50": 16}\n```' })
  const line = made.open.get(shown('chart-card'))
  assert.equal(line.kind, 'card')
  assert.match(line.html, /class="chart"/)
  assert.deepEqual(line.files, { echarts: '/lib/echarts.js' })
})

test('drawing at @x,y coordinates without a prior window screenshot explains how to get one', async () => {
  const { draw } = fixture({ locate: async () => undefined })
  await assert.rejects(draw({ draw: '写 @60,60 测试标注' }), /no screenshot of that window taken through this connection.*get_window_state/)
  await assert.rejects(draw({ draw: [{ shape: 'box', x: 10, y: 20, w: 30, h: 40, label: '框' }] }), /no screenshot of that window taken through this connection.*get_window_state/)
})

test('what went says when and why, after Esc or a restart of linxiq too, and the list tells what went lately', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'canvas-went-'))
  const first = fixture({ folder })
  await first.draw({ id: 'esc', free: '<p>a</p>' })
  assert.equal(first.canvas.clear(), 1); await turn()
  await first.draw({ id: 'shut', free: '<p>b</p>' })
  first.canvas.close()
  const { draw } = fixture({ folder })
  assert.match((await draw({ id: 'shut' })).why, /linxiq was restarted/)
  assert.match((await draw({ id: 'esc', close: true })).why, /pressed Esc/, 'closing what went says so, too')
  assert.deepEqual((await draw({})).went.map(one => one.id), ['shut', 'esc'])
  assert.equal((await draw({ id: 'never' })).unknown, true)
  assert.match((await draw({ id: 'shut' }, { caller: CLAUDE })).hint, /Nothing of yours/, 'what went is told to its own Agent only')
})

test('a drawing the person pins says so, with who pinned it and when', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'canvas-pin-'))
  const { draw, made, shown } = fixture({ folder })
  await draw({ id: 'clock', free: '<p>c</p>' })
  made.say({ from: true, id: shown('clock'), message: { pin: true } }); await turn()
  const list = await draw({})
  assert.deepEqual([list.onScreen[0].pinned, list.yourGadgets.map(one => [one.name, /person/.test(one.by)])], ['clock', [['clock', true]]])
  await draw({ id: 'mine', free: '<p>m</p>', keep: 'pin' })
  assert.deepEqual((await draw({})).yourGadgets.map(one => [one.name, /you/.test(one.by)]), [['clock', false], ['mine', true]])
})

test('an Agent on another computer is shown with the computer it runs on', async () => {
  const { draw, made, shown } = fixture({ computer: () => 'office-pc' }), of = async name => { await draw({ id: 'x', text: '一' }, { caller: { deviceId: 'a', name, assistant: 'Antigravity' } }); return made.open.get(shown('x')).from }
  assert.deepEqual([await of('STUDIO-antigravity'), await of('office-pc-antigravity'), await of('Antigravity'), await of('小木')], ['Antigravity（STUDIO）', 'Antigravity', 'Antigravity', '小木'])
})

test('a drawing tells how it came out, and that it was stopped for what it spent', async () => {
  const { draw, made, shown } = fixture({ reportMs: 3000 })
  const drawing = draw({ id: 'r', free: '<p>r</p>' })
  await until(() => shown('r'))
  made.say({ report: { size: [320, 200], scale: 2, fps: 59.64, fonts: 'loaded', pictures: { shown: 1, failed: 1, loading: 0 }, said: 'x'.repeat(9000) }, id: shown('r') })
  assert.deepEqual((await drawing).report, { size: [320, 200], scale: 2, fps: 59.64, fonts: 'loaded', pictures: { shown: 1, failed: 1, loading: 0 } }, 'numbers and a few words, nothing else of the page')
  made.say({ frozen: true, id: shown('r') }); await turn()
  assert.match((await draw({ id: 'r' })).frozen, /processor/)
})

test('an Agent called through `linxiq call` is named after its device as people say it, not as the system calls it', async () => {
  const { draw, made, shown } = fixture({ computer: () => 'OFFICE-PC' }), of = async (name, assistant) => { await draw({ id: 'x', text: '一' }, { caller: { deviceId: 'a', name, ...(assistant ? { assistant } : {}) } }); return made.open.get(shown('x')).from }
  assert.deepEqual([await of('Lins-MacBook-Pro.local-claude-code'), await of('OFFICE-PC-codex'), await of('Lins-Mac-mini.local-antigravity', 'Antigravity'), await of('STUDIO-claude-code', 'Claude')],
    ['Claude Code（MacBook Pro）', 'Codex', 'Antigravity（Mac mini）', 'Claude Code（STUDIO）'])
})

test('本机公司的确认卡没有 Agent 配色时仍能让卡片页面显示，已有配色保留', async () => {
  const made = program(), pages = pagesOf(made)
  try {
    const spec = { id: 'local-confirm', kind: 'card', text: '接入公司盘', buttons: ['取消', '接入并开启'] }
    await pages.open(spec)
    const { color } = made.open.get(spec.id)
    assert.ok(color.length >= 2 && color.every(item => /^#[0-9a-f]{6}$/i.test(item)))
    const specific = ['#123456', '#345678']
    await pages.open({ ...spec, color: specific })
    assert.deepEqual(made.open.get(spec.id).color, specific)
  } finally { pages.close('local-confirm') }
})
