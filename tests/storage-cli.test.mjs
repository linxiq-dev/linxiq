import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseBytes, runStorageCli } from '../products/linxiq-computer/storage/cli.js'

test('parseBytes 正确解析多种容量单位并拒绝非法格式', () => {
  assert.equal(parseBytes('0'), 0)
  assert.equal(parseBytes('512M'), 512 * 1024 ** 2)
  assert.equal(parseBytes('2.5G'), Math.round(2.5 * 1024 ** 3))
  assert.equal(parseBytes('100KB'), 100 * 1024)
  assert.throws(() => parseBytes('-5G'))
  assert.throws(() => parseBytes('abc'))
})

test('linxiq storage CLI 覆盖 status、ls、disk set/off、put/get、grant/revoke', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sample = join(dir, 'hello.txt')
  await writeFile(sample, 'hello-cli')

  const calls = []
  const lines = []
  const treeState = {
    device: 'dev-local',
    tier: 'bridge',
    headless: true,
    stats: { usedBytes: 1024, objectCount: 1 },
    settings: { mode: 'on-demand', dirSync: false, root: '/tmp/s', defaultRoot: true, storeDir: '', cacheBytes: 512 * 1024 ** 2, lightBytes: 0, projects: [] },
    items: [
      { path: 'demo/a.txt', size: 12, rev: 3, sha256: '0'.repeat(64), pin: [], replicas: ['dev-other'] },
      { path: 'demo/old.txt', size: 8, rev: 4, sha256: '1'.repeat(64), pin: [], replicas: [], deletedAt: 1000 },
    ],
    nodes: [
      { device: 'dev-local', name: 'linux-vps', platform: 'linux', headless: true, online: true, mode: 'on-demand', usedBytes: 1024, cacheBytes: 512 * 1024 ** 2 },
      { device: 'dev-other', name: 'HOME-PC', platform: 'win32', headless: false, online: true, mode: 'cache', usedBytes: 4096, cacheBytes: 2 * 1024 ** 3 },
    ],
  }
  const call = async (method, params) => {
    assert.equal(method, 'storage')
    calls.push(params)
    if (params.op === 'tree' || params.op === 'sync') return treeState
    if (params.op === 'configure' || params.op === 'configureNode') return treeState
    if (params.op === 'putFile') return { path: params.path, size: 9, rev: 5 }
    if (params.op === 'getFile') return { path: params.path, size: 12, rev: 3, source: 'P1', savedTo: params.out, file: sample }
    if (params.op === 'edit') return { path: params.path, rev: params.baseRev + 1 }
    if (params.op === 'grant') return { id: 'g-1', token: 'lxsg_secret' }
    if (params.op === 'grants') return [{ id: 'g-1', name: 'Muse', allowedPrefixes: ['demo'], write: true, used: 0, maxBytes: 100 * 1024 ** 2, expiresAt: Date.now() + 60000 }]
    if (params.op === 'revoke') return { ok: true }
    throw new Error('unexpected op ' + params.op)
  }
  const run = argv => { lines.length = 0; return runStorageCli(argv, { call, stdout: s => lines.push(s) }) }

  await run(['status'])
  const out = lines.join('\n')
  assert.ok(out.includes('按需使用') && out.includes('Linux 无头'))
  assert.ok(out.includes('linux-vps') && out.includes('HOME-PC'))

  await run(['ls', 'demo'])
  assert.equal(lines.length, 1)
  assert.ok(lines[0].includes('demo/a.txt'))

  await run(['ls', '--trash'])
  assert.equal(lines.length, 1)
  assert.ok(lines[0].includes('demo/old.txt'))

  await run(['put', sample, 'demo/uploaded.txt'])
  assert.equal(calls.at(-1).op, 'putFile')
  assert.equal(calls.at(-1).baseRev, 0)

  await run(['disk', 'set', '--mode', 'backup', '--quota', '200G', '--store', dir])
  assert.equal(calls.at(-1).op, 'configure')
  assert.equal(calls.at(-1).data.mode, 'backup')
  assert.equal(calls.at(-1).data.cacheBytes, 200 * 1024 ** 3)
  assert.equal(calls.at(-1).data.storeDir, dir)

  // Remote device rejects path binding
  await assert.rejects(() => run(['disk', 'set', '--device', 'dev-other', '--root', dir]))
  await run(['disk', 'set', '--device', 'dev-other', '--mode', 'projects', '--projects', 'demo,media', '--quota', '50G'])
  assert.equal(calls.at(-1).op, 'configureNode')
  assert.equal(calls.at(-1).device, 'dev-other')
  assert.deepEqual(calls.at(-1).data.projects, ['demo', 'media'])

  await run(['disk', 'off'])
  assert.deepEqual(calls.at(-1).data, { mode: 'on-demand', lightBytes: 0, projects: [] })

  await run(['grant', '--name', 'Muse', '--project', 'demo', '--write', '--quota', '50M', '--minutes', '20'])
  assert.equal(calls.at(-1).op, 'grant')
  assert.ok(lines.some(l => l.includes('lxsg_secret')))

  await run(['revoke', 'g-1'])
  assert.equal(calls.at(-1).op, 'revoke')
})
