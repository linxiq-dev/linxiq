import assert from 'node:assert/strict'
import test from 'node:test'
import { createPluginsPage } from '../products/linxiq-computer/plugins/console.js'
import { pluginOwnerError, pluginOwnerHint } from '../products/linxiq-computer/plugins/host.js'

const empty = { running: true, plugins: [], grants: [], rules: [], targets: [], pending: [], diagnostics: {} }
const enabled = id => ({ id, title: 'Native Chat', version: '1.0.0', enabled: true, state: 'ready', resources: true, manifestVersion: 2 })
const queries = ['status', 'catalog', 'peers']
const binding = { accountId: 'account', resourceId: 'chat', receiveEvents: false }

function page(t, invoke, options) {
  const states = [], calls = []
  const provider = createPluginsPage({
    invoke(action, params) {
      calls.push({ action, params })
      return invoke?.(action, params) ?? (action === 'status' ? empty : { items: [] })
    }, ...options,
  })
  const panel = provider.open(message => states.push(structuredClone(message)))
  t.after(panel.close)
  return { ...panel, states, calls, state: () => states.at(-1), results: () => states.flatMap(message => message.completed ? [message.completed] : []),
    act: (action, params = {}, seq = 1) => panel.handle({ action, params, seq }) }
}

const actionCalls = ui => ui.calls.filter(({ action }) => !queries.includes(action))

test('opening the native page and refreshing the overview do not discover local chat resources', async t => {
  const ui = page(t, action => action === 'status' ? { ...empty, plugins: [enabled('wechat')] } : undefined)
  await ui.refresh()
  assert.deepEqual(ui.calls.map(item => item.action), queries)
  assert.deepEqual(ui.state().resources, {})
  assert.equal(ui.state().type, 'state')
  assert.equal(ui.state().busy, null)
  assert.equal(ui.state().status.plugins[0].id, 'wechat')
  await ui.refresh()
  assert.deepEqual(ui.calls.map(item => item.action), [...queries, 'status'])
  await ui.act('refresh', {}, 4)
  assert.deepEqual(ui.calls.slice(-3).map(item => item.action), queries)
  assert.deepEqual(ui.results(), [{ action: 'refresh', id: '', seq: 4, ok: true }])
  assert.deepEqual(actionCalls(ui), [])
})

test('management actions dispatch only their validated arguments and complete with their sequence', async t => {
  const ui = page(t, action => {
    if (action === 'rollback') throw new Error('private-path-or-key-fixture')
    if (action === 'approve') return { isError: true, internal: 'private-approval-details' }
    if (action === 'install') return { ok: true, id: 'fake', key: 'private-install-key' }
    return undefined
  })
  await ui.refresh()
  const scope = { pluginId: 'fake', peerId: 'controller', accountId: 'account', chatId: 'chat', scopes: ['history.read'] }
  const cases = [
    ['install', { sourceDir: 'C:\\local\\sample.lxp' }, 'fake'], ['installCatalog', { id: 'fake' }, 'fake'],
    ['enable', { id: 'fake' }, 'fake'], ['disable', { id: 'fake' }, 'fake'], ['grant', scope, 'fake'], ['revoke', scope, 'fake'],
    ['route', { id: 'rule-fake', pluginId: 'fake', name: 'message.received', accountId: 'account', chatId: 'chat',
      targetId: 'peer:controller', includeText: false }, 'rule-fake'], ['unroute', { id: 'rule-fake' }, 'rule-fake'],
    ['approve', { id: 'request' }, 'request', false], ['reject', { id: 'request' }, 'request'],
    ['remove', { id: 'fake' }, 'fake'], ['rollback', { id: 'fake' }, 'fake', false],
  ]
  for (const [seq, [action, params]] of cases.entries()) await ui.act(action, params, seq)
  assert.deepEqual(actionCalls(ui), cases.map(([action, params]) => ({ action, params })))
  assert.deepEqual(ui.results(), cases.map(([action, , id, ok = true], seq) => ({ action, id, seq, ok })))
  assert.doesNotMatch(JSON.stringify(ui.states), /private-|sample\.lxp/)
  assert.ok(ui.state().error)
  assert.equal(ui.state().busy, null)
})

test('the native state projects plugin, catalog, peer and resource fields without credentials or raw diagnostics', async t => {
  const ui = page(t, action => {
    if (action === 'status') return { ...empty,
      plugins: [{ ...enabled('native-chat'), token: 'private-install-fixture', problem:'private-runner-detail', canRollback:true,
        tools:[{ name:'native_plan', scope:'plan', effect:'read', prepares:'native_send' }] }],
      grants: [{ pluginId:'native-chat', peerId:'main', accountId:'a', chatId:'b', scopes:['plan'], expiresAt:'2030-12-13T00:00:00.000Z' }],
      targets: [{ id: 'target', type: 'webhook', tokenEnv: 'LINXIQ_HIDDEN_ENV', endpoint: 'https://private-endpoint.test' }],
      rules: [{ id: 'rule', name: 'message.received', pluginId: 'native-chat', accountId: 'a', chatId: 'b', targetId: 'target',
        includeText: false, contains: 'private-filter-fixture' }],
      pending: [{ id: 'request', pluginId: 'native-chat', peerId: 'main', accountId: 'a', chatId: 'b', text: '<img onerror=alert(1)>',
        operation: 'message.recall', expiresAt: '2026-12-12T12:00:00Z', previewToken: 'private-preview-token' },
      { id: 'malformed', operation: 'private : arbitrary path' }],
      diagnostics: { error: 'private-path-fixture', events: { pending: 2, unknown: 1, secret: 'private-diagnostic-fixture' } },
    }
    if (action === 'catalog') return { items: [{ id: 'native-chat', title: 'Chat', version: '1.2.3', description: 'Demo chat',
      available: true, installed: false, packagePath: 'private-package-fixture' }, { id: '../unsafe' }] }
    if (action === 'peers') return { items: [{ id: 'controller123', name: 'Known Agent', token: 'private-peer-fixture' }, { id: 'not valid' }] }
    if (action === 'resources') return { accounts: [{ id: 'account', label: 'Personal', status: 'ready', accessToken: 'private-resource-fixture',
      resources: [{ id: 'chat', label: 'Project group', kind: 'group', raw: 'private-source-fixture' }, { id: 'invalid id' }] }],
      diagnostics: ['APP_HIDDEN', 'private-diagnostic-string', { secret: 'private-diagnostic-fixture' }],
      bindings: [{ ...binding, receiveSince: 1234, secret: 'private-binding-fixture' }] }
  })
  await ui.refresh()
  await ui.act('resources', { id: 'native-chat' }, 71)
  const data = ui.state()
  assert.doesNotMatch(JSON.stringify(ui.states), /private-|LINXIQ_HIDDEN_ENV/)
  assert.equal(data.status.rules[0].hasFilter, true)
  assert.equal(data.status.plugins[0].problem, undefined)
  assert.equal(data.status.plugins[0].canRollback, true)
  assert.equal(data.status.plugins[0].tools[0].prepares, 'native_send')
  assert.equal(data.status.grants[0].expiresAt, '2030-12-13T00:00:00.000Z')
  assert.deepEqual(data.status.targets, [{ id: 'target', type: 'webhook' }])
  assert.equal(data.status.pending[0].text, '<img onerror=alert(1)>')
  assert.equal(data.status.pending[0].operation, 'message.recall')
  assert.equal(data.status.pending[1].operation, undefined)
  assert.deepEqual(data.status.diagnostics, { configurationError: true, events: { storageError: false, pending: 2, unknown: 1 } })
  assert.deepEqual(data.catalog.items, [{ id: 'native-chat', title: 'Chat', version: '1.2.3', description: 'Demo chat',
    installed: false, available: true }])
  assert.deepEqual(data.peers.items, [{ id: 'controller123', name: 'Known Agent' }])
  assert.deepEqual(data.resources, { 'native-chat': { accounts: [{ id: 'account', label: 'Personal', status: 'ready',
    resources: [{ id: 'chat', label: 'Project group', kind: 'group' }] }], diagnostics: [pluginOwnerHint('APP_HIDDEN')], bindings: [binding] } })
  assert.deepEqual(ui.results().at(-1), { action: 'resources', id: 'native-chat', seq: 71, ok: true })
})

test('native requests reject malformed envelopes, target fields and binding controls before invocation', async t => {
  const ui = page(t)
  await ui.refresh()
  const codex = { id: 'target', type: 'codex' }
  const mcp = { id: 'target', type: 'mcp-events', port: 8192, tokenEnv: 'LINXIQ_MCP_TOKEN' }
  let seq = 0
  for (const params of [
    { ...codex, id: 'peer:foreign' }, { ...codex, command: 'fake-command' }, { ...codex, executable: 'fake-command' },
    { ...codex, args: ['fake-arg'] }, { ...codex, cwd: 'fake-directory' }, { ...codex, threadId: '' },
    { ...codex, type: 'webhook' }, { ...codex, url: 'https://example.invalid' }, { ...mcp, host: '0.0.0.0' },
    { ...mcp, token: 'fake-secret' }, { ...mcp, tokenEnv: 'PATH' }, { ...mcp, tokenEnv: 'secret value' },
    { ...mcp, tokenEnv: 'LINXIQ_' + 'A'.repeat(87) }, { ...mcp, port: 1023 }, { ...mcp, port: 65536 },
    { ...mcp, port: '8192' }, { ...mcp, port: 8192.5 },
    { id: 'target', type: 'workspace-agent', agentId: 'https://example.invalid', tokenEnv: 'LINXIQ_WORK_TOKEN' },
  ]) await ui.act('target', params, ++seq)
  for (const [action, params] of [
    ['refresh', { source: 'https://example.invalid' }], ['resources', { id: '../wrong' }], ['resources', { id: 'chat', configPath: 'fixture' }],
    ['installCatalog', { id: 'chat', sourceDir: 'C:\\fake' }], ['installCatalog', { id: 'chat/other' }],
    ['bind', { id: 'chat', resources: [binding], config: {} }], ['bind', { id: 'chat', resources: [binding, binding] }],
    ['bind', { id: 'chat', resources: [{ ...binding, receiveEvents: 'true' }] }],
    ['bind', { id: 'chat', resources: [{ ...binding, token: 'undisclosed' }] }],
    ['bind', { id: 'chat', resources: [{ ...binding, resourceId: 'bad id' }] }],
    ['bind', { id: 'chat', resources: Array.from({ length: 513 }, (_, index) => ({ ...binding, resourceId: `chat-${index}` })) }],
    ['untarget', { id: 'target', removePaths: true }], ['configuration', { token: 'undisclosed' }], [['enable'], { id: 'chat' }],
  ]) await ui.act(action, params, ++seq)
  await ui.handle({ action: 'enable', params: { id: 'chat' }, seq: 'invalid' })
  await ui.handle({ action: 'enable', params: { id: 'chat' }, seq: ++seq, context: 'other' })
  assert.deepEqual(ui.calls.map(item => item.action), queries)
  assert.ok(ui.results().length > 26)
  assert.ok(ui.results().every(result => result.ok === false))
})

test('controller targets can be added or deleted without reflecting their private configuration', async t => {
  const targets = new Map()
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, targets: [...targets.values()] }
    if (action === 'target') {
      if (targets.has(params.id)) throw new Error('private target configuration')
      targets.set(params.id, params)
    }
    if (action === 'untarget') targets.delete(params.id)
  })
  await ui.refresh()
  const definitions = [
    { id: 'codex-local', type: 'codex' }, { id: 'codex-thread', type: 'codex', threadId: 'private-existing-thread' },
    { id: 'mcp-local', type: 'mcp-events', port: 8920, tokenEnv: 'LINXIQ_MCP_TOKEN' },
    { id: 'work', type: 'workspace-agent', agentId: 'agtch_fixture', tokenEnv: 'LINXIQ_WORK_TOKEN' },
  ]
  for (const [seq, definition] of definitions.entries()) await ui.act('target', definition, seq)
  await ui.act('target', { id: 'codex-local', type: 'codex', threadId: 'other' }, 4)
  await ui.act('untarget', { id: 'codex-local' }, 5)
  assert.deepEqual(ui.results().map(({ ok }) => ok), [true, true, true, true, false, true])
  assert.deepEqual(ui.state().status.targets, definitions.slice(1).map(({ id, type }) => ({ id, type })))
  assert.doesNotMatch(JSON.stringify(ui.states), /private|agtch_|LINXIQ_.*TOKEN/)
})

test('only explicitly selected resources are refreshed and late resource requests cannot replace the newest selection', async t => {
  const first = Promise.withResolvers()
  let bound = []
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, plugins: [enabled('wechat'), enabled('notes')] }
    if (action === 'resources') return params.id === 'wechat' ? first.promise : { bindings: bound }
    if (action === 'bind') {
      if (params.resources.some(item => item.resourceId === 'refused')) throw new Error('private binding error')
      bound = params.resources
      return { ok: true }
    }
  })
  await ui.refresh()
  const stale = ui.act('resources', { id: 'wechat' }, 1)
  assert.match(ui.state().busy, /检测/)
  await ui.act('resources', { id: 'notes' }, 2)
  first.resolve({ accounts: [{ id: 'old', resources: [] }] })
  await stale
  assert.deepEqual(Object.keys(ui.state().resources), ['notes'])
  const resources = Array.from({ length: 512 }, (_, index) => ({ ...binding, resourceId: `chat-${index}` }))
  await ui.act('bind', { id: 'notes', resources }, 3)
  await ui.act('bind', { id: 'notes', resources: [{ ...binding, resourceId: 'refused' }] }, 4)
  await ui.act('bind', { id: 'notes', resources: [] }, 5)
  assert.deepEqual(actionCalls(ui), [
    { action: 'resources', params: { id: 'wechat' } }, { action: 'resources', params: { id: 'notes' } },
    { action: 'bind', params: { id: 'notes', resources } }, { action: 'resources', params: { id: 'notes' } },
    { action: 'bind', params: { id: 'notes', resources: [{ ...binding, resourceId: 'refused' }] } },
    { action: 'bind', params: { id: 'notes', resources: [] } }, { action: 'resources', params: { id: 'notes' } },
  ])
  assert.deepEqual(ui.results().map(({ seq, ok }) => [seq, ok]), [[2, true], [3, true], [4, false], [5, true]])
  assert.deepEqual(ui.state().resources.notes.bindings, [])
  assert.doesNotMatch(JSON.stringify(ui.states), /private binding error/)
})

test('the native settings offers wake only after WeChat reports a hidden window and never forwards it on refresh or bind', async t => {
  let hidden = true
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, plugins: [enabled('wechat'), enabled('notes')] }
    if (action === 'bind') return { ok:true }
    if (action !== 'resources') return undefined
    if (params.wake === true) {
      assert.equal(params.id, 'wechat')
      hidden = false
      return { accounts:[], diagnostics:['APP_WINDOW_RESTORED'] }
    }
    return { accounts:[], diagnostics:hidden || params.id === 'notes' ? ['APP_HIDDEN'] : [] }
  })
  await ui.refresh()
  await ui.act('resources', { id:'wechat', wake:true }, 1)
  assert.equal(ui.results().at(-1).ok, false)
  assert.deepEqual(actionCalls(ui), [])

  await ui.act('resources', { id:'notes' }, 2)
  assert.equal(ui.state().resources.notes.wakeAvailable, undefined)
  await ui.act('resources', { id:'notes', wake:true }, 3)
  await ui.act('resources', { id:'wechat', wake:false }, 4)
  await ui.act('resources', { id:'wechat', wake:'true' }, 5)
  await ui.act('resources', { id:'wechat' }, 6)
  assert.equal(ui.state().resources.wechat.wakeAvailable, true)
  await ui.refresh()
  await ui.act('bind', { id:'wechat', resources:[] }, 7)
  assert.equal(ui.state().resources.wechat.wakeAvailable, true)
  await ui.act('resources', { id:'wechat', wake:true }, 8)
  assert.equal(ui.state().resources.wechat.wakeAvailable, undefined)
  assert.deepEqual(ui.state().resources.wechat.diagnostics, ['已恢复最小化的主窗口，请核对当前会话。'])
  await ui.act('resources', { id:'wechat', wake:true }, 9)
  assert.equal(ui.results().at(-1).ok, false)
  assert.deepEqual(actionCalls(ui), [
    { action:'resources', params:{ id:'notes' } },
    { action:'resources', params:{ id:'wechat' } },
    { action:'bind', params:{ id:'wechat', resources:[] } },
    { action:'resources', params:{ id:'wechat' } },
    { action:'resources', params:{ id:'wechat', wake:true } },
  ])
})

test('a newer refresh takes precedence and peer failures preserve the other native data', async t => {
  let version = 'current'
  const slow = Promise.withResolvers()
  const ui = page(t, action => {
    if (action === 'status') return { ...empty, plugins: [enabled('wechat')] }
    if (action === 'catalog') return version === 'waiting' ? slow.promise : { items: [{ id: 'wechat', title: version }] }
    if (action === 'peers' && version === 'latest') throw new Error('private connection details')
  })
  await ui.refresh()
  version = 'waiting'
  const stale = ui.act('refresh', {}, 1)
  version = 'latest'
  await ui.act('refresh', {}, 2)
  assert.equal(ui.state().catalog.items[0].title, 'latest')
  assert.equal(ui.state().status.plugins[0].id, 'wechat')
  assert.ok(ui.state().peersError)
  assert.deepEqual(ui.state().peers.items, [])
  slow.resolve({ items: [{ id: 'wechat', title: 'outdated' }] })
  await stale
  assert.equal(ui.state().catalog.items[0].title, 'latest')
  assert.deepEqual(ui.results(), [{ action: 'refresh', id: '', seq: 2, ok: false }])
  assert.doesNotMatch(JSON.stringify(ui.states), /private connection details|outdated/)
})

test('an account change clears resources and rejects results from the previous account or a closed page', async t => {
  let owner = 'one'
  const approval = Promise.withResolvers(), resource = Promise.withResolvers()
  let holdResource = false
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, plugins: [enabled('wechat')], pending: [{ id: `pending-${owner}` }] }
    if (action === 'catalog') return { items: [{ id: 'wechat', title: owner }] }
    if (action === 'peers') return { items: [{ id: `${owner}-controller` }] }
    if (action === 'resources') return holdResource ? resource.promise : { accounts: [{ id: `${owner}-account`, resources: [] }] }
    if (action === 'approve') return approval.promise
  }, { scope: () => owner })
  await ui.refresh()
  await ui.act('resources', { id: 'wechat' }, 1)
  const oldAction = ui.act('approve', { id: 'pending-one' }, 2)
  const start = ui.states.length
  owner = 'two'
  await ui.refresh()
  assert.equal(ui.state().scopeEpoch, 1)
  assert.deepEqual(ui.state().resources, {})
  assert.equal(ui.state().peers.items[0].id, 'two-controller')
  assert.equal(ui.state().status.pending[0].id, 'pending-two')
  const updated = ui.states.length
  approval.resolve({ ok: true })
  await oldAction
  assert.equal(ui.states.length, updated)
  assert.doesNotMatch(JSON.stringify(ui.states.slice(start)), /one-account|one-controller|pending-one/)
  holdResource = true
  const read = ui.act('resources', { id: 'wechat' }, 3)
  ui.close()
  const closed = ui.states.length
  resource.resolve({ accounts: [{ id: 'late-resource' }] })
  await read
  await ui.refresh()
  await ui.act('refresh', {}, 4)
  assert.equal(ui.states.length, closed)
})

test('settings shows safe resource diagnostics, known binding failures and preserves saved bindings on a failed re-read', async t => {
  let stage = 'hidden'
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, plugins: [enabled('sample')] }
    if (action === 'resources') {
      if (stage === 'saved') throw pluginOwnerError('PLUGIN_TIMEOUT')
      return { accounts: [], bindings: [binding], diagnostics: ['APP_HIDDEN', 'private path or message body'] }
    }
    if (action === 'bind' && params.resources.length) throw pluginOwnerError('APP_WINDOW_READ_ONLY')
    if (action === 'bind') { stage = 'saved'; return { ok:true } }
  })
  await ui.refresh()
  await ui.act('resources', { id: 'sample' }, 1)
  assert.deepEqual(ui.state().resources.sample.diagnostics, [pluginOwnerHint('APP_HIDDEN')])
  await ui.act('bind', { id: 'sample', resources: [{ ...binding, receiveEvents: true }] }, 2)
  assert.equal(ui.state().error, pluginOwnerHint('APP_WINDOW_READ_ONLY'))
  assert.deepEqual(ui.state().resources.sample.bindings, [binding])
  await ui.act('bind', { id: 'sample', resources: [] }, 3)
  assert.deepEqual(ui.state().resources.sample.bindings, [])
  assert.doesNotMatch(JSON.stringify(ui.states), /private path or message body/)
})

test('approval shows verified, local echo, owner action, unexecuted and unknown outcomes and refreshes pending items', async t => {
  let pending
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, pending: pending ? [{ id:pending }] : [] }
    if (action === 'approve') { pending = undefined; return { approvalStatus:params.id } }
  })
  await ui.refresh()
  for (const [seq, status] of ['verified', 'local_echo', 'owner_action_required', 'not_executed', 'unknown'].entries()) {
    pending = status
    await ui.refresh()
    await ui.act('approve', { id:status }, seq + 1)
    assert.deepEqual(ui.state().status.pending, [])
    assert.equal(ui.results().at(-1).ok, ['verified', 'local_echo', 'owner_action_required'].includes(status))
    if (status === 'verified') assert.match(ui.state().notice, /已核验/)
    if (status === 'local_echo') assert.match(ui.state().notice, /已在本机看到相符文字.*对方是否收到尚未确认/)
    if (status === 'owner_action_required') assert.match(ui.state().notice, /核对会话和草稿.*本人完成发送/)
    if (status === 'not_executed') assert.match(ui.state().error, /操作未执行.*暂时停止输入/)
    if (status === 'unknown') assert.match(ui.state().error, /原操作编号.*勿重试/)
  }
})

test('only a known unexecuted reason can refine the generic approval hint', async t => {
  const ui = page(t, (action, params) => {
    if (action === 'status') return empty
    if (action === 'approve') return { approvalStatus:'not_executed', approvalReason:params.id }
  })
  await ui.refresh()
  await ui.act('approve', { id:'draft_already_present' }, 1)
  assert.match(ui.state().error, /已有草稿/)
  await ui.act('approve', { id:'private-provider-message' }, 2)
  assert.match(ui.state().error, /操作未执行/)
  assert.doesNotMatch(ui.state().error, /private-provider/)
})

test('settings visibly requests sign-in and resets its epoch when the owner changes', async t => {
  let owner
  const ui = page(t, undefined, { scope: () => { if (!owner) throw Error('private session unavailable'); return owner } })
  assert.equal(ui.state().status.availabilityMessage, pluginOwnerHint('PLUGIN_SIGN_IN'))
  assert.equal(ui.state().scopeEpoch, 0)
  assert.deepEqual(ui.calls, [])
  owner = 'signed-in'
  await ui.refresh()
  assert.equal(ui.state().scopeEpoch, 1)
  assert.equal(ui.state().status.availabilityMessage, undefined)
  assert.doesNotMatch(JSON.stringify(ui.states), /private session unavailable/)
})

test('plugin settings actions inject peers and targets context, sanitize pages, and clear cache on disable', async t => {
  const settingsCalls = []
  let enabled = true
  const ui = page(t, (action, params) => {
    if (action === 'status') {
      return {
        ...empty,
        plugins: [{ id: 'sample', title: '示例插件', version: '1.0.0', enabled, state: enabled ? 'ready' : 'disabled', settings: true, tools: [], events: ['entry.created'] }],
        targets: [{ id: 'local-1', type: 'codex' }],
      }
    }
    if (action === 'peers') return { items: [{ id: 'peer-1', name: 'Antigravity' }] }
    if (action === 'settingsGet' || action === 'settingsSet') {
      settingsCalls.push({ action, params })
      return {
        title: '示例设置',
        subtitle: '插件自定义配置页',
        notice: action === 'settingsSet' ? '已保存' : undefined,
        actions: [{ id: 'refresh', label: '刷新', tone: 'secondary' }, { id: 'bad id with space', label: '跳过' }],
        sections: [{
          id: 'main',
          title: '选项',
          items: [
            { kind: 'toggle', key: 'cap:write', label: '允许写入', value: action === 'settingsSet' ? params.change.value === true : false },
            { kind: 'select', key: 'route:agent', label: '路由', value: 'peer:peer-1', options: [{ value: '', label: '关闭' }, { value: 'peer:peer-1', label: 'Antigravity' }] },
            { kind: 'unknown_kind', key: 'drop', label: '忽略' },
          ],
        }],
        sync: { bindings: [{ accountId: 'secret', resourceId: 'should-not-leak' }] },
      }
    }
    if (action === 'disable') { enabled = false; return { ok: true } }
  })
  await ui.refresh()
  await ui.act('settingsGet', { id: 'sample' }, 1)
  assert.equal(settingsCalls[0].params.context.peers[0].id, 'peer-1')
  assert.equal(settingsCalls[0].params.context.targets[0].id, 'local-1')
  const pageState = ui.state().settings.sample
  assert.equal(pageState.title, '示例设置')
  assert.equal(pageState.actions.length, 1)
  assert.equal(pageState.sections[0].items.length, 2)
  assert.equal(pageState.sync, undefined)

  await ui.act('settingsSet', { id: 'sample', change: { key: 'cap:write', value: true } }, 2)
  assert.equal(ui.state().settings.sample.sections[0].items[0].value, true)
  assert.equal(ui.state().settings.sample.notice, '已保存')

  await ui.act('disable', { id: 'sample' }, 3)
  assert.equal(ui.state().settings.sample, undefined)
})
