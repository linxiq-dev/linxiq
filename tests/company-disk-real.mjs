/**
 * Manual, opt-in only. R2_TEST_CREDENTIALS names a JSON file with the disk.connect fields.
 * Only a fresh random subdirectory of 临时/ is used. No URLs, credential fields or raw exceptions are printed.
 */
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompany } from '../core/sdk/company/company.js'
import { diskCredentials } from '../products/linxiq-computer/company/disk-keys.js'
import { bucketClient, diskOperation } from '../products/linxiq-computer/company/disk-host.js'
import { transferDisk } from '../products/linxiq-computer/company/disk-transfer.js'

async function sum(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
const check = ok => { if (!ok) throw new Error() }
async function exercise(file) {
  const keys = diskCredentials(JSON.parse(await readFile(file, 'utf8')))
  const home = await mkdtemp(join(tmpdir(), 'company-disk-')), prefix = '临时/' + randomUUID() + '/'
  const bucket = bucketClient(keys, { home }), writes = new Set()
  const actor = { kind: 'person', user: 'example', device: 'local' }
  let core
  try {
    core = await createCompany({ file: join(home, 'company.db'), key: randomBytes(32), create: { name: '示例公司',
      owner: { user: actor.user, name: '老板' }, signer: { kind: 'device', label: '电脑甲', publicKey: 'example' } } })
    await core.handle({ actor, action: 'company.update', params: { version: 1, settings: { disk: { on: true } } } })
    for (const mb of [50, 300]) {
      const path = prefix + mb + '.bin', from = join(home, 'source'), to = join(home, 'target')
      const source = await open(from, 'w', 0o600)
      try { for (let n = 0; n < mb; n++) await source.writeFile(randomBytes(1000000)) } finally { await source.close() }
      const expected = await sum(from), controller = new AbortController()
      let started = 0, resumed = false, cut = false, timer
      const options = { home, cwd: home, company: core.id, async call(body, signal) {
        const result = await diskOperation({ company: core.id, actor, handle: request => core.handle(request), readKeys: async () => keys, home, signal }, body)
        if (body.act === 'put') started++
        if (body.act === 'parts' && result.uploaded.length) resumed = true
        return result
      } }
      writes.add(path)
      if (mb === 300) {
        const progress = join(home, 'company-disk', 'uploads', expected.slice(0, 16) + '.json')
        timer = setInterval(async () => {
          if (cut || !existsSync(progress)) return
          const saved = await readFile(progress, 'utf8').catch(() => null)
          if (saved && Object.keys(JSON.parse(saved).parts).length >= 2) { cut = true; controller.abort() }
        }, 30)
        try { await transferDisk('disk.put', { path, from }, { ...options, signal: controller.signal }); check(false) }
        catch (error) { if (!cut) throw error } finally { clearInterval(timer) }
      }
      const put = await transferDisk('disk.put', { path, from }, options)
      check(started === 1 && put.sha256 === expected && (mb !== 300 || cut && resumed))
      const page = await transferDisk('disk.list', { path: prefix }, options)
      check(page.items.some(item => item.path === path && item.size === mb * 1000000))
      const got = await transferDisk('disk.get', { path, to }, options)
      check(got.sha256 === expected && await sum(to) === expected)
    }
  } finally {
    const removed = await Promise.allSettled([...writes].map(path => bucket.call('DELETE', path)))
    await core?.close()
    await rm(home, { recursive: true, force: true })
    check(removed.every(one => one.status === 'fulfilled'))
  }
}
if (process.env.R2_TEST_CREDENTIALS) {
  try { await exercise(process.env.R2_TEST_CREDENTIALS); console.log('列、取、交、断点续传、校验和临时文件清理通过') }
  catch { console.error('公司盘实测或清理失败，请检查测试桶的临时目录'); process.exitCode = 1 }
}
