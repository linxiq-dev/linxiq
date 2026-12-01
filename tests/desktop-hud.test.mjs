import assert from 'node:assert/strict'
import test from 'node:test'
import { createPointers } from '../products/linxiq-computer/pointer.js'
import { Coordinator } from '../products/linxiq-computer/coordinator.js'

const reply = (text, data = {}) => ({ message: { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, text, data }) }] } } })
const win = { pid: 3, window_id: 9 }
const click = (args, where = 'at screen (42, 56)') => [{ action: 'click', args: { ...win, ...args } }, reply(where)]
function fixture(lookup) {
  const coordinator = new Coordinator()
  const op = coordinator.operator({ deviceId: 'host', connectionId: 'link' }, 'Codex', { session: 'native' })
  const tracker = createPointers({ lookup, point: (...args) => coordinator.point(...args), refine: (...args) => coordinator.pointerBounds(...args) })
  return { coordinator, op, seen: (...args) => tracker.seen(op, ...args) }
}

test('a known target frame and a coordinate-only click show the right HUD geometry', () => {
  const { op, seen } = fixture(() => assert.fail('unnecessary accessibility read'))
  const frame = { x: 12, y: 23, w: 60, h: 40 }
  seen({ action: 'get_window_state', args: win },
    reply('window_id=9 pid=3 snapshot_id=s1\n[2] Button "照片"', { elements: [{ element_index: 2, frame }] }))
  seen(...click({ element_token: 's1:2' }))
  assert.deepEqual(op.pointer.bounds, frame)
  assert.deepEqual([op.pointer.x, op.pointer.y, op.pointer.window], [42, 56, 9])
  seen(...click({ x: 48, y: 21 }, 'at (48, 21)'))
  assert.equal(op.pointer.bounds, undefined)
})

test('late bounds refine the same click once and cannot replace a newer or disconnected cursor', async () => {
  let done
  const { coordinator, op, seen } = fixture(() => new Promise(resolve => { done = resolve }))
  seen(...click({ name: '照片' }))
  const initial = op.pointer
  assert.equal(initial.seq, 1)
  done({ x: 30, y: 40, w: 60, h: 50 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(initial, op.pointer)
  assert.ok(initial.bounds)
  seen(...click({ name: '下一张' }))
  seen(...click({ x: 43, y: 22 }, 'at (43, 22)'))
  done({ x: 30, y: 0, w: 60, h: 80 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(op.pointer.bounds, undefined)
  seen(...click({ name: '关闭' }))
  coordinator.connectionClosed('link')
  done({ x: 30, y: 40, w: 60, h: 50 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(coordinator.snapshot().length, 0)
  assert.equal(op.pointer, undefined)
})

test('ending desktop control removes the old HUD even if its last step finishes later', () => {
  const { coordinator, op } = fixture()
  coordinator.begin(op, { target: { kind: 'window', window_id: 9 } })
  coordinator.point(op, { x: 20, y: 30, kind: 'click', window: 9 })
  coordinator.endDesktopIndicators()
  coordinator.end(op, true)
  assert.deepEqual(coordinator.snapshot(), [])
  coordinator.begin(op, { label: '新操作' })
  assert.equal(coordinator.snapshot().length, 1)
  assert.equal(op.pointer, undefined)
})
