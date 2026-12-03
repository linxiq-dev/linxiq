import assert from 'node:assert/strict'
import test from 'node:test'
import { createCards } from '../products/linxiq-computer/cards.js'
import { validateJarvisComponent } from '../products/linxiq-computer/jarvis-cards.js'

const progress = value => ({ type: 'jarvis.progress', version: 1, props: { title: '正在整理素材', progress: value } })
const confirm = { type: 'jarvis.confirm', version: 1, props: { title: '继续整理素材' } }
const caller = { deviceId: 'codex', name: 'Codex', connectionId: 'link', operator: 'codex:one' }

function fixture() {
  let session = 'watch-1'
  const cards = createCards({ hudSession: () => session })
  const call = async (args, options) => JSON.parse((await cards.call({ id: 'assets', ...args }, { caller, ...options })).text)
  const ack = action => cards.hudEvent({ token: cards.hudState()?.token, action, renderer: 'jarvis-ui' })
  return { cards, call, ack, switchSession: next => { session = next; return cards.hudState() } }
}

test('component v1 accepts bounded literal fields and the full progress range', () => {
  for (const n of [0, 20, 60, 100]) assert.equal(validateJarvisComponent(progress(n)).progress, n)
  assert.deepEqual(validateJarvisComponent(confirm), { type: 'jarvis.confirm', title: '继续整理素材', detail: '', progress: null })
  for (const n of [-1, 101, 1.5]) assert.throws(() => validateJarvisComponent(progress(n)), /0 到 100/)
  assert.throws(() => validateJarvisComponent({ ...confirm, version: 2 }), /版本 1/)
  assert.throws(() => validateJarvisComponent({ ...confirm, props: { title: '@{1 + 2}' } }), /title/)
  assert.throws(() => validateJarvisComponent({ ...confirm, props: { title: '标题', progress: 50 } }), /属性/)
})

test('each update waits for its own native frame, even if another revision was already drawn', async () => {
  const { cards, call, ack } = fixture()
  const first = call({ component: progress(20), from: '素材整理' })
  const initial = cards.hudState()
  assert.equal(initial.origin, '素材整理 · Codex')
  assert.equal(initial.progress, 20)
  const second = call({ component: progress(60) })
  const superseded = assert.rejects(first, /已被更新/)
  assert.equal(cards.hudState().progress, 60)
  assert.notEqual(cards.hudState().token, initial.token)
  assert.deepEqual(cards.hudEvent({ token: initial.token, action: 'shown' }), { accepted: false })
  assert.deepEqual(ack('continue'), { accepted: false })
  assert.deepEqual(ack('shown'), { accepted: true })
  assert.deepEqual(await second, { id: 'assets', shown: true, surface: 'hud', renderer: 'jarvis-ui' })
  await superseded
  assert.deepEqual(await call({ close: true }), { id: 'assets', closed: true })
  assert.equal(cards.hudState(), undefined)
})

test('a native confirmation can be consumed once per cursor by its sending session', async () => {
  const { cards, call, ack } = fixture()
  const first = call({ component: confirm })
  ack('shown')
  await first
  const other = { caller: { ...caller, operator: 'codex:two' } }
  for (const args of [{ wait: 1 }, { close: true }, { component: progress(60) }, { id: 'other', component: confirm }]) {
    await assert.rejects(call(args, other), /其他会话/)
  }
  const waiting = call({ wait: 2 })
  assert.deepEqual(ack('continue'), { accepted: true })
  const event = await waiting
  assert.deepEqual(event, { id: 'assets', seq: 1, action: { name: 'continue', params: {} } })
  assert.equal(cards.hudState().answered, true)
  assert.deepEqual(ack('continue'), { accepted: false })
  assert.deepEqual(await call({ wait: 2, after: 0 }), event)
  const next = call({ wait: 2, after: 1 })
  ack('dismiss')
  assert.equal((await next).closedBy, 'person')
})

test('Jarvis notices can be updated or dismissed and only confirmations accept continue', async () => {
  const { cards, call, ack } = fixture()
  const notice = { type: 'jarvis.notice', version: 1, props: { title: '已归档', state: 'success' } }
  const shown = call({ component: notice })
  assert.equal(cards.hudState().state, 'success')
  assert.equal(cards.hudEvent({ token: cards.hudState().token, action: 'shown' }).accepted, false)
  ack('shown')
  assert.equal((await shown).renderer, 'jarvis-ui')
  assert.equal(ack('continue').accepted, false)
  assert.throws(() => validateJarvisComponent({ ...notice, props: { title: '提示', state: 'other' } }), /提示状态/)
  const waiting = call({ wait: 1 })
  ack('dismiss')
  assert.equal((await waiting).closedBy, 'person')
})

test('viewer change, sender disconnect and operator end settle outstanding waits', async () => {
  for (const reason of ['session-ended', 'sender-disconnected', 'operator-ended']) {
    const { cards, call, ack, switchSession } = fixture()
    const shown = call({ component: confirm })
    ack('shown')
    await shown
    const waiting = call({ wait: 3 })
    cards.peerClosed('another-link')
    cards.operatorClosed('another-session')
    assert.ok(cards.hudState())
    if (reason === 'session-ended') switchSession('watch-2')
    else if (reason === 'operator-ended') cards.operatorClosed(caller.operator)
    else cards.peerClosed(caller.connectionId)
    assert.equal((await waiting).closedBy, reason === 'operator-ended' ? 'sender-disconnected' : reason)
    assert.equal(cards.hudState(), undefined)
  }
})

test('HUD components require an active viewer, and cancel or dismissal clears the correct revision', async () => {
  const { cards, call, ack, switchSession } = fixture()
  switchSession(null)
  await assert.rejects(call({ component: confirm }), /观看模式/)
  switchSession('watch-3')
  await assert.rejects(call({ component: confirm, card: {} }), /同时使用/)
  const controller = new AbortController()
  const pending = call({ component: confirm }, { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /HUD 未显示/)
  assert.equal(cards.hudState(), undefined)
  const shown = call({ component: progress(0), dismissAfter: 0.03, wait: 3 })
  ack('shown')
  assert.equal((await shown).closedBy, 'timeout')
  assert.equal(cards.hudState(), undefined)
})
