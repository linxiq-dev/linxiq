import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { createBrowserHubService } from '../products/linxiq-computer/browser-hub-service.js'

const PROXY_WITH_AUTH = 'http://user:pass@192.0.2.1:8080'

/** Every test runs inside a fresh temporary home and removes it in `finally`; real user data is never read. */
async function withTempHome(run) {
  const home = mkdtempSync(join(os.tmpdir(), 'lx-stage1-'))
  try {
    return await run(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const userBrandList = () => [
  {
    brand: 'edge', name: 'Edge',
    profiles: [
      { id: 'edge-default', dir: 'Default', name: '个人', installed: true, byLinxiq: true, developerMode: true, connected: true, installing: false, version: '1.2.3' },
      { id: 'edge-profile-2', dir: 'Profile 2', name: '工作', installed: false, byLinxiq: false, developerMode: true, connected: false, installing: false },
    ],
  },
  {
    brand: 'chrome', name: 'Chrome',
    profiles: [
      { id: 'chrome-default', dir: 'Default', name: 'Default', installed: false, byLinxiq: false, developerMode: false, connected: false, installing: false },
    ],
  },
]

function makeAgentListState(initial = []) {
  const items = initial.map(item => ({ ...item }))
  return {
    items,
    list: () => items.map(item => ({ ...item })),
  }
}

test('list returns unified shape, normalizes fields and never leaks proxy passwords or circular refs', async () => {
  await withTempHome(async home => {
    const agentState = makeAgentListState([
      {
        id: 'agent-abc123', name: '小红书', brand: 'fingerprint', browser: 'fingerprint-agent-abc123',
        title: 'Agent·小红书', running: true, createdAt: '2026-12-28T00:00:00.000Z',
        proxy: PROXY_WITH_AUTH,
        network: { mode: 'proxy', url: PROXY_WITH_AUTH, proxy: PROXY_WITH_AUTH, password: 'pass', secret: 'proxy-auth-vault-entry' },
        fingerprint: { seed: 13579, platform: 'windows', brand: 'Chrome', brandVersion: '142.0.0.0', windowSize: '1920,1080' },
        exit: { ip: '198.51.100.23', region: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo', leaseId: 'lease-1' },
      },
      {
        id: 'agent-def456', name: '闲置号', brand: 'fingerprint', browser: 'fingerprint-agent-def456',
        title: 'Agent·闲置号', running: false,
        network: { mode: 'pool', country: 'TW', nodeId: 'node-2', pinNode: true, password: 'pass' },
      },
    ])
    agentState.items[0].self = agentState.items[0]
    agentState.items[0].callback = () => 'not serializable'

    const bridgeCalls = []
    const hub = createBrowserHubService({
      controlBrowsers: { browsers: () => ({ browsers: userBrandList(), shipped: '1.2.3' }) },
      agentBrowsers: { list: agentState.list },
      extensionBridge: { list: () => { bridgeCalls.push('list'); return [{ id: 'edge-default', brand: 'edge', profile: 'Default', profileName: '个人', name: 'Edge', version: '1.2.3' }] } },
      log: () => {},
    })
    void home
    const result = await hub.list()

    assert.deepEqual(Object.keys(result).sort(), ['agentBrowsers', 'connectedBrowsers', 'ok', 'userBrowsers'])
    assert.equal(result.ok, true)

    assert.equal(result.userBrowsers.length, 2)
    const [edge, chrome] = result.userBrowsers
    assert.equal(edge.brand, 'edge')
    assert.equal(edge.installed, true)
    assert.equal(edge.extensionInstalled, true)
    assert.equal(edge.running, true)
    assert.equal(edge.connected, true)
    assert.equal(edge.hint, undefined)
    assert.equal(edge.profiles.length, 2)
    assert.deepEqual({ id: edge.profiles[0].id, dir: edge.profiles[0].dir, profile: edge.profiles[0].profile, name: edge.profiles[0].name, connected: edge.profiles[0].connected, version: edge.profiles[0].version },
      { id: 'edge-default', dir: 'Default', profile: 'Default', name: '个人', connected: true, version: '1.2.3' })

    assert.equal(chrome.brand, 'chrome')
    assert.equal(chrome.extensionInstalled, false)
    assert.equal(chrome.connected, false)
    assert.equal(typeof chrome.hint, 'string')
    assert.ok(chrome.hint.length > 0)

    assert.equal(result.agentBrowsers.length, 2)
    const first = result.agentBrowsers[0]
    assert.deepEqual({ id: first.id, name: first.name, brand: first.brand, running: first.running },
      { id: 'agent-abc123', name: '小红书', brand: 'fingerprint', running: true })
    assert.equal(first.fingerprint.seed, 13579)
    assert.equal(first.fingerprint.platform, 'windows')
    assert.equal(first.network.mode, 'proxy')
    assert.equal(first.network.url, '192.0.2.1:8080')
    assert.equal(first.network.proxy, '192.0.2.1:8080')
    assert.equal('password' in first.network, false)
    assert.equal(first.network.hasSecret, true)
    assert.equal(result.agentBrowsers[1].network.mode, 'pool')
    assert.equal(result.agentBrowsers[1].network.country, 'TW')
    assert.equal(result.agentBrowsers[1].running, false)

    assert.equal(bridgeCalls.length, 1)
    assert.equal(result.connectedBrowsers.length, 1)
    assert.equal(result.connectedBrowsers[0].id, 'edge-default')

    const json = JSON.stringify(result)
    assert.ok(!json.includes('pass'), 'JSON must not contain "pass"')
    assert.ok(!/pass/i.test(json), 'JSON must not contain "pass" in any case')
    assert.ok(!json.includes('user:') && !json.includes('@192.0.2.1'), 'proxy credentials must be masked')
    assert.doesNotThrow(() => JSON.parse(json))
  })
})

test('list tolerates missing/failing extensionBridge and falls back to controlBrowsers.agentBrowsers', async () => {
  await withTempHome(async home => {
    void home
    const hub = createBrowserHubService({
      controlBrowsers: {
        browsers: () => ({ browsers: [] }),
        agentBrowsers: () => ({ browsers: [{ id: 'agent-111111', name: '备用', brand: 'fingerprint', running: false }] }),
      },
      agentBrowsers: undefined,
      extensionBridge: { status: () => ({ browsers: [{ id: 'edge-default', name: 'Edge' }] }) },
    })
    const viaStatus = await hub.list()
    assert.equal(viaStatus.connectedBrowsers.length, 1)
    assert.equal(viaStatus.agentBrowsers[0].id, 'agent-111111')

    const noBridge = createBrowserHubService({
      controlBrowsers: { browsers: () => ({ browsers: [] }) },
      extensionBridge: { list: () => { throw new Error('bridge not ready') } },
    })
    const fallback = await noBridge.list()
    assert.deepEqual(fallback.connectedBrowsers, [])
    assert.deepEqual(fallback.userBrowsers, [])
    assert.deepEqual(fallback.agentBrowsers, [])

    const emptyBridge = createBrowserHubService({ extensionBridge: {} })
    assert.deepEqual((await emptyBridge.list()).connectedBrowsers, [])
  })
})

test('agentOpen calls agentBrowserOpen then ensureAgentExtension with profileInfo', async () => {
  await withTempHome(async home => {
    void home
    const calls = []
    let running = false
    const hub = createBrowserHubService({
      controlBrowsers: {
        browsers: () => ({ browsers: [] }),
        agentBrowserOpen: async request => {
          calls.push(['open', request])
          running = true
          return { opened: true, connected: false, browser: 'fingerprint-agent-abc123' }
        },
      },
      agentBrowsers: {
        list: () => [
          { id: 'agent-abc123', name: '小红书', brand: 'fingerprint', browser: 'fingerprint-agent-abc123', title: 'Agent·小红书', running },
          { id: 'agent-def456', name: '二号机', brand: 'fingerprint', browser: 'fingerprint-agent-def456', title: 'Agent·二号机', running: false },
        ],
      },
      ensureAgentExtension: async info => {
        calls.push(['ensure', info])
        running = true
        return { ready: true, connected: true }
      },
    })

    const byName = await hub.action({ op: 'agentOpen', name: '小红书' })
    assert.equal(byName.ok, true)
    assert.equal(byName.extensionReady, true)
    assert.equal(byName.extensionHint, undefined)
    assert.deepEqual(byName.opened, { opened: true, connected: false, browser: 'fingerprint-agent-abc123' })
    assert.equal(byName.browsers.length, 2)
    assert.equal(byName.browsers[0].running, true)
    assert.deepEqual(byName.browsers, byName.agentBrowsers)

    assert.equal(calls.length, 2)
    assert.equal(calls[0][0], 'open')
    assert.deepEqual(calls[0][1], { name: '小红书' })
    assert.equal(calls[1][0], 'ensure')
    assert.deepEqual({ id: calls[1][1].id, name: calls[1][1].name, brand: calls[1][1].brand, browser: calls[1][1].browser },
      { id: 'agent-abc123', name: '小红书', brand: 'fingerprint', browser: 'fingerprint-agent-abc123' })

    // 也支持传 id
    const byId = await hub.action({ op: 'agentOpen', id: 'agent-def456' })
    assert.equal(byId.ok, true)
    assert.equal(byId.extensionReady, true)
    assert.deepEqual(calls[2][1], { name: 'agent-def456' })
  })
})

test('agentOpen survives ensureAgentExtension failure and timeout with extensionReady:false and friendly hint', async () => {
  await withTempHome(async home => {
    void home
    const throwing = createBrowserHubService({
      controlBrowsers: {
        browsers: () => ({ browsers: [] }),
        agentBrowserOpen: async () => ({ opened: true, connected: false, browser: 'fingerprint-agent-abc123' }),
      },
      agentBrowsers: { list: () => [{ id: 'agent-abc123', name: '小红书', brand: 'fingerprint', running: true }] },
      ensureAgentExtension: async () => { throw new Error(`开发者模式未开启，扩展目录 ${PROXY_WITH_AUTH}`) },
      log: () => {},
    })
    const failed = await throwing.action({ op: 'agentOpen', name: '小红书' })
    assert.equal(failed.ok, true)
    assert.equal(failed.extensionReady, false)
    assert.equal(typeof failed.extensionHint, 'string')
    assert.ok(failed.extensionHint.includes('开发者模式未开启'), failed.extensionHint)
    assert.ok(!failed.extensionHint.includes('pass'), 'hint must not leak proxy credentials')
    assert.deepEqual(failed.opened, { opened: true, connected: false, browser: 'fingerprint-agent-abc123' })
    assert.equal(failed.browsers.length, 1)

    // 超时也按扩展未就绪返回，不挂起整个请求
    let timedOutStarted = false
    const hanging = createBrowserHubService({
      controlBrowsers: {
        browsers: () => ({ browsers: [] }),
        agentBrowserOpen: async () => ({ opened: true, connected: true, browser: 'fingerprint-agent-abc123' }),
      },
      agentBrowsers: { list: () => [{ id: 'agent-abc123', name: '小红书', brand: 'fingerprint', running: true }] },
      ensureAgentExtension: () => { timedOutStarted = true; return new Promise(() => {}) },
      extensionTimeoutMs: 30,
      log: () => {},
    })
    const startedAt = Date.now()
    const timedOut = await hanging.action({ op: 'agentOpen', name: '小红书' })
    const elapsed = Date.now() - startedAt
    assert.equal(timedOutStarted, true)
    assert.equal(timedOut.ok, true)
    assert.equal(timedOut.extensionReady, false)
    assert.equal(typeof timedOut.extensionHint, 'string')
    assert.ok(timedOut.extensionHint.includes('扩展'))
    assert.ok(elapsed < 2000, `timeout guard should fire quickly, took ${elapsed}ms`)

    // 返回 false / { ready: false } 也视为未就绪并带提示
    for (const returned of [false, { ready: false }]) {
      const explicit = createBrowserHubService({
        controlBrowsers: { agentBrowserOpen: async () => ({ opened: true, connected: false }) },
        ensureAgentExtension: async () => returned,
      })
      const out = await explicit.action({ op: 'agentOpen', name: 'x' })
      assert.equal(out.ok, true)
      assert.equal(out.extensionReady, false)
      assert.ok(out.extensionHint.length > 0)
    }

    // 未注入 ensureAgentExtension 时不报错
    const noHook = createBrowserHubService({ controlBrowsers: { agentBrowserOpen: async () => ({ opened: true, connected: true }) } })
    const plain = await noHook.action({ op: 'agentOpen', name: 'x' })
    assert.equal(plain.ok, true)
    assert.equal(plain.extensionReady, true)
  })
})

test('installExtension and adopt pass parameters through and return refreshed userBrowsers', async () => {
  await withTempHome(async home => {
    const extensionFolder = join(home, 'adopted-extension')
    const brands = userBrandList()
    const installCalls = [], adoptCalls = []

    const hub = createBrowserHubService({
      controlBrowsers: {
        browsers: () => ({ browsers: brands, shipped: '1.2.3' }),
        browserInstall: async request => {
          installCalls.push(request)
          const brand = brands.find(item => item.brand === request.brand)
          if (brand) brand.profiles[0] = { ...brand.profiles[0], installed: true, byLinxiq: true, connected: true, version: '1.2.3' }
          const cyclic = { okInstall: true, request }
          cyclic.self = cyclic
          cyclic.fn = () => 'dropped'
          cyclic.password = 'pass'
          return cyclic
        },
        browserAdopt: async request => {
          adoptCalls.push(request)
          const brand = brands.find(item => item.brand === request.brand)
          if (brand) brand.profiles[0] = { ...brand.profiles[0], installed: true, byLinxiq: true, connected: true }
          return { id: `${request.brand}-default`, connected: true }
        },
      },
      agentBrowsers: { list: () => [] },
      extensionBridge: { list: () => [] },
    })

    const installed = await hub.action({ op: 'installExtension', brand: 'chrome', profile: 'Default' })
    assert.equal(installed.ok, true)
    assert.deepEqual(installCalls[0], { brand: 'chrome', profile: 'Default' })
    assert.deepEqual(installed.result, { okInstall: true, request: { brand: 'chrome', profile: 'Default' } })
    assert.deepEqual(installed.browsers, (await hub.list()).userBrowsers)
    assert.equal(installed.browsers.find(b => b.brand === 'chrome').extensionInstalled, true)

    // profile 省略时不强行塞 undefined
    await hub.action({ op: 'installExtension', brand: 'edge' })
    assert.deepEqual(installCalls[1], { brand: 'edge' })

    const adopted = await hub.action({ op: 'adopt', brand: 'chrome', profile: 'Default', folder: extensionFolder })
    assert.equal(adopted.ok, true)
    assert.deepEqual(adoptCalls[0], { brand: 'chrome', profile: 'Default', folder: extensionFolder })
    assert.equal(adopted.result.connected, true)
    assert.equal(adopted.browsers.find(b => b.brand === 'chrome').profiles[0].byLinxiq, true)
    assert.deepEqual(adopted.browsers, (await hub.list()).userBrowsers)
  })
})

test('agentCreate, agentStop, agentSwitchIp, agentKeepalive, agentRemove pass parameters and refresh lists', async () => {
  await withTempHome(async home => {
    void home
    const state = makeAgentListState([
      { id: 'agent-abc123', name: '小红书', brand: 'fingerprint', browser: 'fingerprint-agent-abc123', running: true },
    ])
    const spies = { create: [], open: [], stop: [], switchIp: [], keepalive: [], remove: [] }

    const controlBrowsers = {
      browsers: () => ({ browsers: [] }),
      agentBrowserCreate: async request => {
        spies.create.push(request)
        const id = 'agent-new001'
        state.items.push({ id, name: request.name, brand: request.brand ?? 'fingerprint', browser: `fingerprint-${id}`, running: false })
        return state.list().find(item => item.id === id)
      },
      agentBrowserOpen: async request => {
        spies.open.push(request)
        const found = state.items.find(item => item.name === request.name || item.id === request.name)
        if (found) found.running = true
        return { opened: true, connected: true, browser: found?.browser }
      },
      agentBrowserStop: async request => {
        spies.stop.push(request)
        const found = state.items.find(item => item.name === request.name || item.id === request.name)
        if (found) found.running = false
        return { stopped: found?.id, name: found?.name, running: false }
      },
      agentBrowserSwitchIp: async request => {
        spies.switchIp.push(request)
        return { browser: 'fingerprint-agent-abc123', exit: { ip: '203.0.113.9', region: 'SG' }, restarted: false, proxy: PROXY_WITH_AUTH }
      },
      agentBrowserKeepalive: async request => {
        spies.keepalive.push(request)
        const found = state.items.find(item => item.id === request.name || item.name === request.name)
        if (found) found.keepalive = request.keepalive
        return state.list().find(item => item.id === found?.id)
      },
      agentBrowserRemove: async request => {
        spies.remove.push(request)
        const index = state.items.findIndex(item => item.name === request.name || item.id === request.name)
        const [removed] = index >= 0 ? state.items.splice(index, 1) : []
        return { removed: removed?.id, name: removed?.name }
      },
    }
    const hub = createBrowserHubService({ controlBrowsers, agentBrowsers: { list: state.list }, extensionBridge: { list: () => [] } })

    const created = await hub.action({
      op: 'agentCreate', name: '跨境电商', brand: 'fingerprint',
      fingerprint: { seed: 24680, windowSize: '1366,768' }, network: { mode: 'direct' },
    })
    assert.equal(created.ok, true)
    assert.deepEqual(spies.create[0], {
      name: '跨境电商', brand: 'fingerprint',
      fingerprint: { seed: 24680, windowSize: '1366,768' }, network: { mode: 'direct' },
    })
    assert.equal(created.created.name, '跨境电商')
    assert.ok(created.browsers.some(item => item.name === '跨境电商'))
    assert.deepEqual(created.browsers, (await hub.list()).agentBrowsers)

    const switched = await hub.action({ op: 'agentSwitchIp', id: 'agent-abc123', nodeId: 'node-9', sameCountry: false })
    assert.equal(switched.ok, true)
    assert.deepEqual(spies.switchIp[0], { name: 'agent-abc123', nodeId: 'node-9', sameCountry: false })
    assert.equal(switched.result.exit.ip, '203.0.113.9')
    assert.ok(!JSON.stringify(switched).includes('pass'), 'switchIp result must not leak proxy credentials')
    assert.deepEqual(switched.browsers, (await hub.list()).agentBrowsers)

    const kept = await hub.action({ op: 'agentKeepalive', name: '跨境电商', keepalive: { enabled: true, intervalMinutes: 20 } })
    assert.equal(kept.ok, true)
    assert.deepEqual(spies.keepalive[0], { name: '跨境电商', keepalive: { enabled: true, intervalMinutes: 20 } })
    assert.equal(kept.browsers.find(item => item.name === '跨境电商').keepalive.enabled, true)

    // webview-bridge 的 browsers.action 只透传 network 字段时的兼容
    const bridgedSwitch = await hub.action({ op: 'agentSwitchIp', name: '小红书', network: { nodeId: 'node-10', sameCountry: true } })
    assert.equal(bridgedSwitch.ok, true)
    assert.deepEqual(spies.switchIp.at(-1), { name: '小红书', nodeId: 'node-10', sameCountry: true })
    await hub.action({ op: 'agentKeepalive', name: '小红书', network: { keepalive: { enabled: true } } })
    assert.deepEqual(spies.keepalive.at(-1), { name: '小红书', keepalive: { enabled: true } })
    await hub.action({ op: 'agentKeepalive', name: '小红书', network: { enabled: false } })
    assert.deepEqual(spies.keepalive.at(-1), { name: '小红书', keepalive: { enabled: false } })

    // 兼容未提供 agentBrowserKeepalive 时回退到 agentBrowsers.setKeepalive
    let fallbackKeepalive
    const keepaliveFallback = createBrowserHubService({
      controlBrowsers: {},
      agentBrowsers: { list: state.list, setKeepalive: (name, keepalive) => { fallbackKeepalive = { name, keepalive }; return {} } },
    })
    await keepaliveFallback.action({ op: 'agentKeepalive', name: '小红书', enabled: false })
    assert.deepEqual(fallbackKeepalive, { name: '小红书', keepalive: { enabled: false } })

    const stopped = await hub.action({ op: 'agentStop', id: 'agent-abc123' })
    assert.equal(stopped.ok, true)
    assert.deepEqual(spies.stop[0], { name: 'agent-abc123' })
    assert.equal(stopped.browsers.find(item => item.id === 'agent-abc123').running, false)
    assert.deepEqual(stopped.browsers, (await hub.list()).agentBrowsers)

    // remove 前确保停止（真实实现要求先关闭窗口）
    await hub.action({ op: 'agentStop', name: '跨境电商' })
    const removed = await hub.action({ op: 'agentRemove', name: '跨境电商' })
    assert.equal(removed.ok, true)
    assert.deepEqual(spies.remove[0], { name: '跨境电商' })
    assert.equal(removed.removed, 'agent-new001')
    assert.ok(!removed.browsers.some(item => item.name === '跨境电商'))
    assert.deepEqual(removed.browsers, (await hub.list()).agentBrowsers)
  })
})

test('unknown op and missing required parameters throw INVALID_ARGUMENT before calling backends', async () => {
  await withTempHome(async home => {
    void home
    let backendCalls = 0
    const called = async () => { backendCalls++; return {} }
    const hub = createBrowserHubService({
      controlBrowsers: {
        browsers: () => ({ browsers: [] }),
        browserInstall: called, browserAdopt: called, agentBrowserCreate: called, agentBrowserOpen: called,
        agentBrowserStop: called, agentBrowserSwitchIp: called, agentBrowserKeepalive: called, agentBrowserRemove: called,
      },
      agentBrowsers: { list: () => [] },
      extensionBridge: { list: () => [] },
      ensureAgentExtension: async () => { backendCalls++ },
    })

    const badInputs = [
      undefined,
      null,
      'agentOpen',
      {},
      { op: '' },
      { op: 'unknownOp', name: 'x' },
      { op: 123 },
      { op: 'installExtension' },
      { op: 'installExtension', brand: '   ' },
      { op: 'adopt', profile: 'Default', folder: '/tmp/example' },
      { op: 'adopt', brand: 'chrome', folder: '/tmp/example' },
      { op: 'adopt', brand: 'chrome', profile: 'Default' },
      { op: 'agentCreate' },
      { op: 'agentCreate', name: '' },
      { op: 'agentOpen' },
      { op: 'agentOpen', name: '   ' },
      { op: 'agentStop' },
      { op: 'agentSwitchIp' },
      { op: 'agentKeepalive', keepalive: { enabled: true } },
      { op: 'agentRemove' },
    ]
    for (const input of badInputs) {
      await assert.rejects(
        () => hub.action(input),
        error => {
          assert.equal(error.code, 'INVALID_ARGUMENT', `expected INVALID_ARGUMENT for ${JSON.stringify(input)}`)
          assert.equal(typeof error.message, 'string')
          assert.ok(error.message.length > 0)
          return true
        },
      )
    }
    assert.equal(backendCalls, 0)
  })
})
