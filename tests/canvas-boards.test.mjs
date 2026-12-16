import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createRequire } from 'node:module'
import { createBoards, itemsAfter } from '../products/linxiq-computer/canvas/boards.js'
import { onePage } from '../products/linxiq-computer/canvas/pdf.js'
import { compactPicture } from '../products/linxiq-computer/images.js'

const pngjs = createRequire(new URL('../products/linxiq-computer/main.mjs', import.meta.url))('pngjs')
const turn = () => new Promise(resolve => setTimeout(resolve, 20))
const png = (width = 40, height = 20) => pngjs.PNG.sync.write(Object.assign(new pngjs.PNG({ width, height }), { data: Buffer.alloc(width * height * 4, 200) }))
function fixture(more = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'linxiq-boards-')), shot = join(folder, 'screen.png'), said = [], lines = [], started = []
  writeFileSync(shot, png())
  let window, kept = 0
  const pages = { async open(line) { window = line; lines.push({ open: line }); return { rect: line.at } }, send: (id, message) => lines.push(message), give: (id, files) => lines.push({ files }), close: () => { const one = window; window = undefined; one?.closed?.('host') },
    async picture() { const file = join(folder, `window-${++kept}.png`); writeFileSync(file, png(400, 300)); return file } }
  const boards = createBoards({ folder: join(folder, 'boards'), pages, snapshot: async () => ({ path: shot, rect: [0, 0, 1000, 600] }), under: async rect => ({ app: 'Figma', elements: ['标题'], rect }),
    keep: async (name, data) => { const file = join(folder, `kept-${++kept}.${name.split('.')[1]}`); writeFileSync(file, Buffer.from(data, 'base64')); return file }, people: () => [{ owner: 'codex', from: 'Codex' }], agents: async () => [{ id: 'codex', name: 'Codex' }],
    say: async (to, message) => { said.push([to, message]); return { told: to === 'codex', name: 'Codex' } }, start: async (agent, message) => started.push([agent, message]), exported: async (file, name, kind) => `${name}.${kind}`, ...more })
  const say = async message => { window.heard(message); await turn() }
  return { folder, boards, lines, said, started, say, items: () => window.items, window: () => window, heard: key => lines.filter(line => key in line).map(line => line[key]) }
}

test('the canvas unfolds with the screen in its middle, keeps what is drawn, and is there again', async () => {
  const { boards, say, window, folder } = fixture()
  await boards.open()
  assert.deepEqual([window().kind, window().items.map(item => item.id), window().at], ['board', ['screen'], [0, 0, 1000, 600]])
  assert.equal(window().files['screen.png'].endsWith('screen.png'), true); assert.equal(window().items[0].file, 'screen.png', 'names, not paths')
  await say({ op: 'add', item: { id: 'ink00001', kind: 'ink', x: 10, y: 20, points: [[0, 0, .5], [100, 50, .5]], width: 7, owner: 'codex' } })
  await say({ op: 'add', item: { id: 'card0001', kind: 'card', x: 1, y: 1, html: '<b>' } })
  await say({ op: 'change', id: 'ink00001', part: { x: 30, points: 'x'.repeat(2), by: 'codex' } })
  await say({ view: { x: 1, y: 2, k: .5 } })
  await boards.toggle(); assert.equal(boards.isOpen(), false)
  await boards.toggle()
  const ink = window().items.find(item => item.id === 'ink00001')
  assert.deepEqual([ink.x, ink.by, ink.owner], [30, 'person', undefined], 'only what is the person’s to set')
  assert.equal(window().items.some(item => item.id === 'card0001'), false, 'a page puts up no Agent’s card')
  assert.deepEqual(window().board.view, { x: 1, y: 2, k: .5 })
  const id = window().board.id
  assert.equal(existsSync(join(folder, 'boards', id, 'history.jsonl')), true)
})

test('an Agent puts things on a project’s canvas, open or not; they find a free place', async () => {
  const { boards, window, heard } = fixture()
  const first = await boards.put({ owner: 'codex', from: 'Codex', id: 'a', part: 'card', text: '一' }, { board: '清珩第三集' })
  assert.deepEqual([first.shown, first.board], [false, '清珩第三集'])
  await boards.put({ owner: 'codex', from: 'Codex', id: 'b', part: 'free', free: '<p>x</p>', size: [300, 200] }, { board: '清珩第三集' })
  await boards.open('清珩第三集')
  const [a, b] = window().items.filter(item => item.owner === 'codex')
  assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || b.y >= a.y + 160 || a.y >= b.y + 200, 'not over each other')
  const now = await boards.put({ owner: 'codex', from: 'Codex', id: 'a', part: 'card', text: '二' }, {})
  assert.equal(now.shown, true)
  assert.deepEqual([heard('item').at(-1).text, heard('item').at(-1).x], ['二', a.x], 'the same matter, the same place')
  assert.deepEqual(boards.names(), ['清珩第三集'])
})

test('the person’s words go to the Agent with what they drew, what lies under it and how it looks', async () => {
  const { boards, say, said, started, heard } = fixture()
  await boards.open()
  await say({ op: 'add', item: { id: 'ink00001', kind: 'ink', x: 100, y: 100, points: [[0, 0, .5], [200, 60, .5]] } })
  await say({ send: { text: ' 这里换成暖色 ', to: 'codex', ink: ['ink00001'], region: [100, 100, 200, 60], picture: [10, 10, 100, 80] } }); await turn()
  const [to, message] = said[0]
  assert.deepEqual([to, message.text, message.ink, message.under.rect, message.under.app], ['codex', '这里换成暖色', [{ rect: [100, 100, 200, 60] }], [100, 100, 200, 60], 'Figma'])
  const image = compactPicture(readFileSync(message.picture.path), message.picture.part)
  assert.equal(image.mediaType, 'image/jpeg')
  assert.deepEqual(heard('sent').at(-1), { told: true, name: 'Codex', to: 'codex' })
  await say({ send: { text: '再来一张', to: 'other' } }); await turn()
  assert.equal(heard('sent').at(-1).told, false)
  await say({ do: 'start', agent: 'codex', name: 'Codex' }); await turn()
  assert.deepEqual([started[0][0], started[0][1].text], ['codex', '再来一张'])
  await say({ send: { text: '  ', to: 'codex' } }); assert.equal(said.length, 2, 'nothing said')
})

test('each thing on a canvas is its own; its Agent changes it, takes it back, and its files stay', async () => {
  const { boards, window, heard } = fixture(), file = `/kept/${'ab'.repeat(20)}.png`
  for (const id of ['chapter-1-storyboard', 'chapter-2-storyboard', '第一集的封面', '第二集的封面']) await boards.put({ owner: 'codex', from: 'Codex', id, part: 'card', text: id }, { board: '书' })
  await boards.put({ owner: 'claude', from: 'Claude', id: 'chapter-1-storyboard', part: 'free', free: '<p>', files: { 'a.png': file } }, { board: '书' })
  await boards.open('书')
  assert.equal(window().items.filter(item => item.id !== 'screen').length, 5)
  assert.deepEqual([...boards.files()], [`${'ab'.repeat(20)}.png`])
  assert.equal(boards.feed('claude', 'chapter-1-storyboard', { n: 1 }), true); assert.deepEqual(heard('data').at(-1).data, { n: 1 })
  assert.deepEqual([boards.feed('codex', 'chapter-1-storyboard', 1), boards.has('claude', '第一集的封面')], [false, false], 'a card takes no data; another’s is not there')
  assert.equal(boards.take('codex', 'chapter-2-storyboard'), true); assert.equal(heard('gone').length, 1); assert.equal(boards.take('codex', 'chapter-2-storyboard'), false)
  assert.equal(boards.files().size, 1, 'also what only an earlier step shows')
})

test('a canvas that did not answer comes back with its drawings standing still', async () => {
  const { boards, window, say } = fixture()
  await boards.put({ owner: 'codex', from: 'Codex', id: 'a', part: 'free', free: '<script>for(;;);</script>' }, { board: '书' })
  await boards.open('书'); window().closed('stuck'); assert.equal(boards.isOpen(), false)
  await boards.open('书')
  const drawing = () => window().items.find(item => item.kind === 'free')
  assert.equal(drawing().held, true)
  await say({ do: 'wake', id: drawing().id }); await boards.toggle(); await boards.open('书')
  assert.equal(drawing().held, undefined)
})

test('back through how it came about, and on from there on another canvas', async () => {
  const { boards, say, heard, window } = fixture()
  await boards.open()
  for (let i = 1; i <= 3; i++) await say({ op: 'add', item: { id: `ink0000${i}`, kind: 'ink', x: i, y: 0, points: [[0, 0], [1, 1]] } })
  await say({ op: 'remove', id: 'ink00001' })
  await say({ do: 'back', n: 2 }); await turn()
  assert.deepEqual([heard('back').at(-1).of, heard('back').at(-1).items.map(item => item.id)], [4, ['ink00001', 'ink00002']])
  await say({ do: 'branch' }); await turn()
  assert.match(window().board.name, /另一版/); assert.deepEqual(window().items.filter(item => item.kind === 'ink').map(item => item.id), ['ink00001', 'ink00002'])
  assert.equal(boards.names().length, 2)
  assert.deepEqual(itemsAfter([{ op: 'add', item: { id: 'a', x: 1 } }, { op: 'change', id: 'a', part: { x: 2 } }, { op: 'remove', id: 'a' }], 2), [{ id: 'a', x: 2 }])
})

test('a dropped picture, a picture of it all, a PDF', async () => {
  const { boards, say, heard, lines } = fixture()
  await boards.open()
  await say({ do: 'picture', type: 'image/png', name: '参考.png', data: png().toString('base64'), x: 1, y: 2, w: 40, h: 20 }); await turn()
  const item = heard('item').at(-1)
  assert.equal(item.kind, 'image'); assert.ok(lines.some(line => line.files?.[item.file] && basename(line.files[item.file]) === item.file))
  await say({ do: 'picture', type: 'text/html', data: 'x' }); assert.match(heard('note').at(-1), /只能放图片/)
  await say({ do: 'export', kind: 'pdf' }); await turn(); assert.match(heard('note').at(-1), /画布\.pdf/)
  const pdf = onePage(png(200, 100))
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-'); assert.match(pdf.toString('latin1'), /MediaBox \[0 0 100\.00 50\.00\]/)
})
