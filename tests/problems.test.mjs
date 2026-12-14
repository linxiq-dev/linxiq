import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CAPTURE_REFUSED, CAPTURE_REFUSED_MESSAGE, RESTART_NEEDED_MESSAGE, captureRefusedMessage, createProblems, installedAppVersion, problemsLine } from '../products/linxiq-computer/problems.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'

test('a Mac names the permissions the tray found missing, until a newer read or a capture that works', () => {
  let clock = 1_000_000
  const problems = createProblems({ platform: 'darwin', driverInstalled: () => true, now: () => clock })
  assert.deepEqual(problems.list(), [], 'nothing reported, nothing claimed')
  problems.report({ screen: false, input: false })
  assert.deepEqual(problems.list().map(p => p.id), ['screen-recording', 'accessibility'])
  assert.match(problems.list()[0].fix, /屏幕录制/)
  problems.report({ screen: true, input: true })
  assert.deepEqual(problems.list(), [])
  // The system refused a capture: Screen Recording, until one works (or the tray reads it allowed).
  problems.captureRefused()
  assert.deepEqual(problems.list().map(p => p.id), ['screen-recording'])
  problems.captureWorked()
  assert.deepEqual(problems.list(), [])
  // A read the tray stopped sending (the tray quit) stands a minute.
  problems.report({ screen: false, input: true })
  clock += 61_000
  assert.deepEqual(problems.list(), [])
})

test('Windows and Linux name only the desktop driver, checked again after an installation', () => {
  let installed = false
  const problems = createProblems({ platform: 'win32', driverInstalled: () => installed })
  problems.report({ screen: false, input: false })
  assert.deepEqual(problems.list().map(p => p.id), ['desktop-driver'])
  problems.installing({ state: 'running' })
  assert.deepEqual(problems.installState, { state: 'running' })
  installed = true
  problems.installing(null)
  assert.deepEqual(problems.list(), [])
  assert.equal(problems.installState, null)
})

test('an Agent is told what only the person can fix, and a refused capture is recognised', () => {
  const problems = createProblems({ platform: 'darwin', driverInstalled: () => false })
  problems.captureRefused()
  const line = problemsLine(problems.list())
  assert.match(line, /^ {2}需要本人处理：没有允许灵栖录制屏幕/)
  assert.match(line, /安装桌面驱动/)
  assert.equal(problemsLine(undefined), '')
  assert.ok(CAPTURE_REFUSED.test('The user declined TCCs for application, window, display capture'))
  assert.ok(!CAPTURE_REFUSED.test('not-negotiated'))
})

test('the tray sends the permissions with its status read, sees the problems and starts the driver installation', async () => {
  const problems = createProblems({ platform: 'darwin', driverInstalled: () => false })
  let installs = 0
  const owner = new OwnerControl({ home: '.', settings: {}, runtime: () => null, problems, installDrivers: async () => { installs++ } })
  owner.audit = () => {}
  const status = await owner.handle('status', { permissions: { screen: false, input: true } })
  assert.deepEqual(status.problems.map(p => p.id), ['screen-recording', 'desktop-driver'])
  problems.installing({ state: 'running' })
  const after = await owner.handle('installDrivers', {})
  assert.equal(installs, 1)
  assert.deepEqual(after.driverInstall, { state: 'running' })
  const plain = new OwnerControl({ home: '.', settings: {}, runtime: () => null })
  assert.deepEqual(plain.status().problems, [])
  await assert.rejects(plain.handle('installDrivers', {}), /cannot be installed/)
})

test('a Mac updated on disk under the running linxiq is told to restart it, not to allow it again', () => {
  let clock = 1_000_000, onDisk = '0.10.32'
  const problems = createProblems({ platform: 'darwin', driverInstalled: () => true, now: () => clock, running: '0.10.31', installed: () => onDisk })
  assert.deepEqual(problems.list(), [], 'no refusal, nothing to say even with an update waiting')
  problems.captureRefused()
  assert.deepEqual(problems.list().map(p => p.id), ['restart-needed'])
  assert.match(problems.list()[0].fix, /重启灵栖/)
  assert.equal(captureRefusedMessage(problems), RESTART_NEEDED_MESSAGE)
  problems.report({ screen: false, input: false })
  assert.deepEqual(problems.list().map(p => p.id), ['restart-needed'], 'one line for both: Accessibility is refused for the same reason')
  // The same version on disk: the permission itself (checked again after a few seconds).
  onDisk = '0.10.31'
  clock += 6_000
  assert.deepEqual(problems.list().map(p => p.id), ['screen-recording', 'accessibility'])
  assert.equal(captureRefusedMessage(problems), CAPTURE_REFUSED_MESSAGE)
  assert.match(CAPTURE_REFUSED_MESSAGE, /屏幕录制/)
  // Not knowing what is on disk (not an app, unreadable): the permission.
  problems.versions('0.10.31', () => { throw new Error('gone') })
  assert.deepEqual(problems.list().map(p => p.id), ['screen-recording', 'accessibility'])
  // Windows has no such check.
  const windows = createProblems({ platform: 'win32', driverInstalled: () => true, running: '0.10.31', installed: () => '0.10.32' })
  windows.captureRefused()
  assert.deepEqual(windows.list(), [])
})

test('the version on disk is the one in the app bundle', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-plist-'))
  try {
    mkdirSync(join(dir, 'Contents', 'Resources'), { recursive: true })
    writeFileSync(join(dir, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleShortVersionString</key>\n\t<string>0.10.32</string></dict></plist>')
    assert.equal(installedAppVersion(join(dir, 'Contents', 'Resources', 'linxiq.mjs')), '0.10.32')
    assert.equal(installedAppVersion(join(dir, 'linxiq.mjs')), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
