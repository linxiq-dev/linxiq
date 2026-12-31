import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createServer } from 'node:net'

import {
  MAX_DEVICE_NAME_WIDE,
  MAX_DEVICE_NAME_WIDTH,
  measureDeviceName,
  truncateDeviceName,
  validateDeviceName,
} from '../products/linxiq-computer/device-name.js'
import {
  createRotatingLogWriter,
  markSupervisorCleanExit,
  recordSupervisorBoot,
} from '../products/linxiq-computer/daemon.js'
import { createLocalMcpGateway, runStdioBridge } from '../products/linxiq-computer/mcp-gateway.js'
import { cleanQuitFlag, gatewayFile } from '../products/linxiq-computer/paths.js'

test('P3-1 device-name.js: enforces 7 CJK / 16 ASCII limits, rejects slash/control chars, truncates long hostnames', () => {
  assert.equal(MAX_DEVICE_NAME_WIDE, 7)
  assert.equal(MAX_DEVICE_NAME_WIDTH, 16)

  // Valid boundary cases
  assert.equal(validateDeviceName('小葵工作站云端').ok, true) // 7 CJK (width 14)
  assert.equal(validateDeviceName('home-pc-win11-01').ok, true) // 16 ASCII
  assert.equal(validateDeviceName('灵栖开发机01').ok, true) // 5 CJK + 2 ASCII = width 12
  assert.equal(validateDeviceName('小葵开发站AB').ok, true) // 5 CJK + 2 ASCII = width 12
  assert.equal(validateDeviceName('小葵开发机123456').ok, true) // 5 CJK + 6 ASCII = width 16

  // Invalid boundary cases
  const tooManyCjk = validateDeviceName('小葵工作站云端号')
  assert.equal(tooManyCjk.ok, false)
  assert.equal(tooManyCjk.code, 'TOO_LONG')

  const tooManyAscii = validateDeviceName('home-pc-win11-012')
  assert.equal(tooManyAscii.ok, false)
  assert.equal(tooManyAscii.code, 'TOO_LONG')

  const mixedTooWide = validateDeviceName('灵栖开发机A123456') // 5*2 + 7 = 17
  assert.equal(mixedTooWide.ok, false)
  assert.equal(mixedTooWide.code, 'TOO_LONG')

  const withSlash = validateDeviceName('home/edge')
  assert.equal(withSlash.ok, false)
  assert.equal(withSlash.code, 'INVALID_CHAR')

  const withCtrl = validateDeviceName('home\x07pc')
  assert.equal(withCtrl.ok, false)
  assert.equal(withCtrl.code, 'INVALID_CHAR')

  assert.equal(validateDeviceName('   ').code, 'EMPTY')

  // Truncation preserves validity even with reserved suffix width
  const truncated = truncateDeviceName('grok-bot-vm-528244995-super-long')
  assert.equal(validateDeviceName(truncated).ok, true)
  assert.ok(measureDeviceName(truncated).width <= 16)

  const truncatedCjk = truncateDeviceName('这是一台非常非常长的开发测试机器名称', 2)
  assert.equal(validateDeviceName(`${truncatedCjk}-2`).ok, true)
})

test('P3-3 daemon.js: logs explicit unexpected-exit diagnostic when previous run was killed without clean exit', () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-rc26-sup-'))
  try {
    const logFile = join(home, 'logs', 'runtime.log')
    const writer1 = createRotatingLogWriter({ file: logFile })
    const boot1 = recordSupervisorBoot(home, writer1, { pid: 1001, now: () => new Date('2026-12-31T10:00:00.000Z') })
    assert.equal(boot1.unexpected, null)
    writer1.close()

    // Simulate SIGKILL / VM replacement (no markSupervisorCleanExit, no clean-quit.flag)
    const writer2 = createRotatingLogWriter({ file: logFile })
    const boot2 = recordSupervisorBoot(home, writer2, { pid: 2002, now: () => new Date('2026-12-31T10:05:00.000Z') })
    assert.ok(boot2.unexpected)
    assert.equal(boot2.unexpected.pid, 1001)
    markSupervisorCleanExit(home, boot2.state, 'signal:SIGTERM', { now: () => new Date('2026-12-31T10:10:00.000Z') })
    writer2.close()

    const logText = readFileSync(logFile, 'utf8')
    assert.match(logText, /previous supervisor run \(pid=1001\) ended unexpectedly/i)

    // Next boot after clean exit must NOT log unexpected exit
    const writer3 = createRotatingLogWriter({ file: logFile })
    const boot3 = recordSupervisorBoot(home, writer3, { pid: 3003, now: () => new Date('2026-12-31T10:15:00.000Z') })
    assert.equal(boot3.unexpected, null)
    writer3.close()

    // If clean-quit.flag exists, even clean=false does not emit unexpected exit
    writeFileSync(cleanQuitFlag(home), '1\n')
    const writer4 = createRotatingLogWriter({ file: logFile })
    const boot4 = recordSupervisorBoot(home, writer4, { pid: 4004, now: () => new Date('2026-12-31T10:20:00.000Z') })
    assert.equal(boot4.unexpected, null)
    writer4.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

async function freeDeadPort() {
  return await new Promise((resolvePort, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolvePort(port))
    })
    s.on('error', reject)
  })
}

test('P3-3 mcp-gateway.js: runStdioBridge auto-bootstraps daemon on missing gateway.json and stale ECONNREFUSED gateway.json', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'linxiq-rc26-mcp-'))
  let gw = null
  try {
    // Case A: gateway.json missing -> ensureDaemon('gateway_missing') starts gateway and handshake succeeds
    let bootReasons = []
    const ensureDaemon = async ({ reason }) => {
      bootReasons.push(reason)
      if (!gw) {
        gw = await createLocalMcpGateway({
          dataDir,
          driveDir: join(dataDir, 'drive'),
          version: '1.0.0-rc.26',
          listCoreTools: () => [],
        })
      }
      return gw.url
    }

    const input1 = new PassThrough()
    const output1 = new PassThrough()
    let out1 = ''
    output1.setEncoding('utf8')
    output1.on('data', chunk => { out1 += chunk })

    const bridge1 = runStdioBridge({ dataDir, input: input1, output: output1, ensureDaemon })
    input1.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa-test', version: '1.0' } },
    }) + '\n')
    await new Promise(r => setTimeout(r, 900))
    input1.end()
    await bridge1

    assert.deepEqual(bootReasons, ['gateway_missing'])
    const line1 = JSON.parse(out1.trim().split('\n')[0])
    assert.equal(line1.id, 1)
    assert.equal(line1.result.serverInfo.name, 'linxiq')

    // Case B: close old gateway, leave stale gateway.json pointing to dead port -> ECONNREFUSED triggers ensureDaemon('conn_refused')
    await gw.close()
    gw = null
    const deadPort = await freeDeadPort()
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(gatewayFile(dataDir), JSON.stringify({ url: `http://127.0.0.1:${deadPort}/mcp`, port: deadPort, pid: 99999 }))
    bootReasons = []

    const input2 = new PassThrough()
    const output2 = new PassThrough()
    let out2 = ''
    output2.setEncoding('utf8')
    output2.on('data', chunk => { out2 += chunk })

    // Also verify immediate stdin EOF right after initialize (e.g. piped one-shot probe) still completes bootstrap!
    const bridge2 = runStdioBridge({ dataDir, input: input2, output: output2, ensureDaemon })
    input2.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa-test', version: '1.0' } },
    }) + '\n')
    await bridge2

    assert.deepEqual(bootReasons, ['conn_refused'])
    const line2 = JSON.parse(out2.trim().split('\n')[0])
    assert.equal(line2.id, 2)
    assert.equal(line2.result.serverInfo.name, 'linxiq')
  } finally {
    await gw?.close().catch(() => {})
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('P3-2 linxiq-browser: in-place adopt/detach/close safety, background read-only snapshot/screenshot guards, and REVOKED_BY_OWNER', async () => {
  // Minimal isolated chrome.* mock verifying zero tab switch, zero close of adopted user tab, and zero-trust attach guard.
  const store = new Map()
  const mockTabs = new Map([
    [101, { id: 101, windowId: 1, groupId: -1, active: false, discarded: false, frozen: false, url: 'https://example.com/video', title: 'User Video Tab' }],
    [102, { id: 102, windowId: 1, groupId: -1, active: false, discarded: true, frozen: false, url: 'https://example.com/asleep', title: 'Asleep Tab' }],
    [103, { id: 103, windowId: 1, groupId: -1, active: false, discarded: false, frozen: false, url: 'https://dev.linxiq.com/app/devices', title: 'Linxiq Console' }],
  ])
  const calls = { tabUpdate: 0, tabRemove: 0, tabGroup: 0, captureVisibleTab: 0 }
  const noopEvent = () => ({ addListener() {}, removeListener() {} })
  const detachListeners = []

  const prevChrome = globalThis.chrome
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: '0.10.13' }),
      onStartup: noopEvent(),
      onMessage: noopEvent(),
      getURL: p => `chrome-extension://test/${p}`,
    },
    storage: {
      local: {
        get: async keys => {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys ?? {})
          return Object.fromEntries(list.map(k => [k, store.get(k)]))
        },
        set: async obj => { for (const [k, v] of Object.entries(obj)) store.set(k, v) },
        remove: async keys => { for (const k of (Array.isArray(keys) ? keys : [keys])) store.delete(k) },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
    },
    tabs: {
      get: async id => {
        const t = mockTabs.get(id)
        if (!t) throw new Error('No tab')
        return { ...t }
      },
      query: async q => [...mockTabs.values()].filter(t => q?.groupId === undefined || t.groupId === q.groupId),
      update: async (id, patch) => { calls.tabUpdate += 1; const t = mockTabs.get(id); Object.assign(t, patch); return { ...t } },
      remove: async id => { calls.tabRemove += 1; mockTabs.delete(id) },
      group: async () => { calls.tabGroup += 1; return 99 },
      ungroup: async () => {},
      captureVisibleTab: async () => { calls.captureVisibleTab += 1; return 'data:image/jpeg;base64,BAD' },
      sendMessage: async (_tabId, msg) => {
        if (msg?.linxiq === 'snapshot') return { text: '- heading "User Video Tab" [ref=e1]', doc: 'doc-1' }
        if (msg?.linxiq === 'containsSensitiveInput') return false
        return {}
      },
      onCreated: noopEvent(),
      onRemoved: noopEvent(),
      onUpdated: noopEvent(),
      onActivated: noopEvent(),
    },
    tabGroups: {
      query: async () => [],
      get: async () => undefined,
      update: async () => {},
      move: async () => {},
    },
    windows: {
      getAll: async () => [{ id: 1, type: 'normal' }],
      getLastFocused: async () => ({ id: 1, type: 'normal' }),
      onFocusChanged: noopEvent(),
      onBoundsChanged: noopEvent(),
    },
    webNavigation: {
      onCommitted: noopEvent(),
      onDOMContentLoaded: noopEvent(),
      onBeforeNavigate: noopEvent(),
      getAllFrames: async () => [{ frameId: 0, url: 'https://example.com/video' }],
    },
    scripting: {
      executeScript: async () => [{ result: false }],
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, method) => {
        if (method === 'Page.captureScreenshot') return { data: Buffer.from('fake-jpeg').toString('base64') }
        return {}
      },
      onEvent: noopEvent(),
      onDetach: {
        addListener(fn) { detachListeners.push(fn) },
        removeListener(fn) { const idx = detachListeners.indexOf(fn); if (idx >= 0) detachListeners.splice(idx, 1) },
      },
    },
    downloads: {
      onCreated: noopEvent(),
      onChanged: noopEvent(),
      search: async () => [],
    },
    action: {
      setBadgeText: async () => {},
      setTitle: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
  }

  try {
    const tabsMod = await import('../products/linxiq-browser/src/tabs.js')
    const toolMod = await import('../products/linxiq-browser/src/tool.js')

    // 1. Read-only snapshot({ tabId }) on asleep tab returns asleep:true without session or tab switch
    const asleepRes = JSON.parse((await toolMod.runTool({ action: 'snapshot', tabId: 102 }, 'snapshot', {})).text)
    assert.equal(asleepRes.success, true)
    assert.equal(asleepRes.asleep, true)
    assert.equal(calls.tabUpdate, 0)

    // 2. Read-only snapshot({ tabId }) on LINXIQ_OWN_UI is hard-refused
    const ownRes = JSON.parse((await toolMod.runTool({ action: 'snapshot', tabId: 103 }, 'snapshot', {
      protectedPages: { hosts: ['dev.linxiq.com'], paths: ['/app'] },
    })).text)
    assert.equal(ownRes.success, false)
    assert.equal(ownRes.errorCode, 'LINXIQ_OWN_UI')

    // 3. Read-only screenshot({ tabId, forInput: true }) is hard-rejected
    await assert.rejects(
      () => toolMod.runTool({ action: 'screenshot', tabId: 101, forInput: true }, 'screenshot', {}),
      /forInput/,
    )

    // 4. Read-only screenshot({ tabId }) uses pure CDP (never captureVisibleTab, never switches tab)
    const bgShot = await toolMod.runTool({ action: 'screenshot', tabId: 101 }, 'screenshot', {})
    const bgShotBody = JSON.parse(bgShot.text)
    assert.equal(bgShotBody.success, true)
    assert.equal(bgShotBody.readOnly, true)
    assert.equal(bgShot.images.length, 1)
    assert.equal(calls.captureVisibleTab, 0)
    assert.equal(calls.tabUpdate, 0)

    // 5. attach WITHOUT host approval flag is hard-rejected
    await assert.rejects(
      () => toolMod.runTool({ session: 'user-vid', action: 'attach', tabId: 101, reason: 'test' }, 'attach', {}),
      /显式确认授权/,
    )

    // 6. attach WITH host approval flag binds IN PLACE (zero update/group/remove)
    const attached = JSON.parse((await toolMod.runTool(
      { session: 'user-vid', action: 'attach', tabId: 101, reason: '调节播放进度' },
      'attach',
      { attachApproved: true },
    )).text)
    assert.equal(attached.success, true)
    assert.equal(attached.attached, true)
    assert.equal(attached.inPlace, true)
    assert.equal(attached.tabId, 101)
    assert.equal(calls.tabUpdate, 0)
    assert.equal(calls.tabGroup, 0)
    assert.equal(await tabsMod.isAdoptedTab(101), true)
    assert.equal((await tabsMod.sessionTab('user-vid'))?.id, 101)

    // 7. action: "close" on an adopted user tab MUST detach and NEVER close the user's tab!
    const closeRes = JSON.parse((await toolMod.runTool({ session: 'user-vid', action: 'close' }, 'close', {})).text)
    assert.equal(closeRes.success, true)
    assert.equal(closeRes.closed, false)
    assert.equal(closeRes.detached, true)
    assert.equal(calls.tabRemove, 0)
    assert.equal(mockTabs.has(101), true)
    assert.equal(await tabsMod.isAdoptedTab(101), false)

    // 8. Re-attach then owner revokes -> next call returns REVOKED_BY_OWNER
    await toolMod.runTool(
      { session: 'user-vid', action: 'attach', tabId: 101, reason: '再次检查' },
      'attach',
      { attachApproved: true },
    )
    const revoked = await tabsMod.revokeAdoptedTab(101)
    assert.equal(revoked.revoked, true)
    assert.equal(revoked.session, 'user-vid')
    toolMod.markSessionRevoked(revoked.session)
    const afterRevoke = JSON.parse((await toolMod.runTool({ session: 'user-vid', action: 'tabs' }, 'tabs', {})).text)
    assert.equal(afterRevoke.success, false)
    assert.equal(afterRevoke.errorCode, 'REVOKED_BY_OWNER')
    assert.equal(mockTabs.has(101), true)
  } finally {
    // Cancel cdp.js's 30s idle detach timer immediately before restoring globalThis.chrome
    for (const fn of [...detachListeners]) {
      try { fn({ tabId: 101 }, 'target_closed') } catch { /* ignore */ }
    }
    globalThis.chrome = prevChrome
  }
})
