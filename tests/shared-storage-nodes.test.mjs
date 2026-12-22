import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { storageEngine } from '../products/linxiq-computer/storage/sync.js'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

test('Linux 无头默认按需使用（0 自动拉取），切换供盘模式后按角色拉取并写入独立对象池', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'storage-headless-')))
  const pool = await realpath(await mkdtemp(join(tmpdir(), 'storage-pool-')))
  const stop = new AbortController()
  const payloadA = Buffer.from('alpha-project-content')
  const payloadB = Buffer.from('beta-project-content')
  const byHash = new Map([[sha(payloadA), payloadA], [sha(payloadB), payloadB]])
  const items = new Map([
    ['alpha/a.txt', { path: 'alpha/a.txt', rev: 1, size: payloadA.length, sha256: sha(payloadA), pin: [], replicas: ['peer1'] }],
    ['beta/b.txt', { path: 'beta/b.txt', rev: 2, size: payloadB.length, sha256: sha(payloadB), pin: [], replicas: ['peer1'] }],
  ])
  const peer = {
    getStats: () => ({ mode: 'LAN' }),
    rpc: async (method, data) => {
      if (method === 'storage.manifest.sync') return { available: byHash.has(data.sha256) }
      const buf = byHash.get(data.sha256)
      return { data: buf.subarray(data.offset, data.offset + 128 * 1024).toString('base64') }
    },
  }
  const api = async (op, data) => {
    if (op === 'tree') return { device: 'linux-node', workspace: 'acc', seq: 2, items: [...items.values()], reset: true, tier: 'bridge', wanted: [] }
    if (op === 'edit') {
      const row = items.get(data.path)
      if (data.action === 'cache' && !row.replicas.includes('linux-node')) row.replicas.push('linux-node')
      return row
    }
    throw Error('unexpected ' + op)
  }
  const engine = await storageEngine({ home, api, connect: async () => ({ client: peer }), initial: await api('tree'), signal: stop.signal, headless: true })
  t.after(async () => { stop.abort(); await engine.close(); await rm(home, { recursive: true, force: true }); await rm(pool, { recursive: true, force: true }) })

  await engine.sync()
  assert.equal(engine.status().settings.mode, 'on-demand')
  assert.equal(engine.status().settings.lightBytes, 0)
  assert.equal(engine.status().settings.dirSync, false)
  assert.equal(engine.status().stats.objectCount, 0)
  assert.equal(items.get('alpha/a.txt').replicas.includes('linux-node'), false)

  // Switch to projects mode with dedicated disk pool -> only alpha is prefetched into pool
  await engine.configure({ mode: 'projects', projects: ['alpha'], storeDir: pool, cacheBytes: 10 * 1024 * 1024 })
  await engine.sync()
  assert.equal(engine.status().stats.objectCount, 1)
  assert.equal(items.get('alpha/a.txt').replicas.includes('linux-node'), true)
  assert.equal(items.get('beta/b.txt').replicas.includes('linux-node'), false)
  const poolFiles = await readdir(pool)
  assert.ok(poolFiles.includes(sha(payloadA)))
  assert.equal(await readFile(join(pool, sha(payloadA)), 'utf8'), 'alpha-project-content')

  // Switch to backup mode -> beta is also prefetched into the disk pool
  await engine.configure({ mode: 'backup' })
  await engine.sync()
  assert.equal(engine.status().stats.objectCount, 2)
  assert.equal(items.get('beta/b.txt').replicas.includes('linux-node'), true)
})
