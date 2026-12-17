import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowsers, agentLaunchArgs } from '../products/linxiq-computer/agent-browsers.js'
import { FINGERPRINT_KERNEL_VERSION } from '../products/linxiq-computer/fingerprint-kernel.js'
import { ProxyPool } from '../products/linxiq-computer/proxy-pool.js'
import { MihomoGateway } from '../products/linxiq-computer/mihomo-gateway.js'

function fakeExtensionSource(dir) {
  const src = join(dir, 'ext-src')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'linxiq', version: '0.10.4' }))
  writeFileSync(join(src, 'background.js'), '// ok')
  return src
}

test('fingerprint Agent browser generates deterministic seed, Chrome brand, geo alignment, and safe RAM flags', () => {
  const args = agentLaunchArgs({
    brand: 'fingerprint',
    data: 'C:\\data\\p1',
    extension: 'C:\\ext\\p1',
    window: false,
    display: 'headless',
    network: { mode: 'proxy', url: 'http://127.0.0.1:18001' },
    fingerprint: { seed: 2094583647, windowSize: '1440,900' },
    geo: { timezone: 'Asia/Taipei', lang: 'zh-TW' },
  })
  assert.ok(args.includes('--load-extension=C:\\ext\\p1'))
  assert.ok(args.includes('--silent-debugger-extension-api'))
  assert.ok(args.includes('--fingerprint=2094583647'))
  assert.ok(args.includes('--fingerprint-brand=Chrome'))
  assert.ok(args.includes(`--fingerprint-brand-version=${FINGERPRINT_KERNEL_VERSION}`))
  assert.ok(args.includes('--timezone=Asia/Taipei'))
  assert.ok(args.includes('--lang=zh-TW'))
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:18001'))
  assert.ok(args.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.ok(args.includes('--headless=new'))
  assert.ok(args.includes('--js-flags=--max-old-space-size=384'))
  // Never emit flags that break anti-detect or show Chromium unsupported-flag infobar
  assert.ok(!args.some(a => a.startsWith('--host-resolver-rules')))
  assert.ok(!args.includes('--disable-gpu'))
  assert.ok(!args.includes('--single-process'))
})

test('AgentBrowsers integrates MihomoGateway pool lease, hot-swap switchIp, cold stop, and keepalive protection', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-fp-agent-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const pool = new ProxyPool({ home, device: () => 'example-pc' })
    const src = await pool.addSource({
      name: 'TW家宽池',
      bucket: 'residential',
      kind: 'uri-list',
      content: 'socks5://u:p@10.0.0.1:1080#TW-01\nsocks5://u:p@10.0.0.2:1080#TW-02',
    })
    await pool.syncSource(src.id)
    const [n1, n2] = await pool.listNodes()
    await pool.recordProbe(n1.id, { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'Chunghwa Telecom', latencyMs: 80 })
    await pool.recordProbe(n2.id, { ok: true, exitIp: '198.51.100.113', ipv4: '198.51.100.113', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'Chunghwa Telecom', latencyMs: 90 })

    let probeSeq = 0
    const gw = new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      spawnProc: () => Object.assign(new EventEmitter(), { exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async () => {
        probeSeq++
        const ip = probeSeq === 1 ? '192.0.2.11' : '198.51.100.113'
        return { ok: true, exitIp: ip, ipv4: ip, hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 85 }
      },
    })

    const running = new Set()
    const launched = []
    let devSetupCalled = 0
    let nowMs = 1_000_000

    const browsers = new AgentBrowsers({
      home,
      token: () => 'tok',
      connected: id => running.has(id),
      waitFor: async id => running.has(id),
      installed: brand => ['edge', 'fingerprint'].includes(brand),
      source: () => extSrc,
      setup: async () => { devSetupCalled++ },
      launch: (brand, args) => { launched.push({ brand, args }); const id = browsers.list().find(p => args.some(a => a.includes(p.id)))?.browser; if (id) running.add(id) },
      kill: async dataDir => { for (const p of browsers.list()) if (dataDir.includes(p.id)) running.delete(p.browser) },
      now: () => nowMs,
      proxyGateway: gw,
    })

    // Daily create without brand still defaults to Edge (100% backward compatible)
    const daily = browsers.create({ name: '日常工作' })
    assert.equal(daily.brand, 'edge')
    assert.equal(daily.fingerprint, undefined)

    // Fingerprint create gets persisted seed, pool network, headless & keepalive
    const fp = browsers.create({
      name: 'Muse-TW-1',
      brand: 'fingerprint',
      display: 'headless',
      network: { mode: 'pool', country: 'TW', bucket: 'residential' },
      keepalive: { enabled: true, url: 'https://muse.ai', minIntervalSec: 300, maxIntervalSec: 900 },
      idleCloseMinutes: 5,
    })
    assert.equal(fp.brand, 'fingerprint')
    assert.ok(Number.isInteger(fp.fingerprint.seed) && fp.fingerprint.seed > 0)

    const opened = await browsers.open(fp.id)
    assert.equal(opened.connected, true)
    assert.equal(devSetupCalled, 0) // fingerprint kernel skips Edge dev-mode CDP ceremony
    assert.ok(launched[0].args.includes(`--fingerprint=${fp.fingerprint.seed}`))
    assert.ok(launched[0].args.includes('--timezone=Asia/Taipei'))
    assert.ok(launched[0].args.includes('--headless=new'))
    assert.equal(gw.status().leaseCount, 1)

    // Hot-swap IP WITHOUT restarting browser
    const swapped = await browsers.switchIp(fp.id, { sameCountry: true })
    assert.equal(swapped.restarted, false)
    assert.equal(swapped.exit.ip, '198.51.100.113')
    assert.equal(launched.length, 1)

    // Keepalive profile is NOT reaped even after idleCloseMinutes elapses
    nowMs += 10 * 60_000
    assert.deepEqual(await browsers.reapIdle(), [])
    assert.equal(running.has(fp.browser), true)

    // Explicit stop moves profile to cold state and releases Mihomo lease
    const stopped = await browsers.stop(fp.id)
    assert.equal(stopped.running, false)
    assert.equal(gw.status().leaseCount, 0)
    assert.equal(gw.status().running, false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
