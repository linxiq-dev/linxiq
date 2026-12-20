import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, open, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as crypto from '../core/sdk/remote-crypto/dist/index.js'
import { COMPANY_DISK_PART as PART, companyDiskIntentText, createCompanyDiskDevice } from '../products/linxiq-computer/company/plugin-disk.js'

const origin = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`, path = '临时/任务样例/交接.bin', tag = '"fixture-object"'
const hash = b => createHash('sha256').update(b).digest('hex')
async function fixture(t, body) {
  const root = await mkdtemp(join(tmpdir(), 'company-plugin-disk-')), spool = join(root, 'private')
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = { device: 'test-publisher', ...crypto.generateKeyPair() }, worker = { device: 'test-device', ...crypto.generateKeyPair() }
  const actor = { kind: 'agent', device: worker.device, user: 'test-user', identity: 'test-endpoint' }
  const state = { broken: -1, corrupt: false, alter: null, current: true, onData: null }
  const binding = { companyId: 'test-company', serviceId: 'test-service', actor, taskId: 'fixture-task', runId: 'fixture-run',
    publisher: { device: host.device, key: host.publicKey }, origin, current: () => state.current }
  const info = { path, size: body.length, sha256: hash(body) }, parts = Math.max(1, Math.ceil(body.length / PART))
  const plan = { ...info, upload: 'fixture-upload', state: 'uploading', partSize: PART, parts }, uploaded = new Set(), data = [], commands = []
  const sealed = new Set()
  async function call({ action, id: requestId, params }, signal) {
    assert.ok(!signal.aborted)
    const { intent, intentProof } = params
    const expected = { companyId: binding.companyId, serviceId: binding.serviceId, actor, taskId: binding.taskId, runId: binding.runId, requestId, intent, operation: action, params }
    assert.ok(crypto.verifyIdentity(worker.publicKey, companyDiskIntentText(expected), intentProof.signature))
    assert.ok(!crypto.verifyIdentity(host.publicKey, companyDiskIntentText(expected), intentProof.signature))
    assert.ok(!crypto.verifyIdentity(worker.publicKey, companyDiskIntentText({ ...expected, runId: 'another-run' }), intentProof.signature))
    commands.push({ action, requestId, params })
    if (action === 'disk.get' && params.length === undefined) return info
    if (action === 'disk.begin') {
      assert.deepEqual({ path: params.path, size: params.size, sha256: params.sha256 }, info)
      return plan
    }
    if (action === 'disk.parts') return { ...plan, uploaded: [...uploaded] }
    if (action === 'disk.complete') { assert.equal(uploaded.size, parts); return { ...plan, state: 'done' } }
    const expires = Date.now() + 60_000
    function ticket(method, headers, props, query) {
      const search = new URLSearchParams({ ...query, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Signature': '1'.repeat(64), 'X-Amz-SignedHeaders': [...Object.keys(headers), 'host'].sort().join(';') })
      return { method, headers, ...props, expiresAt: expires, url: `${origin}/fixture-bucket/${path}?${search}` }
    }
    let tickets
    if (action === 'disk.get') {
      const { offset, length } = params
      tickets = [ticket('GET', { 'if-match': tag, ...(length && { range: `bytes=${offset}-${offset + length - 1}` }) }, { offset, length })]
    } else if (action === 'disk.part') {
      assert.ok(params.parts.length <= 4)
      tickets = params.parts.map((n, i) => {
        const bytes = body.subarray((n - 1) * PART, n * PART), size = bytes.length
        assert.equal(hash(bytes), params.digests[i])
        return ticket('PUT', { 'content-length': String(size), 'x-amz-checksum-sha256': createHash('sha256').update(bytes).digest('base64') },
          { n, size }, { uploadId: 'fixture-provider-upload', partNumber: n })
      })
    } else assert.fail(`unexpected control action ${action}`)
    const from = host.device, head = { company: binding.companyId, id: `disk:${intent}:${requestId}`, expires }, envelope = { sender: from, target: worker.device, id: head.id, expires }
    const packet = { ...expected, path, size: info.size, sha256: info.sha256, upload: params.upload, origin, tickets }
    state.alter?.(packet, envelope)
    envelope.sealed = crypto.sealLetter(head, worker.publicKey, { from, privateKey: host.privateKey }, packet)
    sealed.add(envelope.sealed)
    return { ...(action === 'disk.get' ? info : { ...plan, uploaded: [...uploaded] }), dispatched: true, deviceDelivery: envelope }
  }
  const disk = (extra = {}) => createCompanyDiskDevice({ spool, crypto, identity: () => worker, async request(url, options) {
    assert.equal(new URL(url).origin, origin)
    assert.ok(!options.signal.aborted)
    state.onData?.()
    if (options.method === 'PUT') {
      const n = Number(new URL(url).searchParams.get('partNumber'))
      data.push(n)
      if (state.broken === n) throw new Error(url)
      assert.deepEqual(options.body, body.subarray((n - 1) * PART, n * PART))
      uploaded.add(n)
      return { status: 200, headers: { etag: tag }, body: Buffer.alloc(0) }
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(options.headers.range ?? ''), offset = range ? Number(range[1]) : 0, end = range ? Number(range[2]) : -1
    data.push(offset)
    if (state.broken === offset) throw new Error(url)
    const bytes = Buffer.from(body.subarray(offset, end + 1))
    if (state.corrupt) bytes.fill(7)
    return { status: range ? 206 : 200, headers: { 'content-range': `bytes ${offset}-${end}/${body.length}` }, body: bytes }
  }, ...extra })
  return { root, spool, disk, info, state, data, commands, sealed, binding, call,
    args: { binding, call, path, signal: new AbortController().signal } }
}

test('本机从已经授权的文件句柄上传，设备信封核验后才按块传，重开只补缺块', async t => {
  const contents = Buffer.alloc(PART + 17, 0x45), f = await fixture(t, contents)
  const source = await open(join(f.root, 'sample-local.bin'), 'wx+', 0o600)
  t.after(() => source.close())
  await source.writeFile(contents)
  const args = { ...f.args, operation: 'put', source }
  f.state.broken = 2
  await assert.rejects(() => f.disk().transfer(args), error => error.code === 'BROKEN' && !error.message.includes(origin))
  f.state.broken = -1
  assert.deepEqual(await f.disk().transfer(args), f.info)
  assert.equal(new Set(f.commands.filter(c => c.action === 'disk.begin').map(c => c.requestId)).size, 1)
  assert.equal(f.data.filter(n => n === 1).length, 1)
  assert.equal(f.data.filter(n => n === 2).length, 2)
  assert.equal((await readdir(f.spool)).length, 0)
})

test('本机下载按范围续传并核验完整 SHA-256，只在私有目录发布已验文件', async t => {
  const contents = Buffer.alloc(PART + 17, 0x67), f = await fixture(t, contents), args = { ...f.args, operation: 'get' }
  f.state.broken = PART
  await assert.rejects(() => f.disk().transfer(args), { code: 'BROKEN' })
  assert.ok(!(await readdir(f.spool)).some(n => n.endsWith('.file')))
  f.state.broken = -1
  const receipt = await f.disk().transfer(args)
  assert.match(receipt.fileId, /^[a-f0-9]{64}$/)
  assert.deepEqual(await readFile(join(f.spool, `${receipt.fileId}.file`)), contents)
  const reader = await f.disk().openDownload({ ...receipt, binding: f.binding, signal: f.args.signal })
  try { assert.deepEqual(await reader.readFile(), contents) } finally { await reader.close() }
  await assert.rejects(() => f.disk().openDownload({ ...receipt, binding: { ...f.binding, runId: 'next-round' }, signal: f.args.signal }), { code: 'NOT_ALLOWED' })
  assert.deepEqual(f.data, [0, PART, PART])
  assert.equal(new Set(f.commands.filter(c => c.params.offset === PART).map(c => c.requestId)).size, 1)
  assert.equal([...f.sealed].some(value => JSON.stringify(receipt).includes(value)), false)
  assert.doesNotMatch(JSON.stringify(receipt), /https:|deviceDelivery|sealed|privateKey/)
})

test('设备拒绝错设备、轮次、意图、签名路径及 R2 来源；撤权或摘要不符均不发布文件', async t => {
  const f = await fixture(t, Buffer.from('fixture')), args = { ...f.args, operation: 'get' }
  for (const alter of [
    (packet, env) => { env.target = 'other-device' },
    packet => { packet.runId = 'other-run' },
    packet => { packet.intent = 'other-intent' },
    packet => { packet.params.offset = 1 },
    packet => { packet.tickets[0].url = packet.tickets[0].url.replace('/临时/任务样例/交接.bin', '/临时/任务样例/别的.bin') },
    packet => { packet.tickets[0].url = packet.tickets[0].url.replace(origin, `https://${'b'.repeat(32)}.r2.cloudflarestorage.com`) },
  ]) {
    f.state.alter = alter
    await assert.rejects(() => f.disk().transfer(args), { code: 'NOT_ALLOWED' })
    assert.deepEqual(f.data, [])
  }
  f.state.alter = null
  f.state.onData = () => { f.state.current = false }
  await assert.rejects(() => f.disk().transfer(args), { code: 'NOT_ALLOWED' })
  f.state.current = true; f.state.onData = null; f.state.corrupt = true
  await assert.rejects(() => f.disk().transfer(args), { code: 'CHANGED' })
  assert.ok(!(await readdir(f.spool)).some(n => n.endsWith('.file')))
})

test('本机拒绝用户指定磁盘路径及符号链接暂存目录', async t => {
  const f = await fixture(t, Buffer.alloc(0)), elsewhere = join(f.root, 'outside')
  await mkdir(elsewhere)
  await symlink(elsewhere, f.spool, 'dir')
  await assert.rejects(() => f.disk().transfer({ ...f.args, operation: 'get', path: '../sample' }), { code: 'INVALID' })
  await assert.rejects(() => f.disk().transfer({ ...f.args, operation: 'get' }), { code: 'NOT_ALLOWED' })
  assert.deepEqual(f.data, []); assert.deepEqual(await readdir(elsewhere), [])
})
