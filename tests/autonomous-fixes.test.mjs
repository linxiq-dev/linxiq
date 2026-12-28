import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowsers, agentDataFolder, developerModeOn, extensionDisabledIn } from '../products/linxiq-computer/agent-browsers.js'
import { BrowserHub } from '../products/linxiq-computer/browsers.js'
import { MihomoGateway } from '../products/linxiq-computer/mihomo-gateway.js'
import { ProxyPool } from '../products/linxiq-computer/proxy-pool.js'
import { createWechatWatch } from '../products/linxiq-computer/wechat-watch.js'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { signPlugin } from '../products/linxiq-computer/plugins/runner.js'

function fakeExtensionSource(dir) {
  const src = join(dir, 'ext-src')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'linxiq', version: '0.10.8' }))
  writeFileSync(join(src, 'background.js'), '// ok')
  return src
}

test('Fix 1: createWechatWatch accepts raw and prefixed chat_id from plugin messages resource and rejects mismatch', async () => {
  const accountId = 'wechat-account:wxid_self_01'
  const rawChat = 'wxid_peer_02'
  const messages = [{ id: 'old-1', direction: 'inbound', sender_username: rawChat, text: 'old' }]
  const subscribed = []
  const watchApi = createWechatWatch({
    resolve: async () => ({ deviceId: 'dev-1' }),
    busy: () => false,
    resource: async (method, params) => {
      if (method === 'resources/subscribe') subscribed.push(params.uri)
      if (method === 'resources/read') {
        return { contents: [{ text: JSON.stringify({ account_id: accountId, chat_id: rawChat, messages }) }] }
      }
      return {}
    },
    reply: async (_d, p) => p.text,
  })

  const started = await watchApi.call({ action: 'start', device: 'HOME-PC', account_id: accountId, chat_id: rawChat })
  assert.ok(started.watch)
  assert.deepEqual(subscribed, [`wechat://dev-1/${accountId}/chats/wechat-chat:${rawChat}/messages`])

  messages.unshift({ id: 'new-1', direction: 'inbound', sender_username: rawChat, text: 'hello' })
  const next = await watchApi.call({ action: 'next', watch: started.watch, wait_ms: 0 })
  assert.deepEqual(next.messages.map(m => m.id), ['new-1'])
  await watchApi.call({ action: 'stop', watch: started.watch })

  // Mismatched chat_id in resource payload must still fail strictly
  const badApi = createWechatWatch({
    resolve: async () => ({ deviceId: 'dev-1' }),
    busy: () => false,
    resource: async () => ({ contents: [{ text: JSON.stringify({ account_id: accountId, chat_id: 'wxid_other', messages: [] }) }] }),
    reply: async () => '',
  })
  await assert.rejects(
    badApi.call({ action: 'start', device: 'HOME-PC', account_id: accountId, chat_id: `wechat-chat:${rawChat}` }),
    /暂时无法核对微信会话/,
  )
})

test('Fix 2: AgentBrowsers.restoreRunningNetworks restores exact saved port and pinned node after service restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-fix2-restore-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const pool = new ProxyPool({ home, device: () => 'HOME-PC' })
    const src = await pool.addSource({
      name: 'HK-Res',
      bucket: 'residential',
      kind: 'uri-list',
      content: 'socks5://u:p@10.0.0.1:1080#HK-301',
    })
    await pool.syncSource(src.id)
    const [node] = await pool.listNodes()
    await pool.recordProbe(node.id, {
      ok: true, exitIp: '192.0.2.22', ipv4: '192.0.2.22', hasIpv6Drift: false,
      country: 'HK', city: 'Hong Kong', timezone: 'Asia/Hong_Kong', isp: 'PCCW IMS', ipRisk: 'residential', latencyMs: 120,
    })

    const makeGw = () => new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      spawnProc: () => Object.assign(new EventEmitter(), { exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      probe: async () => ({
        ok: true, exitIp: '192.0.2.22', ipv4: '192.0.2.22', hasIpv6Drift: false,
        country: 'HK', city: 'Hong Kong', timezone: 'Asia/Hong_Kong', lang: 'zh-HK',
        acceptLanguage: 'zh-HK,zh-TW;q=0.9', isp: 'PCCW IMS', ipRisk: 'residential', latencyMs: 110,
      }),
    })

    // First service lifetime: create & lease port 18001
    const gw1 = makeGw()
    const browsers1 = new AgentBrowsers({
      home, token: () => 'tok', connected: () => false, waitFor: async () => true,
      installed: () => true, source: () => extSrc, setup: async () => {}, launch: () => {},
      pids: async () => [27104], proxyGateway: gw1,
    })
    const fp = await browsers1.createBound({
      name: 'Muse-Old-01',
      brand: 'fingerprint',
      network: { mode: 'pool', country: 'HK', bucket: 'residential', pinNode: true, preferResidential: true, preferIpv4: true },
    })
    const initialLease = gw1.status().leases[0]
    assert.ok(initialLease)
    await gw1.stop()

    // Simulated linxiq-service restart: new MihomoGateway with 0 active leases, browser extension NOT connected yet,
    // but browser PID 27104 is still alive on OS.
    const gw2 = makeGw()
    assert.equal(gw2.status().leaseCount, 0)
    const browsers2 = new AgentBrowsers({
      home, token: () => 'tok', connected: () => false, waitFor: async () => false,
      installed: () => true, source: () => extSrc, setup: async () => {}, launch: () => {},
      pids: async () => [27104], proxyGateway: gw2,
    })
    const recovered = await browsers2.restoreRunningNetworks({ retries: 1, delayMs: 0 })
    assert.equal(recovered.failed.length, 0)
    assert.equal(recovered.restored.length, 1)
    assert.equal(recovered.restored[0].id, fp.id)
    assert.equal(recovered.restored[0].port, initialLease.port)
    assert.equal(recovered.restored[0].nodeId, node.id)
    assert.equal(gw2.status().leaseCount, 1)
    await gw2.stop()
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Fix 3: extensionDisabledIn detects Chromium 148 disable_reasons=16777216 and triggers recovery setup', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-fix3-devmode-'))
  try {
    const extSrc = fakeExtensionSource(home)
    const setupCalls = []
    const running = new Set()
    const browsers = new AgentBrowsers({
      home,
      token: () => 'tok',
      connected: id => running.has(id),
      waitFor: async id => running.has(id),
      installed: () => true,
      source: () => extSrc,
      setup: async opts => {
        setupCalls.push({ brand: opts.brand, extension: opts.extension })
        const def = join(opts.data, 'Default')
        mkdirSync(def, { recursive: true })
        writeFileSync(join(def, 'Secure Preferences'), JSON.stringify({
          extensions: {
            ui: { developer_mode: true },
            settings: { ext1: { path: opts.extension, disable_reasons: [] } },
          },
        }))
      },
      launch: (_brand, args) => {
        const p = browsers.list().find(item => args.some(a => a.includes(item.id)))
        if (p) running.add(p.browser)
      },
    })
    const fp = browsers.create({ name: 'Muse-Old-01', brand: 'fingerprint' })
    const defDir = join(agentDataFolder(home, fp.id), 'Default')
    const extDir = browsers.prepare(fp)
    mkdirSync(defDir, { recursive: true })
    // Simulate Chromium 148 disabling unpacked extension with 16777216 even if developer_mode was previously checked
    writeFileSync(join(defDir, 'Secure Preferences'), JSON.stringify({
      extensions: {
        ui: { developer_mode: true },
        settings: { mfacepnecfamadkniiklkokeihlijbba: { path: extDir, disable_reasons: [16777216] } },
      },
    }))
    assert.equal(developerModeOn(defDir), true)
    assert.equal(extensionDisabledIn(defDir, extDir), true)

    const res = await browsers.open(fp.id)
    assert.equal(res.connected, true)
    assert.equal(setupCalls.length, 1)
    assert.equal(setupCalls[0].brand, 'fingerprint')
    assert.equal(extensionDisabledIn(defDir, extDir), false)

    // Subsequent open skips setup once developer_mode=true and no disable_reasons
    running.clear()
    await browsers.open(fp.id)
    assert.equal(setupCalls.length, 1)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Fix 4: MihomoGateway preferResidential ranks real residential above healthy datacenter and retries past datacenter probe', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-fix4-res-'))
  try {
    const pool = new ProxyPool({ home, device: () => 'HOME-PC' })
    const src = await pool.addSource({
      name: 'HK-Mix',
      bucket: 'residential',
      kind: 'uri-list',
      content: [
        'socks5://u:p@10.0.0.1:1080#香港300 中继 BGP',
        'socks5://u:p@10.0.0.2:1080#香港302 中继',
        'socks5://u:p@10.0.0.3:1080#香港303 中继',
      ].join('\n'),
    })
    await pool.syncSource(src.id)
    const nodes = await pool.listNodes()
    const bgp = nodes.find(n => n.name.includes('300'))
    const res302 = nodes.find(n => n.name.includes('302'))
    const res303 = nodes.find(n => n.name.includes('303'))

    // Even if BGP node was already probed healthy (datacenter), pickCandidate MUST prefer unprobed residential nodes
    await pool.recordProbe(bgp.id, {
      ok: true, exitIp: '203.0.113.53', ipv4: '203.0.113.53', hasIpv6Drift: false,
      country: 'HK', city: 'Hong Kong', timezone: 'Asia/Hong_Kong', isp: 'GOALNOW NETWORK', ipRisk: 'datacenter', latencyMs: 50,
    })

    let probeIdx = 0
    const gw = new MihomoGateway({
      home,
      pool,
      binary: () => '/fake/mihomo',
      spawnProc: () => Object.assign(new EventEmitter(), { exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0) } }),
      fetchApi: async () => ({ ok: true, status: 204 }),
      // First probed unprobed node (302) turns out datacenter; second (303) is genuine residential!
      probe: async () => {
        probeIdx++
        if (probeIdx === 1) {
          return {
            ok: true, exitIp: '203.0.113.99', ipv4: '203.0.113.99', hasIpv6Drift: false,
            country: 'HK', city: 'Hong Kong', timezone: 'Asia/Hong_Kong', isp: 'Some Cloud Ltd', ipRisk: 'datacenter', latencyMs: 80,
          }
        }
        return {
          ok: true, exitIp: '192.0.2.88', ipv4: '192.0.2.88', hasIpv6Drift: false,
          country: 'HK', city: 'Hong Kong', timezone: 'Asia/Hong_Kong', isp: 'PCCW IMS Limited', ipRisk: 'residential', latencyMs: 140,
        }
      },
    })

    const picked = await gw.pickCandidate({ country: 'HK', bucket: 'residential', preferResidential: true })
    assert.notEqual(picked.chosen.id, bgp.id)

    const leased = await gw.lease({ ownerId: 'browser:agent-test02', country: 'HK', bucket: 'residential', preferResidential: true })
    assert.equal(leased.ipRisk, 'residential')
    assert.equal(leased.exitIp, '192.0.2.88')
    assert.equal(leased.nodeId, res303.id)
    assert.ok([res302.id, res303.id].includes(leased.nodeId))
    await gw.stop()
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Fix 5A: BrowserHub syncs computer-wide trustedSites and agentBrowserAutoOtp to connected browsers', () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-fix5a-hub-'))
  try {
    const hub = new BrowserHub({ file: join(home, 'browsers.json') })
    const sent = []
    const fakeSocket = { send: raw => sent.push(JSON.parse(raw)), close: () => {} }
    const token = hub.token()
    hub.setTrustedSites(['muse.ai', 'https://Accounts.Meta.com/'])
    assert.deepEqual(hub.trustedSites(), ['accounts.meta.com', 'muse.ai'])
    assert.equal(hub.agentBrowserAutoOtp(), true)

    const entry = hub.register(fakeSocket, { type: 'hello', token, brand: 'fingerprint', profile: 'agent-08b75a', profileName: 'Muse-Old-02', version: '0.10.8' })
    assert.ok(entry)
    assert.equal(sent[0].type, 'welcome')
    assert.deepEqual(sent[0].trustedSites, ['accounts.meta.com', 'muse.ai'])
    assert.equal(sent[0].agentBrowserAutoOtp, true)

    // Updating trusted sites from popup broadcasts trustedSites.sync to connected browsers
    hub.receive(entry, { type: 'trustedSites.set', sites: ['muse.ai'] })
    assert.deepEqual(hub.trustedSites(), ['muse.ai'])
    assert.equal(sent.at(-1).type, 'trustedSites.sync')
    assert.deepEqual(sent.at(-1).sites, ['muse.ai'])
    hub.unregister(entry)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Fix 5B: ordinary plugin writes are default-open without email confirm; approval=each remains guarded', async () => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-fix5b-plugins-'))
  let bridge
  try {
  const source = join(root, 'source'), home = join(root, 'home')
  mkdirSync(source, { recursive: true })
  mkdirSync(home, { recursive: true })
  const signing = generateKeyPairSync('ed25519')
  const publicKey = signing.publicKey.export({ type: 'spki', format: 'pem' })
  const privateKey = signing.privateKey.export({ type: 'pkcs8', format: 'pem' })
  writeFileSync(join(source, 'plugin.json'), JSON.stringify({
    manifestVersion: 2,
    id: 'muse',
    version: '1.3.1',
    title: 'Muse',
    runtime: 'node',
    entry: 'main.mjs',
    platforms: [`${process.platform}-${process.arch}`],
    tools: [
      { name: 'muse_accounts_upsert', scope: 'muse.accounts.write', effect: 'write' },
      { name: 'muse_accounts_remove', scope: 'muse.accounts.delete', effect: 'write', approval: 'each' },
    ],
    events: [],
  }))
  writeFileSync(join(source, 'main.mjs'), `
import { createInterface } from 'node:readline'
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'muse', version: '1.3.1' } } })
  if (method === 'tools/list') return send({ id, result: { tools: [
    { name: 'muse_accounts_upsert', inputSchema: { type: 'object' } },
    { name: 'muse_accounts_remove', inputSchema: { type: 'object' } },
  ] } })
  if (method === 'tools/call') return send({ id, result: { content: [{ type: 'text', text: 'ok:' + params.name }] } })
})
`)
  signPlugin(source, 'test', privateKey)

  const session = userPluginSession({
    home,
    distribution: { builtinKeys: { test: publicKey }, list: async () => [], install: async () => ({}) },
    create: opts => createPluginHost(opts),
  })
  const confirmCalls = [], autoAdmitCalls = []
  bridge = pluginBridge({
    session,
    identity: () => ['https://linxiq.test', 'owner@example.com', 'host-1'],
    allowed: () => true,
    freshAllows: async () => true,
    isEnabled: () => true,
    autoAdmitStandingWrites: ({ ask }) => { autoAdmitCalls.push(ask.tool); return ask.once === true && !ask.watch },
    confirm: async ({ ask }) => {
      confirmCalls.push(ask.tool)
      return { by: '邮箱' }
    },
  })

  await bridge.owner({ action: 'install', params: { sourceDir: source } })
  await bridge.owner({ action: 'enable', params: { id: 'muse' } })

  // Default-open ordinary writes need neither email confirmation nor a standing writer record.
  const upsert = await bridge.rpc(
    { deviceId: 'agent-1', connectionId: 'c1' },
    'plugin:muse',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'muse_accounts_upsert', arguments: {}, _meta: { 'linxiq.com/requestId': randomUUID() } } },
  )
  assert.equal(upsert.result.content[0].text, 'ok:muse_accounts_upsert')
  assert.equal(confirmCalls.length, 0)
  const st = await bridge.owner({ action: 'status' })
  assert.equal(st.writers.length, 0)
  assert.deepEqual(autoAdmitCalls, [], 'the current host does not ask for an ordinary write at all')

  // Per-call approval="each" tool STILL calls confirm()
  const remove = await bridge.rpc(
    { deviceId: 'agent-1', connectionId: 'c1' },
    'plugin:muse',
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'muse_accounts_remove', arguments: {}, _meta: { 'linxiq.com/requestId': randomUUID() } } },
  )
  assert.equal(remove.result.content[0].text, 'ok:muse_accounts_remove')
  assert.deepEqual(confirmCalls, ['muse_accounts_remove'])
  } finally {
    await bridge?.close().catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})
