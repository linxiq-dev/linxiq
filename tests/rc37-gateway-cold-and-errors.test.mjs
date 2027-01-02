import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { request as http } from 'node:http'
import { linesOf } from '../products/linxiq-computer/lines.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
import { createLocalMcpGateway, runStdioBridge } from '../products/linxiq-computer/mcp-gateway.js'

// Actual stdio -> HTTP -> session wrapper; no login, shared state or real devices.
async function connect(gateway) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  const running = runStdioBridge({ gatewayUrl: gateway.url, input, output })
  const receiving = (async () => {
    for await (const line of linesOf(output)) {
      const msg = JSON.parse(line)
      const pending = waiting.get(msg.id)
      if (!pending) continue // SSE notification
      waiting.delete(msg.id)
      if (msg.error) pending.reject(new Error(msg.error.message))
      else pending.resolve(msg.result)
    }
  })()
  let id = 0
  function request(method, params = {}) {
    const requestId = ++id, reply = Promise.withResolvers()
    waiting.set(requestId, reply)
    input.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
    return reply.promise
  }
  await request('initialize', { capabilities: {}, clientInfo: { name: 'qa-gateway' } })
  return {
    request,
    call: (name, args = {}) => request('tools/call', { name, arguments: args }),
    async close() { input.end(); await running; output.end(); await receiving },
  }
}
const schema = { type: 'object', properties: {} }
const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })

test('an outstanding initial account-directory refresh does not serialize independent local gateway calls; target calls still wait for fresh authorization', { timeout: 7000 }, async t => {
  const directory = Promise.withResolvers(), lookup = Promise.withResolvers(), listEntered = Promise.withResolvers()
  const resolveEntered = Promise.withResolvers()
  const remote = { name: 'Synthetic PC', deviceId: 'synthetic', online: true, platform: 'linux',
    describe: { product: 'linxiq', appVersion: '1', connectors: [{ type: 'computer', tools: ['files'] }] } }
  let invokes = 0, local = 0, localPlugin = 0
  const deviceTools = createMcpDeviceTools({ version: 'test', controller: {
    async devices({ onDescribed }) { lookup.resolve(); await directory.promise; onDescribed(remote); return [remote] },
    async resolve() { resolveEntered.resolve(); await directory.promise; throw Object.assign(new Error('Scope changed'), { code: 'DEVICE_REVOKED' }) },
    async tools() { return { tools: [{ name: 'files', description: 'Fixture', inputSchema: schema }] } },
    async call() { invokes++; return ok() },
  } })
  const gateway = await createLocalMcpGateway({
    sessionTools: { ...deviceTools, listWithMeta(...args) { listEntered.resolve(); return deviceTools.listWithMeta(...args) } },
    coreTools: [{ name: 'local_status', inputSchema: schema, call() { local++; return ok() } }],
  })
  gateway.registerPlugin({ id: 'fixture', tools: [{ name: 'status', inputSchema: schema }], call() { localPlugin++; return ok() } })
  const bridge = await connect(gateway)
  t.after(async () => { directory.resolve(); await bridge.close(); await gateway.close() })
  await lookup.promise
  let listed = false, targeted = false
  const list = bridge.request('tools/list').then(r => { listed = true; return r })
  await listEntered.promise
  const requestedTarget = bridge.call('link_files', { action: 'list', device: 'Synthetic PC' }).then(r => { targeted = true; return r })
  await resolveEntered.promise
  // No elapsed-time heuristic: these complete while the controlled directory gate is still shut.
  const [core, plugin, context] = await Promise.all([bridge.call('local_status'), bridge.call('link_fixture_status'), bridge.call('link_context')])
  assert.deepEqual(core, ok()); assert.deepEqual(plugin, ok()); assert.ok(!context.isError)
  assert.equal(local, 1); assert.equal(localPlugin, 1); assert.equal(invokes, 0)
  assert.equal(listed, false); assert.equal(targeted, false)
  directory.resolve()
  const denial = await requestedTarget
  assert.equal(denial.isError, true); assert.equal(denial.structuredContent.code, 'DEVICE_REVOKED')
  assert.equal(denial.structuredContent.sent, false); assert.equal(invokes, 0)
  const names = (await list).tools.map(t => t.name)
  assert.ok(names.includes('link_files')); assert.ok(names.includes('link_fixture_status'))
})

test('plugin exceptions are ordinary MCP errors, not broken sessions; core failures carry bounded diagnostics without safe-retry promises', { timeout: 5000 }, async t => {
  const audits = [], harmless = [], pluginCalls = []
  const pluginCodes = ['PLUGIN_APPROVAL_REQUIRED', 'PLUGIN_SCOPE_CHANGED', 'PLUGIN_PAUSED', 'PLUGIN_UNAVAILABLE', 'PLUGIN_TIMEOUT',
    'PLUGIN_LEASE_INVALID', 'PLUGIN_LEASE_MISMATCH', 'PLUGIN_LEASE_EXPIRED', 'PLUGIN_LEASE_REVOKED', 'PRO_PLAN_REQUIRED', 'PLUGIN_NOT_FOUND']
  const serviceCodes = ['SERVICE_DIRECTORY_CHANGED', 'SERVICE_TARGET_AMBIGUOUS', 'SERVICE_CALL_TIMEOUT', 'MAY_HAVE_RUN']
  const customCode = 'PLUGIN_private_device_identifier'
  const synthetic = (message, code) => Object.assign(new Error(message), { code })
  let coreCalls = 0
  const gateway = await createLocalMcpGateway({
    audit(note) { audits.push(note) },
    coreTools: [{ name: 'core_failure', inputSchema: schema, call() { coreCalls++; throw synthetic('Unknown service', 'SERVICE_TARGET_UNKNOWN') } },
      ...serviceCodes.map(code => ({ name: code.toLowerCase(), inputSchema: schema, call() { coreCalls++; throw synthetic('Fixture failure', code) } })),
      { name: 'local_status', inputSchema: schema, call() { harmless.push(1); return ok() } }],
  })
  gateway.registerPlugin({
    id: 'fixture', tools: ['denied', 'custom', ...pluginCodes.map(code => code.toLowerCase())].map(name => ({ name, inputSchema: schema })),
    call(name) { pluginCalls.push(name); throw synthetic('Fixture failure', name === 'denied' ? 'PERMISSION_DENIED' : name === 'custom' ? customCode : name.toUpperCase()) },
  })
  t.after(() => gateway.close())
  let sid, id = 0
  // A defective async handler must fail this test promptly even when it never writes a response.
  // The real HTTP client uses an explicit abort rather than leaving an open request at teardown.
  const request = (method, params) => new Promise((resolve, reject) => {
    const req = http(gateway.url, {
      method: 'POST', agent: false, signal: AbortSignal.timeout(1500),
      headers: { 'content-type': 'application/json', ...(sid ? { 'mcp-session-id': sid } : {}) },
    }, res => {
      sid = res.headers['mcp-session-id']
      let body = ''
      res.setEncoding('utf8').on('data', chunk => { body += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200)
          const reply = JSON.parse(body)
          assert.ok(reply.result, JSON.stringify(reply.error))
          resolve(reply.result)
        } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }))
  })
  await request('initialize', { capabilities: {}, clientInfo: { name: 'qa-error-boundary' } })
  const call = name => request('tools/call', { name, arguments: {} })
  const denied = await call('link_fixture_denied')
  assert.equal(denied.isError, true); assert.deepEqual(denied.structuredContent, { code: 'PERMISSION_DENIED', phase: 'gateway-plugin' })
  assert.match(denied.content[0].text, /Fixture failure/)
  const custom = await call('link_fixture_custom')
  assert.deepEqual(custom.structuredContent, { code: 'UNKNOWN_ERROR_CODE', phase: 'gateway-plugin' })
  assert.equal(JSON.stringify(custom).includes(customCode), false)
  assert.equal(JSON.stringify(audits).includes(customCode), false)
  assert.equal(audits.find(a => a.tool === 'link_fixture_denied').outcome, 'denied')
  const core = await call('core_failure')
  assert.equal(core.isError, true); assert.deepEqual(core.structuredContent, { code: 'SERVICE_TARGET_UNKNOWN', phase: 'gateway' })
  for (const code of pluginCodes) {
    const result = await call('link_fixture_' + code.toLowerCase())
    assert.equal(result.isError, true)
    assert.deepEqual(result.structuredContent, { code, phase: 'gateway-plugin' })
    assert.match(result.content[0].text, new RegExp(code))
  }
  for (const code of serviceCodes) {
    const result = await call(code.toLowerCase())
    assert.equal(result.isError, true)
    assert.deepEqual(result.structuredContent, { code, phase: 'gateway' })
    assert.match(result.content[0].text, new RegExp(code))
  }
  // Even when a first-party timeout or scope error reaches this boundary, a
  // handler was entered; no code alone establishes that it is safe to retry.
  assert.equal(coreCalls, 1 + serviceCodes.length)
  assert.deepEqual(pluginCalls, ['denied', 'custom', ...pluginCodes.map(code => code.toLowerCase())])
  assert.deepEqual(await call('local_status'), ok()); assert.equal(harmless.length, 1)
})
