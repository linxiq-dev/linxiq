import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createPages } from '../products/linxiq-computer/pages.js'
import { createCanvas, LINK_CANVAS } from '../products/linxiq-computer/canvas.js'
import { createInking, keepHere, seconds } from '../products/linxiq-computer/canvas/inking.js'
import { createInkBoards } from '../products/linxiq-computer/canvas/inkboards.js'

const turn = () => new Promise(resolve => setTimeout(resolve, 30))
/** linxiq-pages as its lines say (pages/src/main.rs), without windows: one display of 1800 × 1169 points at twice. */
function program() {
  const made = { lines: [], open: new Map(), runs: [], sent: [] }
  made.spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4100 })
    const say = line => child.stdout.write(JSON.stringify(line) + '\n')
    let buffer = ''
    child.stdin.on('data', data => {
      buffer += data
      for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
        const line = JSON.parse(buffer.slice(0, end))
        made.lines.push(line)
        if ('hide' in line) say({ hidden: line.hide })
        else if (line.displays) say({ displays: [{ rect: [0, 0, 1800, 1169], pixels: [3600, 2338], scale: 2 }, { rect: [1800, 0, 1920, 1080], pixels: [1920, 1080], scale: 1 }], pointer: made.pointer ?? 1, id: line.id })
        else if (line.find) say(line.near?.name === 'Gone' ? { found: false, id: line.id } : { found: true, id: line.id, window: 9, pid: 3, app: 'Figma', rect: [100, 50, 800, 600] })
        else if (line.open) { made.open.set(line.id, line); const words = (line.items ?? []).filter(item => item.write !== undefined && line.fresh?.includes(item.n)); say({ ready: true, id: line.id, window: 70, rect: line.rect ?? [0, 0, 1, 1], ...(words.length ? { boxes: Object.fromEntries(words.map(item => [item.n, [...item.at, 100, 20]])) } : {}) }) }
        else if (line.send && line.message?.replay !== undefined) { made.sent.push(line); if (line.message.replay && !made.hold) say({ from: true, id: line.id, message: { replayed: true } }) }
        else if (line.send && line.message?.pen === false) { made.sent.push(line); say({ from: true, id: line.id, message: { done: true } }); say({ from: true, id: line.id, message: { pen: false } }) }
        else if (line.send && Number.isInteger(line.message?.picture)) { made.sent.push(line); say({ from: true, id: line.id, message: { picture: line.message.picture, png: 'data:image/png;base64,cG5n' } }) }
        else if ('picture' in line) { writeFileSync(line.picture, 'png'); say({ picture: true, id: line.id, file: line.picture }) }
        else if (line.close) { if (made.open.delete(line.id)) say({ closed: true, id: line.id, by: 'host' }) }
      }
    })
    child.stdin.on('finish', () => child.emit('exit', 0))
    made.runs.push(child)
    made.say = say
    setImmediate(() => say({ ready: true }))
    return child
  }
  return made
}
const CLAUDE = { deviceId: 'claude', name: 'Claude Code' }, CODEX = { deviceId: 'codex', name: 'Codex' }
function fixture(more = {}) {
  const made = program(), pages = createPages({ data: () => '/data', binary: () => 'linxiq-pages', spawn: made.spawn })
  const canvas = createCanvas({ pages, folder: more.folder ?? mkdtempSync(join(tmpdir(), 'canvas-')), doneMs: 1, lookMs: 1, reportMs: 1, picture: () => ({ mediaType: 'image/png', dataBase64: 'cG5n' }),
    under: async on => ({ width: 1, height: 1, data: [9, 9, 9, 255], on }), compose: (png, beneath) => ({ mediaType: 'image/jpeg', dataBase64: png.toString('base64'), beneath }), ...more })
  const pictures = []
  const draw = async (args, caller = CLAUDE) => { const answer = await canvas.call(args, { caller, op: { key: `${caller.deviceId}:1`, deviceId: caller.deviceId } }); pictures.push(...answer.images ?? []); return { ...JSON.parse(answer.text), images: answer.images?.length ?? 0 } }
  const board = id => [...made.open.values()].find(line => line.kind === 'ink' && line.id.endsWith(`:${id}`))
  return { made, canvas, draw, board, pictures, up: () => [...made.open.values()].filter(line => line.kind === 'ink').map(line => line.id.split(':').at(-1)) }
}

test('an Agent draws on a board over the whole display, in its pixels, and sees it once drawn', async () => {
  const { draw, board, pictures } = fixture()
  const first = await draw({ id: '猫', ink: [{ points: [[100, 100], [400, 300]] }, { ellipse: [1800, 1169, 300, 200], color: '#DC2626' }, { write: '一只猫', at: [1500, 800] }], speed: 0 })
  assert.deepEqual([first.kind, first.on, first.size, first.drawn, first.shown, first.count, first.by], ['ink', '屏幕 1', [3600, 2338], [1, 2, 3], true, 3, { you: 3 }])
  assert.equal(first.images, 1, 'the first picture always comes')
  assert.deepEqual([pictures[0].dataBase64, pictures[0].beneath.on], ['cG5n', { screen: 1 }], 'the whole board as its page draws it, over the display')
  assert.deepEqual(first.boxes, { 3: [1500, 800, 100, 20] }, 'where the words are, as the page lays them out')
  const line = board('猫')
  assert.deepEqual([line.screen, line.size, line.scale, line.fresh, line.items.length], [1, [3600, 2338], 2, [1, 2, 3], 3])
  assert.equal(line.items[0].width, 8, 'the pen is 4 points wide, twice that in pixels')
  const again = await draw({ id: '猫', ink: [{ points: [[100, 100], [400, 300]] }, { line: [0, 0, 50, 50] }] })
  assert.deepEqual([again.drawn, again.same, again.images], [[4], [1], 0], 'a retry draws nothing twice; the picture only with look')
  assert.ok(again.drawing > 0 && again.drawing <= 1.2)
  assert.deepEqual(board('猫').fresh, [4])
  const summary = await draw({ id: '猫' })
  assert.deepEqual([summary.kind, summary.count, summary.items.map(item => item.n), summary.items[2].write], ['ink', 4, [1, 2, 3, 4], '一只猫'])
  const listed = await draw({})
  assert.deepEqual(listed.boards.map(one => [one.id, one.shown, one.on]), [['猫', true, '屏幕 1']])
})

test('a board over a window has the pixels of the Agent\'s screenshot of it; marks stay on it as strokes', async () => {
  const shots = new Map([['claude:1', { bounds: { x: 100, y: 50, width: 800, height: 600 }, scale: 2 }]])
  const { draw, board, pictures } = fixture({ shot: op => shots.get(op?.key), locate: async (op, point) => ({ x: 100 + point.x / 2, y: 50 + point.y / 2, w: 0, h: 0, window: 9 }) })
  const made = await draw({ id: 'fig', near: 'Figma', ink: ['圈 @200,100,300,80 标题再大一号', '指 @900,400 从这里导出', { rect: [10, 10, 100, 100] }], speed: 0 })
  assert.deepEqual([made.on, made.size, made.counted], ['Figma', [1600, 1200], 'your latest screenshot of that window'])
  assert.deepEqual([pictures[0].beneath.on, pictures[0].beneath.box], [{ window: { pid: 3, window_id: 9 } }, [0, 0, 1, 1]], 'over the window, all of it')
  const line = board('fig')
  assert.equal(line.window, 9)
  const words = line.items.filter(item => item.write !== undefined).map(item => item.write)
  assert.deepEqual(words, ['标题再大一号', '从这里导出'])
  const ring = line.items[0]
  assert.equal(ring.pen, 'marker')
  assert.ok(Math.min(...ring.points.map(p => p[0])) < 200 && Math.max(...ring.points.map(p => p[0])) > 500, 'around the place given in the screenshot\'s pixels')
  const away = await draw({ id: 'gone', near: 'Gone', ink: [{ points: [[0, 0]] }] }).catch(error => error)
  assert.match(String(away), /near: that window is not on the screen/)
  const blind = await fixture().draw({ id: 'b', near: 'Figma', ink: [{ points: [[0, 0]] }] })
  const expectedBlindSize = process.platform === 'win32' ? [800, 600] : [1600, 1200]
  assert.deepEqual([blind.size, blind.counted], [expectedBlindSize, 'the display\'s scale: no screenshot of that window through this connection yet'])

  // Explicitly test both macOS Retina point-to-pixel scaling and Windows physical pixel sizing regardless of host OS.
  const runBlindPlatform = async platform => {
    const made = program(), pages = createPages({ data: () => '/data', binary: () => 'linxiq-pages', spawn: made.spawn })
    const inking = createInking({
      pages,
      boards: createInkBoards({ folder: mkdtempSync(join(tmpdir(), `ink-${platform}-`)) }),
      find: async () => ({ problem: 'unused' }),
      color: () => ['#2563EB', '#1D4ED8'],
      nearOf: near => typeof near === 'string' ? { name: near } : undefined,
      platform,
    })
    const res = await inking.call(
      { id: `p-${platform}`, near: 'Figma', ink: [{ points: [[0, 0]] }], speed: 0 },
      { owner: 'claude', about: { from: 'Claude Code' }, op: { key: 'claude:1', deviceId: 'claude' }, images: [], reply: body => body },
    )
    return res
  }
  const macBlind = await runBlindPlatform('darwin')
  assert.deepEqual([macBlind.size, macBlind.counted], [[1600, 1200], 'the display\'s scale: no screenshot of that window through this connection yet'])
  const winBlind = await runBlindPlatform('win32')
  assert.deepEqual([winBlind.size, winBlind.counted], [[800, 600], 'the display\'s scale: no screenshot of that window through this connection yet'])
})

test('an Agent undoes and erases only its own, reads its points, and forgets a board; another Agent has its own boards', async () => {
  const { draw, made } = fixture()
  await draw({ id: 'b', ink: [{ points: [[1, 1], [9, 9]] }, { points: [[2, 2], [8, 8]] }], speed: 0 })
  assert.deepEqual(await draw({ id: 'b', ink: { undo: 1 } }), { id: 'b', undone: 1, went: [1, 2], shown: true, count: 0, images: 0 }, 'one call, one change: both strokes')
  assert.deepEqual(await draw({ id: 'b', ink: { redo: 1 } }), { id: 'b', redone: 1, came: [1, 2], shown: true, count: 2, images: 0 })
  assert.deepEqual((await draw({ id: 'b', ink: { erase: [2, 7] } })), { id: 'b', erased: [2], not_yours: [7], shown: true, count: 1, images: 0 })
  assert.deepEqual((await draw({ id: 'b', ink: { read: [1] } })).items[0].points, [[1, 1], [9, 9]])
  assert.equal((await draw({ id: 'b' }, CODEX)).unknown, true, 'not Codex\'s board')
  assert.equal((await draw({ id: 'b', ink: { undo: 1 } }, CODEX)).unknown, true)
  assert.deepEqual(await draw({ id: 'b', close: true }), { id: 'b', closed: true, kept: true, images: 0 })
  assert.equal([...made.open.values()].filter(line => line.kind === 'ink').length, 0)
  assert.equal((await draw({ id: 'b' })).count, 1, 'closed, still kept')
  assert.deepEqual(await draw({ id: 'b', ink: { forget: true } }), { id: 'b', forgotten: true, images: 0 })
  assert.equal((await draw({ id: 'b' })).unknown, true)
  for (const [args, said] of [[{ id: 'c', ink: [{ points: [[0, 0]] }], text: 'x' }, /ink goes alone: text/], [{ id: 'c', ink: [{ points: [[0, 0]] }], screen: 3 }, /there are 2 displays/],
    [{ id: 'c', ink: [{ pen: 'brush', points: [[0, 0]] }] }, /ink\[0\]: pen/], [{ id: 'c', ink: [{ points: [[0, 0]] }], speed: 99 }, /speed: 0/],
    [{ id: 'c', ink: [{ export: 'png' }] }, /export is no stroke: it goes alone, as "ink": \{ "export"/], [{ id: 'c', ink: '[{"rect": [0, 0' }, /发起方的灵栖可能太旧，不认识 ink/]]) assert.match(String(await draw(args).catch(error => error)), said)
})

test('four boards of an Agent on the screen at most; the least used goes off and is kept', async () => {
  const { draw, made } = fixture()
  for (const id of ['a', 'b', 'c', 'd', 'e']) await draw({ id, ink: [{ points: [[0, 0]] }], speed: 0 })
  const up = [...made.open.values()].filter(line => line.kind === 'ink').map(line => line.id.split(':').at(-1))
  assert.deepEqual(up, ['b', 'c', 'd', 'e'])
  assert.equal((await draw({ id: 'a' })).shown, false)
  assert.equal(seconds({ points: [[0, 0], [9000, 0]] }), 1.2)
  assert.equal(seconds({ points: [[0, 0], [1, 0]] }, 2), 0.06)
  assert.match(LINK_CANVAS.inputSchema.properties.ink.description, /highlighter/)
})

test('Esc and 全部收起 take boards off the screen and keep them; the Agent is told why, and drawing again brings one back', async () => {
  const { canvas, draw, up } = fixture()
  await draw({ id: 'a', ink: [{ points: [[0, 0], [9, 9]] }], speed: 0 })
  await draw({ id: 'b', ink: [{ points: [[1, 1], [8, 8]] }], speed: 0 })
  assert.deepEqual([canvas.count(), canvas.drawn()], [2, 2])
  assert.equal(canvas.clear(), 2, 'Esc counts them')
  await turn()
  assert.deepEqual(up(), [])
  const after = await draw({ id: 'a' })
  assert.deepEqual([after.shown, after.count, after.why], [false, 1, 'the person pressed Esc: the board is off the screen, all on it is kept; drawing on it again or { id, show: true } brings it back'])
  const listed = await draw({})
  assert.deepEqual(listed.boards.map(one => [one.id, one.shown]).sort(), [['a', false], ['b', false]])
  assert.deepEqual(listed.went.map(one => [one.id, one.kind]).sort(), [['a', 'ink'], ['b', 'ink']])
  assert.deepEqual(canvas.recent().map(one => one.name).sort(), ['Claude Code：白板 a', 'Claude Code：白板 b'])
  const again = await draw({ id: 'a', ink: [{ line: [0, 0, 20, 20] }], speed: 0 })
  assert.deepEqual([again.shown, again.count], [true, 2])
  assert.deepEqual(up(), ['a'])
  assert.equal((await draw({})).went.map(one => one.id).join(), 'b', 'back on the screen: not among what went')
  assert.equal(canvas.restore({ owner: 'claude', id: 'b' }), true, 'from 最近 in the tray')
  await turn()
  assert.deepEqual(up().sort(), ['a', 'b'])
  assert.equal(canvas.closeAll().closed, 2)
  await turn()
  assert.deepEqual([up(), (await draw({ id: 'b' })).why], [[], 'the person took everything down (全部收起 in linxiq): the board is kept; drawing on it again or { id, show: true } brings it back'])
  assert.equal((await draw({ id: 'b', show: true })).shown, true, '{ id, show: true }')
  assert.deepEqual(up(), ['b'])
})

test('a board whose window closed is kept and can be put over another; boards on the screen come back after linxiq starts again', async () => {
  const shots = new Map([['claude:1', { bounds: { x: 100, y: 50, width: 800, height: 600 }, scale: 2 }]])
  const folder = mkdtempSync(join(tmpdir(), 'canvas-')), first = fixture({ folder, shot: op => shots.get(op?.key) })
  await first.draw({ id: 'fig', near: 'Figma', ink: [{ points: [[0, 0], [30, 30]] }], speed: 0 })
  await first.draw({ id: 'whole', ink: [{ points: [[0, 0], [30, 30]] }], speed: 0 })
  assert.equal(first.board('fig').unit, 2, 'as large as its pixels make it, not as its window')
  first.made.say({ closed: true, id: first.board('fig').id, by: 'gone' }); first.made.open.delete(first.board('fig').id)
  await turn()
  const lost = await first.draw({ id: 'fig' })
  assert.deepEqual([lost.shown, lost.why], [false, 'the window it lay on was closed: the board is kept; { id, near, show: true } puts it over another window'])
  // linxiq starts again: the board over the whole display comes back; the one whose window is gone stays off the screen.
  first.canvas.close()
  const second = fixture({ folder, shot: op => shots.get(op?.key) })
  second.canvas.ready()
  await turn(); await turn()
  assert.deepEqual(second.up(), ['whole'])
  const brought = await second.draw({ id: 'fig', near: 'Figma', show: true })
  assert.deepEqual([brought.shown, brought.on, brought.count], [true, 'Figma', 1])
  assert.deepEqual(second.up().sort(), ['fig', 'whole'])
})

test('an Agent exports a board to 下载/灵栖白板, elsewhere only while files may be written, never over a file unasked', async () => {
  const downloads = mkdtempSync(join(tmpdir(), 'downloads-'))
  let may = false
  const fixed = fixture({ keep: keepHere(downloads), mayWrite: () => may, clock: () => Date.UTC(2026, 11, 19, 8, 30, 5) })
  const { draw, made } = fixed
  made.fixture = fixed
  await draw({ id: '猫', ink: [{ points: [[100, 100], [400, 300], [700, 200]] }, { write: '猫', at: [100, 500] }] })
  const svg = await draw({ id: '猫', ink: { export: 'svg' } })
  assert.match(svg.path, /灵栖白板[\\/]猫-20261219-\d{6}\.svg$/)
  assert.match(readFileSync(svg.path, 'utf8'), /^<svg[^>]+viewBox="0 0 3600 2338"/)
  const again = await draw({ id: '猫', ink: { export: 'svg' } })
  assert.notEqual(again.path, svg.path, 'an export never writes over another')
  const json = JSON.parse(readFileSync((await draw({ id: '猫', ink: { export: 'json' } })).path, 'utf8'))
  assert.deepEqual([json.board.id, json.log.length, json.board.dir], ['猫', 1, undefined])
  const excalidraw = JSON.parse(readFileSync((await draw({ id: '猫', ink: { export: 'excalidraw' } })).path, 'utf8'))
  assert.deepEqual([excalidraw.type, excalidraw.elements.map(e => e.type)], ['excalidraw', ['freedraw', 'text']])
  // A PNG is drawn by the board's page: on the screen, or unseen and gone again.
  const png = await draw({ id: '猫', ink: { export: 'png' } })
  assert.deepEqual([readFileSync(png.path, 'utf8'), made.sent.at(-1).message.most], ['png', 3600])
  // Off the screen: drawn on a page nobody sees, closed again.
  const { canvas } = made.fixture
  canvas.clear()
  const unseen = await draw({ id: '猫', ink: { export: 'png' } })
  const opened = made.lines.filter(line => line.open && line.id.endsWith(':picture'))
  assert.deepEqual([opened.length, opened[0]?.unseen, made.open.has(opened[0]?.id), readFileSync(unseen.path, 'utf8')], [1, true, false, 'png'])
  const to = join(downloads, 'mine.svg')
  await assert.rejects(draw({ id: '猫', ink: { export: 'svg', to } }), /允许远程读写文件/)
  may = true
  assert.equal((await draw({ id: '猫', ink: { export: 'svg', to } })).path, to)
  await assert.rejects(draw({ id: '猫', ink: { export: 'svg', to } }), /replace: true/)
  assert.equal((await draw({ id: '猫', ink: { export: 'svg', to, replace: true } })).path, to)
  await assert.rejects(draw({ id: '猫', ink: { export: 'pdf' } }), /svg, png, json or excalidraw/)
})

test('a board is drawn again as it was drawn; nothing is drawn on it meanwhile', async () => {
  const { draw, made } = fixture({ clock: (() => { let t = 0; return () => (t += 1000) })() })
  await draw({ id: '图', ink: [{ line: [0, 0, 100, 0] }] })
  await draw({ id: '图', ink: [{ line: [0, 100, 100, 100] }, { line: [0, 200, 100, 200] }] })
  await draw({ id: '图', ink: { undo: 1 } })
  made.hold = true
  const replay = await draw({ id: '图', ink: { replay: true, speed: 2 } })
  assert.deepEqual([replay.replaying, replay.steps], [true, 3])
  const sent = made.sent.at(-1).message.replay
  assert.deepEqual([sent.speed, sent.steps.map(step => [step.came.map(item => item.n), step.went])], [2, [[[1], []], [[2, 3], []], [[], [2, 3]]]])
  await assert.rejects(draw({ id: '图', ink: [{ line: [0, 0, 1, 1] }] }), /being drawn again/)
  assert.equal(await draw({ id: '图', ink: { replay: false } }).then(r => r.replaying), false)
  assert.deepEqual(made.sent.at(-1).message, { replay: null })
  await draw({ id: '图', ink: [{ line: [0, 0, 1, 1] }] })
  // Only some of its strokes; over once the page says so.
  made.hold = false
  const some = await draw({ id: '图', ink: { replay: true, from: 2, to: 3 } })
  assert.deepEqual(made.sent.at(-1).message.replay.steps.map(step => step.came.map(item => item.n)), [[2, 3], []])
  assert.equal(some.steps, 2)
  await new Promise(resolve => setTimeout(resolve, 20))
  await draw({ id: '图', ink: [{ line: [0, 0, 2, 2] }] })
})

test('the person draws on an Agent\'s board with their own pen: the Agent waiting hears what, else its next call; the discussion says so', async () => {
  const lines = []
  const { draw, board, made, canvas, pictures } = fixture({ idleMs: 30 })
  canvas.discussions.did = (agent, text) => lines.push([agent.owner, text])
  await draw({ id: '猫', ink: [{ line: [0, 0, 100, 100] }] })
  const page = board('猫').id
  const from = message => made.say({ from: true, id: page, message })
  const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))
  assert.deepEqual([board('猫').from, board('猫').agent, board('猫').mine], ['Claude Code 的白板“猫”', true, false])
  // Nothing counts without the pen on: linxiq-pages lets nothing of the person's through then, and this does not take it either.
  from({ add: [{ points: [[10, 10], [20, 20]] }] }); await tick()
  assert.deepEqual((await draw({ id: '猫' })).by, { you: 1 })
  from({ pen: true }); from({ add: [{ points: [[10, 10], [20, 20], [30, 25]], color: '#F97316', width: 8 }] }); await tick()
  assert.equal(board('猫').items.at(-1).by, 'person', 'the board comes back with what they drew')
  from({ add: [{ write: '这里', at: [200, 200], size: 56 }] }); from({ erase: [1] }); await tick()
  assert.deepEqual((await draw({ id: '猫' })).by, { person: 2 }, 'the person may take away what the Agent drew')
  from({ undo: 1 }); await tick()
  assert.deepEqual((await draw({ id: '猫' })).by, { you: 1, person: 2 })
  from({ forget: true }); await tick()
  assert.equal((await draw({ id: '猫' })).unknown, undefined, 'an Agent\'s board is not the person\'s to delete from its pen')
  from({ pen: false }); await tick()
  assert.deepEqual(lines, [['claude', '在白板“猫”上画了 2 笔']])
  assert.match(canvas.news({ deviceId: 'claude' }), /the person drew on your board “猫”: strokes 2, 3/)
  assert.equal(canvas.news({ deviceId: 'claude' }), undefined, 'once')
  // Waiting: its name says so; three seconds (here 30 ms) after the last stroke the Agent hears it, with a picture.
  const waiting = draw({ id: '猫', wait: 5 })
  await tick(); assert.equal(board('猫').asked, true)
  from({ pen: true }); from({ add: [{ line: [0, 50, 100, 50] }] })
  const answer = await waiting
  assert.deepEqual([answer.drew, answer.images, pictures.length > 0], [{ by: 'person', n: [4] }, 1, true])
  await tick(); assert.equal(board('猫').asked, false)
  // Esc while they draw ends only the pen.
  assert.equal(canvas.clear(), 0)
  await tick()
  assert.deepEqual(made.sent.at(-1).message, { pen: false })
  assert.equal(board('猫').id, page, 'the board stays')
  assert.ok(canvas.clear() >= 1, 'Esc again takes it down')
  // Nobody drew: the wait ends with nothing.
  assert.equal((await draw({ id: '猫', wait: 1 })).drew, null)
})

test('the tray\'s 在屏幕上画: the person\'s own board on the display the pointer is on, the pen on it; they may delete it', async () => {
  const { canvas, made } = fixture()
  made.pointer = 2
  assert.equal(await canvas.mine(), true)
  const mine = [...made.open.values()].find(line => line.id.endsWith(':我的白板 2'))
  assert.deepEqual([mine.pen, mine.mine, mine.agent, mine.from, mine.screen, mine.size, mine.color], [true, true, false, '我的白板 2', 2, [1920, 1080], ['#FF8A3D', '#F97316']])
  made.say({ from: true, id: mine.id, message: { pen: true } })
  made.say({ from: true, id: mine.id, message: { forget: true } })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(made.open.has(mine.id), false)
})

test('an Agent helping here draws on a board too; nothing of it is kept or leaves once the assistance is over', async () => {
  const { draw, made, canvas } = fixture()
  const HELPER = { deviceId: 'helper', name: 'Codex', guest: { grantId: 'grant-1', person: '小王' } }
  const first = await draw({ id: '这里', ink: [{ line: [0, 0, 300, 300] }] }, HELPER)
  assert.equal(first.shown, true)
  const line = [...made.open.values()].find(one => one.id.endsWith(':这里'))
  assert.match(line.from, /小王.*的 AI.*的白板“这里”/)
  await assert.rejects(draw({ id: '这里', ink: { export: 'svg' } }, HELPER), /not on the computer of somebody you help/)
  canvas.clear()
  assert.equal(canvas.recent().some(one => one.id === '这里'), false, 'not among what went')
  await draw({ id: '这里', show: true }, HELPER)
  canvas.leave('grant-1')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(made.open.has(line.id), false)
  assert.equal((await draw({ id: '这里' }, HELPER)).unknown, true, 'gone, with its log')
})

test('ink written out as text, as a linxiq that does not know ink sends it, is read as what it says; the first answer says screenshots do not have boards', async () => {
  const { draw } = fixture()
  const first = await draw({ id: 't', ink: JSON.stringify([{ rect: [10, 10, 100, 50] }, { write: '这里', at: [20, 80] }]), speed: 0 })
  assert.deepEqual(first.drawn, [1, 2])
  assert.match(first.seen, /not in link_computer screenshots.*"look": true/)
  assert.equal((await draw({ id: 't', ink: [{ line: [0, 0, 9, 9] }], speed: 0 })).seen, undefined, 'said once')
  assert.deepEqual((await draw({ id: 't', ink: '{"undo": 1}' })).went, [3])
})

test('a board takes the name its Agent is called by now', async () => {
  const { draw, made } = fixture()
  await draw({ id: '旧', ink: [{ line: [0, 0, 9, 9] }], speed: 0 }, { deviceId: 'claude', name: 'old-raw-name' })
  await draw({ id: '旧', ink: [{ line: [0, 0, 5, 5] }], speed: 0 }, { deviceId: 'claude', name: 'Lins-MacBook-Pro.local-claude-code' })
  const page = [...made.open.values()].filter(one => one.id.endsWith(':旧')).at(-1)
  assert.equal(page.from, 'Claude Code 的白板“旧”')
})
