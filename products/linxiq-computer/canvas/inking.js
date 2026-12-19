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

/** Why a board is off the screen, as its Agent is told. Its strokes stay on it all the same. */
export const WHY = {
  esc: 'the person pressed Esc: the board is off the screen, all on it is kept; drawing on it again or { id, show: true } brings it back',
  tray: 'the person took everything down (全部收起 in linxiq): the board is kept; drawing on it again or { id, show: true } brings it back',
  window: 'the window it lay on was closed: the board is kept; { id, near, show: true } puts it over another window',
  lost: 'linxiq started again and its window was not found: { id, near, show: true } puts it over that window again',
  screen: 'its display is not there now: { id, screen, show: true } puts it on another one',
  refused: 'the person does not want you to draw on this screen any more; the board is kept for 30 days',
  stuck: 'the window it was drawn in did not answer and was taken down; drawing on it again brings it back',
  more: 'you had four boards up: the one used least went off the screen; it is kept',
  agent: 'you took it off the screen (close: true); it is kept',
}

/**
 * @param {{ pages: object, boards: ReturnType<typeof import('./inkboards.js').createInkBoards>, find: Function, color: (about: object) => string[],
 *   nearOf: (near: unknown) => object | undefined, shot?: (op: object, window: { pid: number, window_id: number }) => { bounds: object, scale: number } | undefined,
 *   picture?: (file: string) => object | undefined, compose?: (png: Buffer, under?: object) => object | undefined, under?: (on: object) => Promise<object | undefined>, went?: (one: { owner: string, id: string, from?: string, why: string }) => void, back?: (owner: string, id: string) => void,
 *   log?: (line: string) => void, clock?: () => number, platform?: string }} options
 *   find: canvas.js's, a place in a window → its rectangle on the screen; shot: how the Agent last saw that window (pointer.js);
 *   compose: a PNG of a board as an Agent's picture, over `under`, what is beneath it ({ width, height, data, box? }), which under
 *   gives for { window: { pid, window_id } } | { screen }; went: a board went off the screen (the tray lists it, and the Agent's next call); back: it is on the screen again
 */
export function createInking({ pages, boards, find, color, nearOf, shot = () => undefined, picture = () => undefined, compose = () => undefined, under = async () => undefined, went = () => {}, back = () => {}, log = () => {}, clock = Date.now, platform = process.platform }) {
  /** page id → { owner, id, at } of the boards on the screen. */
  const up = new Map()
  const pageOf = (owner, id) => `ink:${owner}:${id}`
  const onName = board => board.on?.window ? board.on.app || 'a window' : `屏幕 ${board.on?.screen ?? 1}`
  const shown = (owner, id) => up.has(pageOf(owner, id))
  /** What a board's page was asked, waiting for its answer. */
  const asks = new Map()
  let readied = false, asked = 0
  function ask(page, message, ms = 5_000) {
    const n = ++asked
    return new Promise(resolve => {
      const timer = setTimeout(() => { asks.delete(n); resolve(undefined) }, ms)
      timer.unref?.()
      asks.set(n, answer => { clearTimeout(timer); asks.delete(n); resolve(answer) })
      pages.send(page, { ...message, picture: n })
    })
  }

  /** Where a board lies: on, and its pixels (size), its pixels a point (scale) and a unit of the system's (unit). */
  async function where(args, op) {
    const displays = await pages.displays().catch(() => [])
    const inside = ([x, y, w, h]) => displays.find(d => x + w / 2 >= d.rect[0] && x + w / 2 < d.rect[0] + d.rect[2] && y + h / 2 >= d.rect[1] && y + h / 2 < d.rect[1] + d.rect[3]) ?? displays[0]
    if (args.near !== undefined) {
      const near = nearOf(args.near)
      const window = near && await pages.find(near).catch(() => undefined)
      if (!window) throw new Error('near: that window is not on the screen')
      const [, , w, h] = window.rect, seen = shot(op, { pid: window.pid, window_id: window.window }), display = inside(window.rect)
      const on = { window: window.window, pid: window.pid, app: window.app, ...(window.title ? { title: window.title } : {}) }
      // A point is a unit of the system's on a Mac; on Windows the system counts pixels, and a point is the display's scale of them.
      const points = platform === 'win32' ? display?.scale ?? 1 : 1
      if (seen?.scale > 0 && seen.bounds?.width > 0) return { on, size: [Math.round(seen.bounds.width * seen.scale), Math.round(seen.bounds.height * seen.scale)], scale: seen.scale * points, unit: seen.scale, counted: 'your latest screenshot of that window' }
      const unit = platform === 'win32' ? 1 : display?.scale ?? 1
      return { on, size: [Math.round(w * unit), Math.round(h * unit)], scale: unit * points, unit, counted: 'the display\'s scale: no screenshot of that window through this connection yet' }
    }
    const n = args.screen ?? 1
    if (!Number.isInteger(n) || n < 1) throw new Error('screen: 1 for the primary display, 2 for the next')
    const display = displays[n - 1]
    if (!display) throw new Error(`screen: there ${displays.length === 1 ? 'is one display' : `are ${displays.length} displays`}`)
    return { on: { screen: n }, size: display.pixels, scale: display.scale, unit: display.pixels[0] / display.rect[2] }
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
      const k = board.unit ?? board.size[0] / window.rect[2]
      return [(found.at[0] - window.rect[0]) * k, (found.at[1] - window.rect[1]) * k, found.at[2] * k, found.at[3] * k]
    }
    const at = await rect(mark.target), to = mark.to ? await rect(mark.to) : undefined
    return markItems(mark, at, { scale: board.scale, size: board.size, to, pen })
  }
  /** Off the screen, and why; all on it is kept. */
  function collapse(owner, id, why) {
    const page = pageOf(owner, id), board = boards.get(owner, id)
    const was = up.delete(page)
    if (was) pages.close(page)
    if (!board || board.shown === false && !was) return false
    boards.place(owner, id, { shown: false, why, gone: clock() })
    went({ owner, id, from: board.who, why: WHY[why] ?? why })
    return was
  }
  /** On the screen with what it has now; `fresh` grows in turn. An Agent has four up at most. → whether it is there */
  async function show(owner, about, board, fresh = [], speed = 1) {
    const page = pageOf(owner, board.id)
    if (!up.has(page)) {
      const mine = [...up].filter(([, one]) => one.owner === owner).sort((a, b) => a[1].at - b[1].at)
      for (const [, other] of mine.slice(0, Math.max(0, mine.length + 1 - ON_SCREEN))) collapse(owner, other.id, 'more')
    }
    up.set(page, { owner, id: board.id, at: clock() })
    const look = about ? color(about) : board.look
    if (board.shown !== true || JSON.stringify(look) !== JSON.stringify(board.look)) { boards.place(owner, board.id, { shown: true, why: undefined, gone: undefined, look }); back(owner, board.id) }
    const opened = await pages.open({ id: page, kind: 'ink', color: look, size: board.size, scale: board.scale, ...(board.unit ? { unit: board.unit } : {}), items: boards.items(owner, board.id), fresh, speed,
      ...(board.on.window ? { window: board.on.window } : { screen: board.on.screen }),
      heard: message => { if (Number.isInteger(message?.picture)) asks.get(message.picture)?.(message) },
      closed: by => {
        if (up.get(page)?.id !== board.id || by === 'host') return
        up.delete(page)
        collapse(owner, board.id, by === 'gone' ? 'window' : 'stuck')
      } })
    if (opened?.closed) { up.delete(page); return false }
    return { boxes: opened?.boxes }
  }
  function summary(owner, board) {
    const items = boards.items(owner, board.id)
    return { id: board.id, kind: 'ink', shown: shown(owner, board.id), on: onName(board), size: board.size, count: items.length, by: boards.counts(owner, board.id, owner),
      ...(!shown(owner, board.id) && board.why ? { why: WHY[board.why] ?? board.why, gone: new Date(board.gone).toISOString() } : {}),
      items: items.slice(-SUMMARY).map(item => ({ n: item.n, by: item.by === 'agent' ? item.owner === owner ? 'you' : 'agent' : item.by, ...(item.write !== undefined ? { write: item.write } : { pen: item.pen, points: item.points.length }), color: item.color, box: boxOf(item), ...(item.hidden ? { hidden: true } : {}) })) }
  }
  /**
   * A picture of the board as it is when all on it has landed, over what is beneath it (the window, or the display): so the
   * Agent sees its strokes where they are. Without the page's own picture, what the window shows now.
   */
  async function look(owner, board, images) {
    const page = pageOf(owner, board.id)
    const [drawn, beneath] = await Promise.all([ask(page, { most: 1600 }), beneathOf(board)])
    const png = typeof drawn?.png === 'string' && drawn.png.startsWith('data:image/png;base64,') ? Buffer.from(drawn.png.slice(22), 'base64') : undefined
    if (png) {
      try { const image = compose(png, beneath); if (image) return void images.push(image) } catch (error) { log(`ink: ${error.message}`) }
    }
    const path = await pages.picture(page).catch(() => undefined)
    if (!path) return
    try { const image = picture(path); if (image) images.push(image) } catch (error) { log(`ink: ${error.message}`) } finally { rmSync(path, { force: true }) }
  }
  /** What a board lies on, as a picture, and the part of it the board covers. */
  async function beneathOf(board) {
    try {
      if (!board.on.window) return await under({ screen: board.on.screen })
      const [image, window] = await Promise.all([under({ window: { pid: board.on.pid, window_id: board.on.window } }), pages.find({ window: board.on.window }).catch(() => undefined)])
      if (!image || !window || !board.unit) return image
      return { ...image, box: [0, 0, board.size[0] / board.unit / window.rect[2], board.size[1] / board.unit / window.rect[3]] }
    } catch (error) { log(`ink: ${error.message}`); return undefined }
  }
  /** The window a board lay on, after linxiq or the computer started again: the same, or one of its app with its title. */
  async function refind(on) {
    const same = await pages.find({ window: on.window }).catch(() => undefined)
    if (same && same.app === on.app) return same
    for (const name of [on.title, on.app].filter(Boolean)) {
      const found = await pages.find({ name }).catch(() => undefined)
      if (found && found.app === on.app) return found
    }
    return undefined
  }
  /** Put over another window or display: its size stays, its pixels a unit of the new place's. */
  async function moved(owner, board, args, op) {
    const place = await where(args, op)
    boards.place(owner, board.id, { on: place.on, unit: place.unit })
    if (shown(owner, board.id)) { up.delete(pageOf(owner, board.id)); pages.close(pageOf(owner, board.id)) }
    return { board: boards.get(owner, board.id), counted: place.counted }
  }

  return {
    /** Whether this is a board of the Agent's; whether it is on the screen. */
    has: (owner, id) => Boolean(boards.get(owner, id)),
    shown,
    list: owner => boards.list(owner).map(board => ({ id: board.id, shown: shown(owner, board.id), on: onName(board), used: new Date(board.used).toISOString(), ...(!shown(owner, board.id) && board.why ? { why: WHY[board.why] ?? board.why } : {}) })),
    /** How many boards are on the screen (what Esc takes down). */
    onScreen: () => up.size,
    /** Esc, the tray's 全部收起, an Agent the person does not want any more: its boards (or all) off the screen, kept. → how many */
    collapse(why, owner) {
      let count = 0
      for (const one of [...up.values()]) if (owner === undefined || one.owner === owner) count += collapse(one.owner, one.id, why) ? 1 : 0
      if (owner !== undefined) for (const board of boards.list(owner)) if (board.shown) collapse(owner, board.id, why)
      return count
    },
    /** The person brings it back from 最近 (or linxiq after it started again). */
    async restore(owner, id) {
      let board = boards.get(owner, id)
      if (!board) return false
      if (board.on.window) {
        const found = await refind(board.on)
        if (!found) { collapse(owner, id, 'lost'); return false }
        if (found.window !== board.on.window) { boards.place(owner, id, { on: { ...board.on, window: found.window, pid: found.pid, ...(found.title ? { title: found.title } : {}) } }); board = boards.get(owner, id) }
      }
      try { return Boolean(await show(owner, undefined, board, [], 0)) } catch (error) { log(`ink: ${error.message}`); collapse(owner, id, board.on.window ? 'lost' : 'screen'); return false }
    },
    /** The person's desktop is there: what was on the screen when linxiq went comes back, if what it lay on is there. */
    async ready() {
      if (readied) return
      readied = true
      for (const board of boards.all().filter(one => one.shown === true).sort((a, b) => a.used - b.used)) await this.restore(board.owner, board.id)
    },
    /** link_canvas with ink, or the id of a board. → its reply. */
    async call(args, { owner, about, op, images, reply }) {
      const beyond = ['text', 'card', 'free', 'steps', 'live', 'gadget', 'draw', 'buttons', 'ask', 'data', 'say'].filter(name => args[name] !== undefined)
      if (beyond.length) throw new Error(`ink goes alone: ${beyond.join(', ')} in a call of its own`)
      const id = args.id ?? `board-${Math.random().toString(36).slice(2, 8)}`
      let board = boards.get(owner, id), counted
      const command = args.ink
      // Over another window or display, before what is drawn now.
      if (board && (args.near !== undefined || args.screen !== undefined)) ({ board, counted } = await moved(owner, board, args, op))
      if (command === undefined) {
        if (!board) return reply({ id, unknown: true })
        if (args.close === true) { collapse(owner, id, 'agent'); return reply({ id, closed: true, kept: true }) }
        const result = {}
        if (args.show === true && !shown(owner, id)) try { result.shown = Boolean(await show(owner, about, board, [], 0)) } catch (error) { result.shown = false; result.why = error.message }
        if (args.look && shown(owner, id)) await look(owner, board, images)
        return reply({ ...summary(owner, board), ...result, ...(counted ? { counted } : {}) })
      }
      const speed = args.speed === undefined ? 1 : args.speed
      if (!Number.isFinite(speed) || speed < 0 || speed > 20) throw new Error('speed: 0 (at once) to 20 times as fast')
      if (typeof command === 'string' || Array.isArray(command)) {
        const list = typeof command === 'string' ? command.split('\n').filter(line => line.trim()) : command
        const made = !board, place = made ? await where(args, op) : undefined
        board ??= boards.open(owner, id, { who: about.from, on: place.on, size: place.size, scale: place.scale, unit: place.unit })
        counted ??= place?.counted
        const items = [], missed = []
        for (const one of itemsOf(list, { scale: board.scale })) {
          if (!one.mark) { items.push(one); continue }
          try { items.push(...await marked(one, board, op)) } catch (error) { missed.push(`${one.mark}: ${error.message.replace(/^draw: /, '')}`) }
        }
        if (!items.length && missed.length) throw new Error(`nothing is drawn: ${missed.join('; ')}`)
        const added = boards.add(owner, id, 'agent', items, { from: owner })
        const result = { id, kind: 'ink', on: onName(board), size: board.size, drawn: added.drawn, ...(added.same.length ? { same: added.same } : {}), ...(added.outside.length ? { outside: added.outside } : {}), ...(missed.length ? { missed } : {}), ...(counted ? { counted } : {}) }
        try {
          const there = await show(owner, about, board, added.drawn, speed)
          result.shown = Boolean(there)
          if (there?.boxes) result.boxes = there.boxes
        } catch (error) { result.shown = false; result.why = error.message }
        result.drawing = round(added.items.reduce((sum, item) => sum + seconds(item, speed), 0))
        Object.assign(result, { count: boards.items(owner, id).length, by: boards.counts(owner, id, owner) })
        // The first picture always comes: an Agent that has seen what it drew draws the next better. It does not wait for the strokes.
        if (result.shown && (made || args.look)) await look(owner, board, images)
        return reply(result)
      }
      if (!command || typeof command !== 'object') throw new Error('ink: a list of strokes, or one of undo, redo, erase, hide, show, clear, read, forget')
      if (!board) return reply({ id, unknown: true, hint: 'No board of yours has this id: begin with { "id": "…", "ink": [ … ] }.' })
      if (command.forget === true) { const forgotten = boards.forget(owner, id); up.delete(pageOf(owner, id)); pages.close(pageOf(owner, id)); back(owner, id); return reply({ id, ...forgotten }) }
      if (command.read !== undefined) {
        if (!Array.isArray(command.read) || !command.read.every(Number.isInteger)) throw new Error('read: [n, ..]')
        const found = boards.items(owner, id).filter(item => command.read.includes(item.n))
        const text = JSON.stringify(found)
        if (text.length > READ_MAX) throw new Error(`read: more than ${READ_MAX / 1024} KB; ask for fewer`)
        return reply({ id, items: found })
      }
      const done = boards.act(owner, id, 'agent', command, { from: owner })
      const result = { id, ...done }
      try { result.shown = Boolean(await show(owner, about, board)) } catch (error) { result.shown = false; result.why = error.message }
      if (args.look) await look(owner, board, images)
      return reply({ ...result, count: boards.items(owner, id).length })
    },
  }
}
