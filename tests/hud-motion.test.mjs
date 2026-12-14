import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { validateTree } from '../products/linxiq-computer/task-tree.js'
import { buildHudPage } from '../products/linxiq-computer/hud/build.mjs'

const samples = JSON.parse(readFileSync(new URL('../products/linxiq-computer/hud/samples/cards.json', import.meta.url), 'utf8'))

test('the sample cards stay valid task cards', () => {
  assert.ok(samples.cards.length >= 4)
  for (const card of samples.cards) validateTree(card.tree)
  const spinners = JSON.stringify(samples.cards).match(/"JSpinner"/g).length
  assert.ok(spinners > 3, 'more spinners than may turn at once')
})

test('the HUD and the task panel both keep the library still and plain unless 提示动效 is on', async () => {
  for (const board of [false, true]) {
    const page = await buildHudPage(board)
    assert.match(page, /#hud:not\(\.motion\) \*,#hud:not\(\.motion\) \*:before,#hud:not\(\.motion\) \*:after\{animation:none!important\}/, board ? 'task panel' : 'HUD')
    assert.match(page, /backdrop-filter:none!important/)
    assert.match(page, /#hud \.tree-spinner\.live>div>div>div:first-child\{animation:j-spin/)
    assert.match(page, /@keyframes j-glow-pulse\{0%,to\{opacity:\.82\}/, 'the glow breathes by opacity')
    assert.match(page, /#hud\.paused \*/)
  }
})

test('spinners turn only on cards in progress, three at most', async () => {
  const { liveCards, takeSpinner } = await import('../products/linxiq-computer/hud/live-cards.js')
  const changes = new Map()
  let cards = liveCards(samples.cards, changes, 1_000_000)
  assert.deepEqual(cards.map(card => card.live), [true, true, true, false], 'the disconnected card stands still')
  const turning = cards.flatMap(card => JSON.stringify(card.tree).match(/"JSpinner"/g).map(() => takeSpinner(card)))
  assert.deepEqual(turning, [true, true, true, false, false, false], 'three at most')
  // Two minutes without a change: in progress no more.
  cards = liveCards(samples.cards, changes, 1_000_000 + 121_000)
  assert.deepEqual(cards.map(card => card.live), [false, false, false, false])
  cards = liveCards(samples.cards.map((card, i) => i === 1 ? { ...card, token: 'b2' } : card), changes, 1_000_000 + 122_000)
  assert.deepEqual(cards.map(card => card.live), [false, true, false, false], 'a card that changed turns again')
})

test('the page knows when the first card in progress stands still, so its spinners stop then without a change', async () => {
  const { liveCards, stillAt, STILL_AFTER_MS } = await import('../products/linxiq-computer/hud/live-cards.js')
  const changes = new Map()
  let cards = liveCards(samples.cards.slice(0, 2), changes, 1_000_000)
  cards = liveCards([cards[0], { ...samples.cards[1], token: 'b2' }], changes, 1_030_000)
  assert.equal(stillAt(cards, changes), 1_000_000 + STILL_AFTER_MS, 'the one unchanged longest')
  // The render at that moment (useStillCards' timer): the first stands still, the other turns until its own.
  cards = liveCards(cards, changes, 1_000_000 + STILL_AFTER_MS)
  assert.deepEqual(cards.map(card => card.live), [false, true])
  assert.equal(stillAt(cards, changes), 1_030_000 + STILL_AFTER_MS)
  assert.equal(stillAt(liveCards(cards, changes, 1_030_000 + STILL_AFTER_MS), changes), undefined, 'none left turning: no timer')
})
