import assert from 'node:assert/strict'
import test from 'node:test'
import { Coordinator } from '../products/linxiq-computer/coordinator.js'
import { noScreenshot } from '../products/linxiq-computer/connectors.js'

test('the others on a computer are those of other controllers, or a busy connection of its own, with when they acted', () => {
  let now = 1e12
  const coordinator = new Coordinator({ clock: () => now })
  const before = coordinator.operator({ deviceId: 'home' }, 'STUDIO-antigravity', { session: 's1', assistant: 'Antigravity' })
  now += 5_000
  const me = coordinator.operator({ deviceId: 'home' }, 'STUDIO-antigravity', { session: 's2', assistant: 'Antigravity' })
  assert.equal(coordinator.othersNote(me), '', 'its own earlier connection, doing nothing, is nobody else: nothing to tell')
  before.status = 'running'; before.step = '点击「打开」'
  assert.match(coordinator.othersNote(me), /你这台主控端的另一个连接，桌面，正在：点击「打开」/)
  before.status = 'idle'
  const codex = coordinator.operator({ deviceId: 'codex' }, 'office-pc-codex', { session: 'c', assistant: 'Codex' })
  now += 12_000
  assert.match(coordinator.othersNote(me), /^同一台电脑上还有其他操作者：Codex（来自 office-pc-codex，桌面，12 秒前有过操作）。/)
  assert.equal(coordinator.othersNote(me), '', 'told once until the others change')
  assert.ok(codex)
})

test('a click by x and y without a screenshot in this connection says what to do', () => {
  const text = noScreenshot({ pid: 4, window_id: 7 }, 'screenshot_context_missing')
  assert.match(text, /^Nothing was clicked/)
  assert.match(text, /get_window_state \{pid: 4, window_id: 7\}/)
})
