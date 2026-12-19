/**
 * link_canvas `ink`: an Agent's boards on the screen, strokes and words that stay until they are taken away. canvas/ink.js
 * says what a stroke is, canvas/inkboards.js keeps the boards, pages/src/ink.html shows them.
 *
 *   { id, ink: [..], near? | screen? }   draw on the board; a new one lies over that window (and goes with it), else over
 *                                        that display (1, the primary, unless said)
 *   { id, ink: { undo: 2 } }             and redo; erase, hide, show: [n, ..] of one's own; clear: true (all of one's own);
 *                                        read: [n, ..] (their points); forget: true (the board and its log)
 *   { id }                               the board now (look: true with a picture); { id, close: true }: off the screen, kept
 *
 * A board's pixels are those of the screenshot of what it lies on: of the window as the Agent last read it through this
 * connection (link_computer), else as the display's scale makes them; of the whole display (get_desktop_state's).
 */
import { rmSync } from 'node:fs'
import { strokeOf } from './marks.js'
import { boxOf, itemsOf, markItems } from './ink.js'

/** An Agent's boards on the screen at once: one more takes the least used one off. */
export const ON_SCREEN = 4
const SPEED = 900
const READ_MAX = 256 * 1024
const SUMMARY = 200
const round = n => Math.round(n * 10) / 10

/** How long a stroke grows, as ink.html draws it. */
export function seconds(item, speed = 1) {
  if (!speed || !item.points) return 0
  let length = 0
  for (let i = 1; i < item.points.length; i++) length += Math.hypot(item.points[i][0] - item.points[i - 1][0], item.points[i][1] - item.points[i - 1][1])
  return Math.min(1.2, Math.max(0.12, length / SPEED)) / speed
}

/**
 * @param {{ pages: object, boards: ReturnType<typeof import('./inkboards.js').createInkBoards>, find: Function, color: (about: object) => string[],
 *   nearOf: (near: unknown) => object | undefined, shot?: (op: object, window: { pid: number, window_id: number }) => { bounds: object, scale: number } | undefined,
 *   picture?: (file: string) => object | undefined, log?: (line: string) => void, clock?: () => number, platform?: string }} options
 *   find: canvas.js's, a place in a window → its rectangle on the screen; shot: how the Agent last saw that window (pointer.js)
 */
export function createInking({ pages, boards, find, color, nearOf, shot = () => undefined, picture = () => undefined, log = () => {}, clock = Date.now, platform = process.platform }) {
  /** page id → { owner, id, at } of the boards on the screen. */
  const up = new Map()
  const pageOf = (owner, id) => `ink:${owner}:${id}`
  const onName = board => board.on?.window ? board.on.app || 'a window' : `屏幕 ${board.on?.screen ?? 1}`

  /** Where a new board lies, and its pixels. */
  async function where(args, op) {
    const displays = await pages.displays().catch(() => [])
    if (args.near !== undefined) {
      const near = nearOf(args.near)
      const window = near && await pages.find(near).catch(() => undefined)
      if (!window) throw new Error('near: that window is not on the screen')
      const [x, y, w, h] = window.rect, seen = shot(op, { pid: window.pid, window_id: window.window })
      if (seen?.scale > 0 && seen.bounds?.width > 0) return { on: { window: window.window, pid: window.pid, app: window.app }, size: [Math.round(seen.bounds.width * seen.scale), Math.round(seen.bounds.height * seen.scale)], scale: seen.scale, counted: 'your latest screenshot of that window' }
      const display = displays.find(d => x + w / 2 >= d.rect[0] && x + w / 2 < d.rect[0] + d.rect[2] && y + h / 2 >= d.rect[1] && y + h / 2 < d.rect[1] + d.rect[3]) ?? displays[0]
      const k = display?.scale ?? 1, per = platform === 'win32' ? 1 : k
      return { on: { window: window.window, pid: window.pid, app: window.app }, size: [Math.round(w * per), Math.round(h * per)], scale: k, counted: 'the display\'s scale: no screenshot of that window through this connection yet' }
    }
    const n = args.screen ?? 1
    if (!Number.isInteger(n) || n < 1) throw new Error('screen: 1 for the primary display, 2 for the next')
    const display = displays[n - 1]
    if (!display) throw new Error(`screen: there ${displays.length === 1 ? 'is one display' : `are ${displays.length} displays`}`)
    return { on: { screen: n }, size: display.pixels, scale: display.scale }
  }
  /** Where a mark's place is on the board, in its pixels. */
  async function marked(one, board, op) {
    const mark = strokeOf(one.mark), { mark: _, ...pen } = one
    const rect = async target => {
      if (board.on.window && Number.isFinite(target.x) && !target.name) return [target.x, target.y, target.w ?? 1, target.h ?? 1]
      if (!board.on.window) {
        if (Number.isFinite(target.x)) return [target.x, target.y, target.w ?? 1, target.h ?? 1]
        throw new Error(`${one.mark}: a control's name works on a board over its window (near); on a display use @x,y`)
      }
      const found = await find(target, { window: board.on.window }, op)
      if (found.problem) throw new Error(found.problem)
      const window = await pages.find({ window: board.on.window }).catch(() => undefined)
      if (!window) throw new Error('the window of this board is not on the screen')
      const k = board.size[0] / window.rect[2]
      return [(found.at[0] - window.rect[0]) * k, (found.at[1] - window.rect[1]) * k, found.at[2] * k, found.at[3] * k]
    }
    const at = await rect(mark.target), to = mark.to ? await rect(mark.to) : undefined
    return markItems(mark, at, { scale: board.scale, size: board.size, to, pen })
  }
  /** On the screen with what it has now; `fresh` grows in turn. An Agent has four up at most. */
  async function show(owner, about, board, fresh = [], speed = 1) {
    const page = pageOf(owner, board.id)
    if (!up.has(page)) {
      const mine = [...up].filter(([, one]) => one.owner === owner).sort((a, b) => a[1].at - b[1].at)
      for (const [other] of mine.slice(0, Math.max(0, mine.length + 1 - ON_SCREEN))) { up.delete(other); pages.close(other) }
    }
    up.set(page, { owner, id: board.id, at: clock() })
    await pages.open({ id: page, kind: 'ink', color: color(about), size: board.size, scale: board.scale, items: boards.items(owner, board.id), fresh, speed,
      ...(board.on.window ? { window: board.on.window } : { screen: board.on.screen }), closed: () => { if (up.get(page)?.id === board.id) up.delete(page) } })
  }
  function summary(owner, board) {
    const items = boards.items(owner, board.id)
    return { id: board.id, kind: 'ink', shown: up.has(pageOf(owner, board.id)), on: onName(board), size: board.size, count: items.length, by: boards.counts(owner, board.id, owner),
      items: items.slice(-SUMMARY).map(item => ({ n: item.n, by: item.by === 'agent' ? item.owner === owner ? 'you' : 'agent' : item.by, ...(item.write !== undefined ? { write: item.write } : { pen: item.pen, points: item.points.length }), color: item.color, box: boxOf(item), ...(item.hidden ? { hidden: true } : {}) })) }
  }
  async function look(owner, board, images) {
    const path = await pages.picture(pageOf(owner, board.id)).catch(() => undefined)
    if (!path) return
    try { const image = picture(path); if (image) images.push(image) } catch (error) { log(`ink: ${error.message}`) } finally { rmSync(path, { force: true }) }
  }

  return {
    /** Whether this is a board of the Agent's. */
    has: (owner, id) => Boolean(boards.get(owner, id)),
    list: owner => boards.list(owner).map(board => ({ id: board.id, shown: up.has(pageOf(owner, board.id)), on: onName(board), used: new Date(board.used).toISOString() })),
    /** link_canvas with ink, or the id of a board. → its reply. */
    async call(args, { owner, about, op, images, reply }) {
      const beyond = ['text', 'card', 'free', 'steps', 'live', 'gadget', 'draw', 'buttons', 'ask', 'data', 'say'].filter(name => args[name] !== undefined)
      if (beyond.length) throw new Error(`ink goes alone: ${beyond.join(', ')} in a call of its own`)
      const id = args.id ?? `board-${Math.random().toString(36).slice(2, 8)}`
      let board = boards.get(owner, id)
      const command = args.ink
      if (command === undefined) {
        if (!board) return reply({ id, unknown: true })
        if (args.close === true) { up.delete(pageOf(owner, id)); pages.close(pageOf(owner, id)); return reply({ id, closed: true, kept: true }) }
        if (args.look) await look(owner, board, images)
        return reply(summary(owner, board))
      }
      const speed = args.speed === undefined ? 1 : args.speed
      if (!Number.isFinite(speed) || speed < 0 || speed > 20) throw new Error('speed: 0 (at once) to 20 times as fast')
      if (typeof command === 'string' || Array.isArray(command)) {
        const list = typeof command === 'string' ? command.split('\n').filter(line => line.trim()) : command
        const made = !board, place = made ? await where(args, op) : undefined
        board ??= boards.open(owner, id, { who: about.from, on: place.on, size: place.size, scale: place.scale })
        const items = [], missed = []
        for (const one of itemsOf(list, { scale: board.scale })) {
          if (!one.mark) { items.push(one); continue }
          try { items.push(...await marked(one, board, op)) } catch (error) { missed.push(`${one.mark}: ${error.message.replace(/^draw: /, '')}`) }
        }
        if (!items.length && missed.length) throw new Error(`nothing is drawn: ${missed.join('; ')}`)
        const added = boards.add(owner, id, 'agent', items, { from: owner })
        const result = { id, kind: 'ink', on: onName(board), size: board.size, drawn: added.drawn, ...(added.same.length ? { same: added.same } : {}), ...(added.outside.length ? { outside: added.outside } : {}), ...(missed.length ? { missed } : {}), ...(place?.counted ? { counted: place.counted } : {}) }
        try { await show(owner, about, board, added.drawn, speed); result.shown = true } catch (error) { result.shown = false; result.why = error.message }
        result.drawing = round(added.items.reduce((sum, item) => sum + seconds(item, speed), 0))
        Object.assign(result, { count: boards.items(owner, id).length, by: boards.counts(owner, id, owner) })
        // The first picture always comes: an Agent that has seen what it drew draws the next better.
        if (result.shown && (made || args.look)) { await new Promise(resolve => setTimeout(resolve, Math.min(4_000, result.drawing * 1000 + 300))); await look(owner, board, images) }
        return reply(result)
      }
      if (!command || typeof command !== 'object') throw new Error('ink: a list of strokes, or one of undo, redo, erase, hide, show, clear, read, forget')
      if (!board) return reply({ id, unknown: true, hint: 'No board of yours has this id: begin with { "id": "…", "ink": [ … ] }.' })
      if (command.forget === true) { up.delete(pageOf(owner, id)); pages.close(pageOf(owner, id)); return reply({ id, ...boards.forget(owner, id) }) }
      if (command.read !== undefined) {
        if (!Array.isArray(command.read) || !command.read.every(Number.isInteger)) throw new Error('read: [n, ..]')
        const found = boards.items(owner, id).filter(item => command.read.includes(item.n))
        const text = JSON.stringify(found)
        if (text.length > READ_MAX) throw new Error(`read: more than ${READ_MAX / 1024} KB; ask for fewer`)
        return reply({ id, items: found })
      }
      const done = boards.act(owner, id, 'agent', command, { from: owner })
      const result = { id, ...done }
      try { await show(owner, about, board); result.shown = true } catch (error) { result.shown = false; result.why = error.message }
      if (args.look) await look(owner, board, images)
      return reply({ ...result, count: boards.items(owner, id).length })
    },
  }
}
