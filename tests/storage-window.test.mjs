import test from 'node:test'
import assert from 'node:assert/strict'
import { createStoragePage } from '../products/linxiq-computer/storage-window.js'

test('createStoragePage 推送原生共享存储状态并处理刷新、供盘配置与短期授权', async () => {
  let listener
  let lastConfigured
  const state = {
    device: 'dev-self',
    tier: 'bridge',
    canOpen: true,
    headless: false,
    platform: 'win32',
    settings: { mode: 'cache', root: 'C:\\s', defaultRoot: true, storeDir: '', defaultStoreDir: true, cacheBytes: 2 * 1024 ** 3, lightBytes: 1024 ** 2, projects: ['alpha'], dirSync: true },
    stats: { usedBytes: 4096, objectCount: 2 },
    plans: [{ id: 'bridge', quotaBytes: 10 * 1024 ** 3, used: 0, coldDays: 14 }],
    items: [{ path: 'alpha/doc.md', size: 20, rev: 1, sha256: 'a'.repeat(64), pin: [], replicas: ['dev-self'] }],
    nodes: [
      { device: 'dev-linux', name: 'vps', platform: 'linux', headless: true, online: true, mode: 'on-demand', usedBytes: 0, cacheBytes: 512 * 1024 ** 2, projects: [] },
      { device: 'dev-self', name: 'HOME-PC', platform: 'win32', headless: false, online: true, mode: 'cache', usedBytes: 4096, cacheBytes: 2 * 1024 ** 3, projects: ['alpha'] },
    ],
  }
  const storage = {
    subscribe: fn => { listener = fn; return () => { listener = null } },
    tree: async () => state,
    sync: async () => state,
    grants: async () => [{ id: 'g1', name: 'Muse', allowedPrefixes: ['alpha'], write: true, used: 0, maxBytes: 10 * 1024 ** 2, expiresAt: Date.now() + 60000 }],
    grant: async data => ({ id: 'g2', token: 'lxsg_once', ...data }),
    revoke: async () => ({ ok: true }),
    configureNode: async (dev, patch) => { lastConfigured = { dev, patch }; return state },
    edit: async () => ({ ok: true }),
    putFile: async (_local, path) => ({ path, rev: 2, size: 10 }),
    getFile: async (path, out) => ({ path, savedTo: out, source: 'P0' }),
    openFolder: async () => ({ ok: true }),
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

  await handle.handle({ type: 'configure', device: 'dev-linux', mode: 'backup', cacheBytes: 100 * 1024 ** 3, lightBytes: 0, projects: [] })
  assert.equal(lastConfigured.dev, 'dev-linux')
  assert.equal(lastConfigured.patch.mode, 'backup')

  await handle.handle({ type: 'grant', name: 'Muse', workspaceId: 'alpha', write: true, maxBytes: 50 * 1024 ** 2, minutes: 30 })
  assert.equal(sent.at(-1).issued.token, 'lxsg_once')

  await handle.handle({ type: 'hide-issued' })
  assert.equal(sent.at(-1).issued, undefined)

  handle.close()
  assert.equal(listener, null)
})
