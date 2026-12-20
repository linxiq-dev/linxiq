import assert from 'node:assert/strict'
import test from 'node:test'
import https from 'node:https'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localKeeper } from '../products/linxiq-computer/vault.js'
import { createDiskKeys } from '../products/linxiq-computer/company/disk-keys.js'
import { diskOperation, measureDisk, bucketClient, presign } from '../products/linxiq-computer/company/disk-host.js'
import { diskRequest, PART } from '../products/linxiq-computer/company/disk-transfer.js'
import { openCompany, until } from './company-bench.mjs'
import { cloud, opened, USER } from './company-cloud.mjs'
import { fakeR2, sha } from './fixtures/fake-r2.mjs'

test('公司盘通过 CONNECT 代理时发出的 Host 与签名一致，不额外带 :80', async t => {
  const original = https.request, seen = []
  t.mock.method(https, 'request', (url, options) => {
    // Inspect Node's actual HTTP headers, without opening a connection to the host or the proxy.
    assert.equal(typeof options.createConnection, 'function')
    const request = original(url, { ...options, createConnection: () => undefined })
    seen.push(request.getHeader('host'))
    request.on('error', () => {})
    request.destroy()
    throw new Error('stop before sending')
  })
  const proxy = new URL('http://127.0.0.1:3128')
  for (const host of ['example.com', 'example.com:8443']) {
    await assert.rejects(diskRequest('https://' + host + '/bucket', { proxy }), { code: 'BROKEN' })
  }
  assert.deepEqual(seen, ['example.com', 'example.com:8443'])
})

test('公司盘钥匙只在公司本机封存，单拿文件、换公司或换电脑打不开', async t => {
  const home = mkdtempSync(join(tmpdir(), 'disk-')), folder = join(home, 'co'), { keys } = await fakeR2(t)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const open = home => createDiskKeys({ home, keeper: localKeeper({ home, platform: 'linux' }) })
  await open(home).keep(folder, 'co', keys)
  const doc = readFileSync(join(folder, 'disk.json'), 'utf8')
  for (const value of Object.values(keys)) assert.ok(!doc.includes(value) && !doc.includes(Buffer.from(value).toString('base64url')))
  assert.deepEqual(await open(home).take(folder, 'co'), keys)
  for (const [dir, name] of [[home, 'bad'], [join(home, 'other'), 'co']]) await assert.rejects(open(dir).take(folder, name), { code: 'BAD_KEY' })
  await assert.rejects(open(home).keep(folder, 'co', { ...keys, endpoint: 'http://example.com' }), { code: 'INVALID' })
})

test('窗口只能在本机接通，别的电脑按人列目录，普通请求不能伪造来源，重开后重新量桶', async t => {
  const c = cloud(t), desk = c.computer('desk'), laptop = c.computer('lap'), r2 = await fakeR2(t)
  r2.seed('临时/一', Buffer.from('hello'))
  await desk.start(); await laptop.start()
  const company = await opened(c, desk), args = { company, keys: r2.keys }
  await desk.ask(company, 'company.update', { version: 1, settings: { disk: { on: true } } })
  await assert.rejects(laptop.call('home.disk.connect', args), { code: 'ELSEWHERE' })
  for (const agent of [false, true]) await assert.rejects(desk.linxiq.device({ op: 'home.disk.connect', ...args }, { user: USER, agent, person: true }), { code: 'INVALID' })
  await assert.rejects(desk.linxiq.here.connectDisk(company, { user: USER, person: true, agent: true }, r2.keys), { code: 'NOT_ALLOWED' })
  await assert.rejects(desk.ask(company, 'disk.allow', { op: 'get', path: '临时/一' }, { via: 'linxiq' }), { code: 'NOT_ALLOWED' })
  assert.deepEqual(await desk.call('home.disk.connect', args), { connected: true })
  const usage = async () => (await desk.ask(company, 'disk.usage')).stored
  await until('刚接通量一次', async () => (await usage()).bytes === 5)
  const page = await laptop.call('home.disk.list', { company, path: '临时/' })
  assert.equal(page.items[0].path, '临时/一')
  assert.equal((await desk.ask(company, 'disk.log')).items[0].device, 'lap')
  for (const text of [desk.file(company + '/disk.json'), JSON.stringify([...c.vault]), JSON.stringify(desk.sent), JSON.stringify(desk.logs)]) assert.ok(!text.includes(r2.keys.secretAccessKey))
  await desk.stop()
  r2.seed('临时/二', Buffer.from('!'))
  await desk.start()
  await until('开张再量', async () => (await usage().catch(() => ({})))?.bytes === 6)
})

test('独立校验 SigV4，三小时整失效，改键、方法、元数据、签名都不行，交付锁拒绝覆盖和删除', async t => {
  const r2 = await fakeR2(t), path = "交付/未归项目/LX-1/你 &%+?#'().txt", now = Date.now()
  const body = Buffer.from('sample'), headers = { 'x-amz-meta-sha256': sha(body) }
  const link = presign(r2.keys, 'PUT', path, { headers, at: now })
  assert.equal(link.expires, Math.floor(now / 1000) * 1000 + 10800000)
  const send = (url, method = 'PUT', data = headers) => diskRequest(url, { method, headers: data, body })
  assert.equal((await send(link.url)).status, 200)
  assert.equal((await send(link.url)).status, 412)
  assert.equal((await diskRequest(presign(r2.keys, 'DELETE', path).url, { method: 'DELETE' })).status, 403)
  for (const url of [link.url.replace('.txt', 'a.txt'), link.url + 'f']) assert.equal((await send(url)).status, 403)
  assert.equal((await send(link.url, 'POST')).status, 403)
  assert.equal((await send(link.url, 'PUT', { 'x-amz-meta-sha256': sha('bad') })).status, 403)
  const get = presign(r2.keys, 'GET', path, { at: now })
  r2.now = () => link.expires - 1
  assert.deepEqual((await diskRequest(get.url)).body, body)
  r2.now = () => link.expires
  assert.equal((await diskRequest(get.url)).status, 403)
  r2.now = () => now + 31 * 86400000
  assert.equal((await diskRequest(presign(r2.keys, 'DELETE', path, { at: r2.now() }).url, { method: 'DELETE' })).status, 204)
})

test('先问公司再动桶，按真实大小卡流量，列全桶翻页计量，分块能列和放弃，托管公司不签', async t => {
  const f = await openCompany(t), r2 = await fakeR2(t, { pageSize: 1 })
  const options = { company: f.id, actor: { kind: 'person', user: 'olive', device: 'desk' }, handle: f.handle, readKeys: async () => r2.keys }
  const path = '临时/一<&', run = p => diskOperation(options, { path, ...p })
  await assert.rejects(diskOperation({ hosted: true }, {}), { code: 'ELSEWHERE' })
  await assert.rejects(run({ act: 'get' }), { code: 'NOT_ALLOWED' })
  assert.equal(r2.requests.length, 0)
  await f.ask('company.update', { version: 1, settings: { disk: { on: true, trafficBytes: 3 } } })
  r2.seed(path, Buffer.from('1234')); r2.seed('临时/二', Buffer.from('hello'))
  await measureDisk(bucketClient(r2.keys), f.tell)
  assert.equal((await f.ask('disk.usage')).stored.bytes, 9)
  const first = await run({ act: 'list', path: '临时/' })
  assert.equal(first.items[0].path, path)
  assert.equal((await run({ act: 'list', path: '临时/', continuation: first.more })).items[0].path, '临时/二')
  await assert.rejects(run({ act: 'get' }), { code: 'LIMIT' })
  assert.equal((await f.ask('disk.log')).items[0].state, 'refused')
  await f.ask('company.update', { version: 2, settings: { disk: { trafficBytes: null } } })
  const { upload, parts } = await run({ act: 'put', size: PART + 1, sha256: sha('example') })
  assert.equal(Object.keys(parts).length, 2)
  await diskRequest(parts[2], { method: 'PUT', body: Buffer.from('a') })
  const got = await run({ act: 'parts', upload, want: [1] })
  assert.equal(got.uploaded[0].n, 2)
  await assert.rejects(run({ act: 'parts', upload, path: '临时/二', want: [1] }), { code: 'INVALID' })
  await assert.rejects(run({ act: 'parts', upload, want: [3] }), { code: 'INVALID' })
  await assert.rejects(run({ act: 'done', upload, parts: [] }), { code: 'INVALID' })
  await run({ act: 'abort', upload })
  assert.equal(r2.uploads.size, 0)
})

test('导入公司盘只认官方地址和本机窗口，取消不联网，不披露钥匙，不替老板批准收费', async t => {
  const { Readable, Writable } = await import('node:stream')
  const { importKeys } = await import('../products/linxiq-computer/company/disk-import.js')
  const account = 'a'.repeat(32), endpoint = 'https://' + account + '.r2.cloudflarestorage.com'
  const keys = { endpoint, bucket: 'example-bucket', accessKeyId: 'example-id', secretAccessKey: 'example-test-secret' }
  assert.equal(importKeys(keys).account, account)
  for (const patch of [{ account: 'b'.repeat(32) }, { endpoint: 'https://example.com' }, { expires: '2020-01-01' }, { endpoint: endpoint + '/other' }]) {
    assert.throws(() => importKeys({ ...keys, ...patch }), { code: 'INVALID' })
  }
  const c = cloud(t), pc = c.computer('desk'), other = c.computer('other')
  await pc.start(); await other.start()
  const company = await opened(c, pc), offer = { op: 'offerDisk', which: company, keys }, requests = []
  const ask = () => pc.linxiq.command(offer, {})
  const card = () => until('本机确认', () => [...pc.windows.values()].find(x => x.id.startsWith('company-disk-')))
  await assert.rejects(other.linxiq.command(offer, {}), { code: 'NOT_FOUND' })
  await assert.rejects(pc.linxiq.device({ ...offer, company }, { user: USER, person: true }), { code: 'INVALID' })
  let status = 403
  t.mock.method(https, 'request', (url, options) => {
    requests.push({ method: options.method, host: url.host })
    const req = new Writable({ write(_chunk, _encoding, done) { done() }, final(done) {
      const response = Readable.from([Buffer.from('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>')])
      this.emit('response', Object.assign(response, { statusCode: status, headers: {} }))
      done()
    } })
    req.setTimeout = () => {}
    return req
  })
  const cancelled = ask(), prompt = await card()
  assert.match(prompt.text, /example-bucket/)
  assert.ok(!JSON.stringify(prompt).includes(keys.secretAccessKey))
  await assert.rejects(ask(), { code: 'BUSY' })
  prompt.heard({ turn: 2, button: '接入并开启' })
  prompt.closed()
  await assert.rejects(cancelled, { code: 'CANCELLED' })
  assert.equal(requests.length, 0)
  const refused = ask()
  ;(await card()).heard({ turn: 1, button: '接入并开启' })
  await assert.rejects(refused, { code: 'BROKEN' })
  assert.equal((await pc.ask(company, 'company.get')).settings.disk.on, false)
  status = 200
  // The owner may have enabled the switch before importing any credentials.
  const first = await pc.ask(company, 'company.get')
  await pc.ask(company, 'company.update', { version: first.version, settings: { disk: { on: true, trafficBytes: 123456 } } })
  const connected = ask()
  ;(await card()).heard({ turn: 1, button: '接入并开启' })
  assert.deepEqual(await connected, { connected: true, enabled: true, listed: true, objects: 0, bytes: 0 })
  const { settings } = await pc.ask(company, 'company.get')
  assert.equal(settings.disk.on, true)
  assert.equal(settings.disk.trafficBytes, 123456)
  assert.equal(settings.disk.charge, 'ask')
  assert.ok(requests.every(r => r.method === 'GET' && r.host === new URL(endpoint).host))
  await assert.rejects(ask(), { code: 'TAKEN' })
  assert.ok(!JSON.stringify([pc.logs, pc.sent, [...c.vault]]).includes(keys.secretAccessKey))
})
