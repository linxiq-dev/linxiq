/**
 * How a person's hand moves, for input that sites watching for bots take as a person's (pace "human"; "fast" is
 * the old instant input). It only plans: page.js sends the events. What sites look at and why each number is what
 * it is: linxiq-remote docs/browser-bot-detection-2026-12-13.md (a click had one mousemove and a 2 ms press, typing
 * had no key events or a fixed 12 ms rhythm, scrolling had no wheel).
 *
 * Every planner takes `rng` (Math.random by default) so tests can fix it.
 */

/** A standard normal draw (Box–Muller). */
export function gauss(rng = Math.random) {
  let u = 0
  while (u === 0) u = rng()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng())
}
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
/** A positive duration around `median`, skewed long as people's are (log-normal), within [low, high]. */
export const duration = (rng, median, spread, low, high) => Math.round(clamp(median * Math.exp(spread * gauss(rng)), low, high))

/** Where a pointer rests before its first move in a tab: somewhere in the lower middle of the viewport. */
export function restingPoint({ width = 1200, height = 800 } = {}, rng = Math.random) {
  return { x: Math.round(width * (0.35 + 0.3 * rng())), y: Math.round(height * (0.55 + 0.3 * rng())) }
}

/**
 * The pointer's way from `from` to `to`: [{ x, y, wait }], `wait` ms before each point (a frame apart, about 16 ms).
 * A curve with a bend to one side, slow at both ends (minimum-jerk), a little tremor, and on long moves now and
 * then a small overshoot taken back. Its time grows with the distance as pointing does (Fitts), about 150–600 ms.
 */
export function pointerPath(from, to, rng = Math.random) {
  const dx = to.x - from.x, dy = to.y - from.y, distance = Math.hypot(dx, dy)
  if (distance < 3) return [{ x: to.x, y: to.y, wait: duration(rng, 16, 0.2, 8, 30) }]
  const total = duration(rng, 130 + 85 * Math.log2(1 + distance / 25), 0.2, 90, 1200)
  const frames = clamp(Math.round(total / 16), 5, 72)
  // A bend: control points off the straight line, to one side, by up to a fifth of the distance (less for long moves).
  const side = rng() < 0.5 ? -1 : 1, bend = side * distance * (0.05 + 0.12 * rng()) * (distance > 600 ? 0.6 : 1)
  const nx = -dy / distance, ny = dx / distance
  const c1 = { x: from.x + dx * 0.3 + nx * bend, y: from.y + dy * 0.3 + ny * bend }
  const c2 = { x: from.x + dx * 0.75 + nx * bend * 0.4, y: from.y + dy * 0.75 + ny * bend * 0.4 }
  const overshoot = distance > 250 && rng() < 0.3 ? 1 + 0.02 + 0.04 * rng() : 1
  const end = { x: from.x + dx * overshoot, y: from.y + dy * overshoot }
  const at = t => {
    const u = 1 - t
    return { x: u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x,
      y: u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y }
  }
  const points = []
  for (let frame = 1; frame <= frames; frame++) {
    const s = frame / frames, t = s * s * s * (10 - 15 * s + 6 * s * s) // minimum-jerk easing
    const p = at(t), shake = frame < frames ? 0.6 : 0
    points.push({ x: Math.round(p.x + shake * gauss(rng)), y: Math.round(p.y + shake * gauss(rng)), wait: duration(rng, total / frames, 0.15, 6, 40) })
  }
  if (overshoot !== 1) {
    // Back to the target in a few short frames, a little slower.
    const back = 3 + Math.floor(rng() * 3), last = points.at(-1)
    for (let step = 1; step <= back; step++) {
      const s = step / back
      points.push({ x: Math.round(last.x + (to.x - last.x) * s), y: Math.round(last.y + (to.y - last.y) * s), wait: duration(rng, 22, 0.2, 10, 45) })
    }
  }
  points.at(-1).x = Math.round(to.x); points.at(-1).y = Math.round(to.y)
  // No two points in a row at the same place: a pointer that did not move sends no move.
  return points.filter((p, index) => index === points.length - 1 || p.x !== points[index + 1]?.x || p.y !== points[index + 1]?.y)
}

/** After arriving, before pressing: the eye and hand settle (a person does not press the instant they arrive). */
export const settleMs = (rng = Math.random) => duration(rng, 75, 0.45, 25, 300)
/** How long a button stays down in a click. */
export const holdMs = (rng = Math.random) => duration(rng, 85, 0.25, 45, 180)
/** Between the clicks of a double- or triple-click. */
export const betweenClicksMs = (rng = Math.random) => duration(rng, 110, 0.25, 70, 220)

/**
 * A key's rhythm for `index` in a text of `length` characters: { dwell (ms down), gap (ms from the previous key's
 * release) }. A person types about 4–8 characters a second; for long texts the rhythm is that of a fast typist, so
 * a paragraph does not take minutes. A pause comes after spaces and punctuation, and now and then a longer one.
 */
export function keyRhythm(character, previous, length, rng = Math.random) {
  const fast = length > 80
  const dwell = duration(rng, fast ? 55 : 80, 0.25, 30, 160)
  let gap = duration(rng, fast ? 55 : 105, 0.4, fast ? 20 : 35, fast ? 300 : 600)
  if (previous === ' ' || /[,.;:!?，。；：！？、]/.test(previous ?? '')) gap += duration(rng, fast ? 40 : 90, 0.5, 10, 400)
  if (!fast && rng() < 0.03) gap += duration(rng, 450, 0.5, 200, 1500)
  if (previous === undefined) gap = duration(rng, 160, 0.4, 60, 500)
  return { dwell, gap }
}

/** A key that needs Shift on a US layout, and the key it is on. */
const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=',
  '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`' }
const OEM = { '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192] }

/**
 * The physical key of a character on a US keyboard: { key, code, keyCode, shift } — or undefined for one no key
 * types (Chinese and other scripts come through an input method, emoji from a picker).
 */
export function keyOf(character) {
  if (character === ' ') return { key: ' ', code: 'Space', keyCode: 32, shift: false }
  if (/^[a-z]$/.test(character)) return { key: character, code: `Key${character.toUpperCase()}`, keyCode: character.toUpperCase().charCodeAt(0), shift: false }
  if (/^[A-Z]$/.test(character)) return { key: character, code: `Key${character}`, keyCode: character.charCodeAt(0), shift: true }
  if (/^[0-9]$/.test(character)) return { key: character, code: `Digit${character}`, keyCode: character.charCodeAt(0), shift: false }
  const base = SHIFTED[character]
  if (base !== undefined) {
    const of = /^[0-9]$/.test(base) ? { code: `Digit${base}`, keyCode: base.charCodeAt(0) } : { code: OEM[base][0], keyCode: OEM[base][1] }
    return { key: character, ...of, shift: true }
  }
  if (OEM[character]) return { key: character, code: OEM[character][0], keyCode: OEM[character][1], shift: false }
  return undefined
}

/** The character a key gives without Shift (what `unmodifiedText` carries): a for A, 1 for !. */
export const unshifted = character => /^[A-Z]$/.test(character) ? character.toLowerCase() : SHIFTED[character] ?? character

/** Characters an input method composes (Chinese, Japanese, Korean): typed as a composition, not as keys. */
export const composed = character => /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/u.test(character)
/** Full-width punctuation an input method puts in directly. */
export const imePunctuation = character => /[，。；：！？、“”‘’（）《》【】…—]/u.test(character)

// Common syllables an input method's letters pass through on the way to a character: what the page sees composing.
const SYLLABLES = ['de', 'shi', 'yi', 'bu', 'le', 'zai', 'ren', 'you', 'wo', 'ta', 'zhe', 'ge', 'men', 'zhong', 'lai', 'shang', 'da', 'wei', 'he',
  'guo', 'di', 'dao', 'yao', 'jiu', 'chu', 'yu', 'ye', 'xia', 'sheng', 'hui', 'zi', 'nian', 'dui', 'xue', 'ke', 'hao', 'fa', 'qi', 'xin', 'mei']

/**
 * How a run of composed characters is typed: words of 1–4 characters, each with the letters of its syllables, or with
 * `initials` only the first letter of each (简拼, as a quick typist writes common words: a third of the keys).
 */
export function compositionPlan(run, rng = Math.random, { initials = false } = {}) {
  const words = []
  for (let at = 0; at < run.length;) {
    const size = Math.min(run.length - at, 1 + Math.floor(rng() * 4))
    const text = run.slice(at, at + size)
    words.push({ text, letters: [...text].map(() => SYLLABLES[Math.floor(rng() * SYLLABLES.length)]).map(syllable => initials ? syllable[0] : syllable).join('') })
    at += size
  }
  return words
}

/** A wheel scroll of `amount` CSS pixels: [{ delta, wait }], notches of a mouse wheel (100 px), a rhythm of a turning finger. */
export function wheelSteps(amount, rng = Math.random) {
  const steps = [], sign = Math.sign(amount)
  let left = Math.abs(amount)
  while (left > 0) {
    const delta = Math.min(100, left)
    steps.push({ delta: sign * delta, wait: steps.length ? duration(rng, 55, 0.35, 25, 160) : duration(rng, 90, 0.4, 30, 300) })
    left -= delta
  }
  return steps
}

/**
 * The pace for a page when the call names none: fast on this computer and the local network (a page you made, a
 * router, an internal tool: nothing there watches for bots) and on linxiq's own addresses (the account's services are
 * apps of its own computers), human anywhere else.
 */
export function paceFor(url) {
  let host
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch { return 'human' }
  if (!host) return 'fast'
  if (host === 'localhost' || /\.(localhost|local|test|internal|lan|home\.arpa)$/.test(host) || host === '::1' || host === '0.0.0.0') return 'fast'
  if (/(^|\.)linxiq\.(com|cn)$/.test(host)) return 'fast'
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])]
    if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return 'fast'
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return 'fast'
  return 'human'
}
