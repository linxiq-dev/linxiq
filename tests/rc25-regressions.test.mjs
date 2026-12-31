import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createDriveSyncEngine } from '../products/linxiq-computer/storage/sync.js'
import { runStorageCli } from '../products/linxiq-computer/storage/cli.js'
import { createLinkStorageCoreTool, createLinkServicesCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'
import { createServices } from '../products/linxiq-computer/services.js'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { pluginBridge } from '../products/linxiq-computer/plugins/bridge.js'
import { Coordinator } from '../products/linxiq-computer/coordinator.js'
import { feedbackLine } from '../products/linxiq-computer/feedback-tool.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

test('P1-1: DriveSync skips unchanged cloud files on repeat sync (prev.base_rev fix)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-rc25-sync-'))
  const metaDir = join(dir, 'meta')
  const driveDir = join(dir, 'drive')
  let downloadCount = 0
  const payload = Buffer.from('hello cloud drive rc25')
  const digest = sha256(payload)
  const cloud = {
    async list() {
      return {
        items: [{ path: 'notes/a.txt', rev: 3, sizeBytes: payload.length, sha256: digest, deletedAt: null, updatedAt: Date.now(), updatedByDevice: 'dev-1' }],
      }
    },
    async download() {
      downloadCount += 1
      return payload
    },
  }
  const engine = await createDriveSyncEngine({ metaDir, driveDir, cloud, registerSidebarShortcut: false })
  try {
    const first = await engine.sync()
    assert.equal(downloadCount, 1)
    assert.equal(first.synced.length, 1)
    assert.equal(readFileSync(join(driveDir, 'notes', 'a.txt'), 'utf8'), 'hello cloud drive rc25')

    // Second sync MUST NOT re-download the unchanged file!
    const second = await engine.sync()
    assert.equal(downloadCount, 1, 'unchanged cloud file should not be re-downloaded')
    assert.equal(second.synced.length, 0)
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-1 & P2-1: storage CLI distinguishes CONTROL_TIMEOUT from daemon-stopped and matches path prefix', async () => {
  await assert.rejects(
    () => runStorageCli(['sync'], {
      call: async () => { throw Object.assign(new Error('timeout'), { code: 'CONTROL_TIMEOUT' }) },
      stdout: () => {},
    }),
    /请求超时.*后台灵栖仍在运行/,
  )

  const lines = []
  await runStorageCli(['ls', 'test-'], {
    call: async () => ({
      offline: false,
      items: [
        { path: 'test-1.txt', sizeBytes: 10, rev: 1, deletedAt: null },
        { path: 'test-2.bin', sizeBytes: 20, rev: 1, deletedAt: null },
        { path: 'other.txt', sizeBytes: 5, rev: 1, deletedAt: null },
      ],
      pins: [],
    }),
    stdout: line => lines.push(line),
  })
  assert.equal(lines.length, 2)
  assert.ok(lines.some(l => l.startsWith('test-1.txt')))
  assert.ok(lines.some(l => l.startsWith('test-2.bin')))
})

test('P2-1: link_storage status summary, base64 read, and explicit 4 MiB write guard', async () => {
  let lastReadParams = null
  const tool = createLinkStorageCoreTool({
    v1Drive: async params => {
      if (params.op === 'status') {
        return {
          root: '/drive',
          offline: false,
          lastSyncedAt: 1700000000000,
          items: [
            { path: 'a.txt', rev: 1, sizeBytes: 10, deletedAt: null },
            { path: 'b.txt', rev: 2, sizeBytes: 20, deletedAt: 1700000000001 },
          ],
          pins: ['a.txt'],
          conflicts: [],
        }
      }
      if (params.op === 'read') {
        lastReadParams = params
        return { path: params.path, encoding: 'base64', contentBase64: Buffer.from([0, 255, 1, 2]).toString('base64'), rev: 4 }
      }
      return {}
    },
  })

  // Default status omits bulky items array and includes counts + maxDirectUploadBytes
  const statusRes = JSON.parse((await tool.call({ action: 'status' })).content[0].text)
  assert.equal(statusRes.items, undefined)
  assert.deepEqual(statusRes.counts, { active: 1, trash: 1, total: 2, pins: 1, conflicts: 0 })
  assert.equal(statusRes.maxDirectUploadBytes, 4 * 1024 * 1024)

  // includeItems: true restores paginated items
  const statusFull = JSON.parse((await tool.call({ action: 'status', includeItems: true, limit: 1 })).content[0].text)
  assert.equal(statusFull.items.length, 1)
  assert.equal(statusFull.hasMore, true)

  // read forwards encoding: 'base64'
  const readRes = JSON.parse((await tool.call({ action: 'read', path: 'bin.dat', encoding: 'base64' })).content[0].text)
  assert.equal(lastReadParams?.encoding, 'base64')
  assert.equal(readRes.encoding, 'base64')

  // write > 4 MiB fails fast with clear 4 MiB limit
  const bigB64 = Buffer.alloc(4 * 1024 * 1024 + 16).toString('base64')
  await assert.rejects(
    () => tool.call({ action: 'write', path: 'big.bin', encoding: 'base64', content: bigB64, baseRev: 0 }),
    err => err?.code === 'PAYLOAD_TOO_LARGE' && /4 MiB/.test(err.message) && /4194304/.test(err.message),
  )
})

test('P1-4: services.publish preserves explicit entry even when url is supplied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-rc25-svc-'))
  let postedBody = null
  const services = createServices({
    home: dir,
    deviceId: () => 'dev-1',
    server: () => 'https://dev.linxiq.com',
    account: () => 'u1',
    token: async () => 'lxq_dev_testtoken1234567890abcdef',
    fetch: async (url, init) => {
      const u = new URL(String(url))
      if (u.pathname === '/api/v1/site') {
        return new Response(JSON.stringify({ publisherHost: 'publisher.dev-app.linxiq.com', serviceHostSuffix: 's.dev.linxiq.com' }), { status: 200 })
      }
      if (u.pathname === '/api/v1/services' && init?.method === 'POST') {
        postedBody = JSON.parse(init.body)
        return new Response(JSON.stringify({
          service: { id: 'svc-1', deviceId: 'dev-1', slug: postedBody.slug, name: postedBody.name, localPort: postedBody.localPort, entry: postedBody.entry, host: `${postedBody.slug}.s.dev.linxiq.com`, status: 'active', version: 1 },
        }), { status: 201 })
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    },
  })
  try {
    const out = await services.publish({ name: 'demo', url: 'http://127.0.0.1:18080', entry: '/hello.txt' }, { localOnly: true })
    assert.equal(postedBody?.entry, '/hello.txt')
    assert.equal(out.entry, '/hello.txt')
    assert.ok(out.url.endsWith('/hello.txt'))
  } finally {
    services.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-4: service-access call marks truncated with totalBytes on 1 MiB response, reports paused accurately, and agentLoopback works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-rc25-svcaccess-'))
  const bigBody = Buffer.alloc(1024 * 1024, 'A')
  let callMode = 'big'

  // Fake upstream HTTP server for agentLoopback / direct stream test
  const upstreamSrv = createServer((req, res) => {
    if (callMode === 'big') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      // Emit exact 64 KiB + 128 KiB chunks to reproduce the old silent-truncation bug!
      res.write(bigBody.subarray(0, 65_536))
      res.write(bigBody.subarray(65_536, 65_536 + 131_072))
      res.end(bigBody.subarray(65_536 + 131_072))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization ?? null }))
  })
  await new Promise(resolve => upstreamSrv.listen(0, '127.0.0.1', resolve))
  const upPort = upstreamSrv.address().port

  const access = createServiceAccess({
    home: dir,
    server: () => 'https://dev.linxiq.com',
    account: () => 'u1',
    token: async () => 'lxq_dev_tok_12345',
    fetch: async (url) => {
      const u = new URL(String(url))
      if (u.pathname === '/api/v1/services') {
        return new Response(JSON.stringify({
          items: [{ id: 's1', deviceId: 'd1', name: 'demo', host: 'demo.s.dev.linxiq.com', status: callMode === 'paused' ? 'paused' : 'active', version: 1 }],
        }), { status: 200 })
      }
      if (callMode === 'paused') {
        return new Response(JSON.stringify({ error: { code: 'SERVICE_PAUSED', message: 'Service is paused.' } }), { status: 503 })
      }
      return new Response(bigBody, { status: 200, headers: { 'content-type': 'text/plain' } })
    },
    upstream: {
      request: (opts, cb) => {
        // Redirect TLS upstream to local HTTP server for loopback proxy test
        return import('node:http').then(({ request }) => request({ host: '127.0.0.1', port: upPort, method: opts.method, path: opts.path, headers: opts.headers }, cb))
      },
      connect: () => { throw new Error('unused') },
    },
  })

  try {
    // HTTPS path: 1 MiB response reports truncated: true + totalBytes
    const httpsRes = await access.call({ target: 'demo', path: '/big' })
    assert.equal(httpsRes.status, 200)
    assert.equal(httpsRes.truncated, true)
    assert.equal(httpsRes.totalBytes, 1024 * 1024)
    assert.equal(httpsRes.returnedBytes, 65_536)

    // Paused service: 503 diagnostic reports paused (NOT publisher channel disconnected)
    callMode = 'paused'
    access.invalidate()
    const pausedRes = await access.call({ target: 'demo', path: '/hello' })
    assert.equal(pausedRes.status, 503)
    assert.match(pausedRes.diagnostic ?? '', /paused/i)
    assert.doesNotMatch(pausedRes.diagnostic ?? '', /publisher channel is currently disconnected/i)

    // Direct stream path: exact 64 KiB + 128 KiB chunks MUST report truncated: true + totalBytes!
    const { connect } = await import('node:net')
    callMode = 'big'
    const accessDirect = createServiceAccess({
      home: dir,
      direct: { connectStream: async () => ({ stream: connect(upPort, '127.0.0.1') }) },
      server: () => 'https://dev.linxiq.com',
      account: () => 'u1',
      token: async () => 'lxq_dev_tok_12345',
      fetch: async () => new Response(JSON.stringify({
        items: [{ id: 's1', deviceId: 'd1', name: 'demo', host: 'demo.s.dev.linxiq.com', status: 'active', version: 1 }],
      }), { status: 200 }),
    })
    try {
      const directRes = await accessDirect.call({ target: 'demo', path: '/big' })
      assert.equal(directRes.status, 200)
      assert.equal(directRes.truncated, true)
      assert.equal(directRes.totalBytes, 1024 * 1024)
      assert.equal(directRes.returnedBytes, 65_536)
    } finally {
      accessDirect.close()
    }

    // link_services core tool: connecting takes precedence over publisherConnected=false
    const svcTool = createLinkServicesCoreTool({
      servicesV1: async () => ({ items: [{ id: 's1', slug: 'demo', name: 'demo', deviceId: 'd1', host: 'demo.s.dev.linxiq.com', status: 'active', publisherConnected: false }] }),
      services: () => ({ list: () => ({ items: [{ id: 's1', status: 'connecting' }] }) }),
      serviceAccess: () => access,
      isLocalDevice: () => true,
      callDevice: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    })
    const listed = JSON.parse((await svcTool.call({ action: 'list' })).content[0].text)
    assert.equal(listed.items[0].runtimeStatus, 'connecting')
  } finally {
    access.close()
    upstreamSrv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-2: pluginBridge tolerates transient freshAllows undefined on plugin:events read while strictly denying explicit false', async () => {
  let freshResult = undefined
  let discoveryResult = true
  const bridge = pluginBridge({
    session: async req => {
      if (req.kind === 'rpc') return { pluginPolicyStamp: 'stamp-1', message: { jsonrpc: '2.0', id: req.message.id, result: { idle: true } } }
      return {}
    },
    identity: () => 'acc-1',
    allowed: () => true,
    freshAllows: async () => freshResult,
    discoveryAllows: async () => discoveryResult,
    isEnabled: () => true,
  })
  try {
    const peer = { deviceId: 'peer-1', connectionId: 'c1' }
    const msg = { jsonrpc: '2.0', id: 1, method: 'events/next', params: { waitMs: 0 } }
    // Transient undefined on freshAllows falls back to recent discoveryAllows (true)
    const ok = await bridge.rpc(peer, 'plugin:events', msg)
    assert.equal(ok.result.idle, true)

    // Both undefined => temporary PLUGIN_AWAY, NOT false PERMISSION_DENIED
    discoveryResult = undefined
    await assert.rejects(() => bridge.rpc(peer, 'plugin:events', msg), err => err?.code === 'PLUGIN_AWAY')

    // Explicit false (revoked) => hard PERMISSION_DENIED
    freshResult = false
    discoveryResult = true
    await assert.rejects(() => bridge.rpc(peer, 'plugin:events', msg), err => err?.code === 'PERMISSION_DENIED')
  } finally {
    await bridge.close()
  }
})

test('P2-3: Coordinator allows reusing browser session name when idle previous holder has no open tab', async () => {
  const coordinator = new Coordinator()
  const op1 = coordinator.operator({ deviceId: 'ctrl-1', connectionId: 'conn-1' }, 'Ctrl', { session: 's1', assistant: 'AgentA' })
  const op2 = coordinator.operator({ deviceId: 'ctrl-1', connectionId: 'conn-1' }, 'Ctrl', { session: 's2', assistant: 'AgentB' })

  // op1 acquires session "work" and goes idle without closing
  await coordinator.run(op1, () => coordinator.browserSession('edge', 'work', async () => 'ok1'))
  coordinator.end(op1, true)

  // While tab is still open, op2 MUST be refused
  await assert.rejects(
    () => coordinator.run(op2, () => coordinator.browserSession('edge', 'work', async () => 'nope', { isSessionOpen: async () => true })),
    /浏览器会话「work」是/,
  )

  // Once tab is closed (isSessionOpen -> false), op2 cleanly reuses "work"
  const reused = await coordinator.run(op2, () => coordinator.browserSession('edge', 'work', async () => 'ok2', { isSessionOpen: async () => false }))
  assert.equal(reused, 'ok2')
})

test('P2-4: feedbackLine includeDetails preserves details up to 4000 chars without 300-char truncation', () => {
  const longDetails = 'X'.repeat(900)
  const line = feedbackLine({ status: 'new', kind: 'problem', title: 'Long issue', details: longDetails, at: Date.now() }, { includeDetails: true })
  assert.ok(line.includes(longDetails), 'expected full 900-char details without 300-char ellipsis')
  assert.ok(!line.endsWith('…'))
})

test('P1-2 & P1-3: local-mcp cold-start retries when first lookup fails and cached fallback includes timestamp', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const replies = []
  output.on('data', chunk => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) replies.push(JSON.parse(line))
    }
  })

  let attempts = 0
  const server = serveLocalMcp({
    version: '1.0.0-rc.25',
    masterDeviceId: 'dev-self',
    controller: {
      devices: async () => {
        attempts += 1
        if (attempts === 1) throw Object.assign(new Error('booting'), { code: 'DEVICE_LIST_TIMEOUT' })
        return [{
          deviceId: 'dev-self',
          name: 'htch-runtime',
          platform: 'linux',
          online: true,
          describe: { product: 'linxiq', appVersion: '1.0.0-rc.25', connectors: [{ type: 'computer', connector: 'computer', tools: ['command'] }] },
        }]
      },
      tools: async () => ({
        tools: [{ name: 'command', description: 'Run shell', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
      }),
      resolve: async () => ({ deviceId: 'dev-self', name: 'htch-runtime', online: true }),
    },
    input,
    output,
  })

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n')

  await new Promise(resolve => {
    const t = setInterval(() => {
      if (replies.some(r => r.id === 2)) { clearInterval(t); resolve() }
    }, 30)
  })
  const listReply = replies.find(r => r.id === 2)
  assert.ok(attempts >= 2, `expected cold-start retry, attempts=${attempts}`)
  assert.ok(listReply.result.tools.some(t => t.name === 'link_command'), 'expected link_command after cold-start retry')

  input.end()
  await server
})
