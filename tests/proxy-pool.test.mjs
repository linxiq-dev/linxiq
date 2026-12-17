import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  ProxyPool,
  VAULT_ITEM,
  classifyIpRisk,
  hasStickyPlaceholder,
  instantiateStickyProxy,
  maskProxyUrl,
  parseClashYamlProxies,
  parseProxyUriToClash,
  parseSubscriptionText,
} from '../products/linxiq-computer/proxy-pool.js'
import { MihomoGateway, ensureMihomoBinary, MIHOMO_MANIFEST, MIHOMO_VERSION } from '../products/linxiq-computer/mihomo-gateway.js'
import { KERNEL_MANIFEST } from '../products/linxiq-computer/fingerprint-kernel.js'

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
