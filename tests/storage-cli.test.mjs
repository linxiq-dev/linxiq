import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises'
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

  // Active desktop root with dirSync: true displays the synced path instead of headless notice
  treeState.headless = false
  treeState.settings.dirSync = true
  treeState.settings.root = 'C:\\Users\\demo\\共享存储'
  await run(['status'])
  assert.ok(lines.some(l => l.includes('同步目录：C:\\Users\\demo\\共享存储（默认）')))
})

test('sharedStorage edit 与 grant 会过滤多余字段，避免触发服务端 strict 校验拒绝', async t => {
  const { sharedStorage } = await import('../products/linxiq-computer/storage/index.js')
  assert.equal(typeof sharedStorage, 'function')
  // Verify through source behavior on edit/grant payload sanitization using a local mock server
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'storage-strict-')))
  const http = await import('node:http')
  const seen = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const op = req.url.split('/').pop()
    seen.push({ op, body })
    res.setHeader('content-type', 'application/json')
    if (op === 'tree') {
      res.end(JSON.stringify({ device: 'dev-1', workspace: 'a'.repeat(64), tier: 'bridge', region: 'cn', seq: 1, items: [{ path: 'p/a.txt', size: 1, rev: 1, sha256: '0'.repeat(64), pin: [], replicas: ['dev-1'] }], wanted: [], plans: [], nodes: [] }))
      return
    }
    if (op === 'edit') {
      if ('op' in body) { res.statusCode = 400; res.end(JSON.stringify({ error: { code: 'BAD_REQUEST' } })); return }
      res.end(JSON.stringify({ path: body.path, rev: body.baseRev + 1, size: 1, sha256: '0'.repeat(64), pin: [], replicas: ['dev-1'] }))
      return
    }
    if (op === 'grant') {
      if ('op' in body) { res.statusCode = 400; res.end(JSON.stringify({ error: { code: 'BAD_REQUEST' } })); return }
      res.end(JSON.stringify({ id: 'g-strict', token: 'lxsg_ok' }))
      return
    }
    if (op === 'node' || op === 'grants') { res.end(JSON.stringify(op === 'grants' ? [] : { ok: true })); return }
    res.statusCode = 404; res.end('{}')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const s = sharedStorage({
    home: dir,
    server: () => origin,
    token: async () => 'tok',
    enabled: () => true,
    files: () => true,
    controller: async () => ({ connect: async () => { throw new Error('unused') } }),
    device: () => 'dev-1',
    check: () => true,
    open: () => {},
    service: () => {},
    system: false,
  })
  t.after(async () => {
    await s.stop()
    server.closeAllConnections()
    await new Promise(r => server.close(r))
    await rm(dir, { recursive: true, force: true })
  })
  const edited = await s.edit({ op: 'edit', action: 'delete', path: 'p/a.txt', baseRev: 1 })
  assert.equal(edited.rev, 2)
  const granted = await s.grant({ op: 'grant', workspaceId: 'p', allowedPrefixes: ['p'], write: true, maxBytes: 1024, expiresAt: Date.now() + 60000, name: 'Muse' })
  assert.equal(granted.id, 'g-strict')
  const editReq = seen.find(x => x.op === 'edit')
  const grantReq = seen.find(x => x.op === 'grant')
  assert.deepEqual(Object.keys(editReq.body).sort(), ['action', 'baseRev', 'path'])
  assert.deepEqual(Object.keys(grantReq.body).sort(), ['allowedPrefixes', 'expiresAt', 'maxBytes', 'name', 'workspaceId', 'write'])
})

test('离线时状态和列表先显示缓存提示，JSON 保持可解析', async () => {
  const stamp = Date.parse('2026-12-22T01:00:00Z')
  const tree = { device: 'example', items: [], offline: true, lastSyncedAt: stamp }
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
