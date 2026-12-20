import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { callCompany } from '../products/linxiq-computer/company-tool.js'
import { diskOperation } from '../products/linxiq-computer/company/disk-host.js'
import { diskProxy, diskWindow, PART, transferDisk } from '../products/linxiq-computer/company/disk-transfer.js'
import { openCompany } from './company-bench.mjs'
import { fakeR2, sha } from './fixtures/fake-r2.mjs'

async function setup(t, speed = 1e9) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'disk-'))), cwd = join(home, 'work')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(cwd)
  const config = join(home, 'settings.json')
  writeFileSync(config, JSON.stringify({ keep: 42, companyDisk: { upBytesPerSec: speed } }))
  const remote = await fakeR2(t), company = await openCompany(t)
  await company.ask('company.update', { version: 1, settings: { disk: { on: true } } })
  const actor = { kind: 'person', user: 'olive', device: 'desk' }, history = []
  const options = { home, cwd, company: company.id, call(body, signal) {
    history.push(body.act)
    return diskOperation({ company: company.id, actor, handle: company.handle, readKeys: async () => remote.keys, signal }, body)
  } }
  const path = '临时/样本.bin', source = join(cwd, 'source'), target = join(cwd, 'target')
  const put = () => transferDisk('disk.put', { from: source, path }, options)
  const get = () => transferDisk('disk.get', { to: target, path }, options)
  return { home, config, cwd, source, target, remote, company, actor, options, path, put, get, history }
}

test('小文件只交一次，按范围取回核对，空文件也能往返，窗口下载后才打开', async t => {
  const f = await setup(t)
  for (const body of [Buffer.from('样本内容'), Buffer.alloc(0)]) {
    writeFileSync(f.source, body)
    assert.deepEqual(await f.put(), { path: f.path, size: body.length, sha256: sha(body) })
    assert.deepEqual(await f.get(), { path: f.target, size: body.length, sha256: sha(body) })
    assert.deepEqual(readFileSync(f.target), body)
  }
  assert.equal(f.remote.requests.filter(r => r.method === 'PUT').length, 2)
  assert.deepEqual(f.remote.requests.filter(r => r.method === 'GET').map(r => r.range), ['bytes=0-11'])
  const { items } = await f.company.ask('disk.log')
  assert.equal(items.length, 4)
  assert.ok(items.every(row => row.state === 'done'))
  const opened = []
  const window = diskWindow({ home: f.home, downloads: f.cwd, openUrl: path => opened.push(path),
    where: { get: async () => ({ place: {} }), send: (company, op, body) => { assert.equal(op, 'disk'); return f.options.call(body) } } })
  await window['disk.open']({ company: f.company.id, path: f.path })
  assert.deepEqual(opened, [join(f.cwd, '样本.bin')])
})

test('大文件并行交，第二块断开，从桶列出的已传块继续，进度文件不含链接', async t => {
  const f = await setup(t), body = Buffer.alloc(2 * PART + 7, 0x62)
  body[PART] = 1; body[2 * PART] = 2
  writeFileSync(f.source, body)
  f.remote.disconnect = { method: 'PUT', n: 2 }
  await assert.rejects(f.put(), /中断/)
  const file = join(f.home, 'company-disk', 'uploads', sha(body).slice(0, 16) + '.json')
  const info = readFileSync(file, 'utf8')
  assert.doesNotMatch(info, /https?:|X-Amz-|example-secret/)
  assert.ok(JSON.parse(info).parts['1'])
  assert.ok(f.remote.max >= 2 && f.remote.max <= 4)
  await f.put()
  assert.ok(!existsSync(file))
  assert.equal(f.remote.uploads.size, 0)
  assert.equal(f.history.filter(a => a === 'put').length, 1)
  assert.equal(f.remote.requests.filter(r => r.method === 'PUT' && r.n === 1).length, 1)
  assert.equal(f.remote.requests.filter(r => r.method === 'PUT' && r.n === 2).length, 2)
  assert.equal(sha(f.remote.objects.get(f.path).body), sha(body))
  assert.equal((await f.company.ask('disk.usage')).traffic.up, body.length)
  assert.equal((await f.company.ask('disk.log')).items.filter(x => x.op === 'put' && x.state === 'done').length, 1)
})

test('按范围并行取，断开保留本地块，接着取只补缺的，过期重签', async t => {
  const f = await setup(t), body = Buffer.alloc(PART + 4096, 0x71)
  f.remote.seed(f.path, body)
  f.remote.disconnect = { method: 'GET', n: 2 }
  await assert.rejects(f.get(), /中断/)
  assert.ok(existsSync(f.target + '.linxiq-part') && existsSync(f.target + '.linxiq-part.json'))
  f.remote.expire = 'GET'
  assert.equal((await f.get()).sha256, sha(body))
  assert.equal(f.remote.requests.filter(r => r.method === 'GET' && r.n === 1).length, 1)
  assert.ok(f.remote.max >= 2)
  assert.ok(!existsSync(f.target + '.linxiq-part'))
  assert.equal(f.history.filter(a => a === 'get').length, 3)
  assert.equal((await f.company.ask('disk.usage')).traffic.down, body.length)
  assert.equal(sha(readFileSync(f.target)), sha(body))
})

test('交小文件、交分块遇到 403 重新要链接，第一次大文件量上行且保留原有设置', async t => {
  const f = await setup(t, null)
  for (const size of [100, PART + 1]) {
    writeFileSync(f.source, Buffer.alloc(size))
    f.remote.expire = 'PUT'
    assert.equal((await f.put()).size, size)
  }
  assert.equal(f.history.filter(a => a === 'put').length, 3)
  assert.ok(f.history.includes('parts'))
  const saved = JSON.parse(readFileSync(f.config))
  assert.equal(saved.keep, 42)
  assert.ok(saved.companyDisk.upBytesPerSec > 0)
})

test('取回校验失败会删除坏块并且只重取一次，第二次仍坏不替换原文件', async t => {
  const f = await setup(t)
  f.remote.seed(f.path, Buffer.from('正确'))
  f.remote.corrupt = 1
  await f.get()
  assert.equal(f.history.filter(a => a === 'get').length, 2)
  f.remote.corrupt = 2
  await assert.rejects(f.get(), /校验码/)
  assert.equal(f.history.filter(a => a === 'get').length, 4)
  assert.equal(readFileSync(f.target, 'utf8'), '正确')
  assert.ok(!existsSync(f.target + '.linxiq-part'))
})

test('上行按六成限速，承认 HTTPS_PROXY、NO_PROXY 和本机公司盘代理端口', async t => {
  const f = await setup(t, 1024 * 1024), length = 600 * 1024
  writeFileSync(f.source, Buffer.alloc(length))
  const start = performance.now()
  await f.put()
  const elapsed = performance.now() - start
  assert.ok(elapsed >= 920 && elapsed < 2200, `${elapsed} ms`)
  const env = { HTTPS_PROXY: 'http://127.0.0.1:12345' }
  assert.equal(diskProxy(f.home, 'https://example.com', env).port, '12345')
  assert.equal(diskProxy(f.home, 'https://example.com', { ...env, NO_PROXY: 'example.com' }), undefined)
  mkdirSync(join(f.home, 'mihomo-gateway'))
  writeFileSync(join(f.home, 'mihomo-gateway', 'leases.json'), JSON.stringify({ leases: { 'company-disk': { port: 12346 } } }))
  assert.equal(diskProxy(f.home, 'https://example.com', env).port, '12346')
})

test('Agent 工具只返回目录、位置和校验码，拒绝越界、冒充内部动作、托管和离线，失败也不泄露链接', async t => {
  const f = await setup(t)
  await f.company.hire('甲', { by: 'online', identity: 'example-agent' })
  Object.assign(f.actor, { kind: 'agent', identity: 'example-agent' })
  const one = { id: f.company.id, online: true }, companies = { home: f.home, list: async () => [one], disk: (_, body) => f.options.call(body) }
  const run = async (action, params = {}) => {
    const answer = await callCompany({ action: 'disk.' + action, path: f.path, ...params }, { companies, cwd: f.cwd, desk: { peek: async () => ({}) } })
    assert.doesNotMatch(JSON.stringify(answer), /https?:|X-Amz-|example-secret|example-key-id/)
    return answer
  }
  const body = Buffer.from('小文件')
  writeFileSync(f.source, body)
  assert.equal(JSON.parse((await run('put', { from: f.source })).content[0].text).sha256, sha(body))
  assert.equal(JSON.parse((await run('list', { path: '临时/' })).content[0].text).items[0].size, body.length)
  assert.equal(JSON.parse((await run('get')).content[0].text).path, join(f.cwd, '公司盘', f.path))
  for (const op of ['allow', 'report', 'stored', 'parts', 'done', 'abort']) assert.ok((await run(op)).isError)
  assert.ok((await run('put', { from: f.config })).isError)
  assert.ok((await run('get', { to: '../outside' })).isError)
  if (process.platform !== 'win32') {
    symlinkSync(f.home, join(f.cwd, 'link'))
    assert.ok((await run('get', { to: 'link/outside' })).isError)
  }
  one.online = false
  assert.match((await run('get')).content[0].text, /不在线/)
  one.hosted = true
  assert.match((await run('get')).content[0].text, /托管/)
  one.online = true; one.hosted = false
  companies.disk = async () => { throw new Error('网络错误 https://example.com/?X-Amz-Signature=bad') }
  assert.ok((await run('get')).isError)
})

test('无头版命令沿用 JSON 入口，设备只用专用操作，携带派活身份，不进待发箱', async t => {
  const { diskCommand } = await import('../products/linxiq-computer/agent-cli/disk.js')
  const { createAgentCompanies } = await import('../products/linxiq-computer/company/agent.js')
  const f = await setup(t), messages = [], home = join(f.home, 'agents', 'demo')
  mkdirSync(home, { recursive: true })
  const companies = createAgentCompanies({ home,
    server: async () => ({ items: [{ id: f.company.id, label: '示例公司', place: { device: 'desk', online: true } }] }),
    async connect(device) {
      assert.equal(device, 'desk')
      return { rpc: async (method, body) => { messages.push({ method, ...body }); return f.options.call(body) } }
    }, drop() {},
  })
  assert.equal(companies.home, f.home)
  const invoke = async (...args) => {
    const request = await diskCommand([...args, '--as', 'demo'])
    assert.equal(request.as, undefined)
    const out = await callCompany(request, { companies, cwd: f.cwd, desk: { peek: async () => ({}) }, mine: async () => ({ company: f.company.id, run: 'r1.example' }) })
    assert.ok(!out.isError, out.content[0].text)
    return JSON.parse(out.content[0].text)
  }
  writeFileSync(f.source, 'hello')
  assert.equal((await invoke('put', 'source', f.path)).size, 5)
  assert.equal((await invoke('list', '--path', '临时/')).items.length, 1)
  assert.equal((await invoke('get', f.path, '--to', 'target')).sha256, sha('hello'))
  assert.ok(messages.length >= 5)
  for (const message of messages) {
    assert.equal(message.method, 'link.company')
    assert.equal(message.op, 'disk')
    assert.equal(message.as, 'agent')
    assert.equal(message.run, 'r1.example')
    assert.equal(message.company, f.company.id)
  }
  await companies.close()
})

test('桶已完成分块但回执丢失，按原记录和校验码确认，不重新传', async t => {
  const f = await setup(t)
  writeFileSync(f.source, Buffer.alloc(PART + 1, 7))
  f.remote.dropCompletion = true
  await assert.rejects(f.put(), /中断/)
  assert.equal(f.remote.uploads.size, 0)
  assert.equal((await f.put()).size, PART + 1)
  assert.equal(f.remote.requests.filter(r => r.method === 'PUT').length, 2)
  assert.equal((await f.company.ask('disk.log')).items.find(row => row.op === 'put').state, 'done')
})

test('MCP 在应用打开的工作目录里取交，不读写隐藏文件', async t => {
  const f = await setup(t), folders = [f.cwd], workspace = async () => folders
  f.remote.seed(f.path, Buffer.from('测试'))
  const options = { ...f.options, cwd: f.home, workspace }
  const { path } = await transferDisk('disk.get', { path: f.path }, options)
  assert.equal(path, join(f.cwd, '公司盘', f.path))
  await assert.rejects(transferDisk('disk.put', { path: f.path, from: '.env' }, options), /隐藏文件/)
  await assert.rejects(transferDisk('disk.get', { path: f.path, to: '.config/test' }, options), /隐藏文件/)
  assert.ok(!existsSync(join(f.cwd, '.config')))
})
