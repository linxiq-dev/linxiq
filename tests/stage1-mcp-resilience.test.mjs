import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createLocalMcpGateway,
  runStdioBridge,
} from '../products/linxiq-computer/mcp-gateway.js'
import {
  createMcpDeviceTools,
  isMcpDeviceToolPermitted,
} from '../products/linxiq-computer/mcp-device-tools.js'
import { gatewayFile } from '../products/linxiq-computer/paths.js'

const CLIENT_INFO = { name: 'laptop-mac-agent', version: '2.1.0' }

function makeTempDir(prefix = 'lx-stage1-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Pure node:http local client (loopback only, never sends Origin or Sec-Fetch-* headers). */
function localRequest(url, { method = 'POST', headers = {}, body } = {}) {
  const parsed = new URL(url)
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function openSseRaw(url, headers = {}) {
  const parsed = new URL(url)
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      { hostname: parsed.hostname, port: parsed.port || 80, path: parsed.pathname, method: 'GET', headers: { accept: 'text/event-stream', ...headers } },
      res => {
        if (res.statusCode !== 200) {
          const chunks = []
          res.on('data', c => chunks.push(c))
          res.on('end', () => resolvePromise({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), close() {} }))
          return
        }
        res.once('data', () => {
          resolvePromise({ status: res.statusCode, contentType: res.headers['content-type'], close: () => req.destroy() })
        })
        res.on('error', () => {})
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function createBridge(options) {
  const input = new PassThrough()
  const output = new PassThrough()
  const messages = []
  let buffer = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    buffer += chunk
    let at
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      if (!line) continue
      try { messages.push(JSON.parse(line)) } catch { /* ignore non-JSON lines */ }
    }
  })
  const finished = runStdioBridge({ ...options, input, output })
  finished.catch(() => {})
  let stopped = false
  return {
    input,
    output,
    messages,
    send(message) { input.write(JSON.stringify(message) + '\n') },
    async rpc(id, method, params = {}, timeoutMs = 6000) {
      this.send({ jsonrpc: '2.0', id, method, params })
      return this.waitFor(m => m.id === id, timeoutMs, `response id=${id}`)
    },
    async waitFor(predicate, timeoutMs = 5000, label = 'condition') {
      const start = Date.now()
      for (;;) {
        const found = messages.find(predicate)
        if (found) return found
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Timed out waiting for ${label}; seen: ${JSON.stringify(messages.map(m => m.id ?? m.method))}`)
        }
        await delay(20)
      }
    },
    async stop() {
      if (stopped) return finished
      stopped = true
      input.end()
      try {
        await Promise.race([
          finished,
          delay(8000).then(() => { throw new Error('bridge did not stop within 8s') }),
        ])
      } finally {
        input.destroy()
        output.destroy()
      }
      return finished
    },
  }
}

function mockSessionTools(tag, log) {
  const tools = ['alpha', 'beta', 'gamma'].map(name => ({
    name: `tool_${name}`,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: { v: { type: 'number' } } },
  }))
  return {
    async list(sessionId, clientName) {
      log.push({ kind: 'list', tag, sessionId, clientName })
      return tools
    },
    async call(sessionId, agentLabel, name, args) {
      log.push({ kind: 'call', tag, sessionId, agentLabel, name, args })
      return { content: [{ type: 'text', text: JSON.stringify({ tag, name, args, agentLabel }) }] }
    },
  }
}

const initParams = () => ({ protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { ...CLIENT_INFO } })
const parseCallTag = msg => JSON.parse(msg.result.content[0].text)

test('gateway 端口优先复用旧 gateway.json、占用时回退随机端口、显式 port 不复用', async () => {
  const dir = makeTempDir()
  const blockers = []
  const gateways = []
  try {
    const dataDir = join(dir, 'data-reuse')
    const gw1 = await createLocalMcpGateway({ dataDir })
    gateways.push(gw1)
    const firstPort = gw1.port
    assert.ok(firstPort > 0)
    await gw1.close()
    gateways.pop()
    assert.equal(existsSync(gatewayFile(dataDir)), false, 'clean close removes gateway.json')

    // Simulate unclean exit leaving stale gateway.json behind; next default start reuses that port.
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(gatewayFile(dataDir), JSON.stringify({ url: `http://127.0.0.1:${firstPort}/mcp`, port: firstPort, pid: 999999 }))
    const gw2 = await createLocalMcpGateway({ dataDir })
    gateways.push(gw2)
    assert.equal(gw2.port, firstPort, 'reuses port from stale gateway.json when port is omitted')
    assert.equal(JSON.parse(readFileSync(gatewayFile(dataDir), 'utf8')).port, firstPort)
    await gw2.close()
    gateways.pop()

    // Occupied old port (EADDRINUSE) -> falls back to random port 0 and rewrites gateway.json.
    const blocker = createNetServer()
    blockers.push(blocker)
    await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve))
    const busyPort = blocker.address().port
    const busyDir = join(dir, 'data-busy')
    mkdirSync(busyDir, { recursive: true })
    writeFileSync(gatewayFile(busyDir), JSON.stringify({ url: `http://127.0.0.1:${busyPort}/mcp`, port: busyPort }))
    const gwBusy = await createLocalMcpGateway({ dataDir: busyDir, port: 0 })
    gateways.push(gwBusy)
    assert.ok(gwBusy.port > 0 && gwBusy.port !== busyPort)
    const health = await localRequest(`http://127.0.0.1:${gwBusy.port}/healthz`, { method: 'GET' })
    assert.equal(health.status, 200)

    // Invalid stored port -> ignores and listens on random port.
    const gwInvalidDir = join(dir, 'data-invalid')
    mkdirSync(gwInvalidDir, { recursive: true })
    writeFileSync(gatewayFile(gwInvalidDir), JSON.stringify({ url: 'http://127.0.0.1:1/mcp', port: 'not-a-port' }))
    const gwInvalid = await createLocalMcpGateway({ dataDir: gwInvalidDir })
    gateways.push(gwInvalid)
    assert.ok(gwInvalid.port > 0)

    // Explicit non-zero port ignores stale gateway.json port.
    const explicitDir = join(dir, 'data-explicit')
    mkdirSync(explicitDir, { recursive: true })
    writeFileSync(gatewayFile(explicitDir), JSON.stringify({ port: busyPort }))
    const gwExplicit = await createLocalMcpGateway({ dataDir: explicitDir, port: firstPort })
    gateways.push(gwExplicit)
    assert.equal(gwExplicit.port, firstPort)
  } finally {
    for (const gw of gateways.splice(0)) await gw.close().catch(() => {})
    for (const b of blockers.splice(0)) await new Promise(resolve => b.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('场景1：同端口重启 session 丢失 -> 桥 single-flight 重新 initialize 保留 clientName 并补发 list_changed', async () => {
  const dir = makeTempDir()
  const dataDir = join(dir, 'data')
  let gw1 = null, gw2 = null, bridge = null
  const log1 = [], log2 = []
  let gw2InitCount = 0
  try {
    gw1 = await createLocalMcpGateway({ dataDir, sessionTools: mockSessionTools('gw1', log1) })
    const port = gw1.port
    bridge = createBridge({ dataDir })

    const initResp = await bridge.rpc(1, 'initialize', initParams())
    assert.equal(initResp.result.serverInfo.name, 'linxiq')
    bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

    const before = await bridge.rpc(2, 'tools/call', { name: 'tool_alpha', arguments: { v: 1 } })
    assert.equal(before.result.isError, undefined)
    assert.equal(parseCallTag(before).agentLabel, CLIENT_INFO.name)
    assert.ok(log1.some(entry => entry.kind === 'call' && entry.agentLabel === CLIENT_INFO.name))

    await gw1.close()
    gw1 = null

    // Fresh gateway on the SAME port with empty session map (in-memory sessions lost).
    gw2 = await createLocalMcpGateway({
      dataDir,
      port,
      sessionTools: mockSessionTools('gw2', log2),
      audit: entry => { if (entry.tool === 'mcp.initialize') gw2InitCount += 1 },
    })
    assert.equal(gw2.port, port)

    // Concurrent requests all hit 404 with the old session id; all must recover transparently.
    const [r10, r11, r12] = await Promise.all([
      bridge.rpc(10, 'tools/call', { name: 'tool_alpha', arguments: { v: 10 } }),
      bridge.rpc(11, 'tools/call', { name: 'tool_beta', arguments: { v: 11 } }),
      bridge.rpc(12, 'tools/call', { name: 'tool_gamma', arguments: { v: 12 } }),
    ])
    for (const [msg, v] of [[r10, 10], [r11, 11], [r12, 12]]) {
      assert.equal(msg.error, undefined, JSON.stringify(msg.error))
      const parsed = parseCallTag(msg)
      assert.equal(parsed.tag, 'gw2')
      assert.equal(parsed.args.v, v)
      assert.equal(parsed.agentLabel, CLIENT_INFO.name)
    }
    assert.equal(gw2InitCount, 1, 'concurrent 404s share a single re-initialize (single-flight)')
    assert.ok(log2.every(entry => entry.agentLabel !== 'unknown-agent' && entry.clientName !== 'unknown-agent'))
    assert.ok(bridge.messages.some(m => m.method === 'notifications/tools/list_changed'), 'stdio received list_changed')

    // Following calls keep using the new session without another handshake.
    const r13 = await bridge.rpc(13, 'tools/call', { name: 'tool_alpha', arguments: { v: 13 } })
    assert.equal(parseCallTag(r13).tag, 'gw2')
    assert.equal(gw2InitCount, 1)

    await bridge.stop()
    bridge = null
    await gw2.close()
    gw2 = null
  } finally {
    if (bridge) await bridge.stop().catch(() => {})
    if (gw1) await gw1.close().catch(() => {})
    if (gw2) await gw2.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('场景2：换端口 gateway.json 重写 -> 桥换端口恢复；暂时连不上先回 -32000，恢复后下次请求自动跟上新端口', async () => {
  const dir = makeTempDir()
  const dataDir = join(dir, 'data')
  let gw1 = null, gw2 = null, bridge = null
  try {
    const log1 = [], log2 = []
    gw1 = await createLocalMcpGateway({ dataDir, port: 0, sessionTools: mockSessionTools('port-a', log1) })
    const firstPort = gw1.port
    bridge = createBridge({ dataDir, gatewayUrl: gw1.url })

    await bridge.rpc(1, 'initialize', initParams())
    const r1 = await bridge.rpc(2, 'tools/call', { name: 'tool_alpha', arguments: {} })
    assert.equal(parseCallTag(r1).tag, 'port-a')

    // Close GW1 and bring up GW2 on a new random port sharing dataDir (rewrites gateway.json) before next call.
    await gw1.close()
    gw1 = null
    gw2 = await createLocalMcpGateway({ dataDir, port: 0, sessionTools: mockSessionTools('port-b', log2) })
    const discovery = JSON.parse(readFileSync(gatewayFile(dataDir), 'utf8'))
    assert.equal(discovery.port, gw2.port)
    if (gw2.port !== firstPort) assert.notEqual(discovery.url, `http://127.0.0.1:${firstPort}/mcp`)

    const r3 = await bridge.rpc(3, 'tools/call', { name: 'tool_beta', arguments: { via: 'new-port' } })
    assert.equal(r3.error, undefined, JSON.stringify(r3.error))
    assert.equal(parseCallTag(r3).tag, 'port-b')
    assert.equal(parseCallTag(r3).agentLabel, CLIENT_INFO.name)
    assert.ok(bridge.messages.some(m => m.method === 'notifications/tools/list_changed'))

    // Now stop GW2 and send a request while nothing is listening: expect -32000 (no blind retry of tools/call).
    await gw2.close()
    gw2 = null
    const failed = await bridge.rpc(4, 'tools/call', { name: 'tool_alpha', arguments: {} }, 6000)
    assert.equal(failed.error?.code, -32000)
    assert.ok(!log2.some(entry => entry.kind === 'call' && entry.args?.duringOutage))

    // Bring GW3 up on yet another random port with same dataDir; next request refreshes gateway.json and succeeds.
    const log3 = []
    gw2 = await createLocalMcpGateway({ dataDir, port: 0, sessionTools: mockSessionTools('port-c', log3) })
    const r5 = await bridge.rpc(5, 'tools/call', { name: 'tool_gamma', arguments: { afterOutage: true } })
    assert.equal(r5.error, undefined, JSON.stringify(r5.error))
    assert.equal(parseCallTag(r5).tag, 'port-c')
    assert.equal(parseCallTag(r5).agentLabel, CLIENT_INFO.name)

    await bridge.stop()
    bridge = null
    await gw2.close()
    gw2 = null
  } finally {
    if (bridge) await bridge.stop().catch(() => {})
    if (gw1) await gw1.close().catch(() => {})
    if (gw2) await gw2.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SSE 断连自动重连：退避重连拿到 200 后向 stdio 补发 list_changed，后续 SSE 推送恢复且无需重新 initialize', async () => {
  const dir = makeTempDir()
  let gwInitCount = 0
  const gw = await createLocalMcpGateway({
    dataDir: join(dir, 'data'),
    audit: entry => { if (entry.tool === 'mcp.initialize') gwInitCount += 1 },
  })

  // Loopback forwarding proxy so we can sever SSE sockets while keeping gateway sessions intact.
  const upstreams = new Set()
  const proxy = createHttpServer((req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${gw.port}` }
    const up = httpRequest({ hostname: '127.0.0.1', port: gw.port, path: req.url, method: req.method, headers }, upRes => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    upstreams.add(up)
    up.on('close', () => upstreams.delete(up))
    up.on('error', () => { try { res.destroy() } catch { /* ignore */ } })
    req.pipe(up)
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}/mcp`
  let bridge = null
  try {
    bridge = createBridge({ gatewayUrl: proxyUrl })
    await bridge.rpc(1, 'initialize', initParams())
    // Wait for SSE channel to be established through proxy (two active SSE sides: client->proxy and proxy->gateway).
    const waitStart = Date.now()
    while (upstreams.size < 1 && Date.now() - waitStart < 2000) await delay(20)
    await delay(150)

    // Drop all connections on proxy side: bridge SSE socket closes/resets, gateway session stays alive.
    for (const up of [...upstreams]) up.destroy()
    proxy.closeAllConnections?.()

    // Bridge should reconnect within ~1s backoff and emit list_changed after receiving 200 SSE headers.
    const note = await bridge.waitFor(m => m.method === 'notifications/tools/list_changed', 5000, 'list_changed after SSE reconnect')
    assert.equal(note.method, 'notifications/tools/list_changed')
    assert.equal(gwInitCount, 1, 'SSE reconnect reuses existing session without re-initializing')

    // New SSE stream delivers gateway broadcast notifications to stdio.
    const beforeCount = bridge.messages.filter(m => m.method === 'notifications/tools/list_changed').length
    gw.registerPlugin({
      id: 'canvasdemo',
      tools: [{ name: 'draw_box', description: 'demo', inputSchema: { type: 'object', properties: {} } }],
      call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    })
    const startCountWait = Date.now()
    while (Date.now() - startCountWait < 3000) {
      const count = bridge.messages.filter(m => m.method === 'notifications/tools/list_changed').length
      if (count > beforeCount) break
      await delay(20)
    }
    assert.ok(bridge.messages.filter(m => m.method === 'notifications/tools/list_changed').length > beforeCount, 'SSE push works after reconnect')

    // A real event during the next short disconnection is queued by the gateway.
    // The reconnect bridge must deliver that event once rather than queueing its
    // own speculative invalidation as well.
    const beforePending = bridge.messages.filter(m => m.method === 'notifications/tools/list_changed').length
    for (const up of [...upstreams]) up.destroy()
    proxy.closeAllConnections?.()
    await delay(100)
    gw.unregisterPlugin('canvasdemo')
    const pendingStart = Date.now()
    while (Date.now() - pendingStart < 5000 && bridge.messages.filter(m => m.method === 'notifications/tools/list_changed').length === beforePending) await delay(20)
    await delay(150)
    assert.equal(bridge.messages.filter(m => m.method === 'notifications/tools/list_changed').length, beforePending + 1)


    await bridge.stop()
    bridge = null
  } finally {
    if (bridge) await bridge.stop().catch(() => {})
    for (const up of [...upstreams]) up.destroy()
    proxy.closeAllConnections?.()
    await new Promise(resolve => proxy.close(resolve))
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('场景3：非空未知 mcp-session-id 在 POST/GET 返回 404 SESSION_NOT_FOUND；无 sid POST/GET 与 DELETE 幂等保持兼容', async () => {
  const dir = makeTempDir()
  const gw = await createLocalMcpGateway({ dataDir: join(dir, 'data') })
  const sseCleanups = []
  try {
    const unknownHeaders = { 'content-type': 'application/json', 'mcp-session-id': 'session-that-does-not-exist' }
    const postBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })

    const badPost = await localRequest(gw.url, { method: 'POST', headers: unknownHeaders, body: postBody })
    assert.equal(badPost.status, 404)
    assert.deepEqual(JSON.parse(badPost.text), { error: { code: 'SESSION_NOT_FOUND', message: 'Unknown or expired MCP session' } })

    const badGet = await openSseRaw(gw.url, { 'mcp-session-id': 'session-that-does-not-exist' })
    assert.equal(badGet.status, 404)
    assert.equal(JSON.parse(badGet.text).error.code, 'SESSION_NOT_FOUND')

    // Without mcp-session-id, POST creates a session (backward compatibility for sessionless callers).
    const okPost = await localRequest(gw.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: postBody })
    assert.equal(okPost.status, 200)
    assert.ok(okPost.headers['mcp-session-id'])
    assert.ok(JSON.parse(okPost.text).result.tools.some(t => t.name === 'link_context'))
    const sid = okPost.headers['mcp-session-id']

    // GET without sid still opens an SSE listener.
    const okGet = await openSseRaw(gw.url)
    assert.equal(okGet.status, 200)
    assert.match(String(okGet.contentType), /text\/event-stream/)
    sseCleanups.push(okGet.close)

    // DELETE unknown session is idempotent.
    const delUnknown1 = await localRequest(gw.url, { method: 'DELETE', headers: unknownHeaders })
    const delUnknown2 = await localRequest(gw.url, { method: 'DELETE', headers: unknownHeaders })
    assert.equal(delUnknown1.status, 204)
    assert.equal(delUnknown2.status, 204)

    // After deleting a known session, that sid becomes unknown (404 on reuse, 204 on repeat DELETE).
    const delKnown = await localRequest(gw.url, { method: 'DELETE', headers: { 'mcp-session-id': sid } })
    assert.equal(delKnown.status, 204)
    const afterDelete = await localRequest(gw.url, { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-session-id': sid }, body: postBody })
    assert.equal(afterDelete.status, 404)
    const delAgain = await localRequest(gw.url, { method: 'DELETE', headers: { 'mcp-session-id': sid } })
    assert.equal(delAgain.status, 204)
  } finally {
    for (const close of sseCleanups) close()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('场景4：link_canvas 移出 retired、默认白名单含 link_canvas 与 link_plugin_events，allowedTools 语义不变', async () => {
  assert.equal(isMcpDeviceToolPermitted('link_canvas'), true)
  assert.equal(isMcpDeviceToolPermitted('link_plugin_events'), true)
  for (const name of ['link_conventions', 'link_ssh', 'link_agent', 'link_jev', 'link_mcp_hub']) {
    assert.equal(isMcpDeviceToolPermitted(name), false, `${name} stays retired`)
  }
  assert.equal(isMcpDeviceToolPermitted('link_canvas', ['link_canvas']), true)
  assert.equal(isMcpDeviceToolPermitted('link_plugin_events', ['link_canvas']), false)
  assert.equal(isMcpDeviceToolPermitted('link_devices', ['link_canvas']), false)
  assert.equal(isMcpDeviceToolPermitted('link_canvas', []), false)

  // Exercise through createMcpDeviceTools + serveLocalMcp as well.
  const pluginEventsCalls = []
  const device = {
    deviceId: 'pc-canvas', name: 'workstation-win', online: true, platform: 'win32',
    describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['command'] }] },
  }
  const deviceTools = createMcpDeviceTools({
    version: 'test',
    masterName: 'workstation-win',
    masterId: 'pc-canvas',
    controller: {
      async devices() { return [device] },
      async resolve() { return device },
      async describe() { return device.describe },
      async tools() { return { tools: [{ name: 'command', description: 'command', inputSchema: { type: 'object', properties: {} } }] } },
      async call() { return { content: [{ type: 'text', text: 'ok' }] } },
      async pluginEvents(deviceId, method, params) {
        pluginEventsCalls.push({ deviceId, method, params })
        return method === 'events/ack' ? { accepted: true } : { idle: true }
      },
      async endOperator() {},
    },
  })
  try {
    const listed = await deviceTools.list('session-tools', 'agent-a')
    const names = listed.map(t => t.name)
    assert.ok(names.includes('link_plugin_events'), `link_plugin_events listed: ${names.join(',')}`)
    assert.ok(!names.includes('link_agent'))

    const polled = await deviceTools.call('session-tools', 'agent-a', 'link_plugin_events', { device: 'workstation-win', action: 'poll', wait_ms: 0 })
    assert.equal(polled.isError, undefined)
    assert.equal(pluginEventsCalls.length > 0, true)

    await assert.rejects(deviceTools.call('session-tools', 'agent-a', 'link_jev', {}), /not available/)
    await assert.doesNotReject(deviceTools.call('session-tools', 'agent-a', 'link_canvas', { device: 'workstation-win', action: 'notes' }))
  } finally {
    await deviceTools.close()
  }
})

test('首次 list 后补齐通知只发送一次；旧 4 秒兜底不得重复通知，close 清除定时器', async t => {
  const notifications = []
  let lateTimer = null
  const commandTool = { name: 'command', description: 'command', inputSchema: { type: 'object', properties: {} } }
  const filesTool = { name: 'files', description: 'files', inputSchema: { type: 'object', properties: {} } }
  const fastDevice = {
    deviceId: 'pc-fast', name: 'workstation-win', online: true, platform: 'win32',
    describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['command'] }] },
  }
  const lateDevice = {
    deviceId: 'pc-late', name: 'laptop-mac', online: true, platform: 'darwin',
    describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['files'] }] },
  }

  const growTools = createMcpDeviceTools({
    version: 'test',
    controller: {
      async devices({ onDescribed } = {}) {
        onDescribed?.(fastDevice)
        lateTimer = setTimeout(() => onDescribed?.(lateDevice), 1200)
        return [fastDevice]
      },
      async resolve(name) { return name === 'laptop-mac' ? lateDevice : fastDevice },
      async describe(deviceId) { return (deviceId === 'pc-late' ? lateDevice : fastDevice).describe },
      async tools(deviceId) { return { tools: deviceId === 'pc-late' ? [filesTool] : [commandTool] } },
      async call() { return { content: [{ type: 'text', text: 'ok' }] } },
      async endOperator() {},
    },
  })
  growTools.onNotification((sessionId, message) => notifications.push({ sessionId, message }))

  const stableTools = createMcpDeviceTools({
    version: 'test',
    controller: {
      async devices() { return [fastDevice] },
      async resolve() { return fastDevice },
      async describe() { return fastDevice.describe },
      async tools() { return { tools: [commandTool] } },
      async endOperator() {},
    },
  })
  const stableNotes = []
  stableTools.onNotification((sessionId, message) => stableNotes.push({ sessionId, message }))

  t.after(async () => {
    if (lateTimer) clearTimeout(lateTimer)
    await growTools.close()
    await stableTools.close()
  })

  const firstGrow = await growTools.list('s-grow', 'agent-grow')
  const firstGrowNames = firstGrow.map(tool => tool.name)
  assert.ok(firstGrowNames.includes('link_command'))
  assert.ok(!firstGrowNames.includes('link_files'), 'first list returns partial tool set before late device arrives')

  // Two other sessions: one unchanged, one closed before the 4s timer fires.
  await stableTools.list('s-stable', 'agent-stable')
  await stableTools.list('s-closed', 'agent-closed')
  await stableTools.closeSession('s-closed')

  // Real background completion is the authoritative change; it should arrive
  // promptly, not require a second names-only refresh at the old 4s timer.
  const start = Date.now()
  while (Date.now() - start < 3000 && !notifications.some(n => n.sessionId === 's-grow' && n.message.method === 'notifications/tools/list_changed')) await delay(25)
  assert.ok(notifications.some(n => n.sessionId === 's-grow' && n.message.method === 'notifications/tools/list_changed'))
  assert.ok((await growTools.list('s-grow', 'agent-grow')).some(tool => tool.name === 'link_files'))
  // Wait past the original fallback interval: no duplicate on an unchanged
  // verified signature, and no emission for stable or closed sessions.
  await delay(Math.max(0, 4400 - (Date.now() - start)))
  assert.equal(notifications.filter(n => n.sessionId === 's-grow' && n.message.method === 'notifications/tools/list_changed').length, 1)
  assert.deepEqual(stableNotes.filter(n => n.message.method === 'notifications/tools/list_changed'), [])

})

test('跨设备插件放行与冷启动保护：默认规则放行远端 link_wechat_*、拦截 link_wechat_watch，冷启动未返回时不显示空括号且拒绝时立刻移除', async t => {
  const wechatReadTool = {
    name: 'wechat_accounts_read',
    description: 'Read WeChat accounts',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean' } } },
  }
  const winHost = {
    deviceId: 'pc-win-wechat', name: 'HOME-PC', online: true, platform: 'win32',
    describe: {
      product: 'linxiq', appVersion: '1.0.0-rc.15',
      connectors: [
        { type: 'computer', tools: ['computer'] },
        { type: 'plugin:wechat', resources: true, tools: ['wechat_accounts_read'] },
      ],
    },
  }
  let releaseColdPlugin
  let pluginMode = 'hold' // 'hold' | 'ready' | 'deny'
  const calls = []
  const deviceTools = createMcpDeviceTools({
    version: '1.0.0-rc.15',
    controller: {
      async devices({ onDescribed } = {}) { onDescribed?.(winHost); return [winHost] },
      async resolve() { return winHost },
      async describe() { return winHost.describe },
      async tools(_deviceId, route) {
        if (route === 'plugin:wechat') {
          if (pluginMode === 'hold') {
            await new Promise(resolve => { releaseColdPlugin = resolve })
            return { tools: [wechatReadTool] }
          }
          if (pluginMode === 'deny') throw new Error('ACCESS_DENIED')
          return { tools: [wechatReadTool] }
        }
        return { tools: [{ name: 'computer', description: 'computer', inputSchema: { type: 'object', properties: {} } }] }
      },
      async call(deviceId, connector, name, args) {
        calls.push({ deviceId, connector, name, args })
        return { content: [{ type: 'text', text: JSON.stringify({ accounts: ['wxid_test'] }) }] }
      },
      async endOperator() {},
    },
  })
  t.after(async () => { releaseColdPlugin?.(); await deviceTools.close() })

  // 1. Cold-start when plugin tools() is still in-flight past LOOKUP_BUDGET_MS: must NOT render misleading `plugin:wechat[]`
  const devCold = await deviceTools.call('s-wx', 'agent-wx', 'link_devices', { refresh: true })
  const coldText = devCold.content[0].text
  assert.ok(!coldText.includes('plugin:wechat[]'), `must not show empty brackets on cold-start: ${coldText}`)
  assert.ok(coldText.includes('discovering'), `must indicate discovering state: ${coldText}`)

  // 2. Once plugin resolves, retrying refresh immediately resolves pending plugin tools (even within LOOKUP_GAP_MS)
  pluginMode = 'ready'
  releaseColdPlugin?.()
  const devWarm = await deviceTools.call('s-wx', 'agent-wx', 'link_devices', { refresh: true })
  assert.ok(devWarm.content[0].text.includes('wechat_accounts_read'), `expected resolved plugin tool: ${devWarm.content[0].text}`)
  const listed = await deviceTools.list('s-wx', 'agent-wx')
  assert.ok(listed.some(tool => tool.name === 'link_wechat_accounts_read'), 'remote plugin tool must be permitted')
  const res = await deviceTools.call('s-wx', 'agent-wx', 'link_wechat_accounts_read', { device: 'HOME-PC' })
  assert.equal(res.isError, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].connector, 'plugin:wechat')
  assert.equal(calls[0].name, 'wechat_accounts_read')

  // 3. Retired link_wechat_watch stays blocked
  await assert.rejects(deviceTools.call('s-wx', 'agent-wx', 'link_wechat_watch', {}), /not available/)

  // 4. Explicit denial/revocation removes plugin tools cleanly (security invariant)
  pluginMode = 'deny'
  const s2 = await deviceTools.list('s-wx-deny', 'agent-wx')
  assert.ok(!s2.some(tool => tool.name === 'link_wechat_accounts_read'), 'denied plugin must not be listed')
})
