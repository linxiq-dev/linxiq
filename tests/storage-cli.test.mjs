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

test('1.0 storage CLI 走 v1Drive，覆盖状态、列表、上传下载、删除恢复、常驻、同步和冲突', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sample = join(dir, 'hello.txt')
  await writeFile(sample, 'hello-cli')
  const calls = [], lines = [], raw = []
  const tree = {
    device: 'dev-local', root: join(dir, 'drive'), offline: false,
    items: [
      { path: 'demo/a.txt', sizeBytes: 12, rev: 3, sha256: '0'.repeat(64) },
      { path: 'demo/old.txt', sizeBytes: 8, rev: 4, sha256: '1'.repeat(64), deletedAt: 1000 },
    ],
    pins: ['demo/a.txt'], conflicts: [{ path: 'demo/a.txt', baseRev: 2, cloudRev: 3, handedToAgent: false }],
  }
  const call = async (method, params) => {
    assert.equal(method, 'v1Drive')
    calls.push(params)
    if (params.op === 'tree' || params.op === 'sync') return tree
    if (params.op === 'putFile') return { path: params.path, sizeBytes: 9, rev: params.baseRev + 1 }
    if (params.op === 'getFile') return params.out
      ? { path: params.path, sizeBytes: 12, rev: 3, savedTo: params.out }
      : { path: params.path, dataBase64: Buffer.from('hello-cli').toString('base64') }
    if (params.op === 'delete' || params.op === 'restore') return { path: params.path, rev: params.baseRev + 1 }
    if (params.op === 'pin') return { path: params.path, pinned: true }
    if (params.op === 'unpin') return { path: params.path, pinned: false }
    if (params.op === 'conflicts') return { conflicts: tree.conflicts }
    if (params.op === 'resolve') return { path: params.path, resolution: params.resolution }
    throw new Error('unexpected op ' + params.op)
  }
  const run = async argv => { lines.length = 0; await runStorageCli(argv, { call, stdout: line => lines.push(line), writeRaw: buf => raw.push(buf) }) }

  await run(['status'])
  assert.ok(lines.some(line => line.includes('R2 已连接')))
  assert.ok(lines.some(line => line.includes(tree.root)))
  await run(['ls', 'demo'])
  assert.ok(lines.some(line => line.includes('demo/a.txt') && line.includes('常驻')))
  await run(['ls', '--trash'])
  assert.ok(lines.some(line => line.includes('demo/old.txt') && line.includes('回收站')))

  await run(['put', sample, 'demo/uploaded.txt'])
  assert.deepEqual(calls.at(-1), { op: 'putFile', local: sample, path: 'demo/uploaded.txt', baseRev: 0 })
  await run(['put', sample, 'demo/a.txt', '--overwrite'])
  assert.equal(calls.at(-1).baseRev, 3)
  await run(['get', 'demo/a.txt', join(dir, 'saved.txt')])
  assert.equal(calls.at(-1).out, join(dir, 'saved.txt'))
  await run(['get', 'demo/a.txt', '-'])
  assert.equal(Buffer.concat(raw).toString(), 'hello-cli')

  await run(['rm', 'demo/a.txt'])
  assert.deepEqual(calls.at(-1), { op: 'delete', path: 'demo/a.txt', baseRev: 3 })
  await run(['restore', 'demo/old.txt'])
  assert.deepEqual(calls.at(-1), { op: 'restore', path: 'demo/old.txt', baseRev: 4 })
  await run(['unpin', 'demo/a.txt'])
  assert.deepEqual(calls.at(-1), { op: 'unpin', path: 'demo/a.txt' })
  await run(['pin', 'demo/a.txt'])
  assert.deepEqual(calls.at(-1), { op: 'pin', path: 'demo/a.txt' })
  await run(['sync'])
  assert.equal(calls.at(-1).op, 'sync')

  await run(['conflicts'])
  assert.ok(lines.some(line => line.includes('demo/a.txt') && line.includes('待处理')))
  await run(['resolve', 'demo/a.txt', 'cloud'])
  assert.deepEqual(calls.at(-1), { op: 'resolve', path: 'demo/a.txt', resolution: 'cloud' })
  for (const retired of [['disk'], ['grant'], ['mv', 'a/b', 'a/c']]) await assert.rejects(run(retired), /未知命令/)
})

test('离线时状态和列表先显示缓存提示，JSON 保持可解析', async () => {
  const stamp = Date.parse('2026-12-22T01:00:00Z')
  const tree = { items: [], offline: true, lastSyncedAt: stamp, root: '/tmp/drive', pins: [], conflicts: [] }
  for (const command of ['status', 'ls']) {
    const lines = []
    await runStorageCli([command], { call: async () => tree, stdout: line => lines.push(line) })
    assert.equal(lines[0], '离线缓存，非实时状态 · 最后同步 2026-12-22T01:00:00.000Z')
    lines.length = 0
    await runStorageCli([command, '--json'], { call: async () => tree, stdout: line => lines.push(line) })
    assert.equal(JSON.parse(lines[0]).offline, true)
    assert.equal(JSON.parse(lines[0]).lastSyncedAt, stamp)
  }
})
