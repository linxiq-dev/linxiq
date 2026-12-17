import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserKeepalive, windowsInputIdleMs } from '../products/linxiq-computer/browser-keepalive.js'
import { isLoginUrl, runKeepalive } from '../products/linxiq-browser/src/keepalive.js'

/** Minimal chrome.* mock so extension modules (`keepalive.js`, `tabs.js`) can be unit-tested in Node. */
function installChromeMock() {
  const storageData = {}
  const tabs = new Map()
  const windows = new Map()
  const groups = new Map()
  let nextTabId = 100
  let nextWindowId = 10
  let nextGroupId = 1
  const events = {
    reloaded: [],
    createdTabs: [],
    createdWindows: [],
    discarded: [],
    ungrouped: [],
    removed: [],
    regrouped: [],
  }
  const noopEvent = () => ({ addListener() {}, removeListener() {} })

  globalThis.chrome = {
    runtime: {
      onStartup: noopEvent(),
      getManifest: () => ({ version: '0.10.27' }),
      getURL: p => `chrome-extension://test/${p}`,
    },
    storage: {
      local: {
        async get(keys) {
          if (typeof keys === 'string') return { [keys]: storageData[keys] }
          return { ...storageData }
        },
        async set(obj) { Object.assign(storageData, obj) },
        async remove(keys) { for (const k of [].concat(keys)) delete storageData[k] },
      },
    },
    tabs: {
      onCreated: noopEvent(),
      onRemoved: noopEvent(),
      onUpdated: noopEvent(),
      onActivated: noopEvent(),
      async query(filter = {}) {
        return [...tabs.values()].filter(t => {
          if (filter.groupId !== undefined && t.groupId !== filter.groupId) return false
          if (filter.windowId !== undefined && t.windowId !== filter.windowId) return false
          if (filter.discarded !== undefined && Boolean(t.discarded) !== filter.discarded) return false
          return true
        })
      },
      async get(id) {
        const t = tabs.get(id)
        if (!t) throw new Error(`No tab ${id}`)
        return { ...t }
      },
      async reload(id) {
        events.reloaded.push(id)
        const t = tabs.get(id)
        if (t) { t.discarded = false; t.status = 'complete' }
      },
      async create(opts) {
        const tab = { id: nextTabId++, windowId: opts.windowId, url: opts.url, title: 'Loaded', active: Boolean(opts.active), status: 'complete', groupId: -1, lastAccessed: Date.now() }
        tabs.set(tab.id, tab)
        events.createdTabs.push({ ...opts, id: tab.id })
        return { ...tab }
      },
      async discard(id) {
        events.discarded.push(id)
        const t = tabs.get(id)
        if (t) t.discarded = true
      },
      async ungroup(ids) {
        for (const id of [].concat(ids)) {
          events.ungrouped.push(id)
          const t = tabs.get(id)
          if (t) t.groupId = -1
        }
      },
      async group({ groupId, tabIds, createProperties }) {
        const gid = groupId ?? nextGroupId++
        if (!groups.has(gid)) groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 10, title: '', color: 'purple' })
        for (const id of [].concat(tabIds)) {
          const t = tabs.get(id)
          if (t) t.groupId = gid
        }
        events.regrouped.push({ groupId: gid, tabIds: [].concat(tabIds) })
        return gid
      },
      async remove(id) {
        events.removed.push(id)
        tabs.delete(id)
      },
      async update(id, props) {
        const t = tabs.get(id)
        if (t) Object.assign(t, props)
        return t
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: noopEvent(),
      onBoundsChanged: noopEvent(),
      async getAll() { return [...windows.values()] },
      async create(opts) {
        const winId = nextWindowId++
        const tab = { id: nextTabId++, windowId: winId, url: opts.url || 'about:blank', title: 'Loaded', active: true, status: 'complete', groupId: -1 }
        tabs.set(tab.id, tab)
        const win = { id: winId, type: 'normal', focused: Boolean(opts.focused), tabs: [tab] }
        windows.set(winId, win)
        events.createdWindows.push({ ...opts, id: winId })
        return win
      },
    },
    tabGroups: {
      async query(filter = {}) {
        return [...groups.values()].filter(g => filter.title === undefined || g.title === filter.title)
      },
      async get(id) {
        const g = groups.get(id)
        if (!g) throw new Error(`No group ${id}`)
        return { ...g }
      },
      async update(id, props) {
        const g = groups.get(id)
        if (g) Object.assign(g, props)
        return g
      },
    },
    webNavigation: {
      onCommitted: noopEvent(),
      onDOMContentLoaded: noopEvent(),
      onBeforeNavigate: noopEvent(),
    },
    debugger: {
      onEvent: noopEvent(),
      onDetach: noopEvent(),
    },
    action: {
      async setBadgeText() {},
      async setTitle() {},
      async setBadgeBackgroundColor() {},
    },
  }

  return { storageData, tabs, windows, groups, events }
}

test('A5: BrowserKeepalive refreshes running Agent profiles on randomized intervals, skips non-Agent profiles, and retries shortly when busy', async () => {
  let nowMs = 1_000_000
  const calls = []
  let rngSeq = 0
  const rngVals = [0.25, 0.75, 0.5]
  const profiles = {
    touched: [],
    touch(id) { this.touched.push(id) },
    list: () => [
      { id: 'agent-111111', title: 'Agent·Test-1', browser: 'fingerprint-agent-111111', running: true, keepalive: { enabled: true, url: 'https://app.example.com/ws', minIntervalSec: 300, maxIntervalSec: 900 } },
      { id: 'Default', title: 'Chrome', browser: 'chrome-default', running: true, keepalive: { enabled: true, url: 'https://app.example.com/ws', minIntervalSec: 300, maxIntervalSec: 900 } },
      { id: 'agent-222222', title: 'Agent·Daily', browser: 'edge-agent-222222', running: true },
    ],
  }
  let seq = 0
  const ka = new BrowserKeepalive({
    profiles,
    now: () => nowMs,
    rng: () => rngVals[rngSeq++ % rngVals.length],
    retryDelaySec: 120,
    callKeepalive: async (browserId, params) => {
      calls.push({ browserId, params })
      seq++
      if (seq === 1) return { ok: true, skipped: true, reason: 'unsent-input', url: 'https://app.example.com/ws' }
      return { ok: true, skipped: false, action: 'reload', url: 'https://app.example.com/ws', title: 'Workspace', healthy: true, visibilityState: 'hidden' }
    },
  })

  // First tick schedules Agent profile only (personal Default profile is ignored!)
  await ka.tick()
  assert.equal(calls.length, 0)
  assert.equal(ka.status('Default').nextAt, null)
  const firstDue = ka.status('agent-111111').nextAt
  assert.equal(firstDue, 1_000_000 + 450_000)

  // At first due: skipped because of unsent-input -> schedules short 120s retry and never touches session:'keepalive'
  nowMs = firstDue
  await ka.tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.session, undefined)
  assert.equal(calls[0].params.url, 'https://app.example.com/ws')
  assert.equal(ka.status('agent-111111').last.skipped, true)
  assert.equal(ka.status('agent-111111').last.reason, 'unsent-input')
  assert.equal(ka.status('agent-111111').nextAt, firstDue + 120_000)

  // At retry due: reloads successfully and records hidden-window healthy status
  nowMs = firstDue + 120_000
  await ka.tick()
  assert.equal(calls.length, 2)
  assert.equal(ka.status('agent-111111').last.ok, true)
  assert.equal(ka.status('agent-111111').last.healthy, true)
  assert.equal(ka.status('agent-111111').last.visibilityState, 'hidden')
  assert.equal(ka.status('agent-111111').nextAt, nowMs + 750_000)
  assert.deepEqual(profiles.touched, ['agent-111111'])
})

test('A5: runKeepalive rejects personal browsers, checks all busy/skip conditions, reuses normal tab or opens background tab, and checks health without relying on innerText', async () => {
  const mock = installChromeMock()
  const { runKeepalive, isPageHealthy } = await import('../products/linxiq-browser/src/keepalive.js')

  mock.windows.set(10, { id: 10, type: 'normal', focused: false })
  mock.tabs.set(101, { id: 101, windowId: 10, url: 'https://app.example.com/chat', title: 'App', active: false, status: 'complete', groupId: -1, lastAccessed: 1000 })

  const baseDeps = {
    isAgentBrowser: () => true,
    hasPendingHandoff: () => false,
    hasHumanTakeover: () => false,
    hasAgentActivity: async () => false,
    isRecording: async () => false,
    getLastUserActivityAt: () => 0,
    inspectDraft: async () => ({ hasUnsentInput: false, userTyping: false }),
    probeHealth: async () => ({ readyState: 'complete', visibilityState: 'hidden', title: 'App', htmlLength: 2400, textContentLength: 320, childCount: 4, innerTextLength: 0 }),
    loaded: async () => true,
    now: () => 500_000,
  }

  // 1. Personal browser is strictly refused
  await assert.rejects(
    runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, isAgentBrowser: () => false }),
    /仅|只允许|Agent 浏览器/,
  )

  // 2. Skip on handoff, takeover, recording, agent-active, user-active, unsent-input
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, hasPendingHandoff: () => true })).reason, 'handoff')
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, hasHumanTakeover: () => true })).reason, 'takeover')
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, isRecording: async () => true })).reason, 'recording')
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, hasAgentActivity: async () => true })).reason, 'agent-active')
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, getLastUserActivityAt: () => 495_000 })).reason, 'user-active')
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, inspectDraft: async () => ({ hasUnsentInput: true, userTyping: false }) })).reason, 'unsent-input')
  assert.equal((await runKeepalive({ url: 'https://app.example.com/chat' }, { ...baseDeps, inspectDraft: async () => ({ hasUnsentInput: false, userTyping: true }) })).reason, 'user-active')
  assert.equal(mock.events.reloaded.length, 0)

  // 3. Reloads already-open normal tab in-place, no focus steal, occluded window with innerTextLength=0 is STILL healthy!
  const reloaded = await runKeepalive({ url: 'https://app.example.com/chat' }, baseDeps)
  assert.equal(reloaded.ok, true)
  assert.equal(reloaded.healthy, true)
  assert.equal(reloaded.action, 'reload')
  assert.equal(reloaded.visibilityState, 'hidden')
  assert.deepEqual(mock.events.reloaded, [101])
  assert.equal(mock.events.createdWindows.length, 0)

  // 4. When matching tab is absent, opens a normal background tab (active: false) inside existing window (no new window, no group)
  mock.tabs.delete(101)
  const opened = await runKeepalive({ url: 'https://app.example.com/dashboard' }, baseDeps)
  assert.equal(opened.ok, true)
  assert.equal(opened.action, 'open')
  assert.equal(mock.events.createdWindows.length, 0)
  assert.equal(mock.events.createdTabs.length, 1)
  assert.equal(mock.events.createdTabs[0].windowId, 10)
  assert.equal(mock.events.createdTabs[0].active, false)

  // 5. Health check rejects chrome-error:// and completely empty DOM
  assert.equal(isPageHealthy({ url: 'chrome-error://chromewebdata/', status: 'complete' }, null).healthy, false)
  assert.equal(isPageHealthy({ url: 'https://app.example.com/', status: 'complete' }, { readyState: 'complete', visibilityState: 'hidden', title: '', htmlLength: 30, textContentLength: 0, childCount: 0, innerTextLength: 0 }).healthy, false)
  assert.equal(isPageHealthy({ url: 'https://app.example.com/', status: 'complete' }, { readyState: 'complete', visibilityState: 'hidden', title: 'OK', htmlLength: 500, textContentLength: 100, childCount: 2, innerTextLength: 0 }).healthy, true)
})

test('A5 & A6: discardIdleTabs protects by keepalive URL origin, and closeSession ungroups last tab before closing', async () => {
  const mock = installChromeMock()
  const { closeSession, discardIdleTabs } = await import('../products/linxiq-browser/src/tabs.js')

  // Seed keepalive protected URL and two idle tabs: one matching keepalive origin, one unrelated
  const oldTime = Date.now() - 30 * 60_000
  mock.storageData.keepaliveUrls = ['https://keep.example.com/workspace']
  mock.tabs.set(201, { id: 201, windowId: 10, url: 'https://keep.example.com/chat', active: false, pinned: false, audible: false, discarded: false, lastAccessed: oldTime, groupId: -1 })
  mock.tabs.set(202, { id: 202, windowId: 10, url: 'https://other.example.com/page', active: false, pinned: false, audible: false, discarded: false, lastAccessed: oldTime, groupId: -1 })

  // Personal browser (agent=false): never discards any tab
  assert.deepEqual(await discardIdleTabs({ agent: false }), [])
  // Agent browser (agent=true): protects keepalive URL origin (tab 201), discards unrelated idle tab (tab 202)
  assert.deepEqual(await discardIdleTabs({ agent: true }), [202])
  assert.deepEqual(mock.events.discarded, [202])

  // A6: closeSession with 1 tab left in our "linxiq" group -> ungroups BEFORE removing!
  mock.groups.set(7, { id: 7, windowId: 10, title: 'linxiq', color: 'purple' })
  mock.tabs.set(301, { id: 301, windowId: 10, url: 'https://example.com', active: true, groupId: 7 })
  mock.storageData.sessions = { work: 301 }

  const order = []
  const origUngroup = globalThis.chrome.tabs.ungroup
  globalThis.chrome.tabs.ungroup = async ids => { order.push(['ungroup', ids]); return origUngroup(ids) }

  // First: if beforeunload dialog keeps tab open, tab is regrouped so session stays intact
  const blocked = await closeSession('work', async tabId => { order.push(['close-blocked', tabId]); return { closed: false, dialog: { type: 'beforeunload' } } })
  assert.equal(blocked.closed, false)
  assert.equal(order[0][0], 'ungroup')
  assert.equal(order[1][0], 'close-blocked')
  assert.equal(mock.events.regrouped.length, 1)

  // Second: when tab actually closes, ungroup runs BEFORE remove so group is never archived
  order.length = 0
  const closed = await closeSession('work', async tabId => {
    order.push(['remove', tabId])
    await globalThis.chrome.tabs.remove(tabId)
    return { closed: true }
  })
  assert.equal(closed.closed, true)
  assert.deepEqual(order.map(x => x[0]), ['ungroup', 'remove'])
})

test('Anti-sleep interaction keepalive: supports interact and reload+interact modes with safe non-interactive activity and respects busy guards', async () => {
  const { runKeepalive } = await import('../products/linxiq-browser/src/keepalive.js')
  const reloaded = []
  const interacted = []
  const deps = {
    isAgentBrowser: () => true,
    storage: { data: {}, async get(k) { return { [k]: this.data[k] } }, async set(o) { Object.assign(this.data, o) } },
    windows: { getAll: async () => [{ id: 1, type: 'normal' }] },
    tabs: {
      query: async () => [{ id: 10, windowId: 1, url: 'https://muse.example.com/workspace', status: 'complete', groupId: -1, lastAccessed: 100 }],
      reload: async id => { reloaded.push(id) },
      get: async id => ({ id, windowId: 1, url: 'https://muse.example.com/workspace', title: 'Workspace', status: 'complete' }),
    },
    loaded: async () => true,
    inspectDraft: async () => ({ hasUnsentInput: false, userTyping: false }),
    probeHealth: async () => ({ readyState: 'complete', visibilityState: 'visible', title: 'Workspace', htmlLength: 1000, textContentLength: 200, childCount: 5 }),
    performActivity: async (tabId, selector) => {
      interacted.push({ tabId, selector })
      return { performed: true, clicked: true, scrolled: true, targetTag: 'MAIN' }
    },
    getLastUserActivityAt: () => 0,
  }

  // Mode 'interact': performs safe activity WITHOUT reloading page
  const resInteract = await runKeepalive({
    url: 'https://muse.example.com/workspace',
    activityMode: 'interact',
    activitySelector: 'main',
  }, deps)
  assert.equal(resInteract.ok, true)
  assert.equal(resInteract.action, 'interact')
  assert.equal(reloaded.length, 0)
  assert.deepEqual(interacted, [{ tabId: 10, selector: 'main' }])
  assert.equal(resInteract.interaction.clicked, true)

  // Mode 'both': reloads AND performs safe activity
  const resBoth = await runKeepalive({
    url: 'https://muse.example.com/workspace',
    activityMode: 'both',
    activitySelector: 'main',
  }, deps)
  assert.equal(resBoth.ok, true)
  assert.equal(resBoth.action, 'reload+interact')
  assert.equal(reloaded.length, 1)
  assert.equal(interacted.length, 2)

  // Busy guard still skips interaction when user has unsent input
  const resDraft = await runKeepalive({
    url: 'https://muse.example.com/workspace',
    activityMode: 'interact',
  }, { ...deps, inspectDraft: async () => ({ hasUnsentInput: true, userTyping: false }) })
  assert.equal(resDraft.skipped, true)
  assert.equal(resDraft.reason, 'unsent-input')
  assert.equal(interacted.length, 2)
})

test('focus_rotate sends bounded focus pulse and user-input yield policy', async () => {
  let nowMs = 10_000
  const calls = []
  const profiles = {
    list: () => [{ id: 'agent-a1b2c3', title: 'Focus', browser: 'fingerprint-agent-focus', running: true,
      keepalive: { enabled: true, url: 'https://muse.example/', activityMode: 'focus_rotate', focusDurationMs: 9000, yieldToUserInput: true, minIntervalSec: 60, maxIntervalSec: 60 } }],
  }
  const ka = new BrowserKeepalive({ profiles, now: () => nowMs, rng: () => 0.5,
    getInputIdleMs: async () => 120_000,
    callKeepalive: async (browser, params) => { calls.push({ browser, params }); return { ok: true, action: 'focus_rotate', healthy: true } } })
  await ka.tick()
  nowMs = ka.status('agent-a1b2c3').nextAt
  await ka.tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.activityMode, 'focus_rotate')
  assert.equal(calls[0].params.focusDurationMs, 3000)
  assert.equal(calls[0].params.yieldToUserInput, true)
  assert.equal(Number.isFinite(calls[0].params.focusSeed), true)
})

test('Windows input idle probe is a hidden bounded PowerShell dependency', async () => {
  const calls = []
  const idle = await windowsInputIdleMs({ platform: 'win32', exec: (file, args, options, callback) => {
    calls.push({ file, args, options })
    callback(null, '12345\n', '')
  } })
  assert.equal(idle, 12345)
  assert.match(calls[0].file, /System32.*powershell\.exe$/i)
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(calls[0].options.timeout, 1500)
  assert.equal(argsContain(calls[0].args, '-WindowStyle'), true)
})

function argsContain(args, value) { return Array.isArray(args) && args.includes(value) }

test('yieldToUserInput false bypasses recent activity, login URL is session expiry', async () => {
  assert.equal(isLoginUrl('https://muse.example/sign-in'), true)
  assert.equal(isLoginUrl('https://muse.example/workspace'), false)
  const result = await runKeepalive({ url: 'https://muse.example/', activityMode: 'cdp_focus', yieldToUserInput: false }, {
    isAgentBrowser: () => true,
    storage: { async get() { return {} }, async set() {} },
    windows: { getAll: async () => [{ id: 1, type: 'normal', focused: false }] },
    tabs: {
      query: async () => [{ id: 20, windowId: 1, url: 'https://muse.example/', status: 'complete', active: false, groupId: -1 }],
      get: async () => ({ id: 20, windowId: 1, url: 'https://muse.example/sign-in', title: 'Sign in', status: 'complete' }),
    },
    loaded: async () => true,
    inspectDraft: async () => ({ hasUnsentInput: false, userTyping: false }),
    probeHealth: async () => ({ readyState: 'complete', visibilityState: 'hidden', title: 'Sign in', htmlLength: 500, childCount: 2 }),
    getLastUserActivityAt: () => 100_000,
    now: () => 100_001,
    debugger: { async attach() {}, async sendCommand() {}, async detach() {} },
  })
  assert.equal(result.sessionExpired, true)
  assert.equal(result.ok, false)
})

test('focus rotation is globally serialized across scheduler instances', async () => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const make = id => new BrowserKeepalive({
    profiles: { list: () => [{ id, title: id, browser: `fingerprint-${id}`, running: true, keepalive: { enabled: true, url: 'https://muse.example/', activityMode: 'focus_rotate', minIntervalSec: 60, maxIntervalSec: 60 } }] },
    getInputIdleMs: async () => 120_000,
    callKeepalive: async () => { await hold; return { ok: true, healthy: true, action: 'focus_rotate' } },
  })
  const one = make('agent-111111'), two = make('agent-222222')
  const first = one.ping(one.profiles.list()[0])
  await new Promise(resolve => setTimeout(resolve, 5))
  const second = await two.ping(two.profiles.list()[0])
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'focus-busy')
  release()
  await first
})

test('runKeepalive focus_rotate briefly focuses the Agent window and restores the user window', async () => {
  const focusChanges = []
  const tabChanges = []
  const deps = {
    isAgentBrowser: () => true,
    storage: { async get() { return {} }, async set() {} },
    windows: {
      getAll: async () => [{ id: 1, type: 'normal', focused: true }, { id: 2, type: 'normal', focused: false }],
      update: async (id, props) => { focusChanges.push({ id, props }); return { id } },
    },
    tabs: {
      query: async filter => filter.active ? [{ id: 9, windowId: 1, active: true }] : [{ id: 20, windowId: 2, url: 'https://muse.example/', status: 'complete', active: false, groupId: -1 }],
      get: async id => ({ id, windowId: 2, url: 'https://muse.example/', title: 'Muse', status: 'complete' }),
      reload: async () => {},
      update: async (id, props) => { tabChanges.push({ id, props }); },
    },
    loaded: async () => true,
    inspectDraft: async () => ({ hasUnsentInput: false, userTyping: false }),
    probeHealth: async () => ({ readyState: 'complete', visibilityState: 'visible', title: 'Muse', htmlLength: 500, childCount: 2 }),
    getLastUserActivityAt: () => 0,
    now: () => 100_000,
  }
  const result = await runKeepalive({ url: 'https://muse.example/', activityMode: 'focus_rotate', focusDurationMs: 1 }, deps)
  assert.equal(result.action, 'focus_rotate')
  assert.deepEqual(focusChanges.map(item => item.id), [2, 1])
  assert.deepEqual(tabChanges, [{ id: 20, props: { active: true } }, { id: 9, props: { active: true } }])
})

test('runKeepalive cdp_focus enables and detaches the DevTools focus emulation', async () => {
  const commands = []
  const deps = {
    isAgentBrowser: () => true,
    storage: { async get() { return {} }, async set() {} },
    windows: { getAll: async () => [{ id: 1, type: 'normal', focused: false }] },
    tabs: {
      query: async () => [{ id: 20, windowId: 1, url: 'https://muse.example/', status: 'complete', active: false, groupId: -1 }],
      get: async id => ({ id, windowId: 1, url: 'https://muse.example/', title: 'Muse', status: 'complete' }),
      reload: async () => {},
    },
    loaded: async () => true,
    inspectDraft: async () => ({ hasUnsentInput: false, userTyping: false }),
    probeHealth: async () => ({ readyState: 'complete', visibilityState: 'hidden', title: 'Muse', htmlLength: 500, childCount: 2 }),
    getLastUserActivityAt: () => 0,
    debugger: { async attach(target, version) { commands.push(['attach', target, version]) }, async sendCommand(target, name, params) { commands.push(['command', name, params]) }, async detach(target) { commands.push(['detach', target]) } },
  }
  const result = await runKeepalive({ url: 'https://muse.example/', activityMode: 'cdp_focus' }, deps)
  assert.equal(result.action, 'cdp_focus')
  assert.equal(commands[1][1], 'Emulation.setFocusEmulationEnabled')
  assert.deepEqual(commands.at(-1), ['detach', { tabId: 20 }])
})
