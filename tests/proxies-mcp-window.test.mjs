import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { createProxiesPage } from '../products/linxiq-computer/proxies-window.js'

function serve(t, controller) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id !== undefined) waiting.get(message.id)?.(message)
  })
  let next = 1
  const request = (method, params) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  return request
}

function makeController() {
  const proxyCalls = [], profileCalls = []
  const computer = {
    deviceId: 'home-id', name: 'HOME', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }], browsers: [], browsersClosed: [] },
  }
  const controller = {
    devices: async () => [computer],
    tools: async () => ({ tools: [{ name: 'computer', description: 'The desktop', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => { if (name === 'HOME' || name === 'home-id') return computer; throw new Error(`No device "${name}"`) },
    call: async () => ({ content: [{ type: 'text', text: '{"success":true}' }] }),
    proxies: async (deviceId, params) => {
      proxyCalls.push({ deviceId, params })
      if (params.action === 'status') return { running: true, leaseCount: 1, leases: [{ leaseId: 'l1', port: 18001, country: 'TW', exitIp: '192.0.2.11' }] }
      if (params.action === 'lease') return { leaseId: 'l2', httpProxy: 'http://127.0.0.1:18002', socks5Proxy: 'socks5://127.0.0.1:18002', country: params.country || 'TW', exitIp: '192.0.2.12' }
      if (params.action === 'rebind') return { leaseId: params.leaseId, exitIp: '192.0.2.99', country: 'TW' }
      return { ok: true, action: params.action }
    },
    browserProfiles: async (deviceId, params) => {
      profileCalls.push({ deviceId, params })
      if (params.action === 'create') {
        return {
          created: {
            id: 'agent-fp01', name: params.name, brand: params.brand || 'edge', display: params.display || 'visible',
            browser: `${params.brand || 'edge'}-agent-fp01`, title: `Agent·${params.name}`, running: false,
            region: params.network?.country, keepalive: params.keepalive,
          },
        }
      }
      if (params.action === 'stop') return { stopped: { id: 'agent-fp01', name: params.name, running: false } }
      if (params.action === 'switch_ip') return { switched: { title: `Agent·${params.name}`, exit: { ip: '203.0.113.12', region: 'SG' } } }
      if (params.action === 'keepalive') return { updated: { name: params.name, keepalive: params.keepalive } }
      return { browsers: [] }
    },
  }
  return { controller, proxyCalls, profileCalls }
}

test('link_proxies routes pool & gateway actions and rejects invalid targets/actions', async t => {
  const { controller, proxyCalls } = makeController()
  const request = serve(t, controller)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })

  const tools = (await request('tools/list', {})).result.tools
  assert.ok(tools.some(tool => tool.name === 'link_proxies'))

  const status = await request('tools/call', { name: 'link_proxies', arguments: { device: 'HOME', action: 'status' } })
  assert.equal(status.result.isError, undefined)
  assert.equal(JSON.parse(status.result.content[0].text).leaseCount, 1)

  const leased = await request('tools/call', {
    name: 'link_proxies',
    arguments: { device: 'HOME', action: 'lease', ownerId: 'muse:1', country: 'TW', preferResidential: true, excludeIps: ['1.2.3.4'] },
  })
  assert.equal(leased.result.isError, undefined)
  assert.equal(JSON.parse(leased.result.content[0].text).httpProxy, 'http://127.0.0.1:18002')

  const rebind = await request('tools/call', {
    name: 'link_proxies',
    arguments: { device: 'HOME', action: 'rebind', leaseId: 'l2', sameCountry: true },
  })
  assert.equal(JSON.parse(rebind.result.content[0].text).exitIp, '192.0.2.99')

  const badDevice = await request('tools/call', { name: 'link_proxies', arguments: { device: 'HOME/Edge', action: 'status' } })
  assert.equal(badDevice.result.isError, true)

  const badAction = await request('tools/call', { name: 'link_proxies', arguments: { device: 'HOME', action: 'delete_all' } })
  assert.equal(badAction.result.isError, true)

  assert.equal(proxyCalls.length, 3)
  assert.deepEqual(proxyCalls[1].params.excludeIps, ['1.2.3.4'])
})

test('link_browser_profiles forwards fingerprint create, stop, switch_ip and keepalive', async t => {
  const { controller, profileCalls } = makeController()
  const request = serve(t, controller)

  const created = await request('tools/call', {
    name: 'link_browser_profiles',
    arguments: {
      device: 'HOME',
      action: 'create',
      name: 'Muse-01',
      brand: 'fingerprint',
      display: 'headless',
      network: { mode: 'pool', country: 'TW', bucket: 'residential' },
      keepalive: { enabled: true, url: 'https://muse.ai', minIntervalSec: 600, maxIntervalSec: 1500 },
    },
  })
  assert.equal(created.result.isError, undefined)
  assert.match(created.result.content[0].text, /HOME\/Agent·Muse-01 \(fingerprint\/headless.*region: TW.*keepalive\)/)

  const switched = await request('tools/call', {
    name: 'link_browser_profiles',
    arguments: { device: 'HOME', action: 'switch_ip', name: 'Muse-01', sameCountry: false },
  })
  assert.equal(switched.result.isError, undefined)
  assert.match(switched.result.content[0].text, /Hot-swapped HOME\/Agent·Muse-01.*203\.0\.113\.12 \(SG\)/)

  const kept = await request('tools/call', {
    name: 'link_browser_profiles',
    arguments: { device: 'HOME', action: 'keepalive', name: 'Muse-01', keepalive: { enabled: true, url: 'https://muse.ai', minIntervalSec: 900, maxIntervalSec: 1800 } },
  })
  assert.equal(kept.result.isError, undefined)
  assert.equal(JSON.parse(kept.result.content[0].text).updated.keepalive.minIntervalSec, 900)

  const stopped = await request('tools/call', {
    name: 'link_browser_profiles',
    arguments: { device: 'HOME', action: 'stop', name: 'Muse-01' },
  })
  assert.equal(stopped.result.isError, undefined)
  assert.match(stopped.result.content[0].text, /Stopped HOME\/Agent·Muse-01/)

  assert.deepEqual(profileCalls.map(c => c.params.action), ['create', 'switch_ip', 'keepalive', 'stop'])
})

test('createProxiesPage handles add/sync/rebind/release/remove and error states', async () => {
  let sources = []
  let nodes = [{ id: 'n1', name: 'TW-1', country: 'TW', exitIp: '192.0.2.11', ipRisk: 'residential' }]
  let leases = [{ leaseId: 'lease-1', port: 18001, country: 'TW', exitIp: '192.0.2.11' }]
  const pool = {
    listSources: async () => [...sources],
    listNodes: async () => [...nodes],
    addSource: async src => { const saved = { id: 'src-1', name: src.name || 'S1' }; sources.push(saved); return saved },
    syncSource: async id => [{ id: id || 'src-1', ok: true, nodes: nodes.length }],
    removeSource: async id => { const found = sources.find(s => s.id === id); sources = sources.filter(s => s.id !== id); return found },
  }
  const gateway = {
    status: () => ({ running: leases.length > 0, leaseCount: leases.length, leases: [...leases] }),
    rebind: async leaseId => { leases[0] = { ...leases[0], leaseId, exitIp: '192.0.2.88' }; return { exitIp: '192.0.2.88', country: 'TW' } },
    release: async leaseId => { leases = leases.filter(l => l.leaseId !== leaseId) },
  }

  const states = []
  const page = createProxiesPage({ pool, gateway })
  const session = page.open(msg => states.push(msg))
  await session.refresh()
  assert.equal(states.at(-1).nodes.length, 1)

  await session.handle({ type: 'add-source', source: { name: 'ResiTW', kind: 'uri-list', bucket: 'residential', uris: ['socks5://1.2.3.4:1080'] } })
  assert.match(states.at(-1).notice, /已添加「ResiTW」/)
  assert.equal(states.at(-1).sources.length, 1)

  await session.handle({ type: 'rebind-lease', leaseId: 'lease-1', sameCountry: true })
  assert.match(states.at(-1).notice, /192\.0\.2\.88/)

  await session.handle({ type: 'release-lease', leaseId: 'lease-1' })
  assert.equal(states.at(-1).gateway.leaseCount, 0)

  await session.handle({ type: 'remove-source', id: 'src-1' })
  assert.equal(states.at(-1).sources.length, 0)
  assert.match(states.at(-1).notice, /已删除代理源「ResiTW」/)
})
