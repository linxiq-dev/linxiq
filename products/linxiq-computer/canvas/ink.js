/**
 * Ink: strokes that stay on the screen until they are taken away — the boards of link_canvas `ink` (canvas/inkboards.js)
 * and what the person draws on them. Plain functions without the system: the same file runs in linxiq and, bundled with
 * perfect-freehand, in the page that shows them (pages/src/ink.js, made by canvas/ink-page.mjs), so both draw a stroke alike.
 *
 *   A stroke   { n, by, owner?, who?, pen, color, width, opacity, rim, fade, points: [[x, y, pressure?, ms?], ..] }
 *   Words      { n, by, owner?, who?, write, at: [x, y], size, color, opacity }
 *
 * in the board's own pixels (those of the screenshot of what it lies on). Three pens: pen (an outline that is thicker
 * where the hand is slow, perfect-freehand with Excalidraw's settings), marker (one width, round ends) and highlighter
 * (one width, under everything, its whole group at .35 so that crossings do not darken).
 *
 * A board is what its log (one line a change) says, played from the start: add, replace, erase, hide, show, undo, redo,
 * faded. Whoever undoes, undoes only their own last change.
 */
import { getStroke, getStrokePoints } from 'perfect-freehand'
import { pointsOnPath } from 'points-on-path'

export const PENS = {
  pen: { width: 4, rim: true },
  marker: { width: 6, rim: true },
  highlighter: { width: 18, rim: false, color: '#FDE047' },
}
export const COLOR = '#1F2937'
/** Of one call, a stroke, a board. */
/** What is done to a board, not drawn on it: "ink": { one of these }, alone. */
export const OPS = ['undo', 'redo', 'erase', 'hide', 'show', 'clear', 'read', 'export', 'replay', 'forget']
export const LIMITS = { items: 200, bytes: 1024 * 1024, points: 5_000, board: 5_000, write: 400, same: 500 }
/** Excalidraw's pen (excalidraw/packages/element/src/shape.ts, MIT): size is the width given, the rest as there. */
const FREEHAND = { thinning: 0.6, smoothing: 0.5, streamline: 0.5, easing: t => Math.sin((t * Math.PI) / 2) }
/** One width: the hand's points smoothed as perfect-freehand does, then drawn as a line. */
const SMOOTH = { streamline: 0.5 }
/** Around the pens a white rim, seen on any colour: as wide as the marks' (pages/src/marks.html), in points. */
const RIM = 2.5
/** How close the points of a path or a shape are made, in pixels. */
const STEP = 2
export const FONT = "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Segoe UI', sans-serif"
const HIGHLIGHT = 0.35

const COLORS = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const round = (n, by = 10) => Math.round(n * by) / by
const number = n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e6
const JOINER = String.fromCodePoint(0x200d)
/** Words as they can be drawn: lines kept, what nobody sees taken out. */
const words = text => [...String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, found => found === '\n' ? '\n' : found === JOINER ? found : ' ')].slice(0, LIMITS.write).join('').trim()

/** The points of a polyline, STEP apart (its corners kept). */
export function along(line, step = STEP) {
  const out = []
  for (let i = 0; i < line.length; i++) {
    const [x, y] = line[i]
    if (!i) { out.push([x, y]); continue }
    const [px, py] = line[i - 1], length = Math.hypot(x - px, y - py), parts = Math.max(1, Math.ceil(length / step))
    for (let k = 1; k <= parts; k++) out.push([px + (x - px) * k / parts, py + (y - py) * k / parts])
  }
  return out
}
const closed = line => [...line, line[0]]

/** The hand-drawn shapes as the points of one stroke each. */
export const SHAPES = {
  line: ([x1, y1, x2, y2]) => [along([[x1, y1], [x2, y2]])],
  /** The shaft, and the head as a stroke of its own. */
  arrow: ([x1, y1, x2, y2], width) => {
    const a = Math.atan2(y2 - y1, x2 - x1), head = Math.max(14, width * 3.5)
    return [along([[x1, y1], [x2, y2]]), along([[x2 - head * Math.cos(a - 0.5), y2 - head * Math.sin(a - 0.5)], [x2, y2], [x2 - head * Math.cos(a + 0.5), y2 - head * Math.sin(a + 0.5)]])]
  },
  /** Once around, from the top left, and a little past the start. */
  rect: ([x, y, w, h]) => [along([[x + Math.min(6, w / 4), y], [x + w, y], [x + w, y + h], [x, y + h], [x, y], [x + Math.min(14, w / 2), y]])],
  ellipse: ([cx, cy, rx, ry]) => {
    const from = -2.2, to = from + Math.PI * 2 + 0.35, parts = Math.max(24, Math.ceil(Math.PI * (rx + ry) / STEP))
    return [Array.from({ length: parts + 1 }, (_, i) => { const a = from + (to - from) * i / parts; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)] })]
  },
}

/** An SVG path's subpaths as points, each its own stroke. */
export function pathPoints(d) {
  if (typeof d !== 'string' || !d.trim() || d.length > 64 * 1024) throw new Error('path: an SVG path (d), up to 64 KB')
  let sets
  try { sets = pointsOnPath(d, 0.25) } catch { throw new Error('path: not an SVG path') }
  const out = sets.map(set => along(set.filter(([x, y]) => number(x) && number(y)))).filter(set => set.length)
  if (!out.length) throw new Error('path: draws nothing')
  return out
}

const range = (value, [low, high], name, fallback) => {
  if (value === undefined) return fallback
  if (!number(value) || value < low || value > high) throw new Error(`${name}: from ${low} to ${high}`)
  return value
}
/** The pen of one item, its defaults scaled to the board (scale: its pixels a point). */
function penOf(item, scale) {
  const pen = item.pen ?? 'pen'
  if (!PENS[pen]) throw new Error(`pen: ${Object.keys(PENS).join(', ')}`)
  if (item.color !== undefined && (typeof item.color !== 'string' || !COLORS.test(item.color))) throw new Error('color: #rgb, #rrggbb or #rrggbbaa')
  return {
    pen, color: item.color ?? PENS[pen].color ?? COLOR,
    width: round(range(item.width, [0.5, 200], 'width', PENS[pen].width * scale)),
    opacity: round(range(item.opacity, [0.05, 1], 'opacity', 1), 100),
    rim: item.rim === undefined ? PENS[pen].rim : item.rim === true,
    fade: round(range(item.fade, [0, 600], 'fade', 0)),
  }
}
function pointsOf(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('points: [[x, y], ..], at least one')
  if (list.length > LIMITS.points) throw new Error(`points: at most ${LIMITS.points} in a stroke`)
  return list.map(point => {
    if (!Array.isArray(point) || point.length < 2 || point.length > 4 || !point.every(number)) throw new Error('points: each [x, y] or [x, y, pressure] or [x, y, pressure, ms]')
    const [x, y, pressure, ms] = point, out = [round(x), round(y)]
    if (pressure !== undefined) {
      if (pressure < 0 || pressure > 1) throw new Error('points: pressure from 0 to 1')
      out.push(round(pressure, 100))
    }
    if (ms !== undefined) out.push(Math.max(0, Math.round(ms)))
    return out
  })
}
const four = (value, name) => {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(number)) throw new Error(`${name}: four numbers`)
  return value
}

/**
 * What an Agent gave as the items of one call → strokes and words without number or author, or an Error naming the
 * item. Strings (the marks' way: 圈 “导出” 这里) come back as { mark, ...pen } for the caller, who knows where things are.
 */
export function itemsOf(list, { scale = 1 } = {}) {
  if (!Array.isArray(list) || !list.length) throw new Error('ink: a list of strokes, at least one')
  if (list.length > LIMITS.items) throw new Error(`ink: at most ${LIMITS.items} items in one call`)
  if (JSON.stringify(list).length > LIMITS.bytes) throw new Error('ink: at most 1 MB in one call')
  const out = []
  list.forEach((item, i) => {
    try {
      if (typeof item === 'string') { out.push({ mark: item, ...penOf({ pen: 'marker' }, scale) }); return }
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('each item is an object or a mark like 圈 “导出” 这里')
      const op = OPS.find(name => item[name] !== undefined)
      if (op && !['write', 'points', 'path', ...Object.keys(SHAPES)].some(name => item[name] !== undefined)) throw new Error(`${op} is no stroke: it goes alone, as "ink": { "${op}": … }, not in the list of strokes`)
      const n = item.n === undefined ? {} : Number.isInteger(item.n) && item.n > 0 ? { n: item.n } : (() => { throw new Error('n: the number of a stroke of yours') })()
      if (item.write !== undefined) {
        const text = words(item.write)
        if (!text) throw new Error('write: the words')
        if (!Array.isArray(item.at) || item.at.length !== 2 || !item.at.every(number)) throw new Error('at: [x, y], where the words start')
        const { color, opacity } = penOf({ color: item.color, opacity: item.opacity }, scale)
        out.push({ ...n, write: text, at: item.at.map(v => round(v)), size: round(range(item.size, [6, 400], 'size', 18 * scale)), color, opacity })
        return
      }
      const pen = penOf(item, scale), kinds = ['points', 'path', ...Object.keys(SHAPES)].filter(name => item[name] !== undefined)
      if (kinds.length !== 1) throw new Error('each stroke has one of points, path, line, arrow, rect, ellipse, write')
      const [kind] = kinds
      const sets = kind === 'points' ? [pointsOf(item.points)] : kind === 'path' ? pathPoints(item.path) : SHAPES[kind](four(item[kind], kind), pen.width)
      if (n.n && sets.length > 1) throw new Error('n: one stroke takes the place of one')
      for (const set of sets) {
        if (set.length > LIMITS.points) throw new Error(`${kind}: more than ${LIMITS.points} points; draw it in parts`)
        out.push({ ...n, ...pen, points: kind === 'points' ? set : set.map(([x, y]) => [round(x), round(y)]) })
      }
    } catch (error) { throw new Error(`ink[${i}]: ${error.message}`) }
  })
  return out
}

/**
 * A mark (canvas/marks.js strokeOf: { shape, label?, n? }) at `at` ([x, y, w, h] in the board's pixels; `to` for a link)
 * as strokes and words that stay on the board, drawn with `pen`. Its words go to the right of it, or above where there is
 * no room; 指 is a stroke from the place out to the upper right.
 */
export function markItems({ shape, label, n }, at, { scale = 1, size = [Infinity, Infinity], to, pen = { ...penOf({ pen: 'marker' }, scale) } } = {}) {
  const [x, y, w, h] = at, cx = x + w / 2, cy = y + h / 2, s = scale, out = []
  const stroke = sets => { for (const set of sets) out.push({ ...pen, points: set.map(([px, py]) => [round(px), round(py)]) }) }
  const size16 = round(16 * s), say = (text, place) => { if (text) out.push({ write: words(text), at: place.map(v => round(v)), size: size16, color: pen.color, opacity: 1 }) }
  const beside = (right, top, bottom) => right + 12 * s + wordsBox({ write: label ?? '', at: [0, 0], size: size16 })[2] <= size[0] ? [right + 12 * s, (top + bottom) / 2 - size16 * 0.6] : [x, Math.max(0, top - size16 * 1.6)]
  if (shape === 'circle') { stroke(SHAPES.ellipse([cx, cy, w / 2 + 13 * s, h / 2 + 10 * s])); say(label, beside(x + w + 13 * s, y, y + h)) }
  else if (shape === 'box') { stroke(SHAPES.rect([x - 7 * s, y - 7 * s, w + 14 * s, h + 14 * s])); say(label, beside(x + w + 7 * s, y, y + h)) }
  else if (shape === 'underline') { stroke(SHAPES.line([x, y + h + 5 * s, x + w, y + h + 5 * s])); say(label, beside(x + w, y + h - 10 * s, y + h + 10 * s)) }
  else if (shape === 'point') { const ex = cx + 42 * s, ey = cy - 42 * s; stroke(SHAPES.arrow([ex, ey, cx + 4 * s, cy - 4 * s], pen.width)); say(label, beside(ex, ey - 10 * s, ey + 10 * s)) }
  else if (shape === 'link') {
    if (!to) throw new Error('连: where to')
    const [tx, ty, tw, th] = to, a = [cx, cy], b = [tx + tw / 2, ty + th / 2]
    stroke(SHAPES.arrow([...a, ...b], pen.width)); say(label, [(a[0] + b[0]) / 2 + 10 * s, (a[1] + b[1]) / 2 - size16 * 1.4])
  } else if (shape === 'step') { stroke(SHAPES.ellipse([cx, cy, 17 * s, 17 * s])); say(String(n ?? ''), [cx - 5 * s, cy - size16 * 0.6]); say(label, beside(cx + 17 * s, cy - 10 * s, cy + 10 * s)) }
  else if (shape === 'text') say(label, [x, y])
  else if (shape === 'replace') { out.push({ ...pen, pen: 'highlighter', color: PENS.highlighter.color, rim: false, width: round(Math.max(8, h)), points: along([[x, cy], [x + w, cy]]).map(([px, py]) => [round(px), round(py)]) }); say(label, [x, y]) }
  else throw new Error(`${shape}: a mark of draw that does not stay on a board (亮 and 遮 are for draw)`)
  return out
}

/** One look of an item: the same stroke twice is drawn once. */
export const sameKey = item => JSON.stringify(item.write !== undefined ? [item.write, item.at, item.size, item.color] : [item.pen, item.color, item.width, item.opacity, item.points])

/** perfect-freehand's outline as a path: through the middles of its points (Excalidraw's getSvgPathFromStroke, MIT). */
export function outlinePath(outline) {
  if (!outline.length) return ''
  const f = n => round(n).toString()
  let d = `M${f(outline[0][0])} ${f(outline[0][1])}Q`
  for (let i = 0; i < outline.length; i++) {
    const [x, y] = outline[i], [nx, ny] = outline[(i + 1) % outline.length]
    d += `${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)} `
  }
  return d.trimEnd() + 'Z'
}
const linePath = points => {
  const f = n => round(n).toString()
  if (points.length === 1) return `M${f(points[0][0])} ${f(points[0][1])}h0.1`
  return points.map(([x, y], i) => `${i ? 'L' : 'M'}${f(x)} ${f(y)}`).join('')
}
/** The path of a stroke, or of its first `upTo` points while it is being drawn. */
export function strokePath(stroke, upTo = stroke.points.length) {
  const points = stroke.points.slice(0, Math.max(1, upTo)), last = upTo >= stroke.points.length
  if (stroke.pen === 'pen') {
    const pressed = points.every(p => p.length >= 3)
    return outlinePath(getStroke(points.map(p => pressed ? [p[0], p[1], p[2]] : [p[0], p[1]]), { size: stroke.width, ...FREEHAND, simulatePressure: !pressed, last }))
  }
  return linePath(getStrokePoints(points.map(p => [p[0], p[1]]), { size: stroke.width, ...SMOOTH, last }).map(p => p.point))
}

const attr = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const linesOf = text => text.split('\n')
/** Where words go: the box they take, about, before the page has measured them. */
export function wordsBox({ write, at, size }) {
  const lines = linesOf(write), wide = line => [...line].reduce((sum, c) => sum + (/[⺀-￿]/.test(c) ? 1 : /[A-Z0-9mw]/.test(c) ? 0.64 : 0.52), 0)
  return [at[0], at[1], round(Math.max(...lines.map(wide)) * size), round(lines.length * size * 1.25)]
}
/** One item as SVG, in the board's pixels; `scale` is the board's pixels a point (for the rim). */
export function itemSvg(item, { scale = 1, upTo } = {}) {
  const rim = round(RIM * 2 * scale), opacity = item.opacity < 1 ? ` opacity="${item.opacity}"` : ''
  if (item.write !== undefined) {
    const [x, y] = item.at, lines = linesOf(item.write)
    const spans = lines.map((line, i) => `<tspan x="${x}" dy="${i ? round(item.size * 1.25) : round(item.size * 0.95)}">${attr(line) || ' '}</tspan>`).join('')
    return `<text data-n="${item.n ?? ''}" x="${x}" y="${y}" font-size="${item.size}" font-family="${attr(FONT)}" fill="${item.color}" stroke="#fff" stroke-width="${round(rim * 1.2)}" stroke-linejoin="round" paint-order="stroke"${opacity}>${spans}</text>`
  }
  const d = strokePath(item, upTo)
  if (item.pen === 'pen') return `<path data-n="${item.n ?? ''}" d="${d}" fill="${item.color}"${item.rim ? ` stroke="#fff" stroke-width="${rim}" stroke-linejoin="round" paint-order="stroke"` : ''}${opacity}/>`
  const line = (color, width) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
  return `<g data-n="${item.n ?? ''}"${opacity}>${item.rim ? line('#fff', round(item.width + rim)) : ''}${line(item.color, item.width)}</g>`
}
/** A whole board as one SVG: highlighters at the bottom, then strokes, words on top. */
export function boardSvg({ size: [w, h], scale = 1 }, items) {
  const shown = items.filter(item => !item.hidden)
  const of = list => list.map(item => itemSvg(item, { scale })).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`
    + `<g opacity="${HIGHLIGHT}">${of(shown.filter(item => item.pen === 'highlighter'))}</g>`
    + `<g>${of(shown.filter(item => item.points && item.pen !== 'highlighter'))}</g>`
    + `<g>${of(shown.filter(item => item.write !== undefined))}</g></svg>`
}

/** Who a log line is of, for undoing: each Agent by its device, the person here, the person at the other end. */
export const authorOf = line => line.by === 'agent' ? `agent:${line.owner}` : line.by
const EDITS = new Set(['add', 'replace', 'erase', 'hide', 'show', 'clear'])
/**
 * A board's log played from the start → { items: [..] in the order they are drawn, next: the next number, undone:
 * Set of the lines taken back }. `clear` is erase of all of one author's.
 */
export function replay(log) {
  const undone = new Set()
  // Only one's own change is taken back or brought back.
  const own = (line, i) => Number.isInteger(line.of) && line.of < i && EDITS.has(log[line.of]?.op) && authorOf(log[line.of]) === authorOf(line)
  log.forEach((line, i) => {
    if (line.op === 'undo' && own(line, i)) undone.add(line.of)
    if (line.op === 'redo' && own(line, i)) undone.delete(line.of)
  })
  const items = new Map(), faded = new Set()
  let next = 1
  log.forEach((line, i) => {
    for (const item of line.items ?? []) if (Number.isInteger(item.n)) next = Math.max(next, item.n + 1)
    if (line.op === 'faded') for (const n of line.n ?? []) faded.add(n)
    if (!EDITS.has(line.op) || undone.has(i)) return
    if (line.op === 'add') for (const item of line.items) if (!items.has(item.n)) items.set(item.n, { ...item })
    if (line.op === 'replace') for (const item of line.items) if (items.has(item.n)) items.set(item.n, { ...item })
    if (line.op === 'erase') for (const n of line.n) items.delete(n)
    if (line.op === 'clear') for (const [n, item] of [...items]) if (authorOf(item) === authorOf(line)) items.delete(n)
    if (line.op === 'hide' || line.op === 'show') for (const n of line.n) { const item = items.get(n); if (item) item.hidden = line.op === 'hide' }
  })
  for (const n of faded) items.delete(n)
  return { items: [...items.values()], next, undone }
}
/**
 * The log as it happened, for a replay: each change that showed, with what came on the board and what went from it, and
 * the milliseconds since the change before. Undoing takes back what the change did then; redoing does it again.
 */
export function chronicle(log) {
  const items = new Map(), steps = [], kept = new Map()
  const own = (line, i) => Number.isInteger(line.of) && line.of < i && EDITS.has(log[line.of]?.op) && authorOf(log[line.of]) === authorOf(line)
  let last
  /** A change, or its undoing: → [what came, what went (numbers)]. */
  function apply(line, i, back) {
    const came = [], went = []
    const put = item => { items.set(item.n, { ...item }); if (!item.hidden) came.push({ ...item }) }
    const take = n => { const had = items.get(n); if (!had) return; items.delete(n); went.push(n); return had }
    if (line.op === 'add') for (const item of line.items) back ? take(item.n) : !items.has(item.n) && put(item)
    if (line.op === 'replace') {
      if (!back) kept.set(i, line.items.map(item => items.get(item.n)).filter(Boolean))
      for (const item of back ? kept.get(i) ?? [] : line.items) if (items.has(item.n)) { take(item.n); put(item) }
    }
    if (line.op === 'erase' || line.op === 'clear') {
      if (back) for (const item of kept.get(i) ?? []) put(item)
      else kept.set(i, (line.op === 'erase' ? line.n.map(n => items.get(n)) : [...items.values()].filter(item => authorOf(item) === authorOf(line))).filter(Boolean).map(item => take(item.n)))
    }
    if (line.op === 'hide' || line.op === 'show') for (const n of line.n) {
      const item = items.get(n), hidden = (line.op === 'hide') !== back
      if (!item || Boolean(item.hidden) === hidden) continue
      item.hidden = hidden
      if (hidden) went.push(n); else came.push({ ...item })
    }
    return [came, went]
  }
  log.forEach((line, i) => {
    let change
    if (EDITS.has(line.op)) change = apply(line, i, false)
    else if ((line.op === 'undo' || line.op === 'redo') && own(line, i)) change = apply(log[line.of], line.of, line.op === 'undo')
    else if (line.op === 'faded') change = [[], (line.n ?? []).filter(n => items.delete(n))]
    if (!change || !change[0].length && !change[1].length) return
    steps.push({ after: last === undefined || !Number.isFinite(line.t) ? 0 : Math.max(0, line.t - last), came: change[0], went: change[1] })
    if (Number.isFinite(line.t)) last = line.t
  })
  return steps
}
/** The lines `author` can still undo (last first), and those they can bring back. */
export function history(log, author) {
  const undo = [], redo = []
  log.forEach((line, i) => {
    if (authorOf(line) !== author) return
    // A change of one's own: what was taken back before it cannot be brought back any more.
    if (EDITS.has(line.op)) { undo.push(i); redo.length = 0 }
    else if (line.op === 'undo' && undo.includes(line.of)) { undo.splice(undo.lastIndexOf(line.of), 1); redo.push(line.of) }
    else if (line.op === 'redo' && redo.includes(line.of)) { redo.splice(redo.lastIndexOf(line.of), 1); undo.push(line.of) }
  })
  return { undo: undo.reverse(), redo: redo.reverse() }
}

/** The outer box of an item, with its width: [x, y, w, h]. */
export function boxOf(item) {
  if (item.write !== undefined) return wordsBox(item)
  const xs = item.points.map(p => p[0]), ys = item.points.map(p => p[1]), r = item.width / 2
  const x = Math.min(...xs) - r, y = Math.min(...ys) - r
  return [round(x), round(y), round(Math.max(...xs) + r - x), round(Math.max(...ys) + r - y)]
}

/** A board for Excalidraw (excalidraw.com and the app open it, and it goes on being edited there). */
export function excalidrawOf(board, items) {
  const elements = items.filter(item => !item.hidden).map((item, i) => {
    const base = { id: `linxiq-${item.n ?? i + 1}`, strokeColor: item.color.slice(0, 7), backgroundColor: 'transparent', fillStyle: 'solid', strokeStyle: 'solid', roughness: 0, angle: 0, groupIds: [], frameId: null, roundness: null, boundElements: [], locked: false, link: null, seed: (item.n ?? i + 1) * 7919, version: 1, versionNonce: 0, isDeleted: false }
    if (item.write !== undefined) {
      // Excalidraw keeps the width and height it is given: words without them are not drawn (checked 12-19).
      const [x, y, w, h] = wordsBox(item)
      return { ...base, type: 'text', x, y, width: w, height: h, opacity: Math.round(item.opacity * 100), text: item.write, originalText: item.write, fontSize: item.size, fontFamily: 6, textAlign: 'left', verticalAlign: 'top', containerId: null, autoResize: true, lineHeight: 1.25 }
    }
    const xs = item.points.map(p => p[0]), ys = item.points.map(p => p[1]), x = Math.min(...xs), y = Math.min(...ys)
    const pressed = item.pen === 'pen' && item.points.every(p => p.length >= 3)
    return {
      ...base, type: 'freedraw', x, y, width: round(Math.max(...xs) - x), height: round(Math.max(...ys) - y),
      opacity: Math.round(item.opacity * (item.pen === 'highlighter' ? HIGHLIGHT : 1) * 100),
      // Excalidraw's pen is 4.25 times its strokeWidth wide; its one-width line has 1.4 times it as half its width.
      strokeWidth: round(item.pen === 'pen' ? item.width / 4.25 : item.width / 2.8, 1000),
      points: item.points.map(p => [round(p[0] - x), round(p[1] - y)]), pressures: pressed ? item.points.map(p => p[2]) : [], simulatePressure: !pressed,
      strokeOptions: { variability: item.pen === 'pen' ? 'variable' : 'constant', streamline: 0.5 },
    }
  })
  return { type: 'excalidraw', version: 2, source: 'https://linxiq.com', elements, appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {} }
}
