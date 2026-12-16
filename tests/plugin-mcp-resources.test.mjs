import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { createPluginRunner, signPlugin } from '../products/linxiq-computer/plugins/runner.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { createAgentLinks, agentLinkProxy } from '../products/linxiq-computer/agent-links.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeSignedResourcePlugin(root) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const pkgDir = join(root, 'pkg-wechat')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify({
    manifestVersion: 2,
    id: 'wechat',
    version: '2.0.0',
    title: 'WeChat Test Plugin',
    runtime: 'node',
    entry: 'index.mjs',
    platforms: [`${process.platform}-${process.arch}`],
    resources: true,
    settings: true,
    tools: [
      { name: 'wechat_ping', scope: 'wechat.read', effect: 'read' },
    ],
    events: [],
  }, null, 2))
  // Real stdio MCP plugin supporting resources/*, subscribe/unsubscribe, and triggering notifications via a test tool call.
  writeFileSync(join(pkgDir, 'index.mjs'), `
import { createInterface } from 'node:readline'
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
const subs = new Set()
let subscribeCalls = 0, unsubscribeCalls = 0
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  const { id, method, params = {} } = req
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: { subscribe: true, listChanged: true } },
      serverInfo: { name: 'wechat', version: '2.0.0' },
    } })
  }
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: [{
      name: 'wechat_ping',
      description: 'Test helper tool',
      inputSchema: { type: 'object', properties: { triggerUri: { type: 'string' }, listChanged: { type: 'boolean' } }, additionalProperties: false },
    }] } })
  }
  if (method === 'plugins/bind') return send({ jsonrpc: '2.0', id, result: { ok: true } })
  if (method === 'resources/list') {
    return send({ jsonrpc: '2.0', id, result: { resources: [
      { uri: 'wechat:///accounts', name: 'Accounts', mimeType: 'application/json' },
      { uri: 'wechat:///acc1/unread', name: 'Unread', mimeType: 'application/json' },
    ] } })
  }
  if (method === 'resources/templates/list') {
    return send({ jsonrpc: '2.0', id, result: { resourceTemplates: [
      { uriTemplate: 'wechat:///{accountId}/chats/{chatId}', name: 'Chat', mimeType: 'application/json' },
    ] } })
  }
  if (method === 'resources/read') {
    return send({ jsonrpc: '2.0', id, result: { contents: [{
      uri: params.uri,
      mimeType: 'application/json',
      text: JSON.stringify({ uri: params.uri, subscribed: [...subs].sort(), subscribeCalls, unsubscribeCalls }),
    }] } })
  }
  if (method === 'resources/subscribe') {
    subscribeCalls++
    subs.add(params.uri)
    return send({ jsonrpc: '2.0', id, result: {} })
  }
  if (method === 'resources/unsubscribe') {
    unsubscribeCalls++
    subs.delete(params.uri)
    return send({ jsonrpc: '2.0', id, result: {} })
  }
  if (method === 'tools/call') {
    const args = params.arguments ?? {}
    if (args.triggerUri) {
      send({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: args.triggerUri } })
    }
    if (args.listChanged) {
      send({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })
    }
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ subscribeCalls, unsubscribeCalls, subs: [...subs].sort() }) }] } })
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
})
`)
  signPlugin(pkgDir, 'test-key-1', privPem)
  return { pkgDir, pubPem }
}

function makeMcpClient(serveOptions) {
  const input = new PassThrough()
  const output = new PassThrough()
  const notifications = []
  const pending = new Map()
  let buf = '', nextId = 1
  output.on('data', chunk => {
    buf += chunk.toString('utf8')
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id === undefined) notifications.push(msg)
      else {
        const p = pending.get(msg.id)
        if (p) { pending.delete(msg.id); p.resolve(msg) }
      }
    }
  })
  const done = serveLocalMcp({ ...serveOptions, input, output })
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)) }, 5000)
    pending.set(id, { resolve: m => { clearTimeout(t); resolve(m) } })
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const close = async () => { input.end(); await done }
  return { rpc, notifications, close }
}

test('M2 host + bridge: URI rewrite, multi-agent ref-count dedup, disconnect cleanup, and revocation stops push', async t => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-m2-host-'))
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {} })
  const { pkgDir, pubPem } = makeSignedResourcePlugin(root)
  const hostDeviceId = 'dev-host-001'

  const delivered = []
  const allowedPeers = new Set(['peer-a', 'peer-b'])
  let bridge
  const session = userPluginSession({
    home: join(root, 'user-home'),
    create: opts => createPluginHost({ ...opts, builtinKeys: { 'test-key-1': pubPem } }),
    onNotify: event => void bridge.handleResourceNotification(event),
  })
  bridge = pluginBridge({
    session,
    identity: () => ['https://test.local', 'u@example.com', hostDeviceId],
    deviceId: () => hostDeviceId,
    allowed: id => allowedPeers.has(id),
    freshAllows: async id => allowedPeers.has(id),
    confirm: async () => ({ by: 'test' }),
    isEnabled: () => true,
    onResourceNotification: event => { delivered.push(event) },
  })
  t.after(async () => { await bridge.close() })

  await bridge.owner({ action: 'install', params: { sourceDir: pkgDir } })
  await bridge.owner({ action: 'enable', params: { id: 'wechat' } })

  const peerA = { deviceId: 'peer-a', connectionId: 'conn-a1' }
  const peerB = { deviceId: 'peer-b', connectionId: 'conn-b1' }

  // 1. Describe advertises resource capabilities
  const desc = await bridge.describe(peerA)
  assert.equal(desc.length, 1)
  assert.deepEqual(desc[0].resources, { subscribe: true, listChanged: true })

  // 2. resources/list & templates/list rewrite local URI -> global wechat://<deviceId>/<path>
  const listed = await bridge.rpc(peerA, 'plugin:wechat', { jsonrpc: '2.0', id: 1, method: 'resources/list', params: {} })
  assert.deepEqual(listed.result.resources.map(r => r.uri), [
    `wechat://${hostDeviceId}/accounts`,
    `wechat://${hostDeviceId}/acc1/unread`,
  ])
  const templates = await bridge.rpc(peerA, 'plugin:wechat', { jsonrpc: '2.0', id: 2, method: 'resources/templates/list', params: {} })
  assert.equal(templates.result.resourceTemplates[0].uriTemplate, `wechat://${hostDeviceId}/{accountId}/chats/{chatId}`)

  // 3. Multi-agent ref-count deduplication on the same URI
  const chatUri = `wechat://${hostDeviceId}/acc1/chats/wxid_target`
  await bridge.rpc(peerA, 'plugin:wechat', { jsonrpc: '2.0', id: 3, method: 'resources/subscribe', params: { uri: chatUri } })
  await bridge.rpc(peerB, 'plugin:wechat', { jsonrpc: '2.0', id: 4, method: 'resources/subscribe', params: { uri: chatUri } })

  const read1 = await bridge.rpc(peerA, 'plugin:wechat', { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: chatUri } })
  assert.equal(read1.result.contents[0].uri, chatUri)
  const snap1 = JSON.parse(read1.result.contents[0].text)
  assert.equal(snap1.uri, 'wechat:///acc1/chats/wxid_target')
  assert.equal(snap1.subscribeCalls, 1, 'plugin must only receive 1 subscribe for 2 agents on same URI')

  // Trigger notification from plugin -> both peer-a and peer-b receive global URI
  await bridge.rpc(peerA, 'plugin:wechat', {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'wechat_ping', arguments: { triggerUri: 'wechat:///acc1/chats/wxid_target' } },
  })
  await delay(80)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].uri, chatUri)
  assert.deepEqual(delivered[0].targets.map(x => x.peerId).sort(), ['peer-a', 'peer-b'])

  // 4. Revoke peer-b -> next update NEVER delivered to peer-b, AND peer-b subscription auto-dropped
  allowedPeers.delete('peer-b')
  await bridge.rpc(peerA, 'plugin:wechat', {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'wechat_ping', arguments: { triggerUri: 'wechat:///acc1/chats/wxid_target' } },
  })
  await delay(80)
  assert.equal(delivered.length, 2)
  assert.deepEqual(delivered[1].targets.map(x => x.peerId), ['peer-a'])

  // 5. peer-a disconnects abnormally -> ref-count drops to 0 -> plugin receives resources/unsubscribe (0 leaks!)
  await bridge.peerClosed(peerA)
  await delay(80)
  const readAfterDrop = await bridge.rpc(peerA, 'plugin:wechat', { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: chatUri } })
  const snapAfter = JSON.parse(readAfterDrop.result.contents[0].text)
  assert.equal(snapAfter.unsubscribeCalls, 1, 'disconnect of last subscriber must unsubscribe on plugin')
  assert.deepEqual(snapAfter.subscribed, [])
})

test('M2 shared agent-links + local-mcp: 4-hop fan-out isolation, crash cleanup, and reconnect resubscribe', async t => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-m2-e2e-'))
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {} })
  const agentHome = join(root, 'agents', 'claude')
  mkdirSync(agentHome, { recursive: true })
  writeFileSync(join(agentHome, 'settings.json'), JSON.stringify({ controller: { server: 'https://test.local', name: 'claude' } }))

  // Simulated remote device with E2E onEvent push channel
  const remoteSubs = new Map() // uri -> count
  let remoteSubCalls = 0, remoteUnsubCalls = 0
  const eventHandlers = new Set()
  const pushRemoteEvent = (connector, method, uri) => {
    for (const h of eventHandlers) h({ event: 'plugin.resource', data: { connector, method, ...(uri ? { uri } : {}) } })
  }
  const devId = 'dev-win-1'
  const deviceRecord = {
    deviceId: devId, name: 'TOWER-PC', platform: 'win32', online: true,
    describe: {
      product: 'linxiq', appVersion: '0.10.25',
      connectors: [
        { type: 'computer', tools: ['computer'] },
        { type: 'plugin:wechat', name: 'wechat', tools: ['wechat_ping'], resources: { subscribe: true, listChanged: true } },
      ],
    },
  }
  const fakeClient = {
    onEvent: fn => { eventHandlers.add(fn); return () => eventHandlers.delete(fn) },
    rpc: async () => ({}),
  }
  const fakeLink = {
    status: () => ({ serverUrl: 'https://test.local' }),
    devices: async () => [deviceRecord],
    resolve: async q => (q === devId || q === 'TOWER-PC') ? deviceRecord : (() => { throw new Error('unknown device') })(),
    tools: async (_d, c) => c === 'plugin:wechat'
      ? { tools: [{ name: 'wechat_ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] }
      : { tools: [{ name: 'computer', description: 'desktop', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }] },
    connect: async () => ({ client: fakeClient }),
    mcp: async (_d, _c, method, params = {}) => {
      if (method === 'resources/list') return { resources: [{ uri: `wechat://${devId}/acc1/unread`, name: 'Unread', mimeType: 'application/json' }] }
      if (method === 'resources/templates/list') return { resourceTemplates: [{ uriTemplate: `wechat://${devId}/{accountId}/chats/{chatId}`, name: 'Chat' }] }
      if (method === 'resources/read') return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify({ ok: true, uri: params.uri }) }] }
      if (method === 'resources/subscribe') {
        remoteSubCalls++
        remoteSubs.set(params.uri, (remoteSubs.get(params.uri) ?? 0) + 1)
        return {}
      }
      if (method === 'resources/unsubscribe') {
        remoteUnsubCalls++
        const next = (remoteSubs.get(params.uri) ?? 1) - 1
        if (next <= 0) remoteSubs.delete(params.uri)
        else remoteSubs.set(params.uri, next)
        return {}
      }
      return {}
    },
    call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    drop: () => {},
    close: async () => {},
  }

  const agentLinks = createAgentLinks({
    baseHome: root,
    readSettings: file => JSON.parse(readFileSync(file, 'utf8')),
    createLink: async () => fakeLink,
    serverRequest: async () => ({}),
  })
  t.after(() => agentLinks.close())

  // Spawn two independent local-mcp sessions sharing the SAME agent-links controller!
  const makeSessionClient = sid => {
    const abort = new AbortController()
    const proxy = agentLinkProxy({
      serverUrl: 'https://test.local',
      sessionId: sid,
      request: (params, signal) => agentLinks.handle({ agent: 'claude', home: agentHome, ...params }, signal),
      watch: async (sessionId, onEvent) => {
        await agentLinks.watch({ agent: 'claude', home: agentHome, sessionId }, abort.signal, onEvent)
        return () => abort.abort()
      },
    })
    const client = makeMcpClient({
      version: '0.10.25',
      controller: {
        devices: opts => proxy.devices(opts),
        resolve: name => proxy.resolve(name),
        tools: (d, c) => proxy.tools(d, c),
        call: (d, c, n, a, o) => proxy.call(d, c, n, a, o),
        resources: (d, c, m, p, o) => proxy.mcp(d, c, m, p, o),
        subscribeResource: (d, c, u, o) => proxy.subscribeResource(d, c, u, o),
        unsubscribeResource: (d, c, u, o) => proxy.unsubscribeResource(d, c, u, o),
        onResourceNotification: fn => proxy.onResourceNotification(fn),
      },
    })
    return { client, proxy, crashPipe: () => abort.abort() }
  }

  const s1 = makeSessionClient('sess-1')
  const s2 = makeSessionClient('sess-2')
  t.after(async () => { await s1.client.close(); await s2.client.close() })

  // 1. Both initialize & advertise capabilities.resources = { subscribe: true, listChanged: true }
  const init1 = await s1.client.rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1.0' } })
  assert.deepEqual(init1.result.capabilities.resources, { subscribe: true, listChanged: true })
  await s2.client.rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1.0' } })

  // Existing link_* tools still present & working
  const tools1 = await s1.client.rpc('tools/list', {})
  assert.ok(tools1.result.tools.some(tool => tool.name === 'link_devices'))
  assert.ok(tools1.result.tools.some(tool => tool.name === 'link_computer'))
  assert.ok(tools1.result.tools.some(tool => tool.name === 'link_wechat_ping'))

  // resources/list + resources/templates/list + resources/read
  const rlist = await s1.client.rpc('resources/list', {})
  assert.deepEqual(rlist.result.resources.map(r => r.uri), [`wechat://${devId}/acc1/unread`])
  const rtmpl = await s1.client.rpc('resources/templates/list', {})
  assert.equal(rtmpl.result.resourceTemplates[0].uriTemplate, `wechat://${devId}/{accountId}/chats/{chatId}`)
  const rread = await s1.client.rpc('resources/read', { uri: `wechat://${devId}/acc1/chats/wxid_x` })
  assert.equal(JSON.parse(rread.result.contents[0].text).uri, `wechat://${devId}/acc1/chats/wxid_x`)

  // 2. Shared ref-count dedup & strict fan-out isolation
  const uriX = `wechat://${devId}/acc1/chats/wxid_x`
  const uriY = `wechat://${devId}/acc1/chats/wxid_y`
  const uriZ = `wechat://${devId}/acc1/unread`
  await s1.client.rpc('resources/subscribe', { uri: uriX })
  await s2.client.rpc('resources/subscribe', { uri: uriY })
  await s1.client.rpc('resources/subscribe', { uri: uriZ })
  await s2.client.rpc('resources/subscribe', { uri: uriZ })
  // Session 2 is not told "subscribed" on the word of session 1: the computer is asked, and holds it once.
  assert.equal(remoteSubCalls, 4)
  assert.deepEqual([...remoteSubs.keys()].sort(), [uriX, uriY, uriZ].sort())

  pushRemoteEvent('plugin:wechat', 'notifications/resources/updated', uriX)
  pushRemoteEvent('plugin:wechat', 'notifications/resources/updated', uriY)
  pushRemoteEvent('plugin:wechat', 'notifications/resources/updated', uriZ)
  await delay(50)

  assert.deepEqual(s1.client.notifications.map(n => n.params.uri), [uriX, uriZ], 'sess-1 must NEVER see uriY')
  assert.deepEqual(s2.client.notifications.map(n => n.params.uri), [uriY, uriZ], 'sess-2 must NEVER see uriX')

  // 3. Session 1 crashes abruptly (watch pipe drops) -> uriX unsubscribes on remote; uriZ stays alive for Session 2!
  s1.crashPipe()
  await delay(60)
  assert.equal(remoteUnsubCalls, 1, 'only uriX (refcount->0) should unsubscribe on remote')
  assert.equal(remoteSubs.has(uriX), false)
  assert.equal(remoteSubs.has(uriZ), true)

  // Push Z again -> Session 2 still receives it; Session 1 receives nothing
  const s1Before = s1.client.notifications.length
  pushRemoteEvent('plugin:wechat', 'notifications/resources/updated', uriZ)
  await delay(50)
  assert.equal(s1.client.notifications.length, s1Before)
  assert.equal(s2.client.notifications.at(-1).params.uri, uriZ)

  // 4. Reconnect & resubscribe with a fresh session -> receives new updates cleanly
  const s3 = makeSessionClient('sess-3')
  t.after(async () => { await s3.client.close() })
  await s3.client.rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1.0' } })
  await s3.client.rpc('resources/subscribe', { uri: uriX })
  pushRemoteEvent('plugin:wechat', 'notifications/resources/updated', uriX)
  await delay(50)
  assert.deepEqual(s3.client.notifications.map(n => n.params.uri), [uriX])
})
