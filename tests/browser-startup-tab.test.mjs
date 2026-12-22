import test from 'node:test'
import assert from 'node:assert/strict'

test('专用浏览器只复用一个未分组、未绑定且没有目标导航的启动空页', async t => {
  const saved = {}
  let tabs = [], tabId = 10, created = 0, reused = 0
  let mode = 'agent'
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json(mode === 'agent' ? { agent: true, token: 'synthetic' } : { token: 'synthetic' })
  const priorWs = globalThis.WebSocket
  globalThis.WebSocket = class { static OPEN = 1; constructor() { throw new Error('fixture offline') } }
  globalThis.chrome = {
    runtime: { onStartup: { addListener() {} }, getURL: () => 'extension-fixture:', getManifest: () => ({ version: 'fixture' }) },
    storage: { local: { get: async key => ({ [key]: saved[key] }), set: async values => Object.assign(saved, values) } },
    webNavigation: { onCommitted: { addListener() {} }, onDOMContentLoaded: { addListener() {} }, onBeforeNavigate: { addListener() {} } },
    tabs: {
      onCreated: { addListener() {} }, onRemoved: { addListener() {} },
      query: async ({ windowId }) => tabs.filter(tab => tab.windowId === windowId),
      update: async (id, data) => { reused++; const tab = tabs.find(row => row.id === id); Object.assign(tab, data); return tab },
      create: async data => { created++; const tab = { id: ++tabId, groupId: -1, ...data }; tabs.push(tab); return tab },
      group: async ({ tabIds }) => { for (const tab of tabs) if (tabIds.includes(tab.id)) tab.groupId = 3; return 3 },
    },
    tabGroups: { query: async () => [], update: async () => {} },
    windows: {
      getAll: async () => [{ id: 1 }], getLastFocused: async () => ({ id: 1, type: 'normal' }),
      create: async options => ({ tabs: [await globalThis.chrome.tabs.create({ ...options, windowId: 2 })] }),
    },
  }
  t.after(() => { delete globalThis.chrome; globalThis.fetch = oldFetch; globalThis.WebSocket = priorWs })
  const { startupTab, openTab } = await import('../products/linxiq-browser/src/tabs.js')
  const { connect } = await import('../products/linxiq-browser/src/link.js')
  await connect()
  const blank = { id: 1, url: 'about:blank', windowId: 1, groupId: -1 }
  for (const change of [{ groupId: 2 }, { pinned: true }, { pendingUrl: 'https://example.test/' }, { url: 'https://example.test' }]) {
    tabs = [{ ...blank, ...change }]
    assert.equal(await startupTab(1), undefined)
  }
  tabs = [{ ...blank }]
  assert.equal((await openTab('first', 'https://example.test/')).id, 1)
  assert.equal(reused, 1)
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].groupId, 3)
  await openTab('second', 'https://example.test/another')
  assert.equal(created, 1)
  mode = 'daily'
  await connect()
  tabs = [{ ...blank, id: 9 }]
  await openTab('personal', 'https://example.test/')
  assert.equal(reused, 1)
  assert.equal(tabs.find(tab => tab.id === 9).url, 'about:blank')
})
