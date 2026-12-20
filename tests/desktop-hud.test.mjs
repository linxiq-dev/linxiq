import assert from 'node:assert/strict'
import test from 'node:test'
import { createPointers } from '../products/linxiq-computer/pointer.js'
import { Coordinator } from '../products/linxiq-computer/coordinator.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { DesktopControl } from '../products/linxiq-computer/desktop-assistance.js'
import { createApplicationLookup } from '../products/linxiq-computer/application-activity.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const reply = (text, data = {}) => ({ message: { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, text, data }) }] } } })
const win = { pid: 3, window_id: 9 }
const click = (args, where = 'at screen (42, 56)') => [{ action: 'click', args: { ...win, ...args } }, reply(where)]
function fixture(lookup) {
  const coordinator = new Coordinator()
  const op = coordinator.operator({ deviceId: 'host', connectionId: 'link' }, 'Codex', { session: 'native' })
  const tracker = createPointers({ lookup, point: (...args) => coordinator.point(...args), refine: (...args) => coordinator.pointerBounds(...args) })
  return { coordinator, op, seen: (...args) => tracker.seen(op, ...args) }
}

test('本机控制接口在 Remote 确认前不开启命令或文件权限', async () => {
  const settings = { connectors: { computer: { exec: false, files: false } } }
  const control = new OwnerControl({ home: tmpdir(), version: 'test', settings, writeSettings: () => {}, runtime: () => undefined })
  control.audit = () => {}
  control.status = () => settings.connectors.computer
  await assert.rejects(control.handle('switches', { exec: true, files: true }), /Remote 确认/)
  assert.deepEqual(settings.connectors.computer, { exec: false, files: false })

  const permission = Promise.withResolvers()
  control.authorizeSwitches = async patch => {
    assert.deepEqual(patch, { exec: true })
    control.setComputerSwitches(await permission.promise)
  }
  const change = control.handle('switches', { exec: true })
  assert.equal(settings.connectors.computer.exec, false)
  permission.resolve({ exec: true, files: false })
  assert.deepEqual(await change, { exec: true, files: false })
})

test('被远程控制时不能改本机权限，本人接管后可以', async () => {
  const settings = { connectors: { computer: { exec: false, files: false } } }
  let screen = { agent: { active: true, running: false }, holder: null }
  const control = new OwnerControl({ home: tmpdir(), version: 'test', settings, writeSettings: () => {}, runtime: () => undefined, screens: { status: () => screen } })
  control.audit = () => {}
  control.status = () => settings.connectors.computer
  await assert.rejects(control.handle('switches', { exec: true }), /正在被远程控制/)
  assert.deepEqual(settings.connectors.computer, { exec: false, files: false })
  screen = { agent: { active: true, running: false }, holder: 'human', human: { viewer: 'owner:local' } }
  control.authorizeSwitches = async patch => control.setComputerSwitches({ ...settings.connectors.computer, ...patch })
  assert.deepEqual(await control.handle('switches', { exec: true }), { exec: true, files: false })
})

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

test('ending remote control wakes the tray before teardown and keeps stale calls from reopening the HUD', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-hud-end-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const screens = new DesktopControl()
  const peer = { deviceId: 'peer' }
  const runtime = () => ({ hostStatus: () => ({ connectedClients: [{ deviceId: peer.deviceId }] }) })
  let releaseCleanup
  const cleanup = new Promise(resolve => { releaseCleanup = resolve })
  const lifetime = new AbortController()
  const control = new OwnerControl({
    home, version: 'test', settings: {}, runtime, screens,
    onCloseDesktopViews: () => { lifetime.abort(); return cleanup },
  })
  const initial = await control.handle('status')
  const watching = control.handle('status', { hudEndVersion: initial.hudEndVersion, waitMs: 2000 })
  const ending = control.handle('terminate')
  const ended = await watching
  assert.equal(ended.desktop.terminated, true)
  assert.equal(ended.hudEndVersion, initial.hudEndVersion + 1)
  releaseCleanup()
  await ending

  const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } })
  const run = () => ({ message: { result: {} } })
  await assert.rejects(control.guard(peer, 'computer', call('computer', { action: 'click' }), run, lifetime.signal), { name: 'AbortError' })
  await assert.rejects(control.guard(peer, 'computer', call('computer', { action: 'click' }), run), { code: 'ENDED_BY_OWNER' })
  await control.guard(peer, 'computer', call('show_card', { card: { format: 'linxiq.task-ui', catalog: true } }), run)
  assert.equal((await control.handle('status')).desktop.terminated, true)
  await control.guard(peer, 'computer', call('computer', { action: 'list_windows' }), run)
  const resumed = await control.handle('status')
  assert.equal(resumed.desktop.terminated, undefined)
  assert.equal(resumed.hudEndVersion, ended.hudEndVersion + 1)
})

test('HUD groups calls by source device, Agent and conversation and reports only dispatched activity', async () => {
  const coordinator = new Coordinator()
  const op = (session, assistant, conversation, task, plannedApps) => {
    const operator = coordinator.operator({ deviceId: assistant, connectionId: session }, assistant, {
      session, master: 'MacBook', masterId: 'machine-a', assistant, conversation, task, plannedApps,
    })
    coordinator.begin(operator)
    operator.hudAdmitted = true
    return operator
  }
  const primary = op('mcp-a', 'Codex', { id: 'travel', title: '旅行素材整理', goal: '按日期归档照片' }, '归档')
  const delegate = op('mcp-b', 'Codex', { id: 'travel' }, '点击文件夹', ['msedge.exe', '微信'])
  const other = op('mcp-c', 'Claude Code', { id: 'travel', title: '素材检查' }, '核对原始文件')
  let release, dispatch
  const waiting = new Promise(resolve => { release = resolve })
  const dispatched = new Promise(resolve => { dispatch = resolve })
  const keyboard = coordinator.run(primary, () => coordinator.foreground(() => coordinator.usingApp('文件资源管理器', 'desktop', () => {
    dispatch()
    return waiting
  })))
  const browser = coordinator.run(delegate, () => coordinator.usingApp('Edge 浏览器', 'browser', () => waiting))
  await dispatched
  const rows = coordinator.conversations()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].deviceId, rows[1].deviceId)
  assert.equal(rows[0].title, '旅行素材整理')
  assert.equal(rows[0].goal, '按日期归档照片')
  assert.deepEqual(rows[0].activities, [{ app: '文件资源管理器', mode: 'keyboard' }, { app: 'Edge 浏览器', mode: 'background' }])
  assert.deepEqual(rows[0].plannedApps, ['Edge 浏览器', '微信'])
  assert.equal(rows[1].agent, other.assistant)
  assert.deepEqual(coordinator.conversations({ human: true })[0].activities, [{ app: 'Edge 浏览器', mode: 'background' }])
  release()
  await Promise.all([keyboard, browser])
  assert.deepEqual(coordinator.conversations()[0].activities, [])
  assert.deepEqual(coordinator.conversations({ keyboardLocked: true })[0].activities, [{ app: '文件资源管理器', mode: 'keyboard' }])
})

test('app names come from window metadata and ignore paths and window titles', async () => {
  const lookup = createApplicationLookup(async () => [{ pid: 9, window_id: 3, app_name: 'Weixin.exe', title: '私人聊天' }])
  assert.equal(await lookup('click', { pid: 9, window_id: 3 }), '微信')
  assert.equal(await lookup('launch_app', { name: 'Edge 浏览器' }), 'Edge 浏览器')
  assert.equal(await lookup('launch_app', { path: 'C:\\private\\app.exe' }), undefined)
})

test('the tray status preserves the source device and actual mode of each viewing session', async () => {
  const screens = new DesktopControl()
  const control = new OwnerControl({
    home: tmpdir(), version: 'test', settings: {}, screens,
    runtime: () => ({ hostStatus: () => ({ connectedClients: [{ deviceId: 'mac', name: 'MacBook' }] }) }),
    views: () => [
      { deviceId: 'mac', source: 'desktop', mode: 'view' },
      { deviceId: 'mac', source: 'desktop', mode: 'control' },
    ],
  })
  assert.deepEqual((await control.handle('status')).views, [
    { deviceId: 'mac', name: 'MacBook', source: 'desktop', mode: 'view' },
    { deviceId: 'mac', name: 'MacBook', source: 'desktop', mode: 'control' },
  ])
})
