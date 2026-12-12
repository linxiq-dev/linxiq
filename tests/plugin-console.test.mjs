import assert from 'node:assert/strict'
import { request } from 'node:http'
import test from 'node:test'
import { startPluginConsole } from '../products/linxiq-computer/plugins/console.js'

function http(origin, { path = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(origin + path, { method, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

const empty = { running: true, plugins: [], grants: [], rules: [], targets: [], pending: [], diagnostics: {} }

async function fixture(t, invoke = () => empty) {
  const console = await startPluginConsole({ invoke })
  t.after(console.close)
  const url = new URL(console.url)
  const token = url.hash.slice(1)
  return { ...console, token, origin: url.origin, hostname: url.hostname }
}

function post({ origin, token }, action, params = {}, override = {}) {
  return http(origin, {
    method: 'POST', path: '/api', body: JSON.stringify({ action, params }),
    ...override,
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Linxiq-Console-Token': token, ...override.headers },
  })
}

test('console listens on loopback at an ephemeral port and serves an isolated HTML page', async t => {
  const a = await fixture(t), b = await fixture(t)
  assert.equal(a.hostname, '127.0.0.1')
  assert.notEqual(a.origin, b.origin)
  assert.notEqual(a.token, b.token)
  assert.ok(a.token.length >= 40)
  assert.equal(new URL(a.url).search, '')
  const page = await http(a.origin)
  assert.equal(page.status, 200)
  assert.match(page.body, /插件/)
  assert.match(page.body, /主控端/)
  assert.doesNotMatch(page.body, new RegExp(a.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(page.headers['content-type'], /text\/html/)
  assert.match(page.headers['cache-control'], /no-store/)
  assert.match(page.headers['content-security-policy'], /default-src 'none'/)
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/)
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['access-control-allow-origin'], undefined)
  assert.equal((await http(a.origin, { headers: { Host: 'some-other-site.test' } })).status >= 400, true)
})

test('console API checks origin, request format and per-instance token before invoking actions', async t => {
  const calls = []
  const ui = await fixture(t, (action, params) => { calls.push({ action, params }); return empty })
  const other = await fixture(t)
  for (const override of [
    { headers: { Host: 'rebound.test' } }, { headers: { Origin: 'https://another.test' } },
    { headers: { Origin: '' } }, { headers: { 'X-Linxiq-Console-Token': '' } },
    { headers: { 'X-Linxiq-Console-Token': other.token } }, { headers: { 'Content-Type': 'text/plain' } },
    { body: '{' }, { body: '{}x'.repeat(40_000) },
  ]) {
    const rejected = await post(ui, 'install', { sourceDir: 'fake' }, override)
    assert.ok(rejected.status >= 400, JSON.stringify(override.headers ?? { bodyBytes: override.body?.length }))
    assert.equal(rejected.headers['access-control-allow-origin'], undefined)
    assert.ok(!rejected.body.includes(ui.token))
  }
  for (const method of ['GET', 'OPTIONS', 'DELETE']) {
    const rejected = await http(ui.origin, { method, path: '/api', headers: { Origin: ui.origin } })
    assert.ok(rejected.status >= 400)
    assert.equal(rejected.headers['access-control-allow-origin'], undefined)
  }
  assert.ok((await post(ui, 'configuration', { localSecret: 'fake-private' })).status >= 400)
  assert.ok((await post(ui, ['enable'], { id: 'fake' })).status >= 400)
  assert.equal(calls.length, 0)

  const response = await post(ui, 'status')
  assert.equal(response.status, 200)
  assert.deepEqual(calls, [{ action: 'status', params: {} }])
  assert.match(response.headers['cache-control'], /no-store/)
  assert.ok(!response.body.includes(ui.token))
})

test('console forwards approved management actions and contains internal failures', async t => {
  const calls = []
  const ui = await fixture(t, (action, params) => {
    calls.push({ action, params })
    if (action === 'rollback') throw new Error('private-path-or-access-key-fixture')
    return { success: true }
  })
  const scope = { pluginId: 'fake', peerId: 'controller', accountId: 'account', chatId: 'chat', scopes: ['history.read'] }
  const data = [
    ['install', { sourceDir: 'C:\\fake-local-package' }], ['enable', { id: 'fake' }], ['disable', { id: 'fake' }],
    ['grant', scope], ['revoke', scope], ['route', { id: 'rule-fake', pluginId: 'fake', name: 'message.received',
      accountId: 'account', chatId: 'chat', targetId: 'peer:controller', includeText: false }],
    ['unroute', { id: 'rule-fake' }], ['approve', { id: 'fake-request' }], ['reject', { id: 'fake-request' }],
    ['remove', { id: 'fake' }],
  ]
  for (const [action, params] of data) assert.equal((await post(ui, action, params)).status, 200)
  const rollback = await post(ui, 'rollback', { id: 'fake' })
  assert.ok(!rollback.body.includes('private-path-or-access-key-fixture'))
  assert.deepEqual(calls, [...data.map(([action, params]) => ({ action, params })), { action: 'rollback', params: { id: 'fake' } }])
})

test('status exposes only local management fields and never includes target secrets or filter values', async t => {
  const ui = await fixture(t, () => ({ ...empty,
    targets: [{ id: 'fake-target', type: 'webhook', secret: 'private-target-credential-fixture',
      tokenEnv: 'LINXIQ_PRIVATE_ENV_NAME', endpoint: 'https://private-endpoint.test', command: 'private-binary-fixture' }],
    rules: [{ id: 'rule', name: 'message.received', pluginId: 'fake', accountId: 'a', chatId: 'b', targetId: 'fake-target',
      includeText: false, contains: 'private-filter-value-fixture' }],
    pending: [{ id: 'request', pluginId: 'fake', peerId: 'main', accountId: 'a', chatId: 'b', text: '<img onerror=alert(1)>',
      expiresAt: '2026-12-12T12:00:00Z' }],
    diagnostics: { error: 'private-config-path-fixture', events: { pending: 2, unknown: 1, secret: 'private-state-fixture' } },
  }))
  const response = await post(ui, 'status')
  assert.equal(response.status, 200)
  assert.doesNotMatch(response.body, /private-/)
  assert.doesNotMatch(response.body, /LINXIQ_PRIVATE_ENV_NAME/)
  const data = JSON.parse(response.body)
  assert.equal(data.rules[0].hasFilter, true)
  assert.deepEqual(data.targets, [{ id: 'fake-target', type: 'webhook' }])
  assert.deepEqual(data.diagnostics, { configurationError: true, events: { storageError: false, pending: 2, unknown: 1 } })
  assert.equal(data.pending[0].text, '<img onerror=alert(1)>')
})

test('target management forwards the three approved target types and the deletion id', async t => {
  const accepted = []
  const targets = new Map()
  const rules = [{ id: 'old-rule', targetId: 'codex-local' }, { id: 'unrelated-rule', targetId: 'another' }]
  const ui = await fixture(t, (action, params) => {
    if (action === 'status') return { ...empty, targets: [...targets.values()], rules }
    if (action === 'target') {
      if (targets.has(params.id)) throw new Error('fake-private-error')
      targets.set(params.id, params)
    }
    if (action === 'untarget') {
      targets.delete(params.id)
      rules.splice(0, rules.length, ...rules.filter(rule => rule.targetId !== params.id))
    }
    accepted.push({ action, params })
    return { ok: true }
  })
  const configs = [
    { id: 'codex-local', type: 'codex' },
    { id: 'codex-thread', type: 'codex', threadId: 'thread-fixture' },
    { id: 'mcp-local', type: 'mcp-events', port: 8920, tokenEnv: 'LINXIQ_MCP_TOKEN' },
    { id: 'work', type: 'workspace-agent', agentId: 'agtch_fixture', tokenEnv: 'LINXIQ_WORK_TOKEN' },
  ]
  for (const value of configs) assert.equal((await post(ui, 'target', value)).status, 200)
  const duplicate = await post(ui, 'target', { id: configs[0].id, type: 'codex', threadId: 'different-thread' })
  assert.equal(duplicate.status, 400)
  assert.doesNotMatch(duplicate.body, /fake-private-error/)
  const undisturbed = JSON.parse((await post(ui, 'status')).body)
  assert.deepEqual(undisturbed.targets, configs.map(({ id, type }) => ({ id, type })))
  assert.equal((await post(ui, 'untarget', { id: 'codex-local' })).status, 200)
  const after = JSON.parse((await post(ui, 'status')).body)
  assert.deepEqual(after.rules.map(rule => rule.id), ['unrelated-rule'])
  assert.deepEqual(after.targets.map(target => target.id), ['codex-thread', 'mcp-local', 'work'])
  assert.deepEqual(accepted, [...configs.map(params => ({ action: 'target', params })), { action: 'untarget', params: { id: 'codex-local' } }])
})

test('target management rejects unknown types, credentials and execution or endpoint overrides before invoking host', async t => {
  const calls = []
  const ui = await fixture(t, action => { calls.push(action); return empty })
  const codex = { id: 'target', type: 'codex' }
  const mcp = { id: 'target', type: 'mcp-events', port: 8192, tokenEnv: 'LINXIQ_MCP_TOKEN' }
  for (const params of [
    { ...codex, id: 'peer:foreign' }, { ...codex, command: 'fake-command' }, { ...codex, executable: 'fake-command' },
    { ...codex, args: ['fake-arg'] }, { ...codex, cwd: 'fake-directory' }, { ...codex, threadId: '' },
    { ...codex, type: 'webhook' }, { ...codex, url: 'https://fake.test' }, { ...mcp, host: '0.0.0.0' },
    { ...mcp, token: 'fake-secret' }, { ...mcp, tokenEnv: 'PATH' }, { ...mcp, tokenEnv: 'fake private token' },
    { ...mcp, tokenEnv: 'LINXIQ_' + 'A'.repeat(87) }, { ...mcp, port: 1023 }, { ...mcp, port: 65536 },
    { ...mcp, port: '8192' }, { ...mcp, port: 8192.5 },
    { id: 'target', type: 'workspace-agent', agentId: 'https://fake.test', tokenEnv: 'LINXIQ_WORK_TOKEN' },
  ]) {
    assert.equal((await post(ui, 'target', params)).status, 400)
  }
  assert.equal((await post(ui, 'untarget', { id: 'target', removePaths: true })).status, 400)
  assert.deepEqual(calls, [])
})

test('catalog, local resources and peers expose only the fields needed for setup', async t => {
  const calls = []
  const ui = await fixture(t, (action, params) => {
    calls.push({ action, params })
    if (action === 'status') return { ...empty, plugins: [{ id: 'native-chat', title: 'Chat', resources: true, manifestVersion: 2,
      version: '1.2.3', enabled: true, token: 'private-fixture' }, { id: 'legacy', manifestVersion: 1, resources: false }] }
    if (action === 'catalog') return { items: [{ id: 'native-chat', title: 'Chat', version: '1.2.3', description: 'Demo chat plugin',
      available: true, installed: false, packagePath: 'private-path-fixture' }, { id: '../unsafe' }] }
    if (action === 'peers') return { items: [{ id: 'abc-123', name: 'Known Agent', secret: 'private-device-fixture' }, { id: 'not valid' }] }
    if (action === 'resources') return { accounts: [{ id: 'account', label: 'Personal', status: 'ready', accessToken: 'private-token-fixture',
      resources: [{ id: 'chat', label: 'Project group', kind: 'group', raw: 'private-source-fixture' }, { id: 'invalid id' }] }],
      diagnostics: ['See the local app', { secret: 'private-diagnostic-fixture' }],
      bindings: [{ accountId: 'account', resourceId: 'chat', receiveEvents: false, secret: 'private-binding-fixture' }] }
    return { ok: true, token: 'private-fixture' }
  })
  async function data(action, params) {
    const result = await post(ui, action, params)
    assert.equal(result.status, 200)
    assert.doesNotMatch(result.body, /private-/)
    return JSON.parse(result.body)
  }
  assert.deepEqual((await data('status')).plugins.map(({ id, resources, manifestVersion }) => ({ id, resources, manifestVersion })), [
    { id: 'native-chat', resources: true, manifestVersion: 2 }, { id: 'legacy', resources: false, manifestVersion: 1 },
  ])
  assert.deepEqual(await data('catalog'), { items: [{ id: 'native-chat', title: 'Chat', version: '1.2.3', description: 'Demo chat plugin',
    available: true, installed: false }] })
  assert.deepEqual(await data('peers'), { items: [{ id: 'abc-123', name: 'Known Agent' }] })
  assert.deepEqual(await data('resources', { id: 'native-chat' }), { accounts: [{ id: 'account', label: 'Personal', status: 'ready',
    resources: [{ id: 'chat', label: 'Project group', kind: 'group' }] }], diagnostics: ['See the local app'],
    bindings: [{ accountId: 'account', resourceId: 'chat', receiveEvents: false }] })
  assert.deepEqual(await data('installCatalog', { id: 'native-chat' }), { ok: true })
  assert.deepEqual(await data('install', { sourceDir: 'C:\\local\\sample.lxp' }), { ok: true })
  const resources = [{ accountId: 'account', resourceId: 'chat', receiveEvents: false },
    { accountId: 'second', resourceId: 'chat', receiveEvents: true }]
  assert.deepEqual(await data('bind', { id: 'native-chat', resources }), { ok: true })
  assert.deepEqual(await data('bind', { id: 'native-chat', resources: [] }), { ok: true })
  assert.deepEqual(calls.slice(-3), [
    { action: 'install', params: { sourceDir: 'C:\\local\\sample.lxp' } },
    { action: 'bind', params: { id: 'native-chat', resources } }, { action: 'bind', params: { id: 'native-chat', resources: [] } },
  ])
})

test('catalog and resources calls reject extra controls, malformed bindings and oversized lists', async t => {
  const calls = []
  const ui = await fixture(t, (action, params) => { calls.push({ action, params }); return { ok: true } })
  const binding = { accountId: 'account', resourceId: 'chat', receiveEvents: false }
  for (const [action, params] of [
    ['catalog', { source: 'https://invalid.test' }], ['peers', { includeCredentials: true }],
    ['resources', { id: '../wrong' }], ['resources', { id: 'chat', configPath: 'fixture' }],
    ['installCatalog', { id: 'chat', sourceDir: 'C:\\fake' }], ['installCatalog', { id: 'chat/other' }],
    ['bind', { id: 'chat', resources: [binding], config: {} }], ['bind', { id: 'chat', resources: [binding, binding] }],
    ['bind', { id: 'chat', resources: [{ ...binding, receiveEvents: 'true' }] }],
    ['bind', { id: 'chat', resources: [{ ...binding, token: 'undisclosed' }] }],
    ['bind', { id: 'chat', resources: [{ ...binding, resourceId: 'bad id' }] }],
    ['bind', { id: 'chat', resources: Array.from({ length: 513 }, (_, index) => ({ ...binding, resourceId: `chat-${index}` })) }],
  ]) assert.equal((await post(ui, action, params)).status, 400, action)
  assert.deepEqual(calls, [])
  const resources = Array.from({ length: 512 }, (_, index) => ({ ...binding, resourceId: `chat-${index}` }))
  assert.equal((await post(ui, 'bind', { id: 'chat', resources })).status, 200)
  assert.deepEqual(calls, [{ action: 'bind', params: { id: 'chat', resources } }])
})
