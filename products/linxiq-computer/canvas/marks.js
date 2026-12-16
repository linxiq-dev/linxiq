/**
 * The short way to say what to draw: “动词 “目标” 说的话”, one stroke a line.
 *
 *   圈 “标题” 标题再大一号          circle "Title" One size larger
 *   指 “导出” 改完从这里导出          point @120,40 Click here
 *   连 “甲” 到 “乙” 换到这边          link "A" to "B" Move it here
 *
 * The place is a control's name as it reads there, or @x,y or @x,y,width,height in pixels of the window's latest screenshot.
 */
export const VERBS = {
  circle: ['圈', 'circle'], point: ['指', 'point', 'arrow'], underline: ['划', 'underline'], box: ['框', 'box'], step: ['号', 'step'], text: ['写', 'text', 'write'],
  replace: ['换', 'replace'], spotlight: ['亮', 'spotlight'], cover: ['遮', 'cover', 'hide'], link: ['连', 'link', 'connect'],
}
export const MOST = 12
const LABEL = 120
const SHAPE = new Map(Object.entries(VERBS).flatMap(([shape, names]) => names.map(name => [name, shape])))
const WORDS = [...SHAPE.keys()].sort((a, b) => b.length - a.length)
const QUOTED = /^(?:“([^”]{1,200})”|"([^"]{1,200})"|「([^」]{1,200})」|'([^']{1,200})')/
const AT = /^@\s*(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)(?:\s*[,，]\s*(\d+(?:\.\d+)?)\s*[,，]\s*(\d+(?:\.\d+)?))?/
const HOW = 'write it as: 圈 “标题” 标题再大一号 — a verb (圈 circle, 指 point, 划 underline, 框 box, 号 step, 写 text, 换 replace, 亮 spotlight, 遮 cover, 连 link), the place (“a control\'s name” or @x,y or @x,y,width,height), then your words'

/** On one line, without what nobody sees; the joiner inside an emoji stays. */
const JOINER = String.fromCodePoint(0x200d)
const clean = (text, most = LABEL) => [...String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, found => found === JOINER ? found : ' ').trim()].slice(0, most).join('')

/** A place at the start of `rest` → [place, what follows], or undefined. */
function place(rest) {
  const named = QUOTED.exec(rest)
  if (named) return [{ name: clean(named[1] ?? named[2] ?? named[3] ?? named[4], 200) }, rest.slice(named[0].length)]
  const at = AT.exec(rest)
  if (at) return [{ x: Number(at[1]), y: Number(at[2]), ...(at[3] ? { w: Number(at[3]), h: Number(at[4]) } : {}) }, rest.slice(at[0].length)]
  return undefined
}
/** One line → { shape, target, to?, label }. */
export function strokeOf(line) {
  const text = String(line ?? '').trim(), verb = WORDS.find(word => text.toLowerCase().startsWith(word) && (/[^a-z]/.test(word) || !/^[a-z]/i.test(text.slice(word.length))))
  if (!verb) throw new Error(`draw: “${clean(text, 40)}” — ${HOW}`)
  const shape = SHAPE.get(verb), found = place(text.slice(verb.length).trimStart())
  if (!found) throw new Error(`draw: “${clean(text, 40)}” names no place — ${HOW}`)
  let [target, rest] = found, to
  if (shape === 'link') {
    const second = place(rest.trimStart().replace(/^(?:到|→|->|to\b)\s*/i, ''))
    if (!second) throw new Error('draw: a link goes from one place to another: 连 “甲” 到 “乙”')
    ;[to, rest] = second
  }
  const label = clean(rest.replace(/^[\s:：，,]+/, ''))
  if ((shape === 'text' || shape === 'replace') && !label) throw new Error(`draw: ${verb} needs the words to write`)
  return { shape, target, ...(to ? { to } : {}), ...(label ? { label } : {}) }
}
/** What `draw` says, as strokes: lines, or the same spelled out { shape, on | x, y, w, h, role?, element_token?, label?, to? }. */
export function strokesOf(draw) {
  const list = typeof draw === 'string' ? draw.split('\n').filter(line => line.trim()) : Array.isArray(draw) ? draw : [draw]
  if (!list.length || list.length > MOST) throw new Error(`draw: one to ${MOST} strokes`)
  let steps = 0
  return list.map(one => {
    if (typeof one === 'string') one = strokeOf(one)
    else if (one && typeof one === 'object') {
      const shape = SHAPE.get(one.shape) ?? (VERBS[one.shape] && one.shape)
      if (!shape) throw new Error(`draw: shape is one of ${Object.keys(VERBS).join(', ')}`)
      const spelled = given => typeof given === 'string' ? { name: clean(given, 200) } : Object.fromEntries(['name', 'role', 'element_token', 'x', 'y', 'w', 'h', 'pid', 'window_id'].filter(key => given?.[key] !== undefined).map(key => [key, given[key]]))
      const target = spelled(one.on ?? one)
      if (!Object.keys(target).some(key => ['name', 'element_token', 'x'].includes(key))) throw new Error('draw: where? on: "a control\'s name", or x and y')
      if (shape === 'link' && !one.to) throw new Error('draw: a link needs `to`')
      one = { shape, target, ...(one.to ? { to: spelled(one.to) } : {}), ...(one.label ?? one.text ? { label: clean(one.label ?? one.text) } : {}) }
    } else throw new Error(`draw: ${HOW}`)
    return one.shape === 'step' ? { ...one, n: ++steps } : one
  })
}
