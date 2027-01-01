import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'
import {
  BASE_INSTRUCTIONS,
  CONTEXT_MAX_BYTES,
  CONTEXT_URI,
  createLocalMcpGateway,
  mapPluginToolName,
  runStdioBridge,
} from '../products/linxiq-computer/mcp-gateway.js'

/** Pure node:http local client (no browser Origin or Sec-Fetch-* headers). */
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
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('M3.1 MCP gateway: strict Host + rejects Origin & Sec-Fetch-* with 403 ORIGIN_FORBIDDEN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-mcp-sec-'))
  const gw = await createLocalMcpGateway({
    dataDir: join(dir, 'data'),
    driveDir: join(dir, 'drive'),
  })
  try {
    const url = `http://127.0.0.1:${gw.port}/mcp`
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })

    // Invalid Host header (DNS rebinding attack) -> 403 ORIGIN_FORBIDDEN
    const resBadHost = await localRequest(url, {
      headers: { host: 'evil.example', 'content-type': 'application/json' },
      body,
    })
    assert.equal(resBadHost.status, 403)
    assert.equal(resBadHost.json().error?.code, 'ORIGIN_FORBIDDEN')

    // Any Origin header (even loopback) -> 403 ORIGIN_FORBIDDEN
    const resOrigin = await localRequest(url, {
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${gw.port}` },
      body,
    })
    assert.equal(resOrigin.status, 403)
    assert.equal(resOrigin.json().error?.code, 'ORIGIN_FORBIDDEN')

    // Any Sec-Fetch-* header -> 403 ORIGIN_FORBIDDEN
    const resSecFetch = await localRequest(url, {
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body,
    })
    assert.equal(resSecFetch.status, 403)
    assert.equal(resSecFetch.json().error?.code, 'ORIGIN_FORBIDDEN')

    // Valid local non-browser MCP request succeeds
    const resOk = await localRequest(url, {
      headers: { 'content-type': 'application/json' },
      body,
    })
    assert.equal(resOk.status, 200)
    assert.equal(resOk.json().result?.serverInfo?.name, 'linxiq')
  } finally {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.1 MCP gateway: AGENTS.md 1..N auto-inject, 32 KiB cap, linxiq://context, link_context & link_devices fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-mcp-ctx-'))
  const driveDir = join(dir, 'drive')
  mkdirSync(join(driveDir, 'team'), { recursive: true })
  writeFileSync(join(driveDir, 'AGENTS.md'), '# Global Rules\nAlways verify before deploy.\n')
  writeFileSync(join(driveDir, 'team', 'PLAYBOOK.md'), '# Team Playbook\n' + 'X'.repeat(40 * 1024))

  const gw = await createLocalMcpGateway({
    dataDir: join(dir, 'data'),
    driveDir,
    injectPaths: ['AGENTS.md', 'team/PLAYBOOK.md'],
    coreTools: [
      {
        name: 'link_devices',
        description: 'List devices',
        inputSchema: { type: 'object', properties: {} },
        call: async () => ({ content: [{ type: 'text', text: JSON.stringify([{ name: 'TEST-PC' }]) }] }),
      },
    ],
  })
  try {
    const rpc = async (method, params = {}, headers = {}) => {
      const res = await localRequest(`http://127.0.0.1:${gw.port}/mcp`, {
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200)
      return { body: res.json(), sessionId: res.headers['mcp-session-id'] }
    }

    // 1. initialize returns instructions with drive portion capped at <= 32 KiB + truncation pointer
    const init = await rpc('initialize', {})
    const instructions = init.body.result.instructions
    assert.ok(instructions.includes('Always verify before deploy.'))
    assert.ok(instructions.includes(CONTEXT_URI))
    assert.ok(Buffer.byteLength(instructions, 'utf8') <= CONTEXT_MAX_BYTES + Buffer.byteLength(BASE_INSTRUCTIONS, 'utf8') + 512)
    for (const toolName of [
      'link_devices', 'link_context', 'link_command', 'link_files', 'link_browser', 'link_browser_profiles',
      'link_computer', 'link_preview', 'link_canvas', 'link_storage', 'link_secrets', 'link_flows',
      'link_services', 'link_assist', 'link_plugin_events', 'link_feedback',
    ]) {
      assert.ok(BASE_INSTRUCTIONS.includes(toolName), `BASE_INSTRUCTIONS must guide ${toolName}`)
    }

    // 2. resources/read linxiq://context returns context
    const ctxRes = await rpc('resources/read', { uri: CONTEXT_URI }, { 'mcp-session-id': init.sessionId })
    assert.ok(ctxRes.body.result.contents[0].text.includes('# Global Rules'))

    // 3. link_context tool reads the same context
    const toolRes = await rpc('tools/call', { name: 'link_context', arguments: {} }, { 'mcp-session-id': init.sessionId })
    assert.ok(toolRes.body.result.content[0].text.includes('Always verify before deploy.'))

    // 4. First link_devices call in a session appends fallback context note; second call does not
    const dev1 = await rpc('tools/call', { name: 'link_devices', arguments: {} }, { 'mcp-session-id': init.sessionId })
    assert.ok(dev1.body.result.content.some(c => c.text.includes('linxiq://context') || c.text.includes('Always verify')))
    const dev2 = await rpc('tools/call', { name: 'link_devices', arguments: {} }, { 'mcp-session-id': init.sessionId })
    assert.equal(dev2.body.result.content.length, 1)
  } finally {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.1 MCP gateway: dynamic plugin tools (no double prefix) + notifications/tools/list_changed + stdio bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-mcp-dyn-'))
  const gw = await createLocalMcpGateway({
    dataDir: join(dir, 'data'),
    driveDir: join(dir, 'drive'),
  })
  try {
    // Verify plugin tool mapping avoids double prefix
    assert.equal(mapPluginToolName('wechat', 'wechat_send'), 'link_wechat_send')
    assert.equal(mapPluginToolName('wechat', 'send'), 'link_wechat_send')
    assert.equal(mapPluginToolName('linxiq-wechat', 'wechat_read_messages'), 'link_wechat_read_messages')

    // Subscribe to SSE notifications via raw node:http (no Sec-Fetch-* header)
    const received = []
    let sseReq
    const sseReady = new Promise(resolveReady => {
      sseReq = httpRequest(
        {
          hostname: '127.0.0.1',
          port: gw.port,
          path: '/mcp',
          method: 'GET',
          headers: { accept: 'text/event-stream' },
        },
        res => {
          assert.equal(res.statusCode, 200)
          res.setEncoding('utf8')
          res.on('data', chunk => {
            received.push(chunk)
            if (received.join('').includes('notifications/tools/list_changed')) resolveReady()
          })
          // Resolve initial connection after ready comment arrives
          res.once('data', () => {
            gw.registerPlugin({
              id: 'wechat',
              tools: [
                { name: 'wechat_send', description: 'Send message', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
              ],
              call: async (name, args) => ({ content: [{ type: 'text', text: `called:${name}:${args.text}` }] }),
            })
          })
        },
      )
      sseReq.end()
    })

    await Promise.race([sseReady, new Promise((_, rej) => setTimeout(() => rej(new Error('SSE timeout')), 2000))])
    sseReq.destroy()
    assert.ok(received.join('').includes('notifications/tools/list_changed'))

    // Run pure stdio bridge against the live HTTP gateway (zero Sec-Fetch-*!)
    const input = new PassThrough()
    const output = new PassThrough()
    const lines = []
    output.setEncoding('utf8').on('data', chunk => {
      for (const l of chunk.split('\n')) if (l.trim()) lines.push(JSON.parse(l))
    })
    const bridgePromise = runStdioBridge({
      dataDir: join(dir, 'data'),
      gatewayUrl: `http://127.0.0.1:${gw.port}/mcp`,
      input,
      output,
    })

    input.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'link_wechat_send', arguments: { text: 'hello' } } }) + '\n')
    input.end()
    await bridgePromise

    const listResp = lines.find(m => m.id === 10)
    assert.ok(listResp?.result?.tools?.some(t => t.name === 'link_wechat_send'))
    const callResp = lines.find(m => m.id === 11)
    assert.equal(callResp?.result?.content?.[0]?.text, 'called:wechat_send:hello')

    // Unregister plugin removes the tool
    gw.unregisterPlugin('wechat')
    const afterRes = await localRequest(`http://127.0.0.1:${gw.port}/mcp`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} }),
    })
    assert.ok(!afterRes.json().result.tools.some(t => t.name === 'link_wechat_send'))
  } finally {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.1 MCP gateway: local plugin tools strip gateway wrapper fields (device/task) and forward remote device to sessionTools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-mcp-plug-route-'))
  const localCalls = []
  const remoteCalls = []
  const gw = await createLocalMcpGateway({
    dataDir: join(dir, 'data'),
    driveDir: join(dir, 'drive'),
    isLocalDevice: d => ['here', 'home-pc', 'dev-local-1'].includes(String(d ?? '').trim().toLowerCase()),
    sessionTools: {
      list: async () => [
        {
          name: 'link_muse_status',
          description: 'On a linxiq device (HOME-PC, Mac): muse status',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['device'],
            properties: {
              device: { type: 'string' },
              include_accounts: { type: 'boolean' },
              task: { type: 'string' },
            },
          },
        },
      ],
      call: async (_sid, _agent, toolName, args) => {
        remoteCalls.push({ toolName, args })
        return { content: [{ type: 'text', text: `remote:${toolName}:${args.device}` }] }
      },
    },
  })
  try {
    gw.registerPlugin({
      id: 'muse',
      tools: [
        {
          name: 'muse_status',
          description: 'Muse status',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: { include_accounts: { type: 'boolean' } },
          },
        },
        {
          name: 'muse_custom_task',
          description: 'Tool that explicitly declares its own task field',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['task'],
            properties: { task: { type: 'string' } },
          },
        },
      ],
      call: async (name, args) => {
        localCalls.push({ name, args })
        return { content: [{ type: 'text', text: JSON.stringify({ local: name, args }) }] }
      },
    })

    const callTool = async (name, args) => {
      const res = await localRequest(`http://127.0.0.1:${gw.port}/mcp`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(res.status, 200)
      return res.json().result
    }

    // 1. Passing local device + gateway wrapper fields succeeds against strict additionalProperties: false plugin schema
    const localWithDevice = await callTool('link_muse_status', {
      device: 'HOME-PC',
      task: 'check muse',
      plannedApps: ['Muse'],
      conversation: { id: 'conv-1' },
      include_accounts: true,
    })
    assert.ok(!localWithDevice.isError, `expected success, got: ${JSON.stringify(localWithDevice)}`)
    assert.deepEqual(JSON.parse(localWithDevice.content[0].text), {
      local: 'muse_status',
      args: { include_accounts: true },
    })

    // 2. Omitting device also succeeds locally
    const localNoDevice = await callTool('link_muse_status', { include_accounts: false })
    assert.ok(!localNoDevice.isError)
    assert.deepEqual(JSON.parse(localNoDevice.content[0].text), {
      local: 'muse_status',
      args: { include_accounts: false },
    })

    // 3. Targeting a remote device routes to sessionTools instead of executing locally
    const remoteRes = await callTool('link_muse_status', { device: 'Mac', include_accounts: true })
    assert.ok(!remoteRes.isError)
    assert.equal(remoteRes.content[0].text, 'remote:link_muse_status:Mac')
    assert.equal(remoteCalls.length, 1)
    assert.equal(remoteCalls[0].args.device, 'Mac')

    // 4. Plugin tool that explicitly declares `task` keeps `task` while still stripping `device`
    const declaredTask = await callTool('link_muse_custom_task', { device: 'here', task: 'generate image' })
    assert.ok(!declaredTask.isError)
    assert.deepEqual(JSON.parse(declaredTask.content[0].text), {
      local: 'muse_custom_task',
      args: { task: 'generate image' },
    })

    // 5. Genuine unknown fields are still rejected
    const badExtra = await callTool('link_muse_status', { device: 'HOME-PC', bogus: 123 })
    assert.equal(badExtra.isError, true)
    assert.match(badExtra.content[0].text, /Unknown field "bogus"/)
  } finally {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.1 CLI rejects --as and LINXIQ_AS bypasses', () => {
  const bundle = join(import.meta.dirname, '..', '.artifacts', 'linxiq', 'linxiq.mjs')
  assert.throws(
    () => execFileSync(process.execPath, [bundle, 'mcp', '--as', 'other-agent'], { stdio: 'pipe' }),
    err => err.status === 2 && String(err.stderr).includes('--as'),
  )
  assert.throws(
    () => execFileSync(process.execPath, [bundle, 'status'], {
      stdio: 'pipe',
      env: { ...process.env, LINXIQ_AS: 'sneaky' },
    }),
    err => err.status === 2 && String(err.stderr).includes('--as'),
  )
})
