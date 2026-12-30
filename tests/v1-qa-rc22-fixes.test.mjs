import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { deflateSync } from 'node:zlib'

function makePng(width, height, rgba) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
    return Buffer.concat([len, tag, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

import { directServices } from '../products/linxiq-computer/storage/service-peer.js'
import { createAgentScopes } from '../products/linxiq-computer/agent-scopes.js'
import { pluginBridge } from '../products/linxiq-computer/plugins/bridge.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
import { captureToolImages } from '../products/linxiq-computer/computer/requests.js'
import { localFileOperation } from '../products/linxiq-computer/computer/operations.js'
import { createLinkServicesCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'
import { runStdioBridge } from '../products/linxiq-computer/mcp-gateway.js'
import { createRotatingLogWriter } from '../products/linxiq-computer/daemon.js'

test('rc.22 P0: service-peer reverse dial slow WAN RPC never triggers unhandledRejection crash', async t => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const fakeEndpoint = {
    async createOffer() {
      return { addrs: ['192.0.2.1'], port: 44444, token: 'a'.repeat(43), secret: 'b'.repeat(43), context: 'svc:a:b', expiresAt: Date.now() + 5000 }
    },
    close() {},
  }
  const fakeClient = {
    getStats: () => ({ mode: 'Relay' }),
    async rpc(_method, params) {
      if (params?.op === 'direct_tcp') return { unavailable: true }
      if (params?.op === 'direct_tcp_reverse') {
        // Slower than the old 630ms revReject timer (which previously crashed Node with unhandledRejection).
        await new Promise(r => setTimeout(r, 850))
        return { connected: false }
      }
      return {}
    },
  }
  const ds = directServices({
    connect: async () => ({ client: fakeClient }),
    lookup: async () => ({ id: 'svc-1', host: 'svc-1.dev-app.linxiq.com', deviceId: 'peer-remote', status: 'active' }),
    enabled: () => true,
    device: () => 'peer-local',
    tcpEndpoint: fakeEndpoint,
  })
  t.after(() => ds.close())

  const conn = await ds.connectStream({ id: 'svc-1', host: 'svc-1.dev-app.linxiq.com', deviceId: 'peer-remote', status: 'active' })
  assert.equal(conn, null, 'unreachable WAN direct TCP must fall back cleanly to null')
  await new Promise(r => setTimeout(r, 150))
  assert.equal(unhandled.length, 0, `expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`)
})

test('rc.22 P1: agentScopes.recentVerdict caches read-only discovery verdicts & bridge separates discoveryAllows from freshAllows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-rc22-scopes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let fetchCalls = 0
  let failNetwork = false
  const scopes = createAgentScopes({
    home: dir,
    server: () => 'https://dev.linxiq.com',
    token: async () => 'lxq_dev_test',
    fetch: async () => {
      fetchCalls++
      if (failNetwork) throw new Error('ETIMEDOUT')
      return new Response(JSON.stringify({ items: { 'peer-a': ['plugins', 'control'] }, limited: [] }), { status: 200 })
    },
  })
  t.after(() => scopes.close())

  // First call fetches from server; subsequent calls within maxAgeMs hit local cache (0 extra HTTP).
  assert.equal(await scopes.recentVerdict('peer-a', 'plugins', 15_000), true)
  assert.equal(fetchCalls, 1)
  assert.equal(await scopes.recentVerdict('peer-a', 'plugins', 15_000), true)
  assert.equal(await scopes.recentVerdict('peer-a', 'files', 15_000), false)
  assert.equal(fetchCalls, 1, 'recentVerdict must reuse warm cache without extra WAN HTTP calls')

  // Even if control plane blips after TTL expires, recentVerdict tolerates transient failure within 60s window.
  failNetwork = true
  assert.equal(await scopes.recentVerdict('peer-a', 'plugins', 0), true)
  assert.equal(fetchCalls, 2)

  // pluginBridge uses discoveryAllows for describe + tools/list and strict freshAllows for tools/call.
  let discChecks = 0, freshChecks = 0
  const bridge = pluginBridge({
    session: async req => {
      if (req.kind === 'describe') return [{ type: 'plugin:wechat', tools: ['wechat_accounts_read'] }]
      if (req.kind === 'rpc') return { message: { jsonrpc: '2.0', id: req.message.id, result: { tools: [], content: [{ type: 'text', text: 'ok' }] } } }
      return {}
    },
    identity: () => ['https://dev.linxiq.com', 'me', 'host-1'],
    allowed: () => true,
    discoveryAllows: async () => { discChecks++; return true },
    freshAllows: async () => { freshChecks++; return true },
    isEnabled: () => true,
  })
  t.after(() => bridge.close())

  const desc = await bridge.describe({ deviceId: 'peer-a' })
  assert.equal(desc.length, 1)
  assert.equal(discChecks, 1)
  assert.equal(freshChecks, 0, 'describe must not invoke blocking freshAllows when discoveryAllows is provided')

  await bridge.rpc({ deviceId: 'peer-a' }, 'plugin:wechat', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  assert.equal(discChecks, 2)
  assert.equal(freshChecks, 0, 'tools/list must use discoveryAllows instead of blocking freshAllows')

  await bridge.rpc({ deviceId: 'peer-a' }, 'plugin:wechat', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wechat_accounts_read', arguments: {} } })
  assert.ok(freshChecks >= 1, 'tools/call must still enforce strict freshAllows')
})

test('rc.22 P1: transient DEVICE_LIST_TIMEOUT preserves verified plugin catalog instead of cascading discovering flashes', async () => {
  const wechatTool = { name: 'wechat_accounts_read', description: 'Read accounts', inputSchema: { type: 'object', properties: {} } }
  const homePc = {
    deviceId: 'dev-home-pc', name: 'HOME-PC', online: true, platform: 'win32',
    describe: {
      product: 'linxiq', appVersion: '1.0.0-rc.22',
      connectors: [
        { type: 'computer', tools: ['computer'] },
        { type: 'plugin:wechat', resources: true, tools: ['wechat_accounts_read'] },
      ],
    },
  }
  let mode = 'ok'
  const dt = createMcpDeviceTools({
    version: '1.0.0-rc.22',
    controller: {
      devices: async ({ onDescribed } = {}) => {
        if (mode === 'timeout') throw Object.assign(new Error('设备列表刷新超时，正在等待重新连接'), { code: 'DEVICE_LIST_TIMEOUT' })
        if (mode === 'auth') throw Object.assign(new Error('auth revoked'), { code: 'AUTH_INVALID' })
        onDescribed?.(homePc)
        return [homePc]
      },
      resolve: async () => homePc,
      tools: async (_id, route) => ({ tools: route === 'plugin:wechat' ? [wechatTool] : [{ name: 'computer', description: 'c', inputSchema: { type: 'object', properties: {} } }] }),
      endOperator: async () => {},
    },
  })
  try {
    const initial = await dt.list('s1', 'qa')
    assert.ok(initial.some(t => t.name === 'link_wechat_accounts_read'))

    // Wait past FORCE_LOOKUP_GAP_MS (1s) so next refresh triggers lookup()
    await new Promise(r => setTimeout(r, 1050))
    mode = 'timeout'
    const timedOut = await dt.call('s1', 'qa', 'link_devices', { refresh: true })
    assert.equal(timedOut.isError, true)
    // Plugin tool must still be preserved in catalog on transient timeout!
    assert.match(timedOut.content[0].text, /wechat_accounts_read/)
    const afterTimeout = await dt.list('s1', 'qa')
    assert.ok(afterTimeout.some(t => t.name === 'link_wechat_accounts_read'), 'transient timeout must not wipe verified plugin tools')

    // On real auth revocation, plugin tools MUST be wiped.
    await new Promise(r => setTimeout(r, 1050))
    mode = 'auth'
    await dt.call('s1', 'qa', 'link_devices', { refresh: true })
    const afterAuth = await dt.list('s1', 'qa')
    assert.ok(!afterAuth.some(t => t.name === 'link_wechat_accounts_read'), 'auth error must strip plugin tools')
  } finally {
    await dt.close()
  }
})

test('rc.22 P2: captureToolImages compacts large PNG to JPEG at source so text metadata and image block mimeType match', async () => {
  // Build a noisy 500x500 PNG whose base64 exceeds CONVERT_ABOVE (300,000 chars) and compresses smaller as JPEG.
  const rgba = Buffer.alloc(500 * 500 * 4)
  let seed = 1337
  for (let i = 0; i < rgba.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    rgba[i] = seed & 0xff
    rgba[i + 1] = (seed >>> 8) & 0xff
    rgba[i + 2] = (seed >>> 16) & 0xff
    rgba[i + 3] = 255
  }
  const pngBytes = makePng(500, 500, rgba)
  assert.ok(pngBytes.toString('base64').length > 300_000, 'fixture PNG must exceed compactImage threshold')

  const { images, attachments } = captureToolImages()
  const meta = await attachments.saveImage({ data: pngBytes, mediaType: 'image/png', name: 'desktop.png' })

  assert.equal(meta.mediaType, 'image/jpeg', 'text-side attachment metadata must report image/jpeg after compaction')
  assert.equal(meta.name, 'desktop.jpg', 'text-side attachment filename must update to .jpg')
  assert.equal(images[0].mediaType, 'image/jpeg', 'captured image payload must report image/jpeg')
  assert.ok(images[0].dataBase64.startsWith('/9j/'), 'captured image bytes must actually be JPEG')
  assert.equal(meta.bytes, Buffer.from(images[0].dataBase64, 'base64').length)
})

test('rc.22 P2: localFileOperation list defaults to 200 entries with limit/offset pagination', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-rc22-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await Promise.all(Array.from({ length: 245 }, (_, i) => writeFile(join(dir, `f-${String(i).padStart(3, '0')}.txt`), 'x')))

  const page1 = await localFileOperation({ action: 'list', path: dir })
  assert.equal(page1.entries.length, 200)
  assert.equal(page1.total, 245)
  assert.equal(page1.limit, 200)
  assert.equal(page1.offset, 0)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.truncated, true)

  const page2 = await localFileOperation({ action: 'list', path: dir, offset: 200, limit: 100 })
  assert.equal(page2.entries.length, 45)
  assert.equal(page2.total, 245)
  assert.equal(page2.offset, 200)
  assert.equal(page2.limit, 100)
  assert.equal(page2.hasMore, false)
  assert.equal(page2.truncated, false)
})

test('rc.22 P2: masterDeviceId disambiguates duplicate machineId for this-device label, flowsSource, and secrets; prefix hint works', async () => {
  const sharedMachineId = 'vm-shared-machine-id'
  const stale = {
    deviceId: 'dev-htch-stale', name: 'htch-runtime', online: true, platform: 'linux',
    describe: { product: 'linxiq', appVersion: '1.0.0-rc.17', machineId: sharedMachineId, vault: { open: true }, flows: { count: 1, flows: [] }, connectors: [{ type: 'computer', tools: ['computer'] }] },
  }
  const realSelf = {
    deviceId: 'dev-xiaokui-real', name: '小葵', online: true, platform: 'linux',
    describe: { product: 'linxiq', appVersion: '1.0.0-rc.22', machineId: sharedMachineId, vault: { open: true }, flows: { count: 0, flows: [] }, connectors: [{ type: 'computer', tools: ['computer'] }] },
  }
  const flowTargets = []
  const secretTargets = []
  const dt = createMcpDeviceTools({
    version: '1.0.0-rc.22',
    masterName: '小葵',
    masterId: sharedMachineId,
    masterDeviceId: () => 'dev-xiaokui-real',
    controller: {
      devices: async ({ onDescribed } = {}) => { onDescribed?.(stale); onDescribed?.(realSelf); return [stale, realSelf] },
      resolve: async n => (n === '小葵' ? realSelf : stale),
      tools: async () => ({ tools: [{ name: 'computer', description: 'c', inputSchema: { type: 'object', properties: {} } }] }),
      flows: async (deviceId) => { flowTargets.push(deviceId); return { doc: { flows: {}, sites: {}, proposals: {} }, device: deviceId === 'dev-xiaokui-real' ? '小葵' : 'htch-runtime' } },
      secrets: async (deviceId) => { secretTargets.push(deviceId); return { device: deviceId === 'dev-xiaokui-real' ? '小葵' : 'htch-runtime', commands: true, secrets: [] } },
      endOperator: async () => {},
    },
  })
  try {
    const devRes = await dt.call('s1', 'qa', 'link_devices', { refresh: true })
    const lines = devRes.content[0].text.split('\n')
    assert.ok(lines.some(l => l.startsWith('小葵 (this device,')), `expected 小葵 marked this device: ${devRes.content[0].text}`)
    assert.ok(!lines.some(l => l.startsWith('htch-runtime (this device,')), `stale duplicate must not be marked this device`)

    await dt.call('s1', 'qa', 'link_flows', { action: 'list' })
    assert.deepEqual(flowTargets, ['dev-xiaokui-real'], 'flowsSource must prefer exact masterDeviceId over stale same-machineId peer')

    await dt.call('s1', 'qa', 'link_secrets', { action: 'list' })
    assert.deepEqual(secretTargets, ['dev-xiaokui-real'], 'callSecrets must prefer exact masterDeviceId over stale same-machineId peer')

    // Missing link_ prefix gives helpful Did you mean hint.
    await assert.rejects(
      dt.call('s1', 'qa', 'wechat_accounts_read', {}),
      err => err.code === 'METHOD_NOT_FOUND' && /Did you mean "link_wechat_accounts_read"/.test(err.message),
    )
  } finally {
    await dt.close()
  }
})

test('rc.22 P2: link_services list supports limit/offset pagination & stdio bridge recovers on same-port ECONNREFUSED', async () => {
  const svcTool = createLinkServicesCoreTool({
    servicesV1: async () => ({
      items: [
        { id: 's1', slug: 'a', name: 'A', deviceId: 'd1', host: 'a.app.linxiq.com', status: 'active', publisherConnected: true },
        { id: 's2', slug: 'b', name: 'B', deviceId: 'd1', host: 'b.app.linxiq.com', status: 'active', publisherConnected: true },
        { id: 's3', slug: 'c', name: 'C', deviceId: 'd1', host: 'c.app.linxiq.com', status: 'active', publisherConnected: false },
      ],
    }),
    services: () => undefined,
    serviceAccess: () => undefined,
    isLocalDevice: () => true,
    callDevice: async () => { throw new Error('unused') },
  })
  const paged = JSON.parse((await svcTool.call({ action: 'list', limit: 2, offset: 1 })).content[0].text)
  assert.equal(paged.total, 3)
  assert.equal(paged.offset, 1)
  assert.equal(paged.limit, 2)
  assert.equal(paged.hasMore, false)
  assert.deepEqual(paged.items.map(i => i.slug), ['b', 'c'])

  // Stdio bridge recovers cleanly when restarted gateway reuses the SAME port (ECONNREFUSED then re-initialize).
  const input = new PassThrough()
  const output = new PassThrough()
  const received = []
  output.setEncoding('utf8')
  output.on('data', chunk => {
    for (const line of chunk.split('\n').filter(Boolean)) received.push(JSON.parse(line))
  })
  let calls = 0
  let refusedOnce = false
  const fetchImpl = async (_url, { body }) => {
    const msg = JSON.parse(body)
    calls++
    if (msg.method === 'initialize') {
      return { status: 200, headers: { get: k => (k === 'mcp-session-id' ? `sid-${calls}` : null) }, text: async () => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }) }
    }
    if (msg.method === 'tools/list' && !refusedOnce) {
      refusedOnce = true
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:54989'), { code: 'ECONNREFUSED' })
    }
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'link_devices' }] } }) }
  }
  const running = runStdioBridge({ gatewayUrl: 'http://127.0.0.1:54989/mcp', input, output, fetchImpl })
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa', version: '1' } } }) + '\n')
  await new Promise(r => setTimeout(r, 30))
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n')
  await new Promise(r => setTimeout(r, 500))
  input.end()
  await running

  const listReply = received.find(m => m.id === 2)
  assert.ok(listReply?.result?.tools?.some(t => t.name === 'link_devices'), `expected recovered tools/list reply, got: ${JSON.stringify(received)}`)
})

test('rc.22 P3: daemon rotating log writer truncates UTF-8 cleanly without U+FFFD and classifies routine stderr as [warn]', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-rc22-log-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'runtime.log')
  const shortWriter = createRotatingLogWriter({ file, maxLineBytes: 10 })
  // 4 Chinese chars = 12 UTF-8 bytes; cutting blindly at 10 bytes splits the 4th char into U+FFFD.
  shortWriter.writeLine('out', '这条对话计划')
  shortWriter.close()

  const fullWriter = createRotatingLogWriter({ file })
  fullWriter.writeLine('err', '[dsh-remote] remote Harness direct WebRTC failed; trying TURN')
  fullWriter.writeLine('err', 'Error: fatal crash')
  fullWriter.close()

  const text = await readFile(file, 'utf8')
  assert.equal(text.indexOf('\uFFFD'), -1, `log truncation must never emit U+FFFD: ${text}`)
  assert.match(text, /\[out\] 这条对…\[truncated\]/)
  assert.match(text, /\[warn\] \[dsh-remote\] remote Harness direct WebRTC failed; trying TURN/)
  assert.match(text, /\[err\] Error: fatal crash/)
})
