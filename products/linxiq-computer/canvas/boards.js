/**
 * The canvas unfolded: the whole display becomes a place without edges, the screen as it just was a piece in its middle.
 * The person draws, writes and drops pictures on it and hands it to an Agent; Agents put things there (link_canvas with
 * at: { board }). One board a project, there again the next time, with every step of how it came about.
 *
 *   <folder>/<id>/board.json       { id, name, at, view, items }      items: { id, kind: screen | card | free | ink | text | image, x, y, … }
 *   <folder>/<id>/history.jsonl    one step a line: { at, by, op: add | change | remove, item | id, part }
 *
 * The page (pages/src/board.html) says { op } for what was done, { send } for words to an Agent, { do } for the rest.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

export const WINDOW = 'board'
const ITEMS = 400, STEPS = 5_000, NAME = 40
/** What the page may set of an item; the rest is whoever put it there. */
const OURS = { ink: ['points', 'color', 'width'], text: ['text', 'size', 'color'], image: ['file', 'name'], card: [], free: [], screen: [] }
const PLACE = ['x', 'y', 'w', 'h']
/** An Agent's thing on a board by whose it is and its own id for it. */
const idOf = (owner, own) => `a${createHash('sha256').update(JSON.stringify([owner, own])).digest('hex').slice(0, 18)}`
const number = value => Number.isFinite(value) && Math.abs(value) < 1e7
const clean = (text, most) => [...String(text ?? '').replace(/[\p{Cc}]+/gu, ' ').trim()].slice(0, most).join('')

/** The items after the first `count` steps of a history. */
export function itemsAfter(steps, count = steps.length) {
  const items = new Map()
  for (const { op, item, id, part } of steps.slice(0, count)) {
    if (op === 'add') items.set(item.id, item)
    else if (op === 'remove') items.delete(id)
    else if (op === 'change' && items.has(id)) items.set(id, { ...items.get(id), ...part })
  }
  return [...items.values()]
}

/**
 * @param {{ folder: string, pages: object, snapshot?: () => Promise<{ path: string, rect: number[] } | undefined>, under?: (rect: number[]) => Promise<object | undefined>,
 *   keep?: (name: string, data: string) => Promise<string>, libraries?: (name: string) => string | undefined, people?: () => object[], canvas?: () => object, agents?: () => Promise<object[]>,
 *   say?: (to: string, message: object) => Promise<{ told: boolean }>, start?: (agent: string, message: object) => Promise<any>, exported?: (file: string, name: string, kind: string) => Promise<string>,
 *   openUrl?: (url: string) => void, log?: (line: string) => void, clock?: () => number }} options
 *   snapshot: the screen as it is, as a file of the canvas's, and where it lies; under: the window and the controls in a place of
 *   the screen; keep: base64 bytes as a file; people: who drew lately (canvas.artists); agents: which linxiq can start; say: the
 *   person's words to an Agent; exported: a picture of the board into the person's downloads
 */
export function createBoards({ folder, pages, snapshot = async () => undefined, under = async () => undefined, keep, libraries = () => undefined, people = () => [], canvas = () => undefined, agents = async () => [],
  say = async () => ({ told: false }), start, exported, openUrl = () => {}, log = () => {}, clock = Date.now }) {
  /** The board on the screen: { board, where: the display it is on, shot, back?: how many steps are shown, unsent? }. */
  let up, last, saving
  const pathOf = (id, name = 'board.json') => join(folder, id, name)
  const read = id => { try { return JSON.parse(readFileSync(pathOf(id), 'utf8')) } catch { return undefined } }
  const all = () => { try { return readdirSync(folder).map(id => /^[a-z0-9]{4,16}$/.test(id) ? read(id) : undefined).filter(Boolean).sort((a, b) => b.at - a.at) } catch { return [] } }
  const stepsOf = id => { try { return readFileSync(pathOf(id, 'history.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) } catch { return [] } }
  function save(board) { mkdirSync(join(folder, board.id), { recursive: true, mode: 0o700 }); writeFileAtomic(pathOf(board.id), JSON.stringify(board), 0o600) }
  const soon = () => { saving ??= setTimeout(() => { saving = undefined; if (up) save(up.board) }, 800); saving.unref?.() }
  function make(name, items = []) {
    const board = { id: randomBytes(5).toString('hex'), name: clean(name, NAME) || '未命名', at: clock(), view: null, items: [] }
    save(board)
    for (const item of items) step(board, 'add', { item }, 'copy')
    if (items.length) save(board)
    return board
  }
  const named = name => { const wanted = clean(name, NAME); return wanted ? all().find(board => board.name === wanted) : undefined }
  const current = () => up?.board ?? (last && read(last)) ?? all()[0] ?? make('画布')

  /** One step: in the board, in its history. The oldest half of a very long history becomes what stood there then. */
  function step(board, op, { item, id, part }, by) {
    const at = clock()
    if (op === 'add') board.items = [...board.items.filter(one => one.id !== item.id), item]
    else if (op === 'remove') board.items = board.items.filter(one => one.id !== id)
    else board.items = board.items.map(one => one.id === id ? { ...one, ...part } : one)
    board.at = at
    // Where the screen's own picture lies is no step of the work.
    if (id === 'screen' || item?.id === 'screen') return
    try {
      mkdirSync(join(folder, board.id), { recursive: true, mode: 0o700 })
      appendFileSync(pathOf(board.id, 'history.jsonl'), `${JSON.stringify({ at, by, op, ...(item ? { item } : {}), ...(id ? { id } : {}), ...(part ? { part } : {}) })}\n`, { mode: 0o600 })
      board.steps = (board.steps ?? 0) + 1
      if (board.steps > STEPS) {
        const steps = stepsOf(board.id), old = steps.length - STEPS / 2, kept = [...itemsAfter(steps, old).map(one => ({ at: steps[old].at, by: 'earlier', op: 'add', item: one })), ...steps.slice(old)]
        writeFileAtomic(pathOf(board.id, 'history.jsonl'), kept.map(one => `${JSON.stringify(one)}\n`).join(''), 0o600)
        board.steps = kept.length
      }
    } catch (error) { log(`canvas: history not kept (${error.message})`) }
  }
  function changed(op, given, by) {
    step(up.board, op, given, by); soon()
    // A change after steps were taken back goes on from there.
    if (up.back !== undefined) { up.back = undefined; hear({ back: null }) }
  }

  // --- The window -----------------------------------------------------------------------------------------------------------

  const hear = message => { if (up) pages.send(WINDOW, message) }
  /** The files items show, by the name the page asks for them: what is in a file is its name. */
  const filesOf = items => Object.fromEntries(items.flatMap(item => [...(item.file ? [item.file] : []), ...Object.values(item.files ?? {})]).filter(path => typeof path === 'string').map(path => [basename(path), path])
    .concat(items.some(item => item.html?.includes?.('class="chart"')) ? [['echarts', libraries('echarts')]] : [])
    .concat(['three', 'd3', 'echarts', 'mermaid', 'rough', 'lottie'].filter(name => items.some(item => item.free?.includes(`linxiq:${name}`))).map(name => [name, libraries(name)])).filter(([, path]) => path))
  /** An item as the page gets it: names instead of paths. */
  const shownItem = ({ file, files, ...item }) => ({ ...item, ...(file ? { file: basename(file) } : {}), ...(files ? { files: Object.fromEntries(Object.entries(files).map(([name, path]) => [name, basename(path)])) } : {}) })
  async function whom() {
    const reach = people().map(one => ({ to: one.owner, name: one.from, color: one.color })), can = await agents().catch(() => [])
    return { people: reach, agents: can.map(one => ({ agent: one.id, name: one.name })) }
  }
  const line = board => ({ board: { id: board.id, name: board.name, view: board.view }, boards: all().map(({ id, name, at }) => ({ id, name, at })), items: board.items.map(shownItem), recent: canvas()?.recent?.().slice(0, 20) ?? [], gadgets: canvas()?.gadgets?.names?.() ?? [], files: filesOf(board.items) })

  /** Unfolds the canvas, on `name` or where it was last; the screen as it is now in its middle. */
  async function open(name) {
    const board = named(name) ?? (name ? make(name) : current())
    const shot = up ? undefined : await snapshot().catch(error => { log(`canvas: ${error.message}`); return undefined })
    const where = up?.where ?? shot?.rect
    up = { board, where, shot: shot?.path ?? up?.shot }
    last = board.id
    if (up.shot && where) step(board, 'add', { item: { id: 'screen', kind: 'screen', x: 0, y: 0, w: where[2], h: where[3], file: up.shot } })
    board.items = [...board.items.filter(item => item.id === 'screen'), ...board.items.filter(item => item.id !== 'screen')]
    save(board)
    const shown = await pages.open({ id: WINDOW, kind: 'board', ...(where ? { at: where } : {}), ...line(board), heard: message => void heard(message).catch(error => { log(`canvas: ${error.message}`); hear({ note: error.message }) }), closed })
    void whom().then(hear)
    return shown
  }
  /** It went: folded up, or by itself because it did not answer any more. A drawing on it may be what it hung in, so each
   *  waits until the person starts it again; else the canvas would hang again as soon as it is unfolded. */
  function closed(by) {
    if (!up) return
    if (by === 'stuck') for (const item of up.board.items) if (item.kind === 'free') item.held = true
    save(up.board); up = undefined
  }
  const toggle = () => { if (up) { pages.close(WINDOW); if (up) { save(up.board); up = undefined } return Promise.resolve() } return open() }

  async function heard(message) {
    if (!up) return
    const { board } = up
    if (message.op) return operate(message)
    if (message.view) { if (['x', 'y', 'k'].every(key => number(message.view[key]))) { board.view = { x: message.view.x, y: message.view.y, k: message.view.k }; soon() } return }
    if (message.send) return send(message.send)
    const what = message.do
    if (what === 'board') { save(board); up.board = read(message.id) ?? board; return void await open(up.board.name) }
    if (what === 'new') { save(board); return void await open(clean(message.name, NAME) || `画布 ${all().length + 1}`) }
    if (what === 'rename') { const name = clean(message.name, NAME); if (name && !named(name)) { board.name = name; save(board); hear({ board: { id: board.id, name }, boards: all().map(({ id, name }) => ({ id, name })) }) } return }
    if (what === 'drop') { if (all().length < 2) return; rmSync(join(folder, board.id), { recursive: true, force: true }); up.board = all()[0]; return void await open(up.board.name) }
    if (what === 'refresh') { pages.close(WINDOW); up = undefined; await new Promise(resolve => setTimeout(resolve, 350)); return void await open(board.name) }
    if (what === 'picture') {
      // A picture the person dropped or pasted.
      if (typeof message.data !== 'string' || !/^image\/(?:png|jpeg|webp|gif)$/.test(message.type)) throw new Error('只能放图片')
      const path = await keep(`x.${message.type.split('/')[1].replace('jpeg', 'jpg')}`, message.data)
      const item = { id: randomBytes(4).toString('hex'), kind: 'image', x: message.x, y: message.y, w: message.w, h: message.h, file: path, name: clean(message.name, 80), by: 'person' }
      if (!PLACE.every(key => number(item[key]))) return
      pages.give(WINDOW, filesOf([item])); changed('add', { item }, 'person')
      return hear({ item: shownItem(item) })
    }
    if (what === 'wake') { const item = board.items.find(one => one.id === message.id); if (item) { delete item.held; soon() } return }
    if (what === 'back') {
      const steps = stepsOf(board.id), n = Math.max(0, Math.min(steps.length, Math.round(message.n ?? steps.length)))
      up.back = n === steps.length ? undefined : n
      const items = itemsAfter(steps, n)
      pages.give(WINDOW, filesOf(items))
      return hear({ back: { n, of: steps.length, at: steps[n - 1]?.at, by: steps[n - 1]?.by, items: items.map(shownItem) } })
    }
    if (what === 'branch') { const items = itemsAfter(stepsOf(board.id), up.back); save(board); const made = make(`${[...board.name].slice(0, 30).join('')} 另一版${all().filter(one => one.name.startsWith(board.name)).length}`, items); up.back = undefined; return void await open(made.name) }
    if (what === 'restore') { canvas()?.restore?.({ owner: message.owner, id: message.id }); return hear({ note: '放回屏幕上了，收起画布就看到' }) }
    if (what === 'gadget') { canvas()?.restore?.({ gadget: message.name }); return hear({ note: '开好了，收起画布就看到' }) }
    if (what === 'export') {
      const path = await pages.picture(WINDOW)
      if (!path || !exported) throw new Error('这次没导出来')
      return hear({ note: `存好了：${await exported(path, board.name, message.kind === 'pdf' ? 'pdf' : 'png')}` })
    }
    if (what === 'start') { if (!start || !up.unsent) return; await start(message.agent, up.unsent); up.unsent = undefined; return hear({ sent: { told: true, name: message.name } }) }
    if (what === 'link' && /^https?:\/\//.test(message.url)) return openUrl(message.url)
  }

  function operate({ op, item, id, part }) {
    const { board } = up
    if (op === 'add') {
      if (board.items.length >= ITEMS) throw new Error(`这块画布上已经有 ${ITEMS} 样东西，另开一块吧`)
      if (!['ink', 'text'].includes(item?.kind) || !/^[\w-]{4,20}$/.test(item.id) || !number(item.x) || !number(item.y)) return
      const made = { id: item.id, kind: item.kind, by: 'person', ...Object.fromEntries([...PLACE, ...OURS[item.kind]].filter(key => item[key] !== undefined).map(key => [key, item[key]])) }
      if (JSON.stringify(made).length > 400_000) return
      return changed('add', { item: made }, 'person')
    }
    const there = board.items.find(one => one.id === id)
    if (!there) return
    if (op === 'remove') return changed('remove', { id }, 'person')
    if (op === 'change') {
      const set = Object.fromEntries([...PLACE, ...OURS[there.kind]].filter(key => part?.[key] !== undefined && (!PLACE.includes(key) || number(part[key]))).map(key => [key, part[key]]))
      if (Object.keys(set).length) changed('change', { id, part: set }, 'person')
      // A drawing's own state, as it keeps it.
      if (there.kind === 'free' && typeof part?.saved === 'string' && part.saved.length <= 65_536) { there.saved = part.saved; soon() }
    }
  }

  /** The person's words, with what they drew and what lies under it, to an Agent. */
  async function send({ text, to, ink = [], region, picture, value, of }) {
    const { board, where } = up, said = clean(text, 2_000)
    const strokes = board.items.filter(item => item.kind === 'ink' && ink.includes(item.id))
    if (!said && !strokes.length && value === undefined) return
    const message = { board: board.name, ...(said ? { text: said } : {}), ...(value !== undefined ? { value, of } : {}) }
    if (Array.isArray(region) && region.length === 4 && region.every(number)) {
      message.ink = strokes.map(item => { const xs = item.points.map(p => p[0] + item.x), ys = item.points.map(p => p[1] + item.y); const x = Math.min(...xs), y = Math.min(...ys); return { rect: [x, y, Math.max(...xs) - x, Math.max(...ys) - y].map(Math.round) } })
      // What was drawn over the screen's picture is over that window, there.
      const screen = board.items.find(item => item.id === 'screen'), [x, y, w, h] = region
      if (screen && where && x + w > screen.x && y + h > screen.y && x < screen.x + screen.w && y < screen.y + screen.h) {
        const k = where[2] / screen.w
        message.under = await under([where[0] + (x - screen.x) * k, where[1] + (y - screen.y) * k, w * k, h * k]).catch(() => undefined)
      }
      const on = board.items.filter(item => ['card', 'free', 'image', 'text'].includes(item.kind) && item.x < x + w && item.x + (item.w ?? 200) > x && item.y < y + h && item.y + (item.h ?? 40) > y)
      if (on.length) message.on = on.slice(0, 8).map(item => ({ kind: item.kind, ...(item.own ? { id: item.own } : {}), ...(item.text ? { text: clean(item.text, 80) } : {}), ...(item.name ? { name: item.name } : {}) }))
      // The part of the window they mean, as it looks.
      const shot = Array.isArray(picture) && picture.every(number) ? await pages.picture(WINDOW).catch(() => undefined) : undefined
      if (shot) { message.picture = { path: await keep('x.png', readFileSync(shot).toString('base64')), part: picture }; rmSync(shot, { force: true }) }
    }
    const { told, name } = await say(to, message)
    up.unsent = told ? undefined : message
    hear({ sent: { told, name, to } })
  }

  /** What an Agent puts on a board: a card or a drawing, at (x, y) or beside what is there. */
  async function put({ owner, from, color, id: own, part, text, html, free, files, wide, data, buttons, size }, { board: name, x, y }) {
    const board = name && up?.board.name === clean(name, NAME) ? up.board : named(name) ?? (name ? make(name) : up?.board ?? current())
    if (board.items.length >= ITEMS) throw new Error(`that canvas is full (${ITEMS} things)`)
    const w = Array.isArray(size) ? size[0] : part === 'free' ? 360 : wide ? 480 : 320, h = Array.isArray(size) ? size[1] : part === 'free' ? 240 : undefined
    const id = idOf(owner, own), before = board.items.find(item => item.id === id)
    const at = number(x) && number(y) ? { x, y } : before ? { x: before.x, y: before.y } : beside(board.items, w, h ?? 160)
    const item = { id, kind: part, ...at, w: before?.w ?? w, ...(h ? { h: before?.h ?? h } : {}), owner, from, color, own, files, by: from,
      ...(part === 'free' ? { free, ...(data !== undefined ? { data } : {}), ...(before?.saved ? { saved: before.saved } : {}) } : html ? { html } : { text }), ...(buttons ? { buttons } : {}) }
    if (up?.board.id === board.id) { pages.give(WINDOW, filesOf([item])); changed('add', { item }, from); hear({ item: shownItem(item) }) } else { step(board, 'add', { item }, from); save(board) }
    return { shown: Boolean(up && up.board.id === board.id), board: board.name, at: [item.x, item.y] }
  }
  /** Something of an Agent's, on the board it is on: { board, item }. */
  function find(owner, own) { const id = idOf(owner, own); for (const board of [...(up ? [up.board] : []), ...all().filter(one => one.id !== up?.board.id)]) { const item = board.items.find(one => one.id === id); if (item) return { board, item } } }
  /** Taken back by its Agent. → whether it was there */
  function take(owner, own) {
    const found = find(owner, own)
    if (!found) return false
    if (found.board === up?.board) { changed('remove', { id: found.item.id }, found.item.from); hear({ gone: found.item.id }) } else { step(found.board, 'remove', { id: found.item.id }, found.item.from); save(found.board) }
    return true
  }
  /** New data for a drawing. */
  function feed(owner, own, data) {
    const found = find(owner, own)
    if (found?.item.kind !== 'free') return false
    const { board, item: { id, from } } = found
    if (board === up?.board) { changed('change', { id, part: { data } }, from); hear({ data: { id, data } }) } else { step(board, 'change', { id, part: { data } }, from); save(board) }
    return true
  }
  /** The names of the files some board shows, now or at an earlier step of it. */
  function files() {
    const names = new Set()
    for (const { id } of all()) for (const name of ['board.json', 'history.jsonl']) try { for (const [file] of readFileSync(pathOf(id, name), 'utf8').matchAll(/[\da-f]{40}\.[a-z\d]{1,5}/g)) names.add(file) } catch { /* none yet */ }
    return names
  }
  /** Free room to the right of everything, or in the next row. */
  function beside(items, w, h) {
    const solid = items.filter(item => item.kind !== 'ink'), right = Math.max(0, ...solid.map(item => item.x + (item.w ?? 200))) + 60
    const hit = (x, y) => solid.some(item => x < item.x + (item.w ?? 200) + 24 && x + w + 24 > item.x && y < item.y + (item.h ?? 200) + 24 && y + h + 24 > item.y)
    for (const x of [right - 60 - w, right]) for (let y = 0; y < 4000; y += 80) if (x > 0 && !hit(x, y)) return { x, y }
    return { x: right, y: 0 }
  }

  return { open, toggle, put, take, feed, files, has: (owner, own) => find(owner, own) !== undefined, isOpen: () => Boolean(up), names: () => all().map(board => board.name), close: () => { if (up) { save(up.board); pages.close(WINDOW); up = undefined } } }
}
