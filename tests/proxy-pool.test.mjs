import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import http from 'node:http'
import {
  ProxyPool,
  VAULT_ITEM,
  classifyIpRisk,
  checkSourceInput,
  sanitizeSource,
  fetchSubscriptionText,
  hasStickyPlaceholder,
  instantiateStickyProxy,
  maskProxyUrl,
  parseClashYamlProxies,
  parseProxyUriToClash,
  parseSubscriptionText,
} from '../products/linxiq-computer/proxy-pool.js'
import { MihomoGateway, ensureMihomoBinary, isOwnMihomoCommand, MIHOMO_MANIFEST, MIHOMO_VERSION } from '../products/linxiq-computer/mihomo-gateway.js'
import { KERNEL_MANIFEST } from '../products/linxiq-computer/fingerprint-kernel.js'

test('订阅分享格式在保存前拒绝，列表仅展示服务域名，错误不回显令牌', () => {
  const input = { name: '办公网络', kind: 'subscription' }
  for (const value of ['sub://PRIVATE', '  SuB://PRIVATE  ', 'https://bad url']) {
    assert.throws(() => checkSourceInput({ ...input, url: value }), problem =>
      problem.message.includes('原始订阅网址') && !problem.message.includes('PRIVATE'))
  }
  assert.throws(() => checkSourceInput({ ...input, kind: 'uri-list', content: 'sub://PRIVATE' }), /分享链接/)
  const url = 'https://user:PRIVATE@proxy.example.test/private/PRIVATE?token=PRIVATE#PRIVATE'
  const ready = checkSourceInput({ ...input, url })
  assert.equal(ready.url, url)
  const row = sanitizeSource({ ...ready, lastError: 'HTTP 401 ' + url })
  assert.equal(row.maskedUrl, 'https://proxy.example.test')
  assert.match(row.lastError, /HTTP 401/)
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE/)
})

function fakeVault() {
  const store = new Map()
  return {
    store,
    async status() { return { enabled: true, open: true } },
    async read(item) { return { value: store.get(item) ?? null } },
    async update(item, fn) { const next = fn(store.get(item) ?? null); store.set(item, next); return next },
  }
}

test('parses multi-protocol URIs, Base64 subscriptions, and Clash YAML (flow + block)', () => {
  const vless = parseProxyUriToClash('vless://11111111-2222-3333-4444-555555555555@jp.example.com:443?security=reality&sni=www.microsoft.com&pbk=PUBKEY&sid=abcd&type=tcp#%F0%9F%87%AF%F0%9F%87%B5%20Tokyo-01')
  assert.equal(vless.type, 'vless')
  assert.equal(vless.server, 'jp.example.com')
  assert.equal(vless.port, 443)
  assert.equal(vless['reality-opts']['public-key'], 'PUBKEY')
  assert.match(vless.name, /Tokyo-01/)

  const trojan = parseProxyUriToClash('trojan://secretpass@hk.example.com:8443?sni=hk.example.com&type=ws&path=/ws#HK-01')
  assert.equal(trojan.type, 'trojan')
  assert.equal(trojan.password, 'secretpass')
  assert.equal(trojan['ws-opts'].path, '/ws')

  const vmessObj = Buffer.from(JSON.stringify({ ps: 'SG-01', add: 'sg.example.com', port: '443', id: 'uuid-1', aid: '0', tls: 'tls', net: 'ws', path: '/v', host: 'cdn.example.com' })).toString('base64')
  const vmess = parseProxyUriToClash(`vmess://${vmessObj}`)
  assert.equal(vmess.type, 'vmess')
  assert.equal(vmess.tls, true)
  assert.equal(vmess['ws-opts'].headers.Host, 'cdn.example.com')

  const colon4 = parseProxyUriToClash('1.2.3.4:8000:user1:pass:with:colon')
  assert.equal(colon4.type, 'http')
  assert.equal(colon4.username, 'user1')
  assert.equal(colon4.password, 'pass:with:colon')

  const yaml = [
    'port: 7890',
    'proxies:',
    '  - { name: "台湾614 中继", type: trojan, server: tw.example.com, port: 443, password: "p1", sni: tw.example.com }',
    '  - name: "美国633 中继"',
    '    type: vless',
    '    server: us.example.com',
    '    port: 8443',
    '    uuid: u-1',
    '    tls: true',
    '    ws-opts:',
    '      path: /ws',
    'proxy-groups:',
    '  - name: PROXY',
  ].join('\n')
  const parsed = parseClashYamlProxies(yaml)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].server, 'tw.example.com')
  assert.equal(parsed[1]['ws-opts'].path, '/ws')

  const b64 = Buffer.from('socks5://u:p@1.1.1.1:1080#NodeA\nhttp://2.2.2.2:8080#NodeB').toString('base64')
  assert.equal(parseSubscriptionText(b64).length, 2)
})

test('sticky templates instantiate unique sessions and ISP risk classifies residential vs datacenter', () => {
  const tpl = 'http://user-country-jp-session-{session}:secret@gate.res.example:9000'
  assert.equal(hasStickyPlaceholder(tpl), true)
  const a = instantiateStickyProxy(tpl)
  const b = instantiateStickyProxy(tpl)
  assert.notEqual(a, b)
  assert.equal(maskProxyUrl(a).includes('secret'), false)
  assert.equal(classifyIpRisk('Chunghwa Telecom Co., Ltd.', '台湾614'), 'residential')
  assert.equal(classifyIpRisk('GTHost LLC', 'US-01'), 'datacenter')
  assert.equal(classifyIpRisk('Some ISP', '香港307 中继 IDC'), 'datacenter')
})

test('ProxyPool syncs to AccountVault encrypted item, deduplicates endpoints, and masks secrets from Agents', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-proxy-pool-'))
  try {
    const vault = fakeVault()
    const subBody = [
      'proxies:',
      '  - { name: "台湾614 中继", type: trojan, server: tw.example.com, port: 443, password: "super-secret-password" }',
      '  - { name: "台湾614 别名", type: trojan, server: tw.example.com, port: 443, password: "super-secret-password" }',
      '  - { name: "日本623 家宽", type: vless, server: jp.example.com, port: 443, uuid: "super-secret-uuid" }',
    ].join('\n')
    const pool = new ProxyPool({ home, vault: () => vault, device: () => 'example-pc', fetchText: async () => subBody })

    const src = await pool.addSource({ name: '主力订阅', bucket: 'residential', kind: 'subscription', url: 'https://user:topsecret@sub.example.com/clash' })
    assert.equal(src.maskedUrl.includes('topsecret'), false)
    assert.equal(vault.store.has(VAULT_ITEM), true)

    const synced = await pool.syncSource(src.id)
    assert.equal(synced[0].ok, true)
    assert.equal(synced[0].nodes, 2) // deduplicated identical physical endpoint

    const nodes = await pool.listNodes()
    assert.equal(nodes.length, 2)
    assert.equal(JSON.stringify(nodes).includes('super-secret'), false)
    const tw = nodes.find(n => n.country === 'TW')
    assert.equal(tw.timezone, 'Asia/Taipei')
    assert.equal(tw.lang, 'zh-TW')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('MihomoGateway leases distinct loopback ports, hot-swaps upstream without restart, and stops when idle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-mihomo-gw-'))
  try {
    const pool = new ProxyPool({ home, device: () => 'example-pc' })
    const src = await pool.addSource({
      name: '测试节点',
      bucket: 'residential',
      kind: 'uri-list',
      content: [
        'socks5://u:p@10.0.0.1:1080#TW-01',
        'socks5://u:p@10.0.0.2:1080#TW-02',
        'socks5://u:p@10.0.0.3:1080#JP-01',
      ].join('\n'),
    })
    await pool.syncSource(src.id)
    const nodes = await pool.listNodes()
    const tw1 = nodes.find(n => n.name === 'TW-01')
    const tw2 = nodes.find(n => n.name === 'TW-02')
    const jp1 = nodes.find(n => n.name === 'JP-01')
    await pool.recordProbe(tw1.id, { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'Chunghwa Telecom', latencyMs: 120 })
    await pool.recordProbe(tw2.id, { ok: true, exitIp: '198.51.100.113', ipv4: '198.51.100.113', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'Chunghwa Telecom', latencyMs: 150 })
    await pool.recordProbe(jp1.id, { ok: true, exitIp: '203.0.113.242', ipv4: '203.0.113.242', country: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo', isp: 'NTT', latencyMs: 110 })

    let spawnCount = 0, killedCount = 0
    const apiCalls = []
    const fakeSpawn = () => {
      spawnCount++
      const proc = Object.assign(new EventEmitter(), { exitCode: null, kill() { this.exitCode = 0; killedCount++; this.emit('exit', 0) } })
      return proc
    }
    const fakeFetch = async (url, init = {}) => {
      apiCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body })
      return { ok: true, status: 204 }
    }
    let probeCounter = 0
    const fakeProbe = async () => {
      probeCounter++
      if (probeCounter === 1) return { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 95 }
      if (probeCounter === 2) return { ok: true, exitIp: '203.0.113.242', ipv4: '203.0.113.242', hasIpv6Drift: false, country: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo', lang: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9', isp: 'NTT', latencyMs: 88 }
      return { ok: true, exitIp: '198.51.100.113', ipv4: '198.51.100.113', hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 110 }
    }

    const gw = new MihomoGateway({ home, pool, binary: () => '/fake/mihomo', probe: fakeProbe, spawnProc: fakeSpawn, fetchApi: fakeFetch })
    assert.equal(gw.status().running, false)

    const l1 = await gw.lease({ ownerId: 'browser:agent-1', country: 'TW' })
    const l2 = await gw.lease({ ownerId: 'browser:agent-2', country: 'JP' })
    assert.equal(spawnCount, 1) // single Mihomo process serves both ports (2nd lease hot-reloaded via PUT /configs)
    assert.notEqual(l1.port, l2.port)
    assert.equal(l1.exitIp, '192.0.2.11')
    assert.equal(l2.exitIp, '203.0.113.242')

    const cfg = JSON.parse(readFileSync(gw.configFile, 'utf8'))
    assert.equal(cfg.ipv6, false)
    assert.deepEqual(cfg.rules, ['MATCH,REJECT'])
    assert.equal(cfg.listeners.length, 2)

    // Hot-swap l1 to another TW node WITHOUT restarting Mihomo or changing l1.port
    const swapped = await gw.rebind(l1.leaseId, { sameCountry: true })
    assert.equal(swapped.port, l1.port)
    assert.equal(swapped.exitIp, '198.51.100.113')
    assert.equal(spawnCount, 1)
    assert.ok(apiCalls.some(c => c.method === 'PUT' && c.url.includes('/proxies/SLOT_')))

    // Release both -> Mihomo stops cleanly (zero idle RAM)
    await gw.release(l1.leaseId)
    assert.equal(gw.status().running, true)
    await gw.release(l2.leaseId)
    assert.equal(gw.status().running, false)
    assert.equal(killedCount, 1)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

/** The pinned assets, with the SHA-256 of what a test serves in place of one. */
const serving = (target, data) => ({ ...MIHOMO_MANIFEST.assets, [target]: { ...MIHOMO_MANIFEST.assets[target], sha256: createHash('sha256').update(data).digest('hex') } })

test('ensureMihomoBinary downloads & extracts pinned release for .gz and .zip targets', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mihomo-dl-test-'))
  const prevEnv = process.env.LINXIQ_MIHOMO_BIN
  delete process.env.LINXIQ_MIHOMO_BIN
  try {
    // 1. Unix .gz target (darwin-arm64)
    const unixHome = join(home, 'unix')
    const fakePayload = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 37 + 13) & 0xff))
    let seenUrl = ''
    const unixBin = await ensureMihomoBinary(unixHome, {
      platform: 'darwin',
      arch: 'arm64',
      assets: serving('darwin-arm64', gzipSync(fakePayload)),
      download: async (url, out) => {
        seenUrl = url
        writeFileSync(out, gzipSync(fakePayload))
      },
    })
    assert.ok(seenUrl.includes(`mihomo-darwin-arm64-${MIHOMO_VERSION}.gz`))
    assert.deepEqual(readFileSync(unixBin), fakePayload)

    // 2. Windows .zip target (win32-x64)
    const winHome = join(home, 'win')
    let seenWinUrl = ''
    const winBin = await ensureMihomoBinary(winHome, {
      platform: 'win32',
      arch: 'x64',
      assets: serving('win32-x64', Buffer.alloc(256, 0x50)),
      download: async (url, out) => {
        seenWinUrl = url
        writeFileSync(out, Buffer.alloc(256, 0x50))
      },
      extractZip: async (_archive, destDir) => {
        writeFileSync(join(destDir, 'mihomo-windows-amd64.exe'), 'FAKE-PE')
      },
    })
    assert.ok(seenWinUrl.includes(`mihomo-windows-amd64-${MIHOMO_VERSION}.zip`))
    assert.equal(readFileSync(winBin, 'utf8'), 'FAKE-PE')
  } finally {
    if (prevEnv !== undefined) process.env.LINXIQ_MIHOMO_BIN = prevEnv
    rmSync(home, { recursive: true, force: true })
  }
})

test('a download that is not the pinned one is never unpacked: replaced, broken off or missing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mihomo-pin-test-'))
  const prevEnv = process.env.LINXIQ_MIHOMO_BIN
  delete process.env.LINXIQ_MIHOMO_BIN
  try {
    const real = gzipSync(Buffer.alloc(4096, 7))
    for (const served of [gzipSync(Buffer.from('another program')), real.subarray(0, real.length - 4), null]) {
      let unpacked = 0
      const run = platform => ensureMihomoBinary(home, {
        platform, arch: 'x64', assets: serving(`${platform}-x64`, real),
        download: async (_url, out) => { if (served) writeFileSync(out, served) },
        extractZip: async () => { unpacked++ },
      })
      await assert.rejects(run('linux'), { code: 'DOWNLOAD_MISMATCH' })
      await assert.rejects(run('win32'), { code: 'DOWNLOAD_MISMATCH' })
      assert.equal(unpacked, 0)
      assert.deepEqual(readdirSync(join(home, 'bin')), [], 'nothing of it stays')
    }
    // The right one, after that: it is not remembered as failed.
    const bin = await ensureMihomoBinary(home, { platform: 'linux', arch: 'x64', assets: serving('linux-x64', real), download: async (_url, out) => writeFileSync(out, real) })
    assert.ok(existsSync(bin))
  } finally {
    if (prevEnv !== undefined) process.env.LINXIQ_MIHOMO_BIN = prevEnv
    rmSync(home, { recursive: true, force: true })
  }
})

test('every program fetched on demand has its version in the address and a SHA-256 of its own', () => {
  for (const { version, assets } of [MIHOMO_MANIFEST, KERNEL_MANIFEST]) {
    const sums = Object.values(assets).map(({ url, sha256 }) => {
      assert.ok(url.startsWith('https://github.com/') && url.includes(version), url)
      assert.match(sha256, /^[0-9a-f]{64}$/, url)
      return sha256
    })
    assert.equal(new Set(sums).size, sums.length)
  }
})

async function makePoolWithTwoNodes(home) {
  const pool = new ProxyPool({ home, device: () => 'example-pc' })
  const src = await pool.addSource({
    name: '测试节点',
    bucket: 'residential',
    kind: 'uri-list',
    content: 'socks5://u:p@192.0.2.1:1080#TW-01\nsocks5://u:p@192.0.2.2:1080#JP-01',
  })
  await pool.syncSource(src.id)
  const [n1, n2] = await pool.listNodes()
  await pool.recordProbe(n1.id, { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'Chunghwa Telecom', latencyMs: 80 })
  await pool.recordProbe(n2.id, { ok: true, exitIp: '192.0.2.22', ipv4: '192.0.2.22', country: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo', isp: 'NTT', latencyMs: 90 })
  return { pool, n1, n2 }
}

test('A1: MihomoGateway.status() only checks findBinary and never triggers download when binary is missing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a1-status-'))
  try {
    const { pool } = await makePoolWithTwoNodes(home)
    let downloadCalls = 0
    const gw = new MihomoGateway({
      home,
      pool,
      findBinary: () => null,
      binary: async () => { downloadCalls++; return '/fake/mihomo' },
    })
    const st = gw.status()
    assert.equal(st.binaryFound, false)
    assert.equal(st.running, false)
    assert.equal(downloadCalls, 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('A1: download failure/timeout causes no unhandledRejection and subsequent lease succeeds', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a1-fail-'))
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    const { pool } = await makePoolWithTwoNodes(home)
    let attempt = 0
    const gw = new MihomoGateway({
      home,
      pool,
      findBinary: () => null,
      binary: async () => {
        attempt++
        if (attempt === 1) throw new Error('curl: (28) Operation timed out after 90000 milliseconds')
        return '/fake/mihomo'
      },
      spawnProc: () => Object.assign(new EventEmitter(), { pid: 42001, exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async () => ({ ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 80 }),
      inspectPid: async () => '',
    })

    await assert.rejects(gw.lease({ ownerId: 'browser:agent-a1', country: 'TW' }), /timed out/)
    await new Promise(r => setTimeout(r, 20))
    assert.equal(unhandled.length, 0)
    assert.equal(gw.status().running, false)

    const okLease = await gw.lease({ ownerId: 'browser:agent-a1', country: 'TW' })
    assert.equal(okLease.exitIp, '192.0.2.11')
    assert.equal(gw.status().leaseCount, 1)
    await gw.release(okLease.leaseId)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    rmSync(home, { recursive: true, force: true })
  }
})

test('A1: slow download runs outside serial queue so release() is not blocked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a1-serial-'))
  try {
    const { pool } = await makePoolWithTwoNodes(home)
    let releaseDownload
    let downloadStarted = false
    const slowBinary = new Promise(resolve => { releaseDownload = resolve })

    const gw = new MihomoGateway({
      home,
      pool,
      findBinary: () => null,
      binary: async () => { downloadStarted = true; return slowBinary },
      spawnProc: () => Object.assign(new EventEmitter(), { pid: 42002, exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async () => ({ ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 80 }),
      inspectPid: async () => '',
    })

    // Seed an existing lease entry whose daemon died (proc === null), then start a slow lease that triggers download.
    gw.leases.set('lease_existing', { leaseId: 'lease_existing', ownerId: 'browser:agent-old', port: 18099, group: 'SLOT_lease_existing', nodeId: 'n', clashName: 'n', node: { id: 'n', name: 'N', bucket: 'residential' }, backups: [], exit: null, createdAt: Date.now() })

    const pendingLease = gw.lease({ ownerId: 'browser:agent-new', country: 'TW' })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(downloadStarted, true)

    // release() must complete immediately without waiting for slowBinary!
    const t0 = Date.now()
    const rel = await gw.release('lease_existing')
    const elapsed = Date.now() - t0
    assert.equal(rel.released, true)
    assert.ok(elapsed < 1000, `release waited ${elapsed}ms behind download`)

    releaseDownload('/fake/mihomo')
    const leased = await pendingLease
    assert.equal(leased.exitIp, '192.0.2.11')
    await gw.release(leased.leaseId)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('A2: MihomoGateway persists leases across restart and cleans only its own orphan mihomo process', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a2-orphan-'))
  try {
    const { pool, n1 } = await makePoolWithTwoNodes(home)
    const killedPids = []
    const procCommands = new Map()

    const makeGw = () => new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      findBinary: () => '/fake/mihomo',
      spawnProc: (bin, args) => {
        const pid = 51000 + procCommands.size + 1
        procCommands.set(pid, `${bin} ${args.join(' ')}`)
        return Object.assign(new EventEmitter(), { pid, exitCode: null, kill() { this.exitCode = 0; procCommands.delete(pid); this.emit('exit', 0) } })
      },
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async () => ({ ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 80 }),
      inspectPid: async pid => procCommands.get(pid) ?? '',
      killPid: pid => { killedPids.push(pid); procCommands.delete(pid) },
    })

    const gw1 = makeGw()
    const leased = await gw1.lease({ ownerId: 'browser:agent-a20001', nodeId: n1.id })
    const orphanPid = gw1.proc.pid
    assert.ok(existsSync(gw1.pidFile))
    assert.ok(existsSync(gw1.leasesFile))
    assert.equal(gw1.savedLease('browser:agent-a20001').port, leased.port)
    assert.equal(gw1.savedLease('browser:agent-a20001').nodeId, n1.id)

    // Simulate crash: linxiq exits abruptly without releasing lease or killing mihomo (pidFile & leasesFile stay on disk)
    const gw2 = makeGw()
    const cleaned = await gw2.cleanupOrphan()
    assert.equal(cleaned.cleaned, true)
    assert.equal(cleaned.pid, orphanPid)
    assert.deepEqual(killedPids, [orphanPid])
    assert.equal(existsSync(gw2.pidFile), false)

    // Verify safety: a stale PID pointing to the user's OWN Clash/Mihomo config is NEVER killed!
    const userClashPid = 62222
    procCommands.set(userClashPid, 'C:\\Program Files\\Clash Verge\\verge-mihomo.exe -f C:\\Users\\me\\.config\\clash\\config.yaml')
    writeFileSync(gw2.pidFile, JSON.stringify({ version: 1, pid: userClashPid, configFile: gw2.configFile }))
    assert.equal(isOwnMihomoCommand(procCommands.get(userClashPid), gw2.configFile), false)
    const refused = await gw2.cleanupOrphan()
    assert.equal(refused.cleaned, false)
    assert.equal(refused.reason, 'mismatch')
    assert.equal(killedPids.includes(userClashPid), false)

    // Persisted lease is still intact for reconnect recovery on exact port & nodeId
    const saved = gw2.savedLease('browser:agent-a20001')
    assert.equal(saved.port, leased.port)
    assert.equal(saved.nodeId, n1.id)
    const recovered = await gw2.lease({ ownerId: 'browser:agent-a20001', nodeId: saved.nodeId, port: saved.port, strictPort: true })
    assert.equal(recovered.port, leased.port)
    assert.equal(recovered.nodeId, n1.id)

    // Explicit release removes persisted lease
    await gw2.release('browser:agent-a20001')
    assert.equal(gw2.savedLease('browser:agent-a20001'), null)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('A7: fetchSubscriptionText honors frontProxy and surfaces readable HTTP 403 error detail', async () => {
  const subYaml = 'proxies:\n  - { name: "JP-01", type: socks5, server: 192.0.2.50, port: 1080 }\n'
  const originServer = http.createServer((req, res) => {
    if (req.headers['x-via-mock-proxy'] === '1') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(subYaml)
    } else {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'AUTH_FAIL，IP鉴权失败，请先登陆', code: 'AUTH_FAIL' }))
    }
  })
  const proxyServer = http.createServer((req, res) => {
    // Forward proxy: attach marker header to simulate allowed proxy exit IP
    const target = new URL(req.url)
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: req.method,
      headers: { ...req.headers, 'x-via-mock-proxy': '1' },
    }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers)
      upRes.pipe(res)
    })
    upstream.on('error', err => { res.writeHead(502); res.end(err.message) })
    req.pipe(upstream)
  })

  await new Promise(resolve => originServer.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
  const originPort = originServer.address().port
  const proxyPort = proxyServer.address().port
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a7-sub-'))

  try {
    const subUrl = `http://127.0.0.1:${originPort}/sub`
    const proxyUrl = `http://127.0.0.1:${proxyPort}`

    // 1. Direct fetch gets 403 and preserves readable JSON error detail instead of bare "HTTP 403"
    await assert.rejects(
      fetchSubscriptionText(subUrl, { env: {}, platform: 'linux' }),
      err => err.message.includes('HTTP 403') && err.message.includes('AUTH_FAIL'),
    )

    // 2. ProxyPool.syncSource passes src.frontProxy -> routes through proxy -> 200 OK & parses node
    const pool = new ProxyPool({ home, device: () => 'example-pc' })
    const src = await pool.addSource({
      name: '需要前置代理的订阅',
      bucket: 'airport',
      kind: 'subscription',
      url: subUrl,
      frontProxy: proxyUrl,
    })
    const synced = await pool.syncSource(src.id)
    assert.equal(synced[0].ok, true)
    assert.equal(synced[0].nodes, 1)
    const nodes = await pool.listNodes()
    assert.equal(nodes[0].name, 'JP-01')
  } finally {
    originServer.close()
    proxyServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})
