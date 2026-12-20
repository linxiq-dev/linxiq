// Opt in with node --test tests/company-disk-local.mjs. Needs room for two 1 GB files and the in-memory bucket.
// Only loopback traffic. No account, live credentials, setup call or installed client.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { diskOperation } from '../products/linxiq-computer/company/disk-host.js'
import { PART, transferDisk } from '../products/linxiq-computer/company/disk-transfer.js'
import { openCompany } from './company-bench.mjs'
import { fakeR2 } from './fixtures/fake-r2.mjs'

const bytes = 1_000_000_000, path = '临时/验收.bin'

test('本机模拟两名员工交取 1 GB 文件，上传下载各断一次，续传只补缺块，校验和流量相符', { timeout: 600_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'company-disk-roundtrip-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bucket = await fakeR2(t), company = await openCompany(t)
  await company.ask('company.update', { version: 1, settings: { disk: { on: true } } })
  async function employee(name, device) {
    const home = join(root, device), identity = device + '-agent'
    await mkdir(home)
    await writeFile(join(home, 'settings.json'), JSON.stringify({ companyDisk: { upBytesPerSec: 1e9 } }))
    await company.hire(name, { by: 'online', identity })
    const actor = { kind: 'agent', identity, device }
    const call = (body, signal) => diskOperation({ company: company.id, actor, handle: company.handle, readKeys: async () => bucket.keys, signal, home }, body)
    return (action, args) => transferDisk(action, args, { home, cwd: home, company: company.id, call })
  }
  const sender = await employee('员工甲', 'one'), receiver = await employee('员工乙', 'two')
  const file = await open(join(root, 'one', 'source'), 'wx'), digest = createHash('sha256')
  try {
    for (let i = 0; i * PART < bytes; i++) {
      const block = Buffer.alloc(Math.min(PART, bytes - i * PART), i + 1)
      digest.update(block)
      await file.writeFile(block)
    }
  } finally { await file.close() }
  const hash = digest.digest('hex'), start = performance.now()
  const put = () => sender('disk.put', { path, from: 'source' }), get = () => receiver('disk.get', { path, to: 'result' })
  bucket.disconnect = { method: 'PUT', n: 17 }
  await assert.rejects(put(), /中断/)
  assert.equal((await put()).sha256, hash)
  const uploaded = performance.now()
  const { items } = await receiver('disk.list', { path: '临时/' })
  assert.equal(items.find(item => item.path === path).size, bytes)
  bucket.disconnect = { method: 'GET', n: 25 }
  await assert.rejects(get(), /中断/)
  assert.equal((await get()).sha256, hash)
  const received = performance.now(), actual = createHash('sha256')
  for await (const block of createReadStream(join(root, 'two', 'result'))) actual.update(block)
  assert.equal(actual.digest('hex'), hash)
  for (const [method, lost] of [['PUT', 17], ['GET', 25]]) {
    for (let n = 1; n <= Math.ceil(bytes / PART); n++) {
      assert.equal(bucket.requests.filter(r => r.method === method && r.n === n).length, n === lost ? 2 : 1, method + ' ' + n)
    }
  }
  const { traffic } = await company.ask('disk.usage')
  assert.deepEqual(traffic, { up: bytes, down: bytes })
  assert.ok(bucket.max >= 2 && bucket.max <= 4)
  t.diagnostic(JSON.stringify({ bytes, parts: Math.ceil(bytes / PART), concurrency: bucket.max, uploadMs: Math.round(uploaded - start),
    downloadAndListMs: Math.round(received - uploaded), sha256: hash, traffic }))
})
