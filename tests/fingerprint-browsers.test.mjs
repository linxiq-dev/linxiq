import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowsers, agentLaunchArgs, killDataFolder, normalizeWindowBounds } from '../products/linxiq-computer/agent-browsers.js'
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
    geo: { timezone: 'Asia/Taipei', lang: 'en-US', acceptLanguage: 'en-US,en;q=0.9' },
  })
  assert.ok(args.includes('--load-extension=C:\\ext\\p1'))
  assert.ok(args.includes('--silent-debugger-extension-api'))
  assert.ok(args.includes('--fingerprint=2094583647'))
  assert.ok(args.includes('--fingerprint-brand=Chrome'))
  assert.ok(args.includes(`--fingerprint-brand-version=${FINGERPRINT_KERNEL_VERSION}`))
  assert.ok(args.includes('--timezone=Asia/Taipei'))
  assert.ok(args.includes('--lang=en-US'))
  assert.ok(args.includes('--accept-lang=en-US,en'))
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
      installed: brand => brand === 'fingerprint',
      source: () => extSrc,
      setup: async () => { devSetupCalled++ },
      launch: (brand, args) => { launched.push({ brand, args }); const id = browsers.list().find(p => args.some(a => a.includes(p.id)))?.browser; if (id) running.add(id) },
      kill: async dataDir => { for (const p of browsers.list()) if (dataDir.includes(p.id)) running.delete(p.browser) },
      now: () => nowMs,
      proxyGateway: gw,
    })

    // 1.0 has one Agent browser mode: an omitted brand also selects the fingerprint kernel.
    const daily = browsers.create({ name: '日常工作' })
    assert.equal(daily.brand, 'fingerprint')
    assert.ok(Number.isInteger(daily.fingerprint.seed) && daily.fingerprint.seed > 0)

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
    assert.equal(devSetupCalled, 1) // Chromium 148+ fingerprint kernel runs one-time developer-mode setup to prevent DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION on restart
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

test('A3: visible fingerprint browser starts directly with window (no --no-startup-window or 12s fallback)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a3-visible-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const directArgs = agentLaunchArgs({
      brand: 'fingerprint',
      data: 'C:\\data\\vis',
      extension: 'C:\\ext\\vis',
      window: false,
      display: 'visible',
      fingerprint: { seed: 123456, windowSize: '1280,800' },
    })
    assert.equal(directArgs.includes('--no-startup-window'), false)
    assert.equal(directArgs.at(-1), 'about:blank')
    assert.ok(directArgs.some(a => a.includes('TabGroupsSaveV2')))

    const running = new Set()
    const launched = []
    const logs = []
    const waitTimeouts = []
    const browsers = new AgentBrowsers({
      home,
      token: () => 'tok',
      connected: id => running.has(id),
      waitFor: async (id, ms) => { waitTimeouts.push(ms); return running.has(id) },
      installed: brand => brand === 'fingerprint',
      source: () => extSrc,
      setup: async () => {},
      launch: (brand, args) => {
        launched.push({ brand, args })
        const id = browsers.list().find(p => args.some(a => a.includes(p.id)))?.browser
        if (id) running.add(id)
      },
      log: line => logs.push(line),
    })

    const fp = browsers.create({ name: 'Visible-Test', brand: 'fingerprint' })
    const res = await browsers.open(fp.id, { window: false })
    assert.equal(res.connected, true)
    assert.equal(launched.length, 1)
    assert.equal(launched[0].args.includes('--no-startup-window'), false)
    assert.equal(launched[0].args.at(-1), 'about:blank')
    assert.equal(waitTimeouts[0], 30_000)
    assert.equal(logs.some(l => l.includes('did not stay without a window')), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('A4: Windows killDataFolder closes windows gracefully first, then background processes, and force-kills only on timeout', async () => {
  // Case 1: exits after CloseMainWindow -> no taskkill, no Stop-Process -Force
  const calls1 = []
  let stage1 = 0
  const res1 = await killDataFolder('C:\\data\\p1', {
    platform: 'win32',
    gracefulMs: 60,
    bgGraceMs: 60,
    pollMs: 10,
    exec: async (bin, args) => {
      const cmd = args.join(' ')
      calls1.push({ bin, cmd })
      if (cmd.includes('CloseMainWindow')) { stage1 = 1; return '' }
      if (cmd.includes('Select-Object') || cmd.includes('$($_.ProcessId)')) return stage1 === 0 ? '1001\tchrome.exe --user-data-dir=C:\\data\\p1\n' : ''
      return ''
    },
  })
  assert.deepEqual(res1, { graceful: true, forced: false })
  assert.ok(calls1.some(c => c.cmd.includes('CloseMainWindow')))
  assert.equal(calls1.some(c => c.bin === 'taskkill.exe'), false)
  assert.equal(calls1.some(c => c.cmd.includes('Stop-Process')), false)

  // Case 2: background MV3 extension keeps root proc alive after CloseMainWindow -> taskkill /PID (no /F) ends it cleanly
  const calls2 = []
  let bgKilled = false
  const res2 = await killDataFolder('C:\\data\\p2', {
    platform: 'win32',
    gracefulMs: 30,
    bgGraceMs: 60,
    pollMs: 10,
    exec: async (bin, args) => {
      const cmd = args.join(' ')
      calls2.push({ bin, cmd })
      if (bin === 'taskkill.exe') { bgKilled = true; return '' }
      if (cmd.includes('$($_.ProcessId)')) return bgKilled ? '' : '2001\tchrome.exe --user-data-dir=C:\\data\\p2\n2002\tchrome.exe --type=renderer --user-data-dir=C:\\data\\p2\n'
      return ''
    },
  })
  assert.deepEqual(res2, { graceful: true, forced: false })
  const tk = calls2.find(c => c.bin === 'taskkill.exe')
  assert.ok(tk && tk.cmd.includes('/PID 2001') && !tk.cmd.includes('/F'))
  assert.equal(calls2.some(c => c.cmd.includes('Stop-Process')), false)

  // Case 3: hung process refuses to exit -> Stop-Process -Force runs ONLY after timeouts expire
  const calls3 = []
  const res3 = await killDataFolder('C:\\data\\p3', {
    platform: 'win32',
    gracefulMs: 25,
    bgGraceMs: 25,
    pollMs: 10,
    exec: async (bin, args) => {
      const cmd = args.join(' ')
      calls3.push({ bin, cmd })
      if (cmd.includes('$($_.ProcessId)')) return '3001\tchrome.exe --user-data-dir=C:\\data\\p3\n'
      return ''
    },
  })
  assert.deepEqual(res3, { graceful: false, forced: true })
  assert.ok(calls3.some(c => c.cmd.includes('CloseMainWindow')))
  assert.ok(calls3.some(c => c.bin === 'taskkill.exe'))
  assert.ok(calls3.some(c => c.cmd.includes('Stop-Process') && c.cmd.includes('-Force')))
})

test('A4 & A2: AgentBrowsers saves/restores windowBounds on graceful stop and restores Mihomo lease on reconnect', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-a4-a2-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const pool = new ProxyPool({ home, device: () => 'example-pc' })
    const src = await pool.addSource({ name: 'Pool', bucket: 'residential', kind: 'uri-list', content: 'socks5://u:p@192.0.2.1:1080#TW-01' })
    await pool.syncSource(src.id)
    const [n1] = await pool.listNodes()
    await pool.recordProbe(n1.id, { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'Chunghwa Telecom', latencyMs: 80 })

    const makeGw = () => new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      findBinary: () => '/fake/mihomo',
      spawnProc: () => Object.assign(new EventEmitter(), { pid: 55001, exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async () => ({ ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'Chunghwa Telecom', latencyMs: 80 }),
      inspectPid: async () => '',
    })

    const running = new Set()
    const launched = []
    let gracefulCalled = 0
    const gw1 = makeGw()
    const makeBrowsers = gw => new AgentBrowsers({
      home,
      token: () => 'tok',
      connected: id => running.has(id),
      waitFor: async id => running.has(id),
      installed: brand => brand === 'fingerprint',
      source: () => extSrc,
      setup: async () => {},
      launch: (brand, args) => {
        launched.push({ brand, args })
        const id = browsers1.list().find(p => args.some(a => a.includes(p.id)))?.browser
        if (id) running.add(id)
      },
      gracefulClose: async () => {
        gracefulCalled++
        return { closing: true, count: 1, bounds: { left: 160, top: 90, width: 1120, height: 760, state: 'normal' } }
      },
      kill: async dataDir => { for (const p of browsers1.list()) if (dataDir.includes(p.id)) running.delete(p.browser) },
      proxyGateway: gw,
    })

    const browsers1 = makeBrowsers(gw1)
    const fp = browsers1.create({ name: 'Bounds-Test', brand: 'fingerprint', network: { mode: 'pool', country: 'TW', bucket: 'residential' } })
    await browsers1.open(fp.id)
    const originalPort = browsers1.find(fp.id).exit.port

    // Simulate linxiq restart while browser stays running (extension reconnects) -> restoreNetwork restores exact port & nodeId
    const gw2 = makeGw()
    const browsers2 = makeBrowsers(gw2)
    assert.equal(gw2.status().leaseCount, 0)
    const restored = await browsers2.restoreNetwork(fp.browser)
    assert.equal(restored.port, originalPort)
    assert.equal(restored.nodeId, n1.id)
    assert.equal(gw2.status().leaseCount, 1)

    // Graceful stop captures windowBounds and persists them; next open passes --window-position & --window-size
    await browsers2.stop(fp.id)
    assert.equal(gracefulCalled, 1)
    assert.deepEqual(normalizeWindowBounds(browsers2.find(fp.id).windowBounds), { left: 160, top: 90, width: 1120, height: 760, state: 'normal' })
    await browsers2.open(fp.id)
    const reopenArgs = launched.at(-1).args
    assert.ok(reopenArgs.includes('--window-position=160,90'))
    assert.ok(reopenArgs.includes('--window-size=1120,760'))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Fixed IP pinning: each pinned profile gets an exclusive node, aligns timezone to IP, uses uniform English lang, and fails closed if pinned node disappears', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-pin-ip-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const pool = new ProxyPool({ home, device: () => 'example-pc' })
    const src = await pool.addSource({
      name: 'JP-Nodes',
      bucket: 'residential',
      kind: 'uri-list',
      content: 'socks5://u:p@192.0.2.10:1080#JP-01\nsocks5://u:p@192.0.2.11:1080#JP-02',
    })
    await pool.syncSource(src.id)
    const [n1, n2] = await pool.listNodes()
    await pool.recordProbe(n1.id, { ok: true, exitIp: '192.0.2.10', ipv4: '192.0.2.10', country: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo', isp: 'NTT', latencyMs: 60 })
    await pool.recordProbe(n2.id, { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', country: 'JP', city: 'Osaka', timezone: 'Asia/Tokyo', isp: 'KDDI', latencyMs: 70 })

    const makeGw = () => new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      spawnProc: () => Object.assign(new EventEmitter(), { exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async port => {
        const lease = [...gw.leases.values()].find(l => l.port === port)
        const ip = lease?.nodeId === n2.id ? '192.0.2.11' : '192.0.2.10'
        return { ok: true, exitIp: ip, ipv4: ip, hasIpv6Drift: false, country: 'JP', city: 'Tokyo', timezone: 'Asia/Tokyo', lang: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9', isp: 'NTT', latencyMs: 65 }
      },
    })

    let gw = makeGw()
    const running = new Set()
    const launched = []
    const browsers = new AgentBrowsers({
      home,
      token: () => 'tok',
      connected: id => running.has(id),
      waitFor: async id => running.has(id),
      installed: brand => brand === 'fingerprint',
      source: () => extSrc,
      setup: async () => {},
      launch: (brand, args) => {
        launched.push({ brand, args })
        const id = browsers.list().find(p => args.some(a => a.includes(p.id)))?.browser
        if (id) running.add(id)
      },
      kill: async dataDir => { for (const p of browsers.list()) if (dataDir.includes(p.id)) running.delete(p.browser) },
      proxyGateway: gw,
    })

    const p1 = browsers.create({ name: 'Pin-1', brand: 'fingerprint', network: { mode: 'pool', country: 'JP', bucket: 'residential', pinNode: true } })
    const p2 = browsers.create({ name: 'Pin-2', brand: 'fingerprint', network: { mode: 'pool', country: 'JP', bucket: 'residential', pinNode: true } })

    await browsers.open(p1.id)
    await browsers.open(p2.id)

    const saved1 = browsers.find(p1.id)
    const saved2 = browsers.find(p2.id)
    // Distinct exclusive pinned nodes
    assert.ok(saved1.network.nodeId)
    assert.ok(saved2.network.nodeId)
    assert.notEqual(saved1.network.nodeId, saved2.network.nodeId)

    // Aligned timezone (Asia/Tokyo) + uniform English language (en-US)
    assert.ok(launched[0].args.includes('--timezone=Asia/Tokyo'))
    assert.ok(launched[0].args.includes('--lang=en-US'))
    assert.ok(launched[0].args.includes('--accept-lang=en-US,en'))

    // Cold stop & reopen preserves exact pinned nodeId
    await browsers.stop(p1.id)
    await browsers.open(p1.id)
    assert.equal(browsers.find(p1.id).exit.nodeId, saved1.network.nodeId)

    // Remove source so pinned node disappears -> restoreNetwork must FAIL CLOSED (no silent IP drift)
    await pool.removeSource(src.id)
    gw = makeGw()
    browsers.proxyGateway = gw
    await assert.rejects(() => browsers.restoreNetwork(p2.browser), err => err?.code === 'PROXY_PINNED_NODE_UNAVAILABLE' || err?.code === 'PROXY_NO_NODE')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('switchIp updates pinned expectedExitIp & country, supports cold rebind, and rebind rolls back on unreachable probe', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-switchip-fix-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const pool = new ProxyPool({ home, device: () => 'example-pc' })
    const src = await pool.addSource({
      name: 'TW-US-Nodes',
      bucket: 'residential',
      kind: 'uri-list',
      content: [
        'socks5://u:p@192.0.2.1:1080#TW-01',
        'socks5://u:p@192.0.2.2:1080#TW-02',
        'socks5://u:p@192.0.2.3:1080#TW-DEAD',
      ].join('\n'),
    })
    await pool.syncSource(src.id)
    const [n1, n2, nDead] = await pool.listNodes()
    await pool.recordProbe(n1.id, { ok: true, exitIp: '192.0.2.11', ipv4: '192.0.2.11', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'HiNet', latencyMs: 60 })
    await pool.recordProbe(n2.id, { ok: true, exitIp: '198.51.100.22', ipv4: '198.51.100.22', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'HiNet', latencyMs: 70 })
    await pool.recordProbe(nDead.id, { ok: true, exitIp: '203.0.113.33', ipv4: '203.0.113.33', country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', isp: 'HiNet', latencyMs: 80 })

    let n2CurrentIp = '198.51.100.22'
    const gw = new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      spawnProc: () => Object.assign(new EventEmitter(), { exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async port => {
        const lease = [...gw.leases.values()].find(l => l.port === port)
        if (lease?.nodeId === nDead.id) return { ok: false, error: '节点不可达' }
        const ip = lease?.nodeId === n2.id ? n2CurrentIp : '192.0.2.11'
        return { ok: true, exitIp: ip, ipv4: ip, hasIpv6Drift: false, country: 'TW', city: 'Taipei', timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9', isp: 'HiNet', latencyMs: 65 }
      },
    })

    const running = new Set()
    const browsers = new AgentBrowsers({
      home,
      token: () => 'tok',
      connected: id => running.has(id),
      waitFor: async id => running.has(id),
      installed: brand => brand === 'fingerprint',
      source: () => extSrc,
      setup: async () => {},
      launch: (_brand, args) => {
        const id = browsers.list().find(p => args.some(a => a.includes(p.id)))?.browser
        if (id) running.add(id)
      },
      kill: async dataDir => { for (const p of browsers.list()) if (dataDir.includes(p.id)) running.delete(p.browser) },
      proxyGateway: gw,
    })

    // 1. Start pinned profile on n1 -> expectedExitIp becomes 192.0.2.11
    const fp = browsers.create({
      name: 'Muse-Old-03',
      brand: 'fingerprint',
      network: { mode: 'pool', country: 'TW', bucket: 'residential', nodeId: n1.id, pinNode: true },
    })
    await browsers.open(fp.id)
    assert.equal(browsers.find(fp.id).network.nodeId, n1.id)
    assert.equal(browsers.find(fp.id).network.expectedExitIp, '192.0.2.11')

    // 2. Hot-swap to n2 -> BOTH nodeId AND expectedExitIp MUST update so subsequent restarts never hit PROXY_EXIT_MISMATCH
    const swapped = await browsers.switchIp(fp.id, { nodeId: n2.id, sameCountry: true })
    assert.equal(swapped.exit.ip, '198.51.100.22')
    assert.equal(browsers.find(fp.id).network.nodeId, n2.id)
    assert.equal(browsers.find(fp.id).network.expectedExitIp, '198.51.100.22')

    // 3. Rebind to an unreachable node must fail AND roll back the live lease to n2
    await assert.rejects(() => browsers.switchIp(fp.id, { nodeId: nDead.id, sameCountry: true }), { code: 'PROXY_UNREACHABLE' })
    assert.equal(gw.status().leases[0].nodeId, n2.id)
    assert.equal(browsers.find(fp.id).network.nodeId, n2.id)
    assert.equal(browsers.find(fp.id).network.expectedExitIp, '198.51.100.22')

    // 4. Cold stop & reopen succeeds cleanly with updated expectedExitIp
    await browsers.stop(fp.id)
    assert.equal(gw.status().leaseCount, 0)
    await browsers.open(fp.id)
    assert.equal(browsers.find(fp.id).exit.ip, '198.51.100.22')

    // 5. Cold switchIp refreshes stale expectedExitIp after DHCP IP rotation without leaving a dangling lease
    await browsers.stop(fp.id)
    n2CurrentIp = '198.51.100.99'
    await assert.rejects(() => browsers.open(fp.id), { code: 'PROXY_EXIT_MISMATCH' })
    assert.equal(gw.status().leaseCount, 0)
    const coldRebound = await browsers.switchIp(fp.id, { nodeId: n2.id, sameCountry: true })
    assert.equal(coldRebound.exit.ip, '198.51.100.99')
    assert.equal(gw.status().leaseCount, 0)
    assert.equal(browsers.find(fp.id).network.expectedExitIp, '198.51.100.99')
    await browsers.open(fp.id)
    assert.equal(browsers.find(fp.id).exit.ip, '198.51.100.99')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
