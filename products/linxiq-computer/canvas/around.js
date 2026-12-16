/** What the canvas asks about the screen around it: names like the one that was not found, the colours of a place, where its libraries are. */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import jpeg from 'jpeg-js'
import pngjs from 'pngjs'

/** Up to five of `labels` that read most like `name`. */
export function alike(name, labels, most = 5) {
  const want = [...String(name).toLowerCase()], pairs = new Set(want.slice(1).map((c, at) => want[at] + c))
  const score = label => {
    const has = String(label).toLowerCase()
    if (has.includes(want.join('')) || want.join('').includes(has) && has.length > 1) return 2
    const letters = [...has], shared = letters.slice(1).filter((c, at) => pairs.has(letters[at] + c)).length
    return shared / Math.max(1, pairs.size, letters.length - 1) + want.filter(c => has.includes(c)).length / want.length * .5
  }
  const seen = [...new Set(labels.map(label => String(label ?? '').trim()).filter(label => label && [...label].length <= 60))]
  const scored = seen.map(label => [score(label), label]).filter(([value]) => value >= .25).sort((a, b) => b[0] - a[0])
  return (scored.length ? scored.map(([, label]) => label) : seen).slice(0, most)
}

/** A picture { dataBase64, mimeType | mediaType } as pixels. */
export function pixels(image) {
  const bytes = Buffer.from(image.dataBase64, 'base64'), kind = image.mimeType ?? image.mediaType
  return kind === 'image/jpeg' ? jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256 }) : pngjs.PNG.sync.read(bytes)
}
const hex = ([r, g, b]) => `#${[r, g, b].map(part => part.toString(16).padStart(2, '0')).join('')}`
/**
 * The ground and the letters of a place [x, y, w, h] in a picture { width, height, data }: the colour most of its edge has, and
 * the one farthest from it that is not rare.
 */
export function colorsAt({ width, height, data }, [x, y, w, h]) {
  const left = Math.max(0, Math.floor(x)), top = Math.max(0, Math.floor(y)), right = Math.min(width, Math.ceil(x + w)), bottom = Math.min(height, Math.ceil(y + h))
  if (right - left < 2 || bottom - top < 2) return undefined
  const edge = new Map(), all = new Map(), step = Math.max(1, Math.floor(Math.sqrt((right - left) * (bottom - top) / 20_000)))
  for (let row = top; row < bottom; row += step) for (let column = left; column < right; column += step) {
    const at = (row * width + column) * 4, color = [data[at], data[at + 1], data[at + 2]], key = color.map(part => part >> 3).join()
    const count = map => { const had = map.get(key); if (had) had.n++; else map.set(key, { n: 1, color }) }
    count(all)
    if (row < top + 2 * step || row >= bottom - 2 * step || column < left + 2 * step || column >= right - 2 * step) count(edge)
  }
  const ground = [...edge.values()].sort((a, b) => b.n - a.n)[0].color, total = [...all.values()].reduce((sum, one) => sum + one.n, 0)
  const far = color => Math.hypot(...color.map((part, at) => part - ground[at]))
  const ink = [...all.values()].filter(one => one.n > total * .004).sort((a, b) => far(b.color) - far(a.color))[0]?.color
  return { ground: hex(ground), ...(ink && far(ink) > 60 ? { ink: hex(ink) } : { ink: ground[0] * .3 + ground[1] * .59 + ground[2] * .11 > 140 ? '#18181b' : '#ffffff' }) }
}

/** A drawing library (canvas/libs.mjs builds them) beside the program, or the repository's own. */
export function libraryFile(name, program = process.argv[1]) {
  const here = program ? dirname(program) : process.cwd()
  return [join(here, 'canvas', `${name}.js`), join(here, '..', 'Resources', 'canvas', `${name}.js`), join(here, '..', '..', '.artifacts', 'linxiq', 'canvas', `${name}.js`)].find(existsSync)
}

/**
 * What lies under a place [x, y, w, h] of the screen: the window in front there and the names in it that the place takes
 * in, the best fitting first. A window with nothing to name in all of it (the see-through one a remote control program
 * lays over the screen) is looked through, unless there is no other.
 * windows: as the desktop driver lists them, front first; rowsOf: the rows of one of them.
 */
export async function lyingUnder([x, y, w, h], windows, rowsOf) {
  const at = [x + w / 2, y + h / 2], side = (box, long, short) => box[long] ?? box[short]
  const there = windows.filter(({ bounds: b }) => at[0] >= b.x && at[1] >= b.y && at[0] < b.x + side(b, 'width', 'w') && at[1] < b.y + side(b, 'height', 'h')).slice(0, 4)
  const told = (window, elements = []) => ({ app: window.app_name, title: String(window.title ?? '').slice(0, 80), window: window.window_id, pid: window.pid, elements })
  for (const window of there) {
    const rows = (await rowsOf(window)).map(row => ({ name: String(row.label || row.value || '').trim().slice(0, 60), box: row.frame })).filter(({ name, box }) => name && box)
    if (!rows.length) continue
    const shared = box => { const bw = side(box, 'width', 'w'), bh = side(box, 'height', 'h'), iw = Math.min(x + w, box.x + bw) - Math.max(x, box.x), ih = Math.min(y + h, box.y + bh) - Math.max(y, box.y); return iw > 0 && ih > 0 ? iw * ih / Math.max(w * h, bw * bh) : 0 }
    return told(window, [...new Set(rows.map(({ name, box }) => [shared(box), name]).filter(([part]) => part > .02).sort((a, b) => b[0] - a[0]).map(([, name]) => name))].slice(0, 5))
  }
  return there.length ? told(there[0]) : undefined
}
