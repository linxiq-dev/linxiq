import assert from 'node:assert/strict'
import test from 'node:test'
import { createPluginsPage } from '../products/linxiq-computer/plugins/console.js'
import { pluginOwnerError, pluginOwnerHint } from '../products/linxiq-computer/plugins/hints.js'

const empty = { running: true, plugins: [], writers: [], rules: [], targets: [], diagnostics: {} }
const enabled = id => ({ id, title: 'Native Chat', version: '1.0.0', enabled: true, state: 'ready', settings: true, manifestVersion: 2 })
const queries = ['status', 'catalog', 'peers']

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

test('the settings panel can read a pending page again without repeating a change', async t => {
  let pending = true
  const ui = page(t, action => {
    if (action === 'status') return { ...empty, plugins: [enabled('wechat')] }
    if (action === 'settingsGet' || action === 'settingsSet') {
      return { title: pending ? 'Detecting' : 'Detected', refreshPending: pending }
    }
  })
  await ui.refresh()
  await ui.act('settingsGet', { id: 'wechat' }, 1)
  assert.equal(ui.state().settings.wechat.refreshPending, true)
  await ui.act('settingsPoll', { id: 'other' }, 2)
  await ui.act('settingsSet', { id: 'wechat', change: { action: 'refresh' } }, 3)
  pending = false
  await ui.act('settingsPoll', { id: 'wechat' }, 4)
  assert.equal(ui.state().settings.wechat.refreshPending, undefined)
  assert.equal(ui.state().settings.wechat.title, 'Detected')
  await ui.act('settingsPoll', { id: 'wechat' }, 5)
  assert.deepEqual(actionCalls(ui).map(({ action }) => action), ['settingsGet', 'settingsSet', 'settingsGet'])
  assert.deepEqual(ui.results().map(({ ok }) => ok), [true, false, true, true, false])
})

test('a settings timeout describes the settings request', async t => {
  const ui = page(t, action => {
    if (action === 'settingsGet') throw pluginOwnerError('PLUGIN_TIMEOUT')
  })
  await ui.refresh()
  await ui.act('settingsGet', { id: 'wechat' })
  assert.equal(ui.state().error, '读取插件设置超时，请稍后重试。')
})

test('opening the native page and refreshing the overview do not discover local chat resources', async t => {
  const ui = page(t, action => action === 'status' ? { ...empty, plugins: [enabled('wechat')] } : undefined)
  await ui.refresh()
  assert.deepEqual(ui.calls.map(item => item.action), queries)
  assert.deepEqual(ui.state().settings, {})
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
    if (action === 'install') return { ok: true, id: 'fake', key: 'private-install-key' }
    if (action === 'installCatalog') return { ok: true, id: 'fake', kept: true }
    return undefined
  })
  await ui.refresh()
  const cases = [
    ['install', { sourceDir: 'C:\\local\\sample.lxp' }, 'fake'], ['enable', { id: 'fake' }, 'fake'], ['disable', { id: 'fake' }, 'fake'],
    ['remove', { id: 'fake' }, 'fake'], ['rollback', { id: 'fake' }, 'fake', false], ['installCatalog', { id: 'fake' }, 'fake'],
  ]
  for (const [seq, [action, params]] of cases.entries()) await ui.act(action, params, seq)
  assert.deepEqual(actionCalls(ui), cases.map(([action, params]) => ({ action, params })))
  assert.deepEqual(ui.results(), cases.map(([action, , id, ok = true], seq) => ({ action, id, seq, ok })))
  assert.doesNotMatch(JSON.stringify(ui.states), /private-|sample\.lxp/)
  assert.ok(ui.states.some(state => state.error))
  assert.match(ui.state().notice, /设置和授权都保留/)
  assert.equal(ui.state().busy, null)
})

test('the native state projects plugin, catalog and peer fields without credentials or raw diagnostics', async t => {
  const ui = page(t, action => {
    if (action === 'status') return { ...empty,
      plugins: [{ ...enabled('native-chat'), token: 'private-install-fixture', problem:'private-runner-detail', canRollback:true,
        tools:[{ name:'native_plan', scope:'plan', effect:'read' }] }],
      writers: [{ pluginId: 'native-chat', peerId: 'private-peer-id', scopes: ['send'] }],
      targets: [{ id: 'target', type: 'webhook', tokenEnv: 'LINXIQ_HIDDEN_ENV', endpoint: 'https://private-endpoint.test' }],
      rules: [{ id: 'rule', name: 'message.received', pluginId: 'native-chat', accountId: 'a', chatId: 'b', targetId: 'target',
        includeText: false, contains: 'private-filter-fixture' }],
      diagnostics: { error: 'private-path-fixture', events: { pending: 2, unknown: 1, secret: 'private-diagnostic-fixture' } },
    }
    if (action === 'catalog') return { notice: pluginOwnerHint('PLUGIN_CATALOG_UNAVAILABLE'), items: [{ id: 'native-chat', title: 'Chat', version: '1.2.3', description: 'Demo chat',
      available: true, installed: false, update: true, packagePath: 'private-package-fixture' }, { id: '../unsafe' }] }
    if (action === 'peers') return { items: [{ id: 'controller123', name: 'Known Agent', token: 'private-peer-fixture' }, { id: 'not valid' }] }
  })
  await ui.refresh()
  const data = ui.state()
  assert.doesNotMatch(JSON.stringify(ui.states), /private-|LINXIQ_HIDDEN_ENV/)
  assert.deepEqual(data.status.plugins, [{ id: 'native-chat', version: '1.0.0', enabled: true, title: 'Native Chat', settings: true,
    state: 'ready', events: [], canRollback: true }])
  assert.deepEqual(data.status.targets, [{ id: 'target', type: 'webhook' }])
  assert.deepEqual(data.status.diagnostics, { configurationError: true, events: { storageError: false, pending: 2, unknown: 1 } })
  assert.deepEqual(data.catalog, { notice: pluginOwnerHint('PLUGIN_CATALOG_UNAVAILABLE'), items: [{ id: 'native-chat', title: 'Chat', version: '1.2.3',
    description: 'Demo chat', installed: false, available: true, update: true }] })
  assert.deepEqual(data.peers.items, [{ id: 'controller123', name: 'Known Agent' }])
})

test('native requests reject malformed envelopes and parameters before invocation', async t => {
  const ui = page(t)
  await ui.refresh()
  let seq = 0
  for (const [action, params] of [
    ['refresh', { source: 'https://example.invalid' }], ['installCatalog', { id: 'chat', sourceDir: 'C:\\fake' }], ['installCatalog', { id: 'chat/other' }],
    ['install', { sourceDir: 'relative/path.lxp' }], ['install', { sourceDir: '/tmp/a\nb' }], ['logs', { id: '../wrong' }], ['logs', { id: 'chat', file: '/etc/hosts' }],
    ['settingsGet', { id: 'chat', context: {} }], ['settingsSet', { id: 'chat', change: {} }], ['settingsSet', { id: 'chat', change: { key: 'bad key' } }],
    ['settingsSet', { id: 'chat', change: { key: 'a', value: { nested: true } } }], ['settingsSet', { id: 'chat', change: { key: 'a', value: 'x'.repeat(513) } }],
    // The owner's command line has these; the window does not.
    ['target', { id: 'target', type: 'codex' }], ['configure', { file: '/tmp/policy.json' }], ['trust', { keyId: 'a', publicKey: 'b' }],
    ['configuration', { token: 'undisclosed' }], [['enable'], { id: 'chat' }],
  ]) await ui.act(action, params, ++seq)
  await ui.handle({ action: 'enable', params: { id: 'chat' }, seq: 'invalid' })
  await ui.handle({ action: 'enable', params: { id: 'chat' }, seq: ++seq, context: 'other' })
  assert.deepEqual(ui.calls.map(item => item.action), queries)
  assert.ok(ui.results().length > 10)
  assert.ok(ui.results().every(result => result.ok === false))
})

test('a log is read when asked, for one plugin at a time', async t => {
  const ui = page(t, (action, params) => action === 'logs' ? { text: `log of ${params.id}`, file: '/private/path.log' } : undefined)
  await ui.refresh()
  await ui.act('logs', { id: 'one' }, 1)
  assert.deepEqual(ui.state().logs, { one: 'log of one' })
  await ui.act('logs', { id: 'two' }, 2)
  assert.deepEqual(ui.state().logs, { two: 'log of two' })
  assert.doesNotMatch(JSON.stringify(ui.states), /private/)
})

test('the newest settings page asked for is the one shown, and nothing else starts meanwhile', async t => {
  const first = Promise.withResolvers()
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, plugins: [enabled('chat'), enabled('notes')] }
    if (action === 'settingsGet') return params.id === 'chat' ? first.promise : { title: 'notes' }
  })
  await ui.refresh()
  const stale = ui.act('settingsGet', { id: 'chat' }, 1)
  assert.match(ui.state().busy, /读取插件设置/)
  await ui.act('disable', { id: 'chat' }, 2)
  await ui.act('settingsGet', { id: 'notes' }, 3)
  first.resolve({ title: 'chat' })
  await stale
  assert.deepEqual(Object.keys(ui.state().settings), ['notes'])
  assert.deepEqual(ui.results().map(({ seq, ok }) => [seq, ok]), [[2, false], [3, true]])
})

test('a known problem is told as it is, anything else without its details', async t => {
  const ui = page(t, (action, params) => {
    if (action === 'status') return { ...empty, plugins: [enabled('sample')] }
    if (action === 'settingsSet') throw params.change.key === 'known' ? pluginOwnerError('PLUGIN_RESOURCE_STALE') : new Error('private path or message body')
  })
  await ui.refresh()
  await ui.act('settingsSet', { id: 'sample', change: { key: 'known', value: true } }, 1)
  assert.equal(ui.state().error, pluginOwnerHint('PLUGIN_RESOURCE_STALE'))
  await ui.act('settingsSet', { id: 'sample', change: { key: 'other', value: true } }, 2)
  assert.match(ui.state().error, /保存插件设置失败/)
  assert.doesNotMatch(JSON.stringify(ui.states), /private path or message body/)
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

test('an account change clears the open settings and rejects results of the previous account or a closed page', async t => {
  let owner = 'one', hold = false
  const enabling = Promise.withResolvers(), settings = Promise.withResolvers()
  const ui = page(t, action => {
    if (action === 'status') return { ...empty, plugins: [enabled('wechat')] }
    if (action === 'catalog') return { items: [{ id: 'wechat', title: owner }] }
    if (action === 'peers') return { items: [{ id: `${owner}-controller` }] }
    if (action === 'settingsGet') return hold ? settings.promise : { title: `${owner}-settings` }
    if (action === 'enable') return enabling.promise
  }, { scope: () => owner })
  await ui.refresh()
  await ui.act('settingsGet', { id: 'wechat' }, 1)
  const oldAction = ui.act('enable', { id: 'wechat' }, 2)
  const start = ui.states.length
  owner = 'two'
  await ui.refresh()
  assert.equal(ui.state().scopeEpoch, 1)
  assert.deepEqual(ui.state().settings, {})
  assert.equal(ui.state().peers.items[0].id, 'two-controller')
  const updated = ui.states.length
  enabling.resolve({ ok: true })
  await oldAction
  assert.equal(ui.states.length, updated)
  assert.doesNotMatch(JSON.stringify(ui.states.slice(start)), /one-settings|one-controller/)
  hold = true
  const read = ui.act('settingsGet', { id: 'wechat' }, 3)
  ui.close()
  const closed = ui.states.length
  settings.resolve({ title: 'late' })
  await read
  await ui.refresh()
  await ui.act('refresh', {}, 4)
  assert.equal(ui.states.length, closed)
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
        }, { id: 'long', title: '很多', items: Array.from({ length: 130 }, (_, i) => ({ kind: 'status', key: `s${i}`, label: `第 ${i} 项` })) }],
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
  assert.deepEqual([pageState.sections[1].items.length, pageState.sections[1].items.at(-1).label], [129, '还有 2 项没有显示'])
  assert.equal(pageState.sync, undefined)

  await ui.act('settingsSet', { id: 'sample', change: { key: 'cap:write', value: true } }, 2)
  assert.equal(ui.state().settings.sample.sections[0].items[0].value, true)
  assert.equal(ui.state().settings.sample.notice, '已保存')

  await ui.act('disable', { id: 'sample' }, 3)
  assert.equal(ui.state().settings.sample, undefined)
})
