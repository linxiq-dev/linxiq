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
