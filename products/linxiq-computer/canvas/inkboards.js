/**
 * The boards of link_canvas `ink`: what each one has on it and every change to it, kept on this computer.
 *
 *   <folder>/<sha256 of owner and id>/board.json   what it is: { id, owner, who, on, size, scale, created, used }
 *                                     log.jsonl    one line a change (canvas/ink.js replays it): the board is what it says
 *
 * both readable by the person alone; a board nobody used for 30 days goes, and an Agent keeps at most 50 (the least used
 * go first). Who drew is written by what got it (by: agent with its device, person, other), never taken from what it says.
 * An Agent changes only its own: it cannot erase, hide or take the place of what the person drew, nor forget a board
 * they drew on.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { authorOf, boxOf, history, LIMITS, replay, sameKey } from './ink.js'

export const KEEP_MS = 30 * 24 * 60 * 60_000
export const BOARDS = 50
const ID = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u

const dirOf = (folder, owner, id) => join(folder, createHash('sha256').update(JSON.stringify([owner, id])).digest('hex').slice(0, 32))
const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) : []

/** @param {{ folder?: string, clock?: () => number, log?: (text: string) => void }} options; without a folder nothing is kept. */
export function createInkBoards({ folder, clock = Date.now, log = () => {} } = {}) {
  /** key → { board, log } of the boards read so far. */
  const known = new Map()
  const keyOf = (owner, id) => JSON.stringify([owner, id])

  function stored() {
    if (!folder || !existsSync(folder)) return []
    return readdirSync(folder).flatMap(name => {
      try { return [{ dir: join(folder, name), ...JSON.parse(readFileSync(join(folder, name, 'board.json'), 'utf8')) }] } catch { return [] }
    })
  }
  function write(board) {
    if (!folder) return
    const { dir, ...rest } = board
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileAtomic(join(dir, 'board.json'), JSON.stringify(rest), 0o600) } catch (error) { log(`ink: not saved (${error.message})`) }
  }
  function append(entry, line) {
    entry.log.push(line)
    entry.state = undefined
    if (!folder) return
    try { mkdirSync(entry.board.dir, { recursive: true, mode: 0o700 }); appendFileSync(join(entry.board.dir, 'log.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 }) } catch (error) { log(`ink: a change not saved (${error.message})`) }
  }
  function entryOf(owner, id) {
    const key = keyOf(owner, id)
    if (known.has(key)) return known.get(key)
    if (!folder) return undefined
    const dir = dirOf(folder, owner, id)
    let board
    try { board = JSON.parse(readFileSync(join(dir, 'board.json'), 'utf8')) } catch { return undefined }
    if (board.owner !== owner || board.id !== id) return undefined
    const entry = { board: { ...board, dir }, log: lines(join(dir, 'log.jsonl')) }
    known.set(key, entry)
    return entry
  }
  const stateOf = entry => (entry.state ??= replay(entry.log))
  const drewOn = entry => entry.log.some(line => line.by !== 'agent' && line.op === 'add')

  /** Boards past their time, and an Agent's beyond the most it keeps. */
  function sweep(owner) {
    const now = clock(), all = stored()
    const gone = all.filter(board => now - (board.used ?? 0) > KEEP_MS)
    const theirs = all.filter(board => board.owner === owner && !gone.includes(board)).sort((a, b) => b.used - a.used)
    for (const board of [...gone, ...theirs.slice(BOARDS)]) { rmSync(board.dir, { recursive: true, force: true }); known.delete(keyOf(board.owner, board.id)) }
  }

  const boards = {
    /**
     * The board, made now if there is none: on is where it lies ({ window, pid, app, title } | { screen }), size its pixels,
     * scale its pixels a point (how wide a pen is), unit its pixels a unit of the system's (how large it is on the screen).
     */
    open(owner, id, { who, on, size, scale = 1, unit } = {}) {
      if (typeof id !== 'string' || !ID.test(id)) throw new Error('id: letters, digits, spaces, . _ -, up to 64')
      const had = entryOf(owner, id)
      if (had) return had.board
      if (!Array.isArray(size) || size.length !== 2 || !size.every(n => Number.isFinite(n) && n > 0 && n < 100_000)) throw new Error('ink: the board needs its size')
      sweep(owner)
      const now = clock(), board = { id, owner, who, on, size: size.map(Math.round), scale, ...(unit ? { unit } : {}), created: now, used: now, ...(folder ? { dir: dirOf(folder, owner, id) } : {}) }
      known.set(keyOf(owner, id), { board, log: [] })
      write(board)
      return board
    },
    get(owner, id) { return entryOf(owner, id)?.board },
    /** Where it lies and how large: changes when it is put elsewhere. */
    place(owner, id, change) { const entry = entryOf(owner, id); if (!entry) return; Object.assign(entry.board, change, { used: clock() }); write(entry.board) },
    /** What is on it now, in the order drawn. */
    items(owner, id) { const entry = entryOf(owner, id); return entry ? stateOf(entry).items : [] },
    log(owner, id) { return entryOf(owner, id)?.log ?? [] },
    list(owner) { return stored().filter(board => board.owner === owner).map(({ dir, ...board }) => board).sort((a, b) => b.used - a.used) },
    /** Every Agent's boards, as they were left. */
    all() { return stored().map(({ dir, ...board }) => board) },
    /**
     * Strokes and words by someone: their numbers, and those that were there already (the same look among the last 500 of
     * theirs) or lie outside the board. With n an item takes the place of one of theirs.
     */
    add(owner, id, by, items, { from } = {}) {
      const entry = entryOf(owner, id)
      if (!entry) throw new Error('ink: no such board')
      const author = authorOf({ by, owner: from }), state = stateOf(entry)
      const mine = state.items.filter(item => authorOf(item) === author)
      const seen = new Map(mine.slice(-LIMITS.same).map(item => [sameKey(item), item.n]))
      const [w, h] = entry.board.size, outside = []
      const adds = [], replaces = [], same = []
      let next = state.next
      for (const item of items) {
        const key = sameKey(item)
        if (item.n === undefined && seen.has(key)) { same.push(seen.get(key)); continue }
        if (item.n !== undefined) {
          const old = state.items.find(one => one.n === item.n)
          if (!old) throw new Error(`n: there is no ${item.n} on this board`)
          if (authorOf(old) !== author) throw new Error(`n: ${item.n} is not yours to change`)
        }
        const stamped = { ...item, n: item.n ?? next++, by, ...(by === 'agent' ? { owner: from } : {}) }
        ;(item.n === undefined ? adds : replaces).push(stamped)
        seen.set(key, stamped.n)
        const [x, y, bw, bh] = boxOf(stamped)
        if (x > w || y > h || x + bw < 0 || y + bh < 0) outside.push(stamped.n)
      }
      if (state.items.length + adds.length > LIMITS.board) throw new Error(`ink: a board holds at most ${LIMITS.board} things; it has ${state.items.length}`)
      const t = clock(), base = { by, ...(by === 'agent' ? { owner: from } : {}) }
      if (adds.length) append(entry, { t, ...base, op: 'add', items: adds })
      if (replaces.length) append(entry, { t, ...base, op: 'replace', items: replaces })
      if (adds.length || replaces.length) { entry.board.used = t; write(entry.board) }
      return { drawn: [...adds, ...replaces].map(item => item.n), same, outside, items: [...adds, ...replaces] }
    },
    /** undo / redo (how many), erase / hide / show (numbers of one's own), clear (all of one's own). */
    act(owner, id, by, command, { from } = {}) {
      const entry = entryOf(owner, id)
      if (!entry) throw new Error('ink: no such board')
      const author = authorOf({ by, owner: from }), base = { by, ...(by === 'agent' ? { owner: from } : {}) }, t = clock()
      const [name] = ['undo', 'redo', 'erase', 'hide', 'show', 'clear'].filter(key => command[key] !== undefined)
      if (!name) throw new Error('ink: points to draw, or one of undo, redo, erase, hide, show, clear, read, export, replay, forget')
      if (name === 'undo' || name === 'redo') {
        const times = command[name] === true ? 1 : command[name]
        if (!Number.isInteger(times) || times < 1 || times > 100) throw new Error(`${name}: how many, 1 to 100`)
        // Counted in changes, not strokes: undo 1 takes back the whole of one's last call, however many strokes it drew.
        const done = [], seen = () => new Set(stateOf(entry).items.filter(item => !item.hidden).map(item => item.n)), before = seen()
        for (let i = 0; i < times; i++) {
          const [line] = history(entry.log, author)[name]
          if (line === undefined) break
          append(entry, { t, ...base, op: name, of: line }); done.push(line)
        }
        const after = seen(), went = [...before].filter(n => !after.has(n)), came = [...after].filter(n => !before.has(n))
        return { [name === 'undo' ? 'undone' : 'redone']: done.length, ...(went.length ? { went } : {}), ...(came.length ? { came } : {}) }
      }
      if (name === 'clear') {
        if (command.clear !== true) throw new Error('clear: true')
        const theirs = stateOf(entry).items.filter(item => authorOf(item) === author).map(item => item.n)
        if (theirs.length) append(entry, { t, ...base, op: 'clear' })
        return { cleared: theirs }
      }
      const list = command[name]
      if (!Array.isArray(list) || !list.length || !list.every(Number.isInteger)) throw new Error(`${name}: [n, ..], numbers of strokes`)
      const items = stateOf(entry).items, mine = [], not = []
      for (const n of list) {
        const item = items.find(one => one.n === n)
        // The person may take away anybody's; an Agent only its own.
        if (item && (by !== 'agent' || authorOf(item) === author)) mine.push(n); else not.push(n)
      }
      if (mine.length) append(entry, { t, ...base, op: name, n: mine })
      return { [name === 'erase' ? 'erased' : name === 'hide' ? 'hidden' : 'shown']: mine, ...(not.length ? { not_yours: not } : {}) }
    },
    /** A stroke that faded is not on the board any more; replaying shows it again and lets it fade. */
    faded(owner, id, list) { const entry = entryOf(owner, id); if (entry && list.length) append(entry, { t: clock(), op: 'faded', n: list }) },
    /** Gone, with its log; not a board the person drew on (unless the person says so: by person). */
    forget(owner, id, by = 'agent') {
      const entry = entryOf(owner, id)
      if (!entry) return { forgotten: false }
      if (by === 'agent' && drewOn(entry)) throw new Error('forget: the person drew on this board; it stays (clear takes yours away)')
      known.delete(keyOf(owner, id))
      if (entry.board.dir) rmSync(entry.board.dir, { recursive: true, force: true })
      return { forgotten: true }
    },
    /** Who drew how much: { you, person, other, agents }. */
    counts(owner, id, from) {
      const out = {}
      for (const item of boards.items(owner, id)) { const who = item.by === 'agent' ? item.owner === from ? 'you' : 'agents' : item.by; out[who] = (out[who] ?? 0) + 1 }
      return out
    },
    sweep,
  }
  return boards
}
