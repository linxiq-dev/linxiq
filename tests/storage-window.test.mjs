import test from 'node:test'
import assert from 'node:assert/strict'
import { createStoragePage } from '../products/linxiq-computer/storage-window.js'

test('createStoragePage 推送原生存储状态并处理刷新、打开目录与多设备供盘配置', async () => {
  let listener
  let lastConfigured
  let opened = 0
  const state = {
    device: 'dev-self',
    tier: 'bridge',
    canOpen: true,
    headless: false,
    platform: 'win32',
    settings: { mode: 'cache', root: 'C:\\s', defaultRoot: true, storeDir: 'D:\\linxiq-pool', defaultStoreDir: false, cacheBytes: 20 * 1024 ** 3, lightBytes: 1024 ** 2, projects: ['alpha'], dirSync: true },
    stats: { usedBytes: 4096, objectCount: 2 },
    plans: [{ id: 'bridge', quotaBytes: 10 * 1024 ** 3, used: 0, coldDays: 14 }],
    items: [{ path: 'alpha/doc.md', size: 20, rev: 1, sha256: 'a'.repeat(64), pin: [], replicas: ['dev-self'] }],
    nodes: [
      { device: 'dev-linux', name: 'vps', platform: 'linux', headless: true, online: true, mode: 'on-demand', usedBytes: 0, cacheBytes: 512 * 1024 ** 2, projects: [] },
      { device: 'dev-self', name: 'HOME-PC', platform: 'win32', headless: false, online: true, mode: 'cache', storeDir: 'D:\\linxiq-pool', usedBytes: 4096, cacheBytes: 20 * 1024 ** 3, projects: ['alpha'] },
    ],
  }
  const storage = {
    subscribe: fn => { listener = fn; return () => { listener = null } },
    tree: async () => state,
    sync: async () => state,
    configureNode: async (dev, patch) => { lastConfigured = { dev, patch }; return state },
    openFolder: async () => { opened++; return { ok: true } },
  }
  const sent = []
  const page = createStoragePage({ storage })
  const handle = page.open(msg => sent.push(msg))
  await new Promise(r => setTimeout(r, 20))
  const latest = sent.at(-1)
  assert.equal(latest.type, 'state')
  assert.equal(latest.available, true)
  // Self node is sorted first
  assert.equal(latest.nodes[0].device, 'dev-self')
  assert.equal(latest.nodes[1].device, 'dev-linux')

  await handle.handle({ type: 'open-folder' })
  assert.equal(opened, 1)

  await handle.handle({ type: 'configure', device: 'dev-linux', mode: 'backup', cacheBytes: 100 * 1024 ** 3, lightBytes: 0, projects: [] })
  assert.equal(lastConfigured.dev, 'dev-linux')
  assert.equal(lastConfigured.patch.mode, 'backup')
  assert.equal(lastConfigured.patch.cacheBytes, 100 * 1024 ** 3)

  await handle.handle({ type: 'refresh' })
  assert.equal(sent.at(-1).type, 'state')

  handle.close()
  assert.equal(listener, null)
})
