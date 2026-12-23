/**
 * Unified plugin admission hard-rejection tests:
 * Retired package IDs (`company`, `linxiq-company`) MUST be rejected across install, inspect,
 * update, rollback, on-disk scan/resolve, catalog listing/install, host start/RPC, resident
 * auto-start, and bridge access — EVEN WHEN CARRYING A VALID OFFICIAL ED25519 SIGNATURE.
 * Meanwhile, officially signed `wechat`, `mail`, and `muse` `.lxp` packages MUST keep verifying,
 * installing, listing, resolving, and loading cleanly.
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lxpBlocks, RETIRED_PLUGIN_IDS, isRetiredPluginId } from '../products/linxiq-computer/plugins/lxp.js'
import { createPluginRunner, createPluginStore, packPlugin, signPlugin } from '../products/linxiq-computer/plugins/runner.js'
import { createDistribution } from '../products/linxiq-computer/plugins/catalog.js'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { createResidents } from '../products/linxiq-computer/plugins/residents.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { checkPluginPolicy, stripRetiredPolicy } from '../products/linxiq-computer/plugins/policy.js'

const PLATFORM = `${process.platform}-${process.arch}`

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKey,
    privateKey,
    pem: publicKey.export({ type: 'spki', format: 'pem' }),
    spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}

const minimalPluginScript = id => `
import { createInterface } from 'node:readline'
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
const lines = createInterface({ input: process.stdin })
lines.on('close', () => process.exit(0))
lines.on('line', line => {
  if (!line.trim()) return
  const { id: reqId, method } = JSON.parse(line)
  if (reqId === undefined) return
  if (method === 'initialize') return send({ id: reqId, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: ${JSON.stringify(id)}, version: '1.0.0' } } })
  if (method === 'tools/list') return send({ id: reqId, result: { tools: [{ name: ${JSON.stringify(id + '_ping')}, description: 'ping', inputSchema: { type: 'object' } }] } })
  if (method === 'tools/call') return send({ id: reqId, result: { content: [{ type: 'text', text: '{"ok":true}' }] } })
  send({ id: reqId, result: {} })
})
`

/**
 * Forge a cryptographically VALID officially-signed legacy package directory and `.lxp` archive
 * for a retired plugin ID (bypassing `signPlugin`'s retired-ID guard so we truly test admission
 * against an authentic pre-retirement signed archive).
 */
function buildOfficiallySignedRetiredPackage(root, { id, version = '0.9.9', resident = false, keyId, keys }) {
  const dir = join(root, `legacy-${id}-${version}`)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    manifestVersion: 2,
    id,
    version,
    title: `Legacy ${id}`,
    runtime: 'node',
    entry: 'main.mjs',
    platforms: [PLATFORM],
    ...(resident ? { resident: { memoryMb: 200 } } : {}),
    tools: [{ name: `${id.replaceAll('-', '_')}_ping`, scope: 'read', effect: 'read' }],
    events: [],
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  const entryBytes = Buffer.from(minimalPluginScript(id), 'utf8')
  writeFileSync(join(dir, 'plugin.json'), manifestBytes)
  writeFileSync(join(dir, 'main.mjs'), entryBytes)

  const inventory = [
    ['main.mjs', createHash('sha256').update(entryBytes).digest('hex')],
    ['plugin.json', createHash('sha256').update(manifestBytes).digest('hex')],
  ]
  const payload = Buffer.from(JSON.stringify({ formatVersion: 1, keyId, files: inventory }), 'utf8')
  const signature = sign(null, payload, keys.privateKey).toString('base64')
  // Sanity-check: the cryptographic signature itself IS genuinely valid under the official key!
  assert.equal(verify(null, payload, keys.publicKey, Buffer.from(signature, 'base64')), true)

  const sigBytes = Buffer.from(JSON.stringify({ formatVersion: 1, keyId, files: inventory, signature }) + '\n', 'utf8')
  writeFileSync(join(dir, 'plugin.sig'), sigBytes)

  const lxpPath = join(root, `${id}-${version}.lxp`)
  const files = new Map([
    ['main.mjs', entryBytes],
    ['plugin.json', manifestBytes],
    ['plugin.sig', sigBytes],
  ])
  writeFileSync(lxpPath, Buffer.concat(lxpBlocks(files)))
  return { dir, lxpPath, manifest, sha256: createHash('sha256').update(readFileSync(lxpPath)).digest('hex') }
}

/** Build a normal officially-signed personal plugin (`wechat`, `mail`, `muse`) using signPlugin + packPlugin. */
function buildSignedActivePlugin(root, { id, title, version = '1.2.0', keyId, keys }) {
  const dir = join(root, `active-${id}-${version}`)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    manifestVersion: 2,
    id,
    version,
    title,
    runtime: 'node',
    entry: 'main.mjs',
    platforms: [PLATFORM],
    tools: [{ name: `${id}_ping`, scope: 'read', effect: 'read' }],
    events: [],
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(join(dir, 'main.mjs'), minimalPluginScript(id))
  signPlugin(dir, keyId, keys.keyPem)
  const lxpPath = join(root, `${id}-${version}.lxp`)
  packPlugin(dir, lxpPath)
  return { dir, lxpPath, manifest, sha256: createHash('sha256').update(readFileSync(lxpPath)).digest('hex') }
}

test('退役包 ID 硬拒绝：持合法官方签名的 company / linxiq-company 在校验、安装、更新、回滚与磁盘扫描均被拒绝', t => {
  assert.equal(isRetiredPluginId('company'), true)
  assert.equal(isRetiredPluginId('linxiq-company'), true)
  assert.equal(RETIRED_PLUGIN_IDS.has('company') && RETIRED_PLUGIN_IDS.has('linxiq-company'), true)
  assert.equal(isRetiredPluginId('wechat'), false)
  assert.equal(isRetiredPluginId('mail'), false)
  assert.equal(isRetiredPluginId('muse'), false)

  const root = mkdtempSync(join(tmpdir(), 'lx-retired-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const keys = makeKeyPair(), keyId = 'linxiq-official'
  const storeDir = join(root, 'installed')
  const store = createPluginStore({ directory: storeDir, trustedKeys: { [keyId]: keys.pem } })

  for (const id of ['company', 'linxiq-company']) {
    const pkg = buildOfficiallySignedRetiredPackage(root, { id, keyId, keys })
    assert.throws(() => store.inspect(pkg.dir), { code: 'PLUGIN_RETIRED' })
    assert.throws(() => store.inspect(pkg.lxpPath), { code: 'PLUGIN_RETIRED' })
    assert.throws(() => store.install(pkg.dir), { code: 'PLUGIN_RETIRED' })
    assert.throws(() => store.install(pkg.lxpPath), { code: 'PLUGIN_RETIRED' })

    // Simulate a pre-retirement rc.99 installation already sitting on disk (with current & previous revisions).
    const revDir = join(storeDir, id, 'revisions', 'rev-old')
    const prevDir = join(storeDir, id, 'revisions', 'rev-prev')
    mkdirSync(revDir, { recursive: true })
    mkdirSync(prevDir, { recursive: true })
    for (const file of ['plugin.json', 'main.mjs', 'plugin.sig']) {
      writeFileSync(join(revDir, file), readFileSync(join(pkg.dir, file)))
      writeFileSync(join(prevDir, file), readFileSync(join(pkg.dir, file)))
    }
    writeFileSync(join(storeDir, id, 'state.json'), JSON.stringify({ current: 'rev-old', previous: 'rev-prev' }))

    assert.throws(() => store.resolve(id), { code: 'PLUGIN_RETIRED' })
    assert.throws(() => store.rollback(id), { code: 'PLUGIN_RETIRED' })
    assert.equal(store.canRollback(id), false)
    assert.equal(store.samePublisher(id, pkg.dir), false)
    assert.equal(store.matchesArchive(id, pkg.lxpPath), false)
    assert.throws(() => createPluginRunner({ manifest: pkg.manifest, entry: join(revDir, 'main.mjs'), dataDir: join(root, 'data-' + id) }), { code: 'PLUGIN_RETIRED' })
  }

  // On-disk scan must omit retired IDs from list() so they are never discovered or loaded.
  const unavailable = []
  const listed = store.list({ onUnavailable: (id, err) => unavailable.push([id, err.code]) })
  assert.deepEqual(listed, [])
  assert.equal(listed.some(item => isRetiredPluginId(item.id)), false)
})

test('目录分发、宿主启动、升级清理、常驻自启与工具注册均硬拒绝退役包，同时微信/邮箱/Muse 正常验签装载', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lx-retired-host-'))
  let host, residents, bridge
  t.after(async () => {
    await bridge?.close().catch(() => {})
    await residents?.close().catch(() => {})
    await host?.close().catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const keys = makeKeyPair(), keyId = 'linxiq-official'

  const retiredCompany = buildOfficiallySignedRetiredPackage(root, { id: 'company', resident: true, keyId, keys })
  const retiredLong = buildOfficiallySignedRetiredPackage(root, { id: 'linxiq-company', keyId, keys })
  const wechat = buildSignedActivePlugin(root, { id: 'wechat', title: '微信', keyId, keys })
  const mail = buildSignedActivePlugin(root, { id: 'mail', title: '邮箱', keyId, keys })
  const muse = buildSignedActivePlugin(root, { id: 'muse', title: 'Muse', keyId, keys })

  const catalogEntries = [
    { id: 'company', title: 'Company', description: 'Retired', version: '0.9.9', keyId, publicKey: keys.pem, platform: PLATFORM, file: 'company-0.9.9.lxp', sha256: retiredCompany.sha256 },
    { id: 'linxiq-company', title: 'Linxiq Company', description: 'Retired', version: '0.9.9', keyId, publicKey: keys.pem, platform: PLATFORM, file: 'linxiq-company-0.9.9.lxp', sha256: retiredLong.sha256 },
    { id: 'wechat', title: '微信', description: 'WeChat', version: '1.2.0', keyId, publicKey: keys.pem, platform: PLATFORM, file: 'wechat-1.2.0.lxp', sha256: wechat.sha256 },
    { id: 'mail', title: '邮箱', description: 'Mail', version: '1.2.0', keyId, publicKey: keys.pem, platform: PLATFORM, file: 'mail-1.2.0.lxp', sha256: mail.sha256 },
    { id: 'muse', title: 'Muse', description: 'Muse', version: '1.2.0', keyId, publicKey: keys.pem, platform: PLATFORM, file: 'muse-1.2.0.lxp', sha256: muse.sha256 },
  ]
  const distribution = createDistribution({ entries: catalogEntries, folder: root, request: () => assert.fail('offline folder only') })

  // Strict policy check rejects retired IDs; startup upgrade migration strips them smoothly.
  assert.throws(() => checkPluginPolicy({ enabled: ['company'] }), /插件配置或请求无效/)
  assert.throws(() => checkPluginPolicy({ enabled: ['linxiq-company'] }), /插件配置或请求无效/)
  const stripped = stripRetiredPolicy({
    enabled: ['company', 'linxiq-company', 'wechat'],
    configs: { company: '/tmp/c', wechat: '/tmp/w' },
    bindings: { company: [{ accountId: 'a', resourceId: 'r', receiveEvents: true }], wechat: [] },
    writers: [{ pluginId: 'company', peerId: 'p', scopes: ['write'], at: '2026-12-01T00:00:00Z' }],
    rules: [
      { id: 'old-co', pluginId: 'wechat', name: 'message.received', accountId: 'a', chatId: 'c', targetId: 'company:0a1b2c3d-0000-4000-8000-000000000001', includeText: true },
      { id: 'keep-peer', pluginId: 'wechat', name: 'message.received', accountId: 'a', chatId: 'c', targetId: 'peer:agent', includeText: false },
    ],
  })
  assert.deepEqual(stripped.enabled, ['wechat'])
  assert.deepEqual(stripped.rules.map(r => r.id), ['keep-peer'])
  assert.equal(stripped.bindings.company, undefined)
  assert.equal(stripped.configs.company, undefined)
  assert.deepEqual(stripped.writers, [])

  // Host with pre-existing retired policy + on-disk retired revision starts cleanly, strips retired entries,
  // refuses retired admin/RPC calls, and installs/loads wechat, mail, muse cleanly.
  const hostDir = join(root, 'host')
  mkdirSync(hostDir, { recursive: true })
  const legacyDisk = join(hostDir, 'installed', 'company', 'revisions', 'rev-1')
  mkdirSync(legacyDisk, { recursive: true })
  for (const file of ['plugin.json', 'main.mjs', 'plugin.sig']) {
    writeFileSync(join(legacyDisk, file), readFileSync(join(retiredCompany.dir, file)))
  }
  writeFileSync(join(hostDir, 'installed', 'company', 'state.json'), JSON.stringify({ current: 'rev-1' }))
  writeFileSync(join(hostDir, 'policy.json'), JSON.stringify({
    enabled: ['company'],
    rules: [{ id: 'co-rule', pluginId: 'company', name: 'x', accountId: 'a', chatId: 'c', targetId: 'company:0a1b2c3d-0000-4000-8000-000000000001', includeText: false }],
  }))

  host = createPluginHost({ directory: hostDir, builtinKeys: { [keyId]: keys.pem }, distribution })
  await host.start()

  // Catalog hides retired packages and hard-rejects explicit install calls.
  const catalogListed = await distribution.list(host, { directory: hostDir })
  assert.deepEqual(catalogListed.items.map(item => item.id).sort(), ['mail', 'muse', 'wechat'])
  await assert.rejects(distribution.install(host, { directory: hostDir, id: 'company' }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(distribution.install(host, { directory: hostDir, id: 'linxiq-company' }), { code: 'PLUGIN_RETIRED' })

  await assert.rejects(host.admin('install', { sourceDir: retiredCompany.dir }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(host.admin('install', { sourceDir: retiredLong.lxpPath }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(host.admin('enable', { id: 'company' }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(host.admin('rollback', { id: 'company' }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(host.rpc('agent', 'plugin:company', { jsonrpc: '2.0', id: 1, method: 'tools/list' }), { code: 'PLUGIN_RETIRED' })

  // Install and enable wechat, mail, and muse from signed .lxp archives via catalog — all succeed!
  for (const id of ['wechat', 'mail', 'muse']) {
    await distribution.install(host, { directory: hostDir, id })
    await host.admin('enable', { id })
  }
  const status = await host.status()
  const activePlugins = status.plugins.filter(p => ['wechat', 'mail', 'muse'].includes(p.id))
  assert.deepEqual(activePlugins.map(p => [p.id, p.enabled, p.state]).sort(), [
    ['mail', true, 'ready'],
    ['muse', true, 'ready'],
    ['wechat', true, 'ready'],
  ])
  const described = host.description('agent').map(d => d.type).sort()
  assert.deepEqual(described, ['plugin:mail', 'plugin:muse', 'plugin:wechat'])
  assert.equal(described.includes('plugin:company'), false)

  // Residents manager must also hard-reject retired company resident packages & never auto-start them.
  const resHome = join(root, 'res-home')
  mkdirSync(resHome, { recursive: true })
  const identity = ['https://remote.example', 'me', 'pc']
  const scope = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  const preResDir = join(resHome, 'residents', scope.slice(0, 20), 'installed', 'company', 'revisions', 'rev-1')
  mkdirSync(preResDir, { recursive: true })
  for (const file of ['plugin.json', 'main.mjs', 'plugin.sig']) {
    writeFileSync(join(preResDir, file), readFileSync(join(retiredCompany.dir, file)))
  }
  writeFileSync(join(resHome, 'residents', scope.slice(0, 20), 'installed', 'company', 'state.json'), JSON.stringify({ current: 'rev-1' }))
  writeFileSync(join(resHome, 'residents', scope.slice(0, 20), 'policy.json'), JSON.stringify({ enabled: ['company'] }))

  residents = createResidents({ home: resHome, every: 60_000, identity: () => identity, keys: [{ id: keyId, spki: keys.spki }], distribution: { entries: catalogEntries, folder: root, request: () => assert.fail() } })
  await residents.sync()
  assert.equal(residents.has('company'), false)
  assert.equal(residents.running('company'), false)
  await assert.rejects(residents.serviceRequest('company', { key: 'x', serviceId: 's', method: 'GET', path: '/', actor: { kind: 'person', user: 'u' } }), { code: 'PLUGIN_RETIRED' })

  const person = userPluginSession({ home: join(root, 'person-home'), distribution })
  bridge = pluginBridge({
    session: req => residents.session(req, person),
    residents: { has: residents.has, any: residents.any, enabled: () => true },
    identity: () => identity,
    allowed: () => true,
    freshAllows: async () => true,
    isEnabled: () => true,
  })
  await assert.rejects(bridge.owner({ action: 'install', params: { sourceDir: retiredCompany.lxpPath } }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(bridge.owner({ action: 'installCatalog', params: { id: 'company' } }), { code: 'PLUGIN_RETIRED' })
  await assert.rejects(bridge.owner({ action: 'enable', params: { id: 'linxiq-company' } }), { code: 'PLUGIN_RETIRED' })
})
