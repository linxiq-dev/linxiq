import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { request as httpRequest } from 'node:http'

import { serveLocalMcp, compactResult } from '../products/linxiq-computer/local-mcp.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { createLinkServicesCoreTool, createLinkStorageCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'
import { createServices } from '../products/linxiq-computer/services.js'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { createWorkbenchChannel, parseWorkbenchMessage, WORKBENCH_VERSION_V2 } from '../products/linxiq-computer/service-workbench-channel.js'
import { createRotatingLogWriter } from '../products/linxiq-computer/daemon.js'
import { copyCommand } from '../products/linxiq-computer/file-copy.js'
import { deviceOperation } from '../products/linxiq-computer/computer/operations.js'
import { callFeedback } from '../products/linxiq-computer/feedback-tool.js'
import { getAutostart } from '../products/linxiq-computer/autostart.js'
import { toolContent } from '../products/linxiq-computer/mcp.js'
import { validateToolArguments, retiredToolMessage } from '../products/linxiq-computer/mcp-validate.js'

function startMcpHarness(t, opts) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map(), notifications = []
  createInterface({ input: output }).on('line', line => {
    const msg = JSON.parse(line)
    if (msg.id !== undefined && waiting.has(msg.id)) {
      const fn = waiting.get(msg.id)
      waiting.delete(msg.id)
      fn(msg)
    } else if (msg.method) {
      notifications.push(msg)
    }
  })
  const served = serveLocalMcp({ ...opts, input, output })
  t.after(() => { input.end(); return served })
  let next = 1
  const request = (method, params) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return { request, notifications }
}

test('rc.21 Group 1B + 2: online device with describeError is NEVER silently dropped, tools/list surfaces _meta warning, and refresh:true bypasses 5s cache', async t => {
  let callCount = 0
  let forceFlags = []
  const failingDevice = {
    deviceId: 'dev-slow', name: 'HOME-PC', platform: 'win32', online: true,
    describeError: 'CONNECTION_FAILED',
  }
  const recoveredDevice = {
    deviceId: 'dev-slow', name: 'HOME-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '1.0.0-rc.21', machineId: 'm-home', connectors: [{ type: 'computer', tools: ['computer'] }] },
  }
  const { request } = startMcpHarness(t, {
    version: '1.0.0-rc.21',
    masterId: 'm-self',
    controller: {
      devices: async (opts = {}) => {
        callCount++
        forceFlags.push(Boolean(opts.forceRefresh))
        if (callCount === 1) return [failingDevice]
        opts.onDescribed?.(recoveredDevice)
        return [recoveredDevice]
      },
      tools: async () => ({ tools: [{ name: 'computer', description: 'Desktop', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } }] }),
      resolve: async () => recoveredDevice,
      call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    },
  })

  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa', version: '1' } })

  // Cold-start tools/list sees unreachable online device -> MUST include _meta['linxiq.com/discovery'] and warning in link_devices description
  const listed1 = (await request('tools/list', {})).result
  assert.equal(listed1._meta?.['linxiq.com/discovery']?.complete, false)
  assert.equal(listed1._meta['linxiq.com/discovery'].unreachableDevices[0].name, 'HOME-PC')
  const devTool1 = listed1.tools.find(tool => tool.name === 'link_devices')
  assert.match(devTool1.description, /WARNING: Initial discovery is still in progress or partial/)

  // Calling link_devices shows explicit warning instead of silently pretending zero devices exist
  const devRes1 = (await request('tools/call', { name: 'link_devices', arguments: {} })).result
  assert.match(devRes1.content[0].text, /HOME-PC.*describe failed: CONNECTION_FAILED/)

  // Wait > 1s (still well under old 5s LOOKUP_GAP_MS) and call refresh:true -> MUST bypass cache & pass forceRefresh:true
  await new Promise(r => setTimeout(r, 1_100))
  const devRes2 = (await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })).result
  assert.equal(callCount, 2, 'refresh:true bypassed the 5s LOOKUP_GAP_MS')
  assert.equal(forceFlags.at(-1), true, 'forceRefresh:true forwarded to controller.devices')
  assert.match(devRes2.content[0].text, /HOME-PC \(win32, online\): computer\[computer\]/)
  assert.ok(!/describe failed/.test(devRes2.content[0].text))

  // Once settled, tools/list _meta disappears and link_devices description returns clean
  const listed2 = (await request('tools/list', {})).result
  assert.equal(listed2._meta, undefined)
  assert.ok(!/WARNING: Initial discovery/.test(listed2.tools.find(tool => tool.name === 'link_devices').description))
})

test('rc.21 Group 1: mcpDeviceTools.onControlReconnect purges stale peer links and only notifies changed active MCP sessions', async t => {
  let droppedAll = 0
  const notifications = []
  const pc = {
    deviceId: 'dev-1', name: 'HOME-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '1.0.0-rc.21', connectors: [{ type: 'computer', tools: ['computer'] }] },
  }
  const dt = createMcpDeviceTools({
    version: '1.0.0-rc.21',
    controller: {
      devices: async ({ onDescribed } = {}) => { onDescribed?.(pc); return [pc] },
      tools: async () => ({ tools: [{ name: 'computer', description: 'Desktop', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } }] }),
      resolve: async () => pc,
      dropAll: () => { droppedAll++ },
    },
  })
  t.after(() => dt.close())
  dt.onNotification((sid, msg) => notifications.push({ sid, msg }))
  await dt.list('sess-1', 'qa')
  await dt.onControlReconnect()
  assert.equal(droppedAll, 1)
  assert.deepEqual(notifications, [], 'same verified catalog is not a change')
  pc.name = 'HOME-PC-renamed'
  await dt.onControlReconnect()
  assert.equal(droppedAll, 2)
  assert.ok(notifications.some(n => n.sid === 'sess-1' && n.msg.method === 'notifications/tools/list_changed'))
  assert.equal(notifications.length, 1)
})

test('rc.21 Group 3: services.js syncs route table BEFORE opening publisher tunnel (cures restart 403) + v2 workbench ping/pong & silence reconnect', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-rc21-svc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const order = []
  class FakeWS {
    constructor(url) {
      this.url = url
      this.readyState = 0
      order.push('ws-open')
      queueMicrotask(() => { this.readyState = 1; this.onopen?.({}) })
    }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  }

  const fakeFetch = async url => {
    const p = new URL(url).pathname
    if (p === '/api/v1/site') {
      order.push('site')
      return new Response(JSON.stringify({ publisherHost: 'pub.test', assertionPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }), { status: 200 })
    }
    if (p === '/api/v1/services') {
      order.push('sync-services')
      return new Response(JSON.stringify({ items: [{ id: 'svc-1', deviceId: 'dev-1', slug: 'demo', name: 'Demo', host: 'demo.app.test', localPort: 3000, status: 'active', version: 2 }] }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  // Seed persisted service on disk (simulating daemon restart with an existing published service)
  const svc = createServices({
    home: dir,
    server: () => 'https://dev.linxiq.test',
    account: () => 'u@test',
    token: async () => 'lxq_dev_' + 'a'.repeat(32),
    deviceId: () => 'dev-1',
    fetch: fakeFetch,
    WebSocketImpl: FakeWS,
    timing: { beat: 60_000, sync: 60_000 },
  })
  t.after(() => svc.close())

  // Publish once to persist on disk, then recreate fresh instance to simulate restart
  const firstFetch = async (url, init) => {
    const p = new URL(url).pathname
    if (init?.method === 'POST' && p === '/api/v1/services') {
      return new Response(JSON.stringify({ service: { id: 'svc-1', deviceId: 'dev-1', slug: 'demo', name: 'Demo', host: 'demo.app.test', localPort: 3000, status: 'active', version: 1 } }), { status: 201 })
    }
    return fakeFetch(url)
  }
  const boot1 = createServices({
    home: dir, server: () => 'https://dev.linxiq.test', account: () => 'u@test',
    token: async () => 'lxq_dev_' + 'a'.repeat(32), deviceId: () => 'dev-1',
    fetch: firstFetch, WebSocketImpl: FakeWS, timing: { beat: 60_000, sync: 60_000 },
  })
  await boot1.publish({ name: 'Demo', localPort: 3000, slug: 'demo' })
  boot1.close()

  // Restart: sync-services MUST happen strictly BEFORE ws-open!
  order.length = 0
  const boot2 = createServices({
    home: dir, server: () => 'https://dev.linxiq.test', account: () => 'u@test',
    token: async () => 'lxq_dev_' + 'a'.repeat(32), deviceId: () => 'dev-1',
    fetch: fakeFetch, WebSocketImpl: FakeWS, timing: { beat: 60_000, sync: 60_000 },
  })
  t.after(() => boot2.close())
  boot2.start()
  await new Promise(r => setTimeout(r, 120))
  const syncIdx = order.indexOf('sync-services')
  const wsIdx = order.indexOf('ws-open')
  assert.ok(syncIdx !== -1 && wsIdx !== -1, `expected both sync-services and ws-open, got ${order.join(', ')}`)
  assert.ok(syncIdx < wsIdx, `sync-services must run BEFORE ws-open (got ${order.join(' -> ')})`)

  // Verify workbench channel v2 ping/pong parsing + silence reconnect
  assert.deepEqual(parseWorkbenchMessage('{"t":"ping","ts":123}'), { t: 'ping', ts: 123 })
  assert.deepEqual(parseWorkbenchMessage('{"t":"pong","ts":123}'), { t: 'pong', ts: 123 })

  const sentFrames = []
  let closes = 0
  let opens = 0
  class HeartbeatWS {
    constructor() {
      this.readyState = 0
      opens++
      queueMicrotask(() => {
        this.readyState = 1
        this.onopen?.({})
      })
    }
    send(raw) {
      const m = JSON.parse(raw)
      sentFrames.push(m)
      if (m.t === 'hello') {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'ready', v: WORKBENCH_VERSION_V2, window: 262144, chunk: 65536 }) }))
      }
      // Deliberately do NOT reply to pings -> triggers silence watchdog!
    }
    close(code) {
      closes++
      this.readyState = 3
      this.onclose?.({ code: code ?? 1012, reason: 'heartbeat timeout' })
    }
  }
  const ch = createWorkbenchChannel({
    url: 'wss://pub.test/_linxiq/publisher',
    ticket: async () => 'lxq_dev_' + 'b'.repeat(32),
    gatewayPort: () => 18080,
    WebSocketImpl: HeartbeatWS,
    timing: { pingMs: 50, idleMs: 140, retryMs: [30] },
  })
  t.after(() => ch.stop())
  ch.start()
  await new Promise(r => setTimeout(r, 320))
  assert.ok(sentFrames.some(f => f.t === 'ping'), 'v2 publisher sent proactive ping')
  assert.ok(closes >= 1 && opens >= 2, `expected silence close & reconnect (closes=${closes}, opens=${opens})`)

  // Verify link_services exposes publisherConnected + runtimeStatus, and service-access call() explains 503/network errors
  const svcTool = createLinkServicesCoreTool({
    servicesV1: async () => ({
      items: [
        { id: 's1', slug: 'svc1', name: 'Svc1', deviceId: 'd1', host: 'svc1.app.test', localPort: 3000, status: 'active', publisherConnected: false },
        { id: 's2', slug: 'svc2', name: 'Svc2', deviceId: 'd2', host: 'svc2.app.test', localPort: 3001, status: 'active', publisherConnected: true },
      ],
    }),
    services: () => ({ list: () => ({ items: [] }) }),
    serviceAccess: () => null,
    isLocalDevice: () => true,
  })
  const svcList = JSON.parse((await svcTool.call({ action: 'list' })).content[0].text)
  assert.equal(svcList.items[0].publisherConnected, false)
  assert.equal(svcList.items[0].runtimeStatus, 'channel-disconnected')
  assert.equal(svcList.items[1].publisherConnected, true)
  assert.equal(svcList.items[1].runtimeStatus, 'online')

  const access = createServiceAccess({
    home: dir,
    server: () => 'https://dev.linxiq.test',
    account: () => 'u@test',
    token: async () => 'lxq_dev_' + 'c'.repeat(32),
    fetch: async url => {
      if (String(url).includes('/api/v1/services')) {
        return new Response(JSON.stringify({ items: [{ id: 's1', name: 'Svc1', host: 'svc1.app.test', status: 'active', publisherConnected: false }] }), { status: 200 })
      }
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect refused' } })
    },
  })
  await assert.rejects(() => access.call({ target: 'svc1.app.test' }), /ECONNREFUSED.*发布通道当前处于断开状态/)
})

test('rc.21 Group 4: createRotatingLogWriter adds ISO timestamps, skips double timestamps, and rotates cleanly across .1/.2/.3', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-rc21-log-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'runtime.log')
  const fixedNow = () => new Date('2026-12-30T08:00:00.000Z')
  const writer = createRotatingLogWriter({ file, maxBytes: 120, maxBackups: 3, now: fixedNow })

  writer.writeLine('out', 'first line without timestamp')
  writer.writeLine('err', '2026-12-30T08:00:01.000Z already timestamped')
  // Exceed 120 bytes repeatedly to force multiple rotations
  for (let i = 0; i < 8; i++) writer.writeLine('out', `rotation payload line ${i} ` + 'x'.repeat(30))
  writer.close()

  assert.ok(existsSync(file), 'active runtime.log exists')
  assert.ok(existsSync(`${file}.1`), 'runtime.log.1 exists')
  assert.ok(existsSync(`${file}.2`), 'runtime.log.2 exists')
  assert.ok(existsSync(`${file}.3`), 'runtime.log.3 exists')
  assert.ok(!existsSync(`${file}.4`), 'maxBackups=3 caps backups')

  const combined = [file, `${file}.1`, `${file}.2`, `${file}.3`].map(f => readFileSync(f, 'utf8')).join('')
  for (const line of combined.trim().split('\n')) {
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /, `line missing ISO timestamp: ${line}`)
    assert.ok(!/^\d{4}-\d{2}-\d{2}T.* \d{4}-\d{2}-\d{2}T/.test(line), `double timestamp detected: ${line}`)
  }
})

test('rc.21 Group 5 & 6: copyCommand drops --as, operations health uses LINXIQ_DEVICE_NAME, strict validator & retired tools & feedback pagination', async t => {
  // 1. copyCommand 1.0 syntax (no --as)
  const cmdSend = copyCommand({ action: 'send', local: '/tmp/a.bin', path: '/data/a.bin', device: 'HOME-PC', as: 'claude', overwrite: true })
  assert.ok(!cmdSend.includes('--as'), `copyCommand must never emit --as: ${cmdSend}`)
  assert.ok(cmdSend.includes('HOME-PC:/data/a.bin'))
  assert.ok(cmdSend.includes('--overwrite'))

  const cmdFetch = copyCommand({ action: 'fetch', local: '/tmp/b.bin', path: '/data/b.bin', device: 'HOME-PC', as: 'claude' })
  assert.ok(!cmdFetch.includes('--as'))
  assert.ok(cmdFetch.includes('files fetch'))
  assert.ok(cmdFetch.includes('HOME-PC:/data/b.bin'))

  // 2. operations health returns configured LINXIQ_DEVICE_NAME
  const prevName = process.env.LINXIQ_DEVICE_NAME
  process.env.LINXIQ_DEVICE_NAME = 'Configured-Linxiq-Node'
  try {
    const health = await deviceOperation('health', {})
    assert.equal(health.name, 'Configured-Linxiq-Node')
  } finally {
    if (prevName === undefined) delete process.env.LINXIQ_DEVICE_NAME
    else process.env.LINXIQ_DEVICE_NAME = prevName
  }

  // 3. Strict runtime validation rejects unknown fields with alias hints and bad primitive types
  const fbSchema = {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: { action: { type: 'string', enum: ['send', 'list'] }, details: { type: 'string' } },
  }
  const badBody = validateToolArguments('link_feedback', fbSchema, { action: 'send', body: 'oops' })
  assert.equal(badBody.ok, false)
  assert.match(badBody.error, /Unknown field "body".*did you mean "details"\?/)

  const devSchema = {
    type: 'object', additionalProperties: false,
    properties: { refresh: { type: 'boolean' }, email: { type: 'string' } },
  }
  const badBool = validateToolArguments('link_devices', devSchema, { refresh: 'yes' })
  assert.equal(badBool.ok, false)
  assert.match(badBool.error, /must be a boolean/)

  // 4. Retired tools return explicit 1.0 replacement guidance in gateway
  for (const name of ['link_agent', 'link_vault', 'link_env', 'link_conventions', 'link_wechat_watch', 'link_ssh']) {
    assert.ok(retiredToolMessage(name), `${name} has retirement guidance`)
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'lx-rc21-gw-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const storageTool = createLinkStorageCoreTool({
    v1Drive: async () => ({ items: [{ path: 'a.txt', rev: 1 }, { path: 'b.txt', rev: 1 }, { path: 'c.txt', rev: 1 }] }),
  })
  const gw = await createLocalMcpGateway({ dataDir, port: 0, version: '1.0.0-rc.21', coreTools: [storageTool] })
  t.after(() => gw.close())
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    const req = httpRequest(gw.url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, r => {
      const chunks = []; r.on('data', c => chunks.push(c))
      r.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
    })
    req.on('error', reject); req.end(body)
  })
  const retiredRes = (await rpc('tools/call', { name: 'link_agent', arguments: {} })).result
  assert.equal(retiredRes.isError, true)
  assert.match(retiredRes.content[0].text, /RETIRED_TOOL.*link_command/)

  const invalidStorage = (await rpc('tools/call', { name: 'link_storage', arguments: { action: 'list', file: 'x' } })).result
  assert.equal(invalidStorage.isError, true)
  assert.match(invalidStorage.content[0].text, /INVALID_ARGUMENTS.*did you mean "path"\?/)

  // 5. link_storage list pagination
  const pagedStorage = JSON.parse((await rpc('tools/call', { name: 'link_storage', arguments: { action: 'list', offset: 1, limit: 1 } })).result.content[0].text)
  assert.equal(pagedStorage.items.length, 1)
  assert.equal(pagedStorage.items[0].path, 'b.txt')
  assert.equal(pagedStorage.total, 3)
  assert.equal(pagedStorage.hasMore, true)

  // 6. link_feedback list pagination & includeDetails
  const fbRes = await callFeedback({ action: 'list', offset: 1, limit: 1, includeDetails: true }, {
    request: async () => ({
      items: [
        { id: '1', kind: 'problem', title: 'first', details: 'd1', status: 'new', at: Date.now() },
        { id: '2', kind: 'suggestion', title: 'second', details: 'important detail body', status: 'seen', at: Date.now() },
      ],
    }),
  })
  assert.match(fbRes.content[0].text, /showing 2–2 of 2/)
  assert.match(fbRes.content[0].text, /详情：important detail body/)
})

test('rc.21 Group 7: Linux autostart falls back to systemd-system when user bus is unavailable, and MCP image MIME sniffer fixes JPEG-as-PNG', () => {
  // Linux headless VM with no user D-Bus, but system linxiq.service is enabled
  const stSystem = getAutostart({
    platform: 'linux',
    mode: 'user',
    dataDir: tmpdir(),
    exec: (_cmd, args) => {
      if (args.includes('--user')) {
        const err = new Error('Failed to connect to bus')
        err.stderr = 'Failed to connect to bus: No medium found'
        throw err
      }
      if (args.includes('is-system-running')) return 'running\n'
      if (args.includes('is-enabled')) return 'enabled\n'
      return ''
    },
  })
  assert.deepEqual(stSystem, { enabled: true, supported: true, mode: 'systemd-system' })

  // Image MIME magic-byte correction in both toolContent and compactResult
  const fakeJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
  const tc = toolContent({ text: 'ok', images: [{ attachmentId: 'a1', mediaType: 'image/png', dataBase64: fakeJpegB64, width: 10, height: 10 }] })
  assert.equal(tc.content[1].mimeType, 'image/jpeg')
  assert.equal(tc._meta['linxiq.com/images'][0].mediaType, 'image/jpeg')

  const compacted = compactResult([{ type: 'image', data: fakeJpegB64, mimeType: 'image/png' }])
  assert.equal(compacted[0].mimeType, 'image/jpeg')
})
