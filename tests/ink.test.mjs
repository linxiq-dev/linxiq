import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { boardSvg, boxOf, excalidrawOf, history, itemsOf, itemSvg, replay, sameKey, strokePath } from '../products/linxiq-computer/canvas/ink.js'
import { inkPage, PAGE_SCRIPT } from '../products/linxiq-computer/canvas/ink-page.mjs'
import { BOARDS, createInkBoards, KEEP_MS } from '../products/linxiq-computer/canvas/inkboards.js'

const hand = (n, x = 100, y = 100) => Array.from({ length: n }, (_, i) => [x + i * 3, y + Math.sin(i / 6) * 20])
const page = () => { const scope = {}; runInNewContext(readFileSync(PAGE_SCRIPT, 'utf8') + ';this.Ink = Ink', scope); return scope.Ink }

test('the page draws a stroke exactly as linxiq does, and its script is what canvas/ink.js makes now', async () => {
  assert.equal(readFileSync(PAGE_SCRIPT, 'utf8'), await inkPage(), 'run: node products/linxiq-computer/canvas/ink-page.mjs')
  const there = page()
  const items = itemsOf([
    { points: hand(80) }, { points: hand(40, 300, 400).map((p, i) => [...p, 0.3 + i / 100]) }, { pen: 'marker', points: hand(30) },
    { pen: 'highlighter', line: [10, 10, 400, 10] }, { rect: [50, 60, 200, 80] }, { ellipse: [500, 300, 60, 40], color: '#DC2626' },
    { path: 'M10 10 C 40 0 80 0 120 30' }, { write: '这里要改\nfix <this>', at: [40, 500] },
  ], { scale: 2 }).map((item, i) => ({ ...item, n: i + 1, by: 'agent', owner: 'd1' }))
  for (const item of items) {
    assert.equal(there.itemSvg(item, { scale: 2 }), itemSvg(item, { scale: 2 }))
    if (item.points) for (const k of [1, 5, item.points.length]) assert.equal(there.strokePath(item, k), strokePath(item, k))
  }
  assert.equal(there.boardSvg({ size: [3600, 2338], scale: 2 }, items), boardSvg({ size: [3600, 2338], scale: 2 }, items))
})

test('points, paths, shapes, words and marks become strokes; what is wrong names its item and the rule', () => {
  const [stroke] = itemsOf([{ points: [[1.234, 2.25, 0.555, 16.4]] }])
  assert.deepEqual(stroke, { pen: 'pen', color: '#1F2937', width: 4, opacity: 1, rim: true, fade: 0, points: [[1.2, 2.3, 0.56, 16]] })
  assert.equal(itemsOf([{ pen: 'highlighter', points: [[0, 0]] }], { scale: 2 })[0].width, 36, 'defaults are points, the board is in pixels')
  assert.equal(itemsOf([{ pen: 'highlighter', points: [[0, 0]] }])[0].color, '#FDE047')
  const line = itemsOf([{ line: [0, 0, 100, 0] }])[0].points
  assert.equal(line.length, 51, 'a line every 2 pixels')
  assert.equal(itemsOf([{ arrow: [0, 0, 100, 0] }]).length, 2, 'an arrow is its shaft and its head')
  assert.equal(itemsOf([{ path: 'M0 0 L10 0 M20 20 L30 20' }]).length, 2, 'each subpath its own stroke')
  const ring = itemsOf([{ ellipse: [100, 100, 50, 30] }])[0].points
  assert.ok(ring.length > 40 && Math.hypot(ring[0][0] - ring.at(-1)[0], ring[0][1] - ring.at(-1)[1]) < 30, 'once around and a little over')
  assert.deepEqual(itemsOf(['圈 “导出” 改完从这里导出'])[0].mark, '圈 “导出” 改完从这里导出')
  assert.equal(itemsOf([{ write: 'a\u0007b​', at: [1, 2] }])[0].write, 'a b', 'what nobody sees goes')
  assert.equal(itemsOf([{ n: 3, points: [[0, 0]] }])[0].n, 3)
  for (const [bad, said] of [
    [[], /at least one/], [Array(201).fill({ points: [[0, 0]] }), /at most 200/], [[{ points: [[0, 0]] }, { points: [] }], /ink\[1\]: points/],
    [[{ points: Array(5001).fill([0, 0]) }], /at most 5000/], [[{ line: [0, 0, 20000, 0] }], /more than 5000 points/],
    [[{ points: [[0, 0]], color: 'red' }], /color: #rgb/], [[{ points: [[0, 0]], width: 500 }], /width: from 0.5 to 200/],
    [[{ points: [[0, 0]], pen: 'brush' }], /pen: pen, marker, highlighter/], [[{ points: [[0, 0, 2]] }], /pressure from 0 to 1/],
    [[{ rect: [0, 0, 1] }], /rect: four numbers/], [[{ points: [[0, 0]], line: [0, 0, 1, 1] }], /one of points/],
    [[{ path: 'hello' }], /path: /], [[{ write: '   ', at: [0, 0] }], /write: the words/], [[{ write: 'x' }], /at: \[x, y\]/],
    [[{ n: 2, path: 'M0 0 L1 1 M5 5 L6 6' }], /one stroke takes the place of one/], [[{ points: [[NaN, 0]] }], /each \[x, y\]/],
  ]) assert.throws(() => itemsOf(bad), said)
  assert.throws(() => itemsOf([{ points: Array(4000).fill([123456.5, 123456.5]) }, ...Array(14).fill({ points: Array(4000).fill([123456.5, 123456.5]) })]), /at most 1 MB/)
})

test('a board is its log played again: each one undoes only their own, and a change of one\'s own ends what could be redone', () => {
  const stroke = (n, by, owner) => ({ n, by, ...(owner ? { owner } : {}), pen: 'pen', color: '#000', width: 4, opacity: 1, rim: true, fade: 0, points: [[n, n]] })
  const log = [
    { by: 'agent', owner: 'a', op: 'add', items: [stroke(1, 'agent', 'a'), stroke(2, 'agent', 'a')] },
    { by: 'person', op: 'add', items: [stroke(3, 'person')] },
    { by: 'agent', owner: 'b', op: 'add', items: [stroke(4, 'agent', 'b')] },
    { by: 'agent', owner: 'a', op: 'add', items: [stroke(5, 'agent', 'a')] },
  ]
  const ns = l => replay(l).items.map(item => item.n)
  assert.deepEqual(ns(log), [1, 2, 3, 4, 5])
  assert.deepEqual(history(log, 'agent:a').undo, [3, 0])
  log.push({ by: 'agent', owner: 'a', op: 'undo', of: 3 })
  assert.deepEqual(ns(log), [1, 2, 3, 4])
  assert.deepEqual(history(log, 'agent:a'), { undo: [0], redo: [3] })
  assert.deepEqual(history(log, 'person'), { undo: [1], redo: [] }, 'what others did is not theirs to undo')
  log.push({ by: 'agent', owner: 'b', op: 'undo', of: 1 })
  assert.deepEqual(ns(log), [1, 2, 3, 4], 'nobody takes back what another did')
  log.push({ by: 'agent', owner: 'a', op: 'redo', of: 3 })
  assert.deepEqual(ns(log), [1, 2, 3, 4, 5])
  log.push({ by: 'agent', owner: 'a', op: 'undo', of: 3 }, { by: 'agent', owner: 'a', op: 'hide', n: [1] })
  assert.deepEqual(history(log, 'agent:a').redo, [], 'a new change of its own: nothing to redo')
  assert.equal(replay(log).items.find(item => item.n === 1).hidden, true)
  log.push({ by: 'agent', owner: 'a', op: 'clear' })
  assert.deepEqual(ns(log), [3, 4], 'clear takes only its own')
  log.push({ by: 'person', op: 'erase', n: [4] }, { by: 'agent', owner: 'b', op: 'add', items: [stroke(6, 'agent', 'b')] }, { op: 'faded', n: [6] })
  assert.deepEqual(ns(log), [3])
  assert.equal(replay(log).next, 7, 'numbers are never used again')
  assert.notEqual(sameKey(stroke(1, 'agent', 'a')), sameKey({ ...stroke(1, 'agent', 'a'), color: '#111' }))
  assert.equal(sameKey(stroke(1, 'agent', 'a')), sameKey({ ...stroke(1, 'agent', 'a'), n: 9 }), 'the same look whatever its number')
})

test('a board is one SVG, highlighters under the strokes and words on top, and goes to Excalidraw with its widths', () => {
  const items = itemsOf([{ pen: 'highlighter', line: [0, 50, 200, 50] }, { points: hand(20), width: 12 }, { pen: 'marker', points: hand(10), width: 12 }, { write: 'Hi & <you>', at: [10, 10], size: 28 },
    { points: hand(10).map(p => [...p, 0.5]), width: 12 }]).map((item, i) => ({ ...item, n: i + 1 }))
  const svg = boardSvg({ size: [800, 600], scale: 1 }, [...items, { ...items[1], n: 9, hidden: true }])
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 800 600" width="800" height="600"><g opacity="0.35"><g data-n="1">/)
  assert.ok(svg.indexOf('data-n="1"') < svg.indexOf('data-n="2"') && svg.indexOf('data-n="3"') < svg.indexOf('data-n="4"'))
  assert.ok(!svg.includes('data-n="9"'), 'what is hidden is not in it')
  assert.match(svg, /Hi &amp; &lt;you&gt;/)
  const scene = excalidrawOf({ size: [800, 600] }, items)
  assert.equal(scene.type, 'excalidraw'); assert.equal(scene.version, 2)
  const [highlighter, pen, marker, words, pressed] = scene.elements
  assert.deepEqual([highlighter.type, highlighter.opacity, highlighter.strokeOptions.variability, highlighter.strokeWidth], ['freedraw', 35, 'constant', 6.429])
  assert.deepEqual([pen.strokeWidth, pen.strokeOptions.variability, pen.simulatePressure, pen.pressures], [2.824, 'variable', true, []])
  assert.equal(marker.strokeWidth, 4.286)
  assert.deepEqual([pressed.simulatePressure, pressed.pressures.length], [false, 10])
  assert.ok(pen.width > 0 && pen.height > 0 && pen.points[0][0] === 0, 'points from its own corner, and its size given')
  assert.deepEqual([words.type, words.text, words.fontSize], ['text', 'Hi & <you>', 28])
  assert.ok(words.width > 100 && words.height === 35, 'words have their size: Excalidraw draws none without')
  assert.deepEqual(boxOf(items[1]).length, 4)
})

test('boards are kept for the person alone, read again after a restart, and drawing the same again draws nothing more', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ink-')), ink = createInkBoards({ folder, clock: () => 1_000 })
  const board = ink.open('dev-a', '猫', { who: 'Claude Code', on: { screen: 1 }, size: [3600, 2338], scale: 2 })
  assert.deepEqual(board.size, [3600, 2338])
  assert.throws(() => ink.open('dev-a', '../x', { size: [1, 1] }), /id: letters/)
  const batch = itemsOf([{ points: hand(20) }, { line: [0, 0, 100, 100] }, { write: '这里', at: [10, 10] }, { points: [[9000, 9000]] }], { scale: 2 })
  const first = ink.add('dev-a', '猫', 'agent', batch, { from: 'dev-a' })
  assert.deepEqual([first.drawn, first.same, first.outside], [[1, 2, 3, 4], [], [4]])
  const again = ink.add('dev-a', '猫', 'agent', batch, { from: 'dev-a' })
  assert.deepEqual([again.drawn, again.same], [[], [1, 2, 3, 4]], 'a retry draws nothing twice')
  const dir = join(folder, readdirSync(folder)[0])
  if (process.platform !== 'win32') {
    for (const file of ['board.json', 'log.jsonl']) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
  } else {
    // Windows NTFS uses ACLs rather than POSIX mode bits; verify files exist and are non-empty.
    for (const file of ['board.json', 'log.jsonl']) assert.ok(statSync(join(dir, file)).size > 0)
    assert.ok(statSync(dir).isDirectory())
  }
  const later = createInkBoards({ folder, clock: () => 2_000 })
  assert.deepEqual(later.items('dev-a', '猫').map(item => [item.n, item.by, item.owner]), [[1, 'agent', 'dev-a'], [2, 'agent', 'dev-a'], [3, 'agent', 'dev-a'], [4, 'agent', 'dev-a']])
  assert.equal(later.get('dev-a', '猫').who, 'Claude Code')
  assert.equal(later.get('dev-b', '猫'), undefined, 'another Agent has its own boards')
})

test('an Agent changes only its own; the person may take anything away; a board the person drew on stays', () => {
  const ink = createInkBoards({ clock: () => 1_000 })
  ink.open('dev-a', 'b', { size: [800, 600] })
  ink.add('dev-a', 'b', 'agent', itemsOf([{ points: [[1, 1]] }, { points: [[2, 2]] }]), { from: 'dev-a' })
  ink.add('dev-a', 'b', 'person', itemsOf([{ points: [[3, 3]] }]))
  assert.deepEqual(ink.act('dev-a', 'b', 'agent', { erase: [1, 3] }, { from: 'dev-a' }), { erased: [1], not_yours: [3] })
  assert.throws(() => ink.add('dev-a', 'b', 'agent', itemsOf([{ n: 3, points: [[5, 5]] }]), { from: 'dev-a' }), /not yours to change/)
  assert.throws(() => ink.add('dev-a', 'b', 'agent', itemsOf([{ n: 9, points: [[5, 5]] }]), { from: 'dev-a' }), /there is no 9/)
  assert.deepEqual(ink.add('dev-a', 'b', 'agent', itemsOf([{ n: 2, points: [[6, 6]] }]), { from: 'dev-a' }).drawn, [2])
  assert.deepEqual(ink.act('dev-a', 'b', 'person', { undo: 1 }), { undone: 1, went: [3] })
  assert.deepEqual(ink.items('dev-a', 'b').map(item => item.n), [2], 'the person undid their own stroke, not the Agent\'s')
  assert.deepEqual(ink.act('dev-a', 'b', 'agent', { undo: 2 }, { from: 'dev-a' }), { undone: 2, came: [1] })
  assert.deepEqual(ink.items('dev-a', 'b').map(item => [item.n, item.points[0][0]]), [[1, 1], [2, 2]], 'its erase and its change taken back')
  assert.deepEqual(ink.act('dev-a', 'b', 'person', { erase: [1] }), { erased: [1] })
  assert.deepEqual(ink.counts('dev-a', 'b', 'dev-a'), { you: 1 })
  assert.throws(() => ink.forget('dev-a', 'b'), /the person drew on this board/)
  assert.deepEqual(ink.forget('dev-a', 'b', 'person'), { forgotten: true })
  assert.throws(() => ink.act('dev-a', 'b', 'agent', { undo: 1 }, { from: 'dev-a' }), /no such board/)
  ink.open('dev-a', 'c', { size: [10, 10] })
  assert.throws(() => ink.act('dev-a', 'c', 'agent', { erase: 'all' }, { from: 'dev-a' }), /erase: \[n, \.\.\]/)
  assert.throws(() => ink.act('dev-a', 'c', 'agent', { spin: true }, { from: 'dev-a' }), /one of undo/)
})

test('a board unused for 30 days goes, and an Agent keeps its 50 most used', () => {
  let now = 1_000
  const folder = mkdtempSync(join(tmpdir(), 'ink-')), ink = createInkBoards({ folder, clock: () => now })
  ink.open('dev-a', 'old', { size: [10, 10] })
  ink.open('dev-b', 'theirs', { size: [10, 10] })
  now += KEEP_MS + 1
  ink.open('dev-b', 'fresh', { size: [10, 10] })
  assert.deepEqual(createInkBoards({ folder }).list('dev-a'), [])
  for (let i = 0; i < BOARDS + 2; i++) { now += 1; ink.open('dev-a', `b${i}`, { size: [10, 10] }) }
  const kept = createInkBoards({ folder }).list('dev-a').map(board => board.id)
  assert.equal(kept.length, BOARDS + 1, 'the new one, and the 50 most used before it')
  assert.ok(!kept.includes('b0') && kept.includes(`b${BOARDS + 1}`))
})

test('an Agent sees its board over what lies beneath it, or on a plain ground', async () => {
  // linxiq-computer's own packages.
  const need = createRequire(new URL('../products/linxiq-computer/package.json', import.meta.url))
  const pngjs = need('pngjs'), jpeg = need('jpeg-js')
  const { compactPicture } = await import('../products/linxiq-computer/images.js')
  // Left half a black stroke, right half nothing.
  const board = new pngjs.PNG({ width: 40, height: 20 })
  for (let y = 0; y < 20; y++) for (let x = 0; x < 40; x++) board.data.set(x < 20 ? [0, 0, 0, 255] : [0, 0, 0, 0], (y * 40 + x) * 4)
  const bytes = pngjs.PNG.sync.write(board)
  const colorAt = (image, x, y) => { const { data, width } = jpeg.decode(Buffer.from(image.dataBase64, 'base64'), { useTArray: true }); return [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)] }
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 24)
  const plain = compactPicture(bytes)
  assert.ok(near(colorAt(plain, 30, 10), [214, 222, 235]) && near(colorAt(plain, 5, 10), [0, 0, 0]))
  const red = { width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).map((_, i) => [230, 30, 30, 255][i % 4]) }
  const over = compactPicture(bytes, red)
  assert.ok(near(colorAt(over, 30, 10), [230, 30, 30]) && near(colorAt(over, 5, 10), [0, 0, 0]), 'the screen shows through where nothing is drawn')
  const part = compactPicture(bytes, { ...red, box: [2, 0, 1, 1] })
  assert.ok(near(colorAt(part, 30, 10), [214, 222, 235]), 'beyond the picture beneath: the plain ground')
})

test('a board drawn again: each change as it showed, undoing and bringing back included', async () => {
  const { chronicle, replay } = await import('../products/linxiq-computer/canvas/ink.js')
  const P = (n, by = 'agent') => ({ n, pen: 'pen', points: [[0, 0], [n, n]], width: 8, by, ...(by === 'agent' ? { owner: 'a' } : {}) })
  const log = [
    { t: 0, op: 'add', by: 'agent', owner: 'a', items: [P(1), P(2)] },
    { t: 500, op: 'add', by: 'person', items: [P(3, 'person')] },
    { t: 900, op: 'undo', by: 'agent', owner: 'a', of: 0 },
    { t: 950, op: 'redo', by: 'agent', owner: 'a', of: 0 },
    { t: 3000, op: 'erase', by: 'person', n: [1] },
    { t: 3100, op: 'undo', by: 'person', of: 4 },
    { t: 3200, op: 'undo', by: 'person', of: 0 },
  ]
  assert.deepEqual(chronicle(log).map(step => [step.after, step.came.map(item => item.n), step.went]),
    [[0, [1, 2], []], [500, [3], []], [400, [], [1, 2]], [50, [1, 2], []], [2050, [], [1]], [100, [1], []]], 'another\'s change is not undone')
  assert.deepEqual(replay(log).items.map(item => item.n), [1, 2, 3], 'and it ends as the board is')
})

test('a board exported over what it lies on is as large as its pixels', async () => {
  const need = createRequire(new URL('../products/linxiq-computer/package.json', import.meta.url))
  const pngjs = need('pngjs')
  const { laidOver } = await import('../products/linxiq-computer/images.js')
  const board = new pngjs.PNG({ width: 8, height: 4 })
  for (let i = 0; i < 32; i++) board.data.set(i % 8 < 4 ? [0, 0, 0, 255] : [0, 0, 0, 0], i * 4)
  const out = pngjs.PNG.sync.read(laidOver(pngjs.PNG.sync.write(board), { width: 2, height: 2, data: new Uint8Array(16).map((_, i) => [10, 200, 10, 255][i % 4]) }))
  assert.deepEqual([out.width, out.height, [...out.data.slice(0, 4)], [...out.data.slice(7 * 4, 7 * 4 + 4)]], [8, 4, [0, 0, 0, 255], [10, 200, 10, 255]])
})
