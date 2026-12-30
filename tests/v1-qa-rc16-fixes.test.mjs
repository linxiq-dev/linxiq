import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { request as httpRequest } from 'node:http'
import { connect as connectSocket } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { createMcpDeviceTools, isMcpDeviceToolPermitted } from '../products/linxiq-computer/mcp-device-tools.js'
import { OwnerControl, controlPath } from '../products/linxiq-computer/control.js'
import { createLinkStorageCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'

const execFileAsync = promisify(execFile)
import { createLinkSecretsCoreTool } from '../products/linxiq-computer/secrets-core-tool.js'
import { createR2CloudAdapter } from '../products/linxiq-computer/storage/r2-cloud.js'
import { callFeedback, feedbackLine } from '../products/linxiq-computer/feedback-tool.js'
import { createConnectors } from '../products/linxiq-computer/connectors.js'
import { pluginPeers } from '../products/linxiq-computer/plugins/peers.js'
import { runPluginCli } from '../products/linxiq-computer/plugins/cli.js'
import { getAutostart } from '../products/linxiq-computer/autostart.js'

function postJson(url, payload, sessionId = '') {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const req = httpRequest(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode,
          sessionId: res.headers['mcp-session-id'] || sessionId,
          body: text ? JSON.parse(text) : null,
        })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('#1 MCP gateway forwards capabilities.roots and bridges reverse roots/list over SSE', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lx-roots-test-'))
  const workDir = await mkdtemp(join(tmpdir(), 'lx-work-root-'))
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  })

  const remote = {
    deviceId: 'pc-win', name: 'HOME-PC', online: true, platform: 'win32',
    describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['files'] }] },
  }
  const filesDef = {
    name: 'files',
    description: 'files',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['read', 'write', 'list'] }, path: { type: 'string' } }, required: ['action', 'path'] },
  }
  const deviceTools = createMcpDeviceTools({
    version: '1.0.0', masterName: 'Linux', masterId: 'm-linux',
    controller: {
      devices: async ({ onDescribed } = {}) => { onDescribed?.(remote); return [remote] },
      resolve: async () => remote,
      tools: async () => ({ tools: [filesDef] }),
      call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    },
  })
  const gateway = await createLocalMcpGateway({ dataDir, port: 0, version: '1.0.0', sessionTools: deviceTools })
  t.after(async () => { await gateway.close() })

  const init = await postJson(gateway.url, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'test-client', version: '1' } },
  })
  assert.equal(init.status, 200)
  const sid = init.sessionId

  // Open SSE stream and answer server-initiated roots/list with workDir
  const seenServerRequests = []
  let sseReq
  await new Promise((resolveReady, rejectReady) => {
    sseReq = httpRequest(gateway.url, {
      method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-session-id': sid },
    }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        buf += chunk
        if (buf.includes(': connected')) resolveReady()
        const blocks = buf.split('\n\n')
        buf = blocks.pop() ?? ''
        for (const block of blocks) {
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue
            const msg = JSON.parse(line.slice(6))
            if (msg.method === 'roots/list' && msg.id !== undefined) {
              seenServerRequests.push(msg)
              const uri = `file://${process.platform === 'win32' ? '/' : ''}${workDir.replaceAll('\\', '/')}`
              void postJson(gateway.url, { jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri, name: 'work' }] } }, sid)
            }
          }
        }
      })
    })
    sseReq.on('error', rejectReady)
    sseReq.end()
  })
  t.after(() => { try { sseReq?.destroy() } catch { /* ignore */ } })

  // Call link_files send targeting a non-existent file INSIDE workDir:
  // if roots were NOT forwarded it would fail with "your app names none";
  // with roots forwarded it passes workspace validation and fails on missing source file instead!
  const missingInside = join(workDir, 'does-not-exist.txt')
  const res = await postJson(gateway.url, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'link_files', arguments: { device: 'HOME-PC', action: 'send', local: missingInside, path: 'C:\\tmp\\out.txt' } },
  }, sid)
  assert.equal(seenServerRequests.length, 1, 'gateway must forward roots/list reverse request over SSE')
  const text = res.body?.result?.content?.[0]?.text ?? ''
  assert.ok(!text.includes('your app names none'), `expected workspace roots to be recognized, got: ${text}`)
  assert.match(text, /There is no file/)
})

test('#4 feedback-tool supports 1.0 { feedback: { id } } and createdAt fields', async () => {
  const sent = await callFeedback(
    { action: 'send', kind: 'problem', title: 'Test feedback' },
    {
      agent: 'claude-code',
      version: '1.0.0-rc.16',
      request: async (method, path, body) => {
        assert.equal(method, 'POST')
        assert.equal(path, '/api/v1/feedback')
        assert.equal(body.title, 'Test feedback')
        return { feedback: { id: 'fb-123' } }
      },
    },
  )
  assert.match(sent.content[0].text, /feedback fb-123/)
  const line = feedbackLine({ kind: 'problem', status: 'new', title: 'Hi', createdAt: Date.UTC(2026, 11, 29) })
  assert.match(line, /2026-12-29/)
})

test('#7 link_secrets status forwards device to getStatus', async () => {
  const calls = []
  const tool = createLinkSecretsCoreTool({
    getStatus: async query => {
      calls.push(query)
      return { device: query?.device ?? 'local', open: true, state: 'open', commands: true }
    },
  })
  const res = await tool.call({ op: 'status', device: 'HOME-PC' }, { agentLabel: 'qa' })
  assert.deepEqual(calls, [{ device: 'HOME-PC', agentLabel: 'qa' }])
  const parsed = JSON.parse(res.content[0].text)
  assert.equal(parsed.device, 'HOME-PC')
  assert.equal(parsed.commands, true)
})

test('#8 link_storage list excludes deleted by default and r2-cloud downloadWithMeta returns rev', async () => {
  const calls = []
  const storageTool = createLinkStorageCoreTool({
    v1Drive: async params => { calls.push(params); return { items: [] } },
  })
  await storageTool.call({ action: 'list', prefix: 'docs/' })
  assert.equal(calls[0].includeDeleted, false)
  await storageTool.call({ action: 'list', includeDeleted: true })
  assert.equal(calls[1].includeDeleted, true)

  const cloud = createR2CloudAdapter({
    server: 'https://dev.linxiq.com',
    token: 'test-token',
    fetchImpl: async url => {
      if (String(url).includes('/api/v1/storage/download')) {
        return new Response(JSON.stringify({ url: 'https://r2.example/obj', rev: 7, sizeBytes: 5, sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' }), { status: 200 })
      }
      return new Response(Buffer.from('hello'), { status: 200 })
    },
  })
  const meta = await cloud.downloadWithMeta('AGENTS.md')
  assert.equal(meta.rev, 7)
  assert.equal(meta.sizeBytes, 5)
  assert.equal(meta.bytes.toString('utf8'), 'hello')
})

test('#9/#12/#15 device-side flows device routing, retired link_vault METHOD_NOT_FOUND, browser status, and plugin_events peek', async () => {
  assert.equal(isMcpDeviceToolPermitted('link_vault'), false)
  assert.equal(isMcpDeviceToolPermitted('link_env'), false)

  const flowCalls = []
  let browserOpened = false
  const acked = []
  const pcA = {
    deviceId: 'dev-a', name: 'Linux-Host', online: true, platform: 'linux',
    describe: { product: 'linxiq', machineId: 'm-a', appVersion: '1.0.0', flows: { count: 1, flows: [] }, connectors: [{ type: 'computer', tools: ['command'] }] },
  }
  const pcB = {
    deviceId: 'dev-b', name: 'HOME-PC', online: true, platform: 'win32',
    describe: {
      product: 'linxiq', machineId: 'm-b', appVersion: '1.0.0',
      flows: { count: 2, flows: [] },
      connectors: [{ type: 'computer', tools: ['computer', 'command'] }],
      browsersClosed: [{ id: 'edge', name: 'Edge', brand: 'edge' }],
    },
  }
  let eventQueue = [{ deliveryId: 'del-1', event: { name: 'message.received', text: 'hi' } }]
  const dt = createMcpDeviceTools({
    version: '1.0.0', masterName: 'Linux-Host', masterId: 'm-a',
    controller: {
      devices: async ({ onDescribed } = {}) => { onDescribed?.(pcA); onDescribed?.(pcB); return [pcA, pcB] },
      resolve: async name => (name === 'HOME-PC' ? pcB : pcA),
      tools: async () => ({ tools: [{ name: 'browser', description: 'browser', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['open'] } }, required: ['action'] } }] }),
      browserOpen: async () => { browserOpened = true; return { connected: true } },
      flows: async (deviceId, params) => {
        flowCalls.push({ deviceId, params })
        return { device: deviceId === 'dev-b' ? 'HOME-PC' : 'Linux-Host', doc: { flows: {}, sites: {}, proposals: {} } }
      },
      pluginEvents: async (_deviceId, method, params) => {
        if (method === 'events/next') return eventQueue.shift() ?? { idle: true }
        if (method === 'events/ack') { acked.push(params.deliveryId); return { accepted: true } }
        return { idle: true }
      },
    },
  })

  // #12 retired link_vault rejects with METHOD_NOT_FOUND
  await assert.rejects(dt.call('s1', 'qa', 'link_vault', { op: 'status' }), err => err.code === 'METHOD_NOT_FOUND')

  // #9 device-side link_flows list honors device="HOME-PC"
  const flowsRes = await dt.call('s1', 'qa', 'link_flows', { action: 'list', device: 'HOME-PC' })
  assert.equal(flowCalls[0].deviceId, 'dev-b')
  assert.match(flowsRes.content[0].text, /HOME-PC/)

  // #15 link_browser action="status" does NOT launch closed browser, and schema makes session optional (Issue C)
  const listedTools = await dt.list('s1', 'qa')
  const browserTool = listedTools.find(t => t.name === 'link_browser')
  assert.ok(browserTool, 'link_browser should be listed')
  assert.ok(!browserTool.inputSchema.required?.includes('session'), 'session must not be required in link_browser schema because status omits it')
  const missingSession = await dt.call('s1', 'qa', 'link_browser', { device: 'HOME-PC/Edge', action: 'open', url: 'https://example.com' })
  assert.equal(missingSession.isError, true)
  assert.match(missingSession.content[0].text, /session is required/)

  const brStatus = await dt.call('s1', 'qa', 'link_browser', { device: 'HOME-PC/Edge', action: 'status' })
  assert.equal(browserOpened, false, 'read-only status must not launch a closed browser')
  const brJson = JSON.parse(brStatus.content[0].text)
  assert.equal(brJson.device, 'HOME-PC/Edge')
  assert.equal(brJson.closed, true)

  // #15 link_plugin_events action="peek" reads event without acking or consuming it
  const peeked = JSON.parse((await dt.call('s1', 'qa', 'link_plugin_events', { device: 'HOME-PC', action: 'peek' })).content[0].text)
  assert.equal(peeked.peek, true)
  assert.equal(peeked.count, 1)
  assert.equal(peeked.events[0].deliveryId, 'del-1')
  assert.deepEqual(acked, [])
  // Subsequent poll still sees del-1!
  const polled = JSON.parse((await dt.call('s1', 'qa', 'link_plugin_events', { device: 'HOME-PC', action: 'poll', wait_ms: 0, auto_ack: false })).content[0].text)
  assert.equal(polled.count, 1)
  assert.equal(polled.events[0].deliveryId, 'del-1')
  assert.deepEqual(acked, [])
  await dt.close()
})

test('#11/#13 connectors headless Linux honesty, clear disabled-files error, and sanitized action description', async () => {
  const headless = createConnectors({ exec: false, files: false, desktop: false })
  assert.equal(headless.connectors.get('computer').tools.has('computer'), false)
  await assert.rejects(headless.call('computer', 'files', { action: 'list', path: '/' }), /Remote file access \(files\) is turned off/)
  await assert.rejects(headless.call('computer', 'command', { command: 'id' }), /Remote terminal access \(command\/exec\) is turned off/)
  await assert.rejects(headless.call('computer', 'computer', { action: 'list_windows' }), /headless Linux/)

  const withDesktop = createConnectors({ exec: false, files: false, desktop: true })
  const compTool = withDesktop.connectors.get('computer').tools.get('computer')
  const actionDesc = compTool.inputSchema.properties.action.description
  const argsDesc = compTool.inputSchema.properties.args.description
  assert.ok(!/\bfind\b|\bgoals\b/i.test(actionDesc), `action description should not reference removed find/goals: ${actionDesc}`)
  assert.ok(!/\bgoals\b|\bplus intent\b/i.test(argsDesc), `args description should not reference removed goals/intent: ${argsDesc}`)
  assert.ok(
    compTool.description.includes('Windows UI Automation') && compTool.description.includes('macOS Accessibility') && compTool.description.includes('Linux AT-SPI'),
    `computer description should be cross-platform neutral: ${compTool.description}`,
  )
})

test('#14 pluginPeers 1.0 fallback, plugin CLI list/--help, and Linux autostart systemd-offline', async () => {
  // pluginPeers falls back from 404 /api/v1/account/devices to /api/v1/devices
  const hostId = '01a2b888-deec-7a80-b82f-a900f6131b5d'
  const peerId = '01a2b888-3c80-7916-a27d-6652e98fde4c'
  const peers = await pluginPeers({
    server: 'https://dev.linxiq.com',
    token: 'tok-valid',
    hostId,
    fetch: async url => {
      if (String(url).endsWith('/api/v1/account/devices')) return new Response('Not Found', { status: 404 })
      if (String(url).endsWith('/api/v1/devices')) {
        return new Response(JSON.stringify({ items: [{ id: hostId, name: 'HOME-PC' }, { id: peerId, name: 'Mac' }] }), { status: 200 })
      }
      throw new Error(`unexpected url ${url}`)
    },
  })
  assert.deepEqual(peers, { items: [{ id: peerId, name: 'Mac' }] })

  // plugin --help omits retired --as, `plugin status --help` prints help, and `plugin list` aliases `status`
  let helpOut = ''
  await runPluginCli({ args: ['--help'], output: s => { helpOut += s } })
  assert.ok(!helpOut.includes('--as'), 'plugin --help must not advertise retired --as')
  assert.ok(helpOut.includes('list | status'))

  let subHelpOut = ''
  await runPluginCli({ args: ['status', '--help'], output: s => { subHelpOut += s } })
  assert.ok(subHelpOut.includes('list | status'), 'plugin status --help must print usage instead of throwing')

  let invokedAction = ''
  await runPluginCli({
    args: ['list'],
    invoke: async action => { invokedAction = action; return { plugins: [] } },
    output: () => {},
  })
  assert.equal(invokedAction, 'status')

  // Linux autostart returns supported: false when user systemd is offline (even if is-enabled wouldn't touch bus)
  const stOffline = getAutostart({
    platform: 'linux',
    mode: 'user',
    dataDir: tmpdir(),
    exec: (_cmd, args) => {
      if (args.includes('is-system-running')) {
        const err = new Error('offline')
        err.stdout = 'offline\n'
        throw err
      }
      return 'disabled\n'
    },
  })
  assert.equal(stOffline.supported, false)
  assert.equal(stOffline.enabled, false)

  const st = getAutostart({
    platform: 'linux',
    mode: 'user',
    dataDir: tmpdir(),
    exec: () => {
      const err = new Error('System has not been booted with systemd as init system')
      err.stderr = 'System has not been booted with systemd as init system (PID 1). Can\'t operate.'
      throw err
    },
  })
  assert.equal(st.supported, false)
  assert.equal(st.enabled, false)
})

test('#5/B cold-start tools/list waits for slow plugin discovery past 1.5s budget and warm cache seeds new sessions', async () => {
  const wechatTool = {
    name: 'wechat_accounts_read',
    description: 'Read WeChat accounts',
    inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
  }
  const homePc = {
    deviceId: 'dev-home-pc', name: 'HOME-PC', online: true, platform: 'win32',
    describe: {
      product: 'linxiq', appVersion: '1.0.0-rc.18',
      connectors: [
        { type: 'computer', tools: ['computer', 'command', 'files'] },
        { type: 'plugin:wechat', resources: true, tools: ['wechat_accounts_read'] },
      ],
    },
  }
  let delayMs = 1700 // slower than 1500ms LOOKUP_BUDGET_MS, faster than 5000ms FIRST_LIST_WAIT_MS
  const dt = createMcpDeviceTools({
    version: '1.0.0-rc.18',
    controller: {
      devices: async ({ onDescribed } = {}) => { onDescribed?.(homePc); return [homePc] },
      resolve: async () => homePc,
      tools: async (_deviceId, route) => {
        if (route === 'plugin:wechat') {
          await new Promise(r => setTimeout(r, delayMs))
          return { tools: [wechatTool] }
        }
        return {
          tools: [
            { name: 'computer', description: 'computer', inputSchema: { type: 'object', properties: {} } },
            { name: 'command', description: 'command', inputSchema: { type: 'object', properties: {} } },
            { name: 'files', description: 'files', inputSchema: { type: 'object', properties: {} } },
          ],
        }
      },
      endOperator: async () => {},
    },
  })
  try {
    // Session 1: cold start waits past 1.5s lookup budget and receives WeChat plugin tool on first tools/list
    const s1Tools = await dt.list('cold-s1', 'qa')
    assert.ok(s1Tools.some(t => t.name === 'link_command'), 'cold s1 must include link_command')
    assert.ok(s1Tools.some(t => t.name === 'link_wechat_accounts_read'), 'cold s1 must wait for slow plugin tool')

    // Session 2: even if plugin tools() is slow again, warm in-process cache preserves verified plugin tools (no discovering flash!)
    delayMs = 2000
    const s2Dev = await dt.call('cold-s2', 'qa', 'link_devices', { refresh: true })
    assert.match(s2Dev.content[0].text, /HOME-PC/)
    assert.match(s2Dev.content[0].text, /wechat_accounts_read/)
    assert.doesNotMatch(s2Dev.content[0].text, /discovering/)
  } finally {
    await dt.close()
  }
})

test('#3 OwnerControl dispatches fileCopy and CLI linxiq files send/fetch supports <device>:<path> over running daemon pipe', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'lx-filecopy-home-'))
  const sampleFile = join(homeDir, 'sample.bin')
  await writeFile(sampleFile, Buffer.from('linxiq-rc19-filecopy'))
  t.after(async () => { await rm(homeDir, { recursive: true, force: true }) })

  const seen = []
  const control = new OwnerControl({
    home: homeDir,
    version: '1.0.0-rc.19',
    settings: {},
    writeSettings: () => {},
    runtime: () => null,
  })
  control.fileCopy = async (params, signal) => {
    seen.push({ params, hasSignal: signal instanceof AbortSignal })
    return {
      from: params.way === 'send' ? params.local : params.path,
      to: params.way === 'send' ? params.path : params.local,
      bytes: 20,
      sha256: 'deadbeef',
      ms: 120,
      deviceName: params.device,
    }
  }
  await control.start()
  t.after(async () => {
    await new Promise(resolve => control.server?.close(() => resolve()) ?? resolve())
  })

  // Direct handle() check with AbortSignal
  const ac = new AbortController()
  const direct = await control.handle('fileCopy', {
    way: 'send', local: sampleFile, device: 'HOME-PC', path: 'C:\\Users\\Public\\direct.bin', overwrite: true,
  }, ac.signal)
  assert.equal(direct.deviceName, 'HOME-PC')
  assert.equal(seen[0].hasSignal, true)

  // Raw control-socket JSON-RPC wire check (verifies OwnerControl.start -> handle('fileCopy') without Unknown method)
  const wireReply = await new Promise((resolve, reject) => {
    const sock = connectSocket(controlPath(homeDir))
    let buf = ''
    sock.setEncoding('utf8')
    sock.once('error', reject)
    sock.once('connect', () => {
      sock.write(JSON.stringify({
        id: 7,
        method: 'fileCopy',
        params: { way: 'fetch', local: join(homeDir, 'wire.bin'), device: 'HOME-PC', path: 'C:\\Users\\Public\\wire.bin', overwrite: true },
      }) + '\n')
    })
    sock.on('data', chunk => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        sock.destroy()
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    })
  })
  assert.equal(wireReply.error, undefined)
  assert.equal(wireReply.result.deviceName, 'HOME-PC')
  assert.equal(seen[1].hasSignal, true)

  // End-to-end CLI invocation against the running daemon control pipe (both 2-arg <device>:<path> and 3-arg forms)
  const bundle = join(import.meta.dirname, '..', '.artifacts', 'linxiq', 'linxiq.mjs')
  if (existsSync(bundle)) {
    const env = { ...process.env, LINXIQ_HOME: homeDir }

    const sendOut = await execFileAsync(process.execPath, [
      bundle, 'files', 'send', sampleFile, 'HOME-PC:C:\\Users\\Public\\linxiq_rc18_bench_cli.bin', '--overwrite',
    ], { env })
    assert.match(sendOut.stdout, /已复制.*HOME-PC.*deadbeef/)
    assert.equal(seen[2].params.way, 'send')
    assert.equal(seen[2].params.device, 'HOME-PC')
    assert.equal(seen[2].params.path, 'C:\\Users\\Public\\linxiq_rc18_bench_cli.bin')
    assert.equal(seen[2].params.overwrite, true)

    const fetchedPath = join(homeDir, 'returned.bin')
    const fetchOut = await execFileAsync(process.execPath, [
      bundle, 'files', 'fetch', 'HOME-PC:C:\\Users\\Public\\linxiq_rc18_bench_cli.bin', fetchedPath, '--overwrite',
    ], { env })
    assert.match(fetchOut.stdout, /已复制.*本机.*deadbeef/)
    assert.equal(seen[3].params.way, 'fetch')
    assert.equal(seen[3].params.device, 'HOME-PC')
    assert.equal(seen[3].params.path, 'C:\\Users\\Public\\linxiq_rc18_bench_cli.bin')
    assert.equal(seen[3].params.local, fetchedPath)

    const threeArgPath = join(homeDir, 'three-arg.bin')
    const fetch3Out = await execFileAsync(process.execPath, [
      bundle, 'files', 'fetch', 'HOME-PC', 'C:\\Users\\Public\\linxiq_rc18_bench_cli.bin', threeArgPath, '--overwrite',
    ], { env })
    assert.match(fetch3Out.stdout, /已复制.*本机.*deadbeef/)
    assert.equal(seen[4].params.way, 'fetch')
    assert.equal(seen[4].params.device, 'HOME-PC')
    assert.equal(seen[4].params.path, 'C:\\Users\\Public\\linxiq_rc18_bench_cli.bin')
    assert.equal(seen[4].params.local, threeArgPath)
  }
})

test('#5 cold-start tools/list waits for late onDescribed (>1.5s) in both cold and warm-fallback sessions without losing plugin tools', async () => {
  const mac = {
    deviceId: 'dev-mac', name: 'Mac', online: true, platform: 'darwin',
    describe: { product: 'linxiq', appVersion: '1.0.0-rc.19', connectors: [{ type: 'computer', tools: ['computer', 'command'] }] },
  }
  const homePcDescribed = {
    deviceId: 'dev-home-pc', name: 'HOME-PC', online: true, platform: 'win32',
    describe: {
      product: 'linxiq', appVersion: '1.0.0-rc.19',
      connectors: [
        { type: 'computer', tools: ['computer', 'command', 'files'] },
        { type: 'plugin:wechat', resources: true, tools: ['wechat_accounts_read', 'wechat_sessions_read'] },
      ],
    },
  }
  const homePcTimedOut = {
    deviceId: 'dev-home-pc', name: 'HOME-PC', online: true, platform: 'win32',
    describeError: 'The device did not describe itself in time',
  }
  const wechatTools = [
    { name: 'wechat_accounts_read', description: 'Read accounts', inputSchema: { type: 'object', properties: {} } },
    { name: 'wechat_sessions_read', description: 'Read sessions', inputSchema: { type: 'object', properties: {} } },
  ]
  const dt = createMcpDeviceTools({
    version: '1.0.0-rc.19',
    controller: {
      devices: async ({ describeTimeoutMs = 1500, onDescribed } = {}) => {
        onDescribed?.(mac)
        // HOME-PC describes 250ms AFTER the 1500ms lookup budget (exact rc.18 1510ms / 2378ms race!)
        setTimeout(() => onDescribed?.(homePcDescribed), describeTimeoutMs + 250).unref?.()
        await new Promise(r => setTimeout(r, describeTimeoutMs))
        return [mac, homePcTimedOut]
      },
      resolve: async name => (name === 'HOME-PC' ? homePcDescribed : mac),
      tools: async (deviceId, route) => {
        if (deviceId === 'dev-home-pc' && route === 'plugin:wechat') {
          await new Promise(r => setTimeout(r, 150))
          return { tools: wechatTools }
        }
        return {
          tools: [
            { name: 'computer', description: 'computer', inputSchema: { type: 'object', properties: {} } },
            { name: 'command', description: 'command', inputSchema: { type: 'object', properties: {} } },
            { name: 'files', description: 'files', inputSchema: { type: 'object', properties: {} } },
          ],
        }
      },
      endOperator: async () => {},
    },
  })
  try {
    // Session 1 (completely cold): must NOT exit early at ~1.5s with only base tools; waits for late onDescribed + plugin tools
    const s1 = await dt.list('late-cold-1', 'qa')
    assert.ok(s1.some(t => t.name === 'link_wechat_accounts_read'), 'cold session 1 must include link_wechat_accounts_read after late onDescribed')
    assert.ok(s1.some(t => t.name === 'link_wechat_sessions_read'), 'cold session 1 must include link_wechat_sessions_read after late onDescribed')

    // Session 2 (warm cache already holds HOME-PC, yet HOME-PC lags past 1.5s AGAIN):
    // fallback withoutPluginConnectors must NOT block late onDescribed from re-fetching plugin:wechat or poison sharedCache!
    const s2 = await dt.list('late-cold-2', 'qa')
    assert.ok(s2.some(t => t.name === 'link_wechat_accounts_read'), 'cold session 2 must still include link_wechat_accounts_read after fallback + late onDescribed')
    assert.ok(s2.some(t => t.name === 'link_wechat_sessions_read'), 'cold session 2 must still include link_wechat_sessions_read after fallback + late onDescribed')
  } finally {
    await dt.close()
  }
})

test('#5 MCP gateway initialize warms discovery and emits notifications/tools/list_changed over SSE when late plugin finishes past 5s', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lx-list-changed-'))
  t.after(async () => { await rm(dataDir, { recursive: true, force: true }) })

  const mac = {
    deviceId: 'dev-mac', name: 'Mac', online: true, platform: 'darwin',
    describe: { product: 'linxiq', appVersion: '1.0.0-rc.19', connectors: [{ type: 'computer', tools: ['computer', 'command'] }] },
  }
  const homePcDescribed = {
    deviceId: 'dev-home-pc', name: 'HOME-PC', online: true, platform: 'win32',
    describe: {
      product: 'linxiq', appVersion: '1.0.0-rc.19',
      connectors: [
        { type: 'computer', tools: ['computer', 'command', 'files'] },
        { type: 'plugin:wechat', resources: true, tools: ['wechat_accounts_read'] },
      ],
    },
  }
  const homePcTimedOut = {
    deviceId: 'dev-home-pc', name: 'HOME-PC', online: true, platform: 'win32',
    describeError: 'The device did not describe itself in time',
  }

  let devicesCalled = 0
  let fireLateHomePc = null
  const deviceTools = createMcpDeviceTools({
    version: '1.0.0-rc.19',
    controller: {
      devices: async ({ describeTimeoutMs = 1500, onDescribed } = {}) => {
        devicesCalled++
        onDescribed?.(mac)
        fireLateHomePc = () => onDescribed?.(homePcDescribed)
        await new Promise(r => setTimeout(r, Math.min(describeTimeoutMs, 200)))
        return [mac, homePcTimedOut]
      },
      resolve: async name => (name === 'HOME-PC' ? homePcDescribed : mac),
      tools: async (deviceId, route) => {
        if (deviceId === 'dev-home-pc' && route === 'plugin:wechat') {
          return { tools: [{ name: 'wechat_accounts_read', description: 'Read accounts', inputSchema: { type: 'object', properties: {} } }] }
        }
        return { tools: [{ name: 'computer', description: 'computer', inputSchema: { type: 'object', properties: {} } }] }
      },
      endOperator: async () => {},
    },
  })
  const gateway = await createLocalMcpGateway({ dataDir, port: 0, version: '1.0.0-rc.19', sessionTools: deviceTools })
  t.after(async () => { await gateway.close() })

  const init = await postJson(gateway.url, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa-client', version: '1' } },
  })
  assert.equal(init.status, 200)
  const sid = init.sessionId

  // Warm-up on initialize starts discovery before tools/list is even sent
  for (let i = 0; i < 20 && devicesCalled === 0; i++) await new Promise(r => setTimeout(r, 25))
  assert.ok(devicesCalled >= 1, 'initialize must proactively warm device discovery')

  // Connect SSE stream to observe notifications/tools/list_changed
  const sseNotifications = []
  let sseReq
  await new Promise((resolveReady, rejectReady) => {
    sseReq = httpRequest(gateway.url, {
      method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-session-id': sid },
    }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        buf += chunk
        if (buf.includes(': connected')) resolveReady()
        const blocks = buf.split('\n\n')
        buf = blocks.pop() ?? ''
        for (const block of blocks) {
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue
            const msg = JSON.parse(line.slice(6))
            if (typeof msg.method === 'string' && msg.id === undefined) sseNotifications.push(msg.method)
          }
        }
      })
    })
    sseReq.on('error', rejectReady)
    sseReq.end()
  })
  t.after(() => { try { sseReq?.destroy() } catch { /* ignore */ } })

  // First tools/list waits up to FIRST_LIST_WAIT_MS (5s) while HOME-PC is still pending, then returns base tools
  const first = await postJson(gateway.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sid)
  assert.equal(first.status, 200)
  const firstNames = (first.body?.result?.tools ?? []).map(t => t.name)
  assert.ok(firstNames.includes('link_devices'))
  assert.ok(!firstNames.includes('link_wechat_accounts_read'))

  // Now HOME-PC finishes describing AFTER the 5s cutoff -> must emit notifications/tools/list_changed over SSE
  assert.ok(typeof fireLateHomePc === 'function')
  fireLateHomePc()
  for (let i = 0; i < 60 && !sseNotifications.includes('notifications/tools/list_changed'); i++) {
    await new Promise(r => setTimeout(r, 50))
  }
  assert.ok(
    sseNotifications.includes('notifications/tools/list_changed'),
    `expected notifications/tools/list_changed over SSE, saw: ${JSON.stringify(sseNotifications)}`,
  )

  // Re-listing tools now includes the late WeChat plugin tool
  const second = await postJson(gateway.url, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, sid)
  const secondNames = (second.body?.result?.tools ?? []).map(t => t.name)
  assert.ok(secondNames.includes('link_wechat_accounts_read'), 'second tools/list must include late plugin tool')
})
