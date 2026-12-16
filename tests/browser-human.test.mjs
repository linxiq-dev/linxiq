import assert from 'node:assert/strict'
import test from 'node:test'
import * as human from '../products/linxiq-browser/src/human.js'

/** A fixed random sequence, so the plans are the same on every run. */
function seeded(seed = 7) {
  let state = seed
  return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 }
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

test('a pointer path: many small steps along a curve that ends exactly on the target, taking as long as pointing does', () => {
  const rng = seeded()
  for (const [from, to] of [[{ x: 100, y: 600 }, { x: 900, y: 140 }], [{ x: 500, y: 500 }, { x: 540, y: 520 }], [{ x: 10, y: 10 }, { x: 1700, y: 950 }]]) {
    const path = human.pointerPath(from, to, rng)
    const distance = Math.hypot(to.x - from.x, to.y - from.y)
    assert.deepEqual({ x: path.at(-1).x, y: path.at(-1).y }, to)
    assert.ok(path.length >= 5, `${path.length} points for ${distance} px`)
    const total = path.reduce((sum, p) => sum + p.wait, 0)
    assert.ok(total >= 80 && total <= 1500, `${total} ms for ${Math.round(distance)} px`)
    // A person's path bends: not every point on the straight line.
    const off = path.map(p => Math.abs((to.y - from.y) * p.x - (to.x - from.x) * p.y + to.x * from.y - to.y * from.x) / distance)
    assert.ok(Math.max(...off) > 1, 'the path bends')
    for (let i = 1; i < path.length; i++) assert.ok(path[i].x !== path[i - 1].x || path[i].y !== path[i - 1].y, 'no point repeats the one before')
  }
  // Farther takes longer (Fitts).
  const time = (d, r) => human.pointerPath({ x: 0, y: 0 }, { x: d, y: 0 }, r).reduce((sum, p) => sum + p.wait, 0)
  const rng2 = seeded(3)
  assert.ok(median(Array.from({ length: 30 }, () => time(1200, rng2))) > median(Array.from({ length: 30 }, () => time(60, rng2))))
  // Already there: one small step.
  assert.equal(human.pointerPath({ x: 5, y: 5 }, { x: 6, y: 5 }, seeded()).length, 1)
})

test('a click is held as a finger holds it; double-clicks and the pause before a press are a person\'s', () => {
  const rng = seeded(11)
  const holds = Array.from({ length: 200 }, () => human.holdMs(rng))
  assert.ok(Math.min(...holds) >= 45 && Math.max(...holds) <= 180)
  assert.ok(median(holds) > 60 && median(holds) < 110)
  assert.ok(new Set(holds).size > 30, 'not one fixed value')
  const settles = Array.from({ length: 200 }, () => human.settleMs(rng))
  assert.ok(Math.min(...settles) >= 25 && Math.max(...settles) <= 300)
  const between = Array.from({ length: 50 }, () => human.betweenClicksMs(rng))
  assert.ok(Math.max(...between) <= 220 && Math.min(...between) >= 70)
})

test('typing rhythm: keys held and spaced as a person types them, quicker for long texts, pauses after words', () => {
  const rng = seeded(5)
  const short = Array.from({ length: 300 }, (_, i) => human.keyRhythm('a', i ? 'b' : undefined, 20, rng))
  const gaps = short.slice(1).map(r => r.gap), dwells = short.map(r => r.dwell)
  assert.ok(median(gaps) > 80 && median(gaps) < 150, `median gap ${median(gaps)}`)
  assert.ok(median(dwells) > 60 && median(dwells) < 100, `median dwell ${median(dwells)}`)
  assert.ok(new Set(gaps).size > 50, 'gaps vary')
  const long = Array.from({ length: 300 }, () => human.keyRhythm('a', 'b', 500, rng).gap)
  assert.ok(median(long) < median(gaps), 'a long text is typed faster')
  const afterSpace = Array.from({ length: 300 }, () => human.keyRhythm('a', ' ', 20, rng).gap)
  assert.ok(median(afterSpace) > median(gaps), 'a pause after a word')
})

test('the key of each character on a US keyboard: Shift for capitals and shifted symbols, none for Chinese', () => {
  assert.deepEqual(human.keyOf('a'), { key: 'a', code: 'KeyA', keyCode: 65, shift: false })
  assert.deepEqual(human.keyOf('A'), { key: 'A', code: 'KeyA', keyCode: 65, shift: true })
  assert.deepEqual(human.keyOf('7'), { key: '7', code: 'Digit7', keyCode: 55, shift: false })
  assert.deepEqual(human.keyOf('!'), { key: '!', code: 'Digit1', keyCode: 49, shift: true })
  assert.deepEqual(human.keyOf('@'), { key: '@', code: 'Digit2', keyCode: 50, shift: true })
  assert.deepEqual(human.keyOf('.'), { key: '.', code: 'Period', keyCode: 190, shift: false })
  assert.deepEqual(human.keyOf('?'), { key: '?', code: 'Slash', keyCode: 191, shift: true })
  assert.deepEqual(human.keyOf(' '), { key: ' ', code: 'Space', keyCode: 32, shift: false })
  assert.equal(human.keyOf('中'), undefined)
  assert.equal(human.keyOf('😀'), undefined)
  assert.equal(human.unshifted('A'), 'a'); assert.equal(human.unshifted('!'), '1'); assert.equal(human.unshifted('b'), 'b')
  assert.ok(human.composed('中') && human.composed('の') && human.composed('한'))
  assert.ok(!human.composed('a') && !human.composed('，'))
  assert.ok(human.imePunctuation('，') && human.imePunctuation('。') && !human.imePunctuation(','))
})

test('Chinese goes through an input method word by word, each word with letters to compose', () => {
  const plan = human.compositionPlan('付款前先问我', seeded(2))
  assert.equal(plan.map(word => word.text).join(''), '付款前先问我')
  for (const word of plan) {
    assert.ok(word.text.length >= 1 && word.text.length <= 4)
    assert.match(word.letters, /^[a-z]{2,}$/)
  }
})

test('a wheel scroll: notches of 100 px that add up to the amount, in either direction, with a finger\'s rhythm', () => {
  const rng = seeded(9)
  const down = human.wheelSteps(650, rng)
  assert.equal(down.reduce((sum, step) => sum + step.delta, 0), 650)
  assert.ok(down.every(step => step.delta > 0 && step.delta <= 100))
  assert.equal(down.length, 7)
  const up = human.wheelSteps(-300, rng)
  assert.equal(up.reduce((sum, step) => sum + step.delta, 0), -300)
  assert.ok(down.slice(1).every(step => step.wait >= 25 && step.wait <= 160))
  const resting = human.restingPoint({ width: 1000, height: 800 }, rng)
  assert.ok(resting.x >= 350 && resting.x <= 650 && resting.y >= 440 && resting.y <= 680)
})

test('the pace when a call names none: fast on this computer and the local network, human on the internet', () => {
  for (const url of ['http://localhost:3000/', 'http://127.0.0.1:18431/x', 'http://192.168.1.2/', 'http://10.0.0.5:8080/', 'http://172.20.1.1/',
    'http://printer.local/', 'http://app.localhost/', 'http://[::1]:9000/', 'http://100.101.102.103/', 'http://169.254.1.1/',
    'https://notes-ab12cd-dev.linxiq.com/issues', 'https://linxiq.cn/'])
    assert.equal(human.paceFor(url), 'fast', url)
  for (const url of ['https://www.xiaohongshu.com/', 'https://x.com/home', 'https://203.0.113.29/', 'http://172.32.0.1/', 'https://example.com', 'https://linxiq.com.example.com/',
    'https://mylinxiq.com/', 'not a url'])
    assert.equal(human.paceFor(url), 'human', url)
})
