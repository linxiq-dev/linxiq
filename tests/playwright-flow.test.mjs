import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveToolTarget, withFlowStartupTime } from '../products/linxiq-computer/browser-target.js'
import { chooseFlowRunner, connectFlowTab, prepareFlowRunner } from '../products/linxiq-computer/playwright-flow.js'

test('normal Agent flows choose Playwright but sensitive operations do not', () => {
  const steps = [{ action: 'open', url: 'https://example.test/' }], profile = { id: 'agent-aabbcd' }
  assert.equal(chooseFlowRunner({ profile, steps }), 'playwright')
  assert.equal(chooseFlowRunner({ profile, steps, requested: 'extension' }), 'extension')
  assert.equal(chooseFlowRunner({ profile, steps, privateProfile: true }), 'extension')
  assert.equal(chooseFlowRunner({ steps }), 'extension')
  assert.throws(() => chooseFlowRunner({ steps, requested: 'playwright' }), /需要使用扩展/)
  for (const step of [{ action: 'person' }, { action: 'fill', text: { secret: '示例账号', field: 'username' } }, { irreversible: 'payment' }]) {
    assert.equal(chooseFlowRunner({ profile, steps: [...steps, step] }), 'extension')
  }
})

test('the built-in runner refuses any off-computer CDP endpoint before connecting', async () => {
  await assert.rejects(connectFlowTab('ws://192.0.2.12/devtools/browser/a', 'fixture-tab'), /只连接本机/)
  await assert.rejects(connectFlowTab('https://localhost/', 'fixture-tab'), /只连接本机/)
})

test('CLI routes Agent flows to the host without an ordinary start', async () => {
  const computer = { deviceId: 'desk-id', name: 'DESK-PC' }
  const browser = { id: 'edge-agent-aabbcd', agent: true, connector: 'browser:edge-agent-aabbcd' }
  const opened = []
  const link = { resolveBrowser: async () => ({ computer, browser, closed: true }),
    browserOpen: async (...args) => { opened.push(args); return { connected: true } } }
  const target = (action, runner) => resolveToolTarget(link, 'DESK-PC/Agent·工作', 'browser', 'browser', { action, runner })
  for (const runner of ['playwright', undefined]) {
    assert.deepEqual(await target('flow', runner), { target: computer, connector: browser.connector, hostStarts: true })
    assert.equal(opened.length, 0)
  }
  await target('flow', 'extension')
  await target('snapshot')
  browser.agent = false
  await target('flow')
  assert.deepEqual(opened, Array.from({ length: 3 }, () => [computer.deviceId, browser.id]))
  assert.equal(withFlowStartupTime({ timeoutMs: 360_000 }).timeoutMs, 480_000)
})

test('restart guards are profile-wide and default replay can fall back only when the flow is executable in extension', async () => {
  const profile = { id: 'agent-aabbcd' }
  const steps = [{ action: 'open', url: 'https://example.test/' }]
  const script = { action: 'script', engine: 'playwright', code: 'return await page.title()' }
  let restarts = 0, statusReads = 0, preparation = 0, status, borrowing = false, protectedProfile = false
  const prepare = (requested, definition = steps, signal) => prepareFlowRunner({
    requested, profile, steps: definition, signal,
    agentBrowsers: { privateProfile: () => protectedProfile, async devtools(id, options) {
      assert.equal(id, profile.id)
      assert.equal(options.restart, true)
      await options.beforeRestart()
      restarts++
      return { url: 'http://127.0.0.1:12345' }
    } },
    borrowing: () => borrowing, restartStatus: () => { statusReads++; return status() },
    flowTab: async () => { preparation++; return { targetId: 'fixture-tab' } },
    connect: async (url, target) => ({ url, target }),
  })
  for (const [read, reason] of [
    [() => ({ busy: 'handoff' }), /等待本人协助/],
    [() => ({ busy: 'recording' }), /录制做法/],
    [() => ({ busy: 'takeover' }), /本人正在操作/],
    [() => { throw new Error('old extension') }, /无法确认/],
    [() => ({ ready: false }), /无法安全重启/],
  ]) {
    status = read
    assert.deepEqual(await prepare(), { runner: 'extension' })
    await assert.rejects(prepare('playwright'), reason)
    await assert.rejects(prepare(undefined, [...steps, script]), reason)
  }
  borrowing = true
  assert.deepEqual(await prepare(), { runner: 'extension' })
  await assert.rejects(prepare('playwright'), /正在处理借登录/)
  protectedProfile = true
  await assert.rejects(prepare('playwright'), /正在处理借登录/)
  assert.equal(statusReads, 15)
  assert.equal(restarts, 0)
  assert.equal(preparation, 0)
  borrowing = false
  protectedProfile = false
  assert.deepEqual(await prepare('extension'), { runner: 'extension' })
  assert.deepEqual(await prepare(undefined, [{ action: 'person' }]), { runner: 'extension' })
  status = () => ({ ready: true })
  assert.equal((await prepare()).connection.target, 'fixture-tab')
  assert.equal(restarts, 1)
  assert.equal(preparation, 1)
})
