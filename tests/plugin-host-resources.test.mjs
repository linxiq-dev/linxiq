import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { pluginOwnerHint } from '../products/linxiq-computer/plugins/hints.js'
import { createDestinations } from '../products/linxiq-computer/plugins/destinations.js'
import { signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const COMPANY = '0a1b2c3d-0000-4000-8000-000000000001'
const pluginId = 'sample'
const manifest = { manifestVersion: 2, id: pluginId, title: '示例插件', version: '1.0.0', resources: true,
  tools: [
    { name: 'sample_lookup', effect: 'read', scope: 'read' },
    { name: 'sample_plan', effect: 'read', scope: 'prepare', prepares: 'sample_publish' },
    { name: 'sample_publish', effect: 'write', scope: 'publish', approval: 'draft' },
    { name: 'sample_pay', effect: 'write', scope: 'pay', approval: 'each' },
    { name: 'sample_add', effect: 'write', scope: 'write' },
  ], events: ['entry.created'] }
const common = { pluginId, accountId: 'account-a', chatId: 'shared-id' }
const a = { accountId: common.accountId, resourceId: common.chatId, receiveEvents: true }
const addr = { account_id: a.accountId, resource_id: a.resourceId }
const rule = { ...common, id: 'owned-route', targetId: 'peer:agent', name: 'entry.created', includeText: true }
const msg = (method, params) => ({ jsonrpc: '2.0', id: 'request', method, params })
const decode = response => JSON.parse(response.result.content[0].text)
const refusal = response => { assert.equal(response.result.isError, true); return response.result.content[0].text }

async function fake(t, definition = manifest, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-plugin-resources-'))
  const configFile = join(directory, 'initial.json')
  await writeFile(configFile, JSON.stringify({ trustedKeys: { local: 'owner', overlap: 'incorrect' }, enabled: [definition.id] }))
  const tools = definition.tools.map((tool, index) => ({ ...tool, inputSchema: {
    type: 'object', properties: { [index === 0 ? 'chat_id' : 'resource_id']: { type: 'string' } },
  } }))
  const state = { now: Date.now(), discoverFails: false, startBindings: [], appliedBindings: [], calls: [], closed: 0, receivedKeys: undefined }
  let eventHandler
  const create = () => createPluginHost({ directory, now: () => state.now, builtinKeys: { overlap: 'official' }, ...options,
    makeStore({ trustedKeys }) {
      state.receivedKeys = trustedKeys
      return { list: ({ onUnavailable }) => {
        for (const id of state.unavailable ?? []) onUnavailable(id, { code:'PLUGIN_UNTRUSTED_SIGNER', title:'never use unverified metadata' })
        return [definition]
      }, resolve: () => ({ entry: 'mock-native-entry', publisher: '0'.repeat(64), usesLegacyPaths: false }) }
    },
    async makeDestinations(options) {
      await state.checkDestinations?.(options)
      return createDestinations(options)
    },
    makeRunner({ onEvent, onStatus, bindings }) {
      eventHandler = onEvent
      state.startBindings.push(bindings)
      return {
        start: async () => {
          if (state.backoff) {
            onStatus({ state:'backoff', code:'PLUGIN_TIMEOUT', reason:'private traceback' })
            throw Object.assign(Error('private traceback'), { code:'PLUGIN_TIMEOUT' })
          }
          return tools
        },
        close: async () => { state.closed++ },
        bind: async resources => {
          state.appliedBindings.push(resources)
          await state.checkBindings?.(resources)
          return { ok: true }
        },
        resources: async options => {
          const response = state.onResources?.(options)
          if (response) return response
          if (state.discoverFails) throw new Error('private backend error')
          if (state.resources) return state.resources
          const resource = { id: 'shared-id', label: '示例\u202e会话', kind: 'room', secret: 'hidden' }
          return { accounts: ['account-a', 'account-b'].map(id => ({ id, label: id, status: 'online', secret: 'hidden', resources: [resource] })),
            diagnostics: ['发现可用资源'], opaque: 'hidden' }
        },
        call: async (name, args, options) => {
          options.onSend?.()
          state.calls.push({ name, args, approved: options.approved })
          await state.checkTool?.(name, options)
          const reply = await state.reply?.(name, args, options)
          if (reply) return reply
          if (name === 'sample_plan') {
            return { structuredContent: { ...args, operation_id: state.draftId ?? ('draft-' + state.calls.length) } }
          }
          return { structuredContent: { ok: true } }
        },
        settingsGet: async context => {
          state.settingsCalls ??= []
          state.settingsCalls.push({ kind: 'get', context })
          return state.onSettingsGet ? state.onSettingsGet(context) : { title: '设置', sections: [] }
        },
        settingsSet: async (change, context) => {
          state.settingsCalls ??= []
          state.settingsCalls.push({ kind: 'set', change, context })
          return state.onSettingsSet ? state.onSettingsSet(change, context) : { title: '设置', sections: [] }
        },
      }
    },
  })
  let host = create()
  t.after(async () => { await host.close(); await rm(directory, { recursive: true, force: true }) })
  await host.start()
  await host.admin('configure', { file: configFile })
  const admin = (name, args) => host.admin(name, args)
  const read = (args = {}, peer = 'agent') => call('lookup', args, peer)
  const call = (tool, args = {}, peer = 'agent', approval) => host.rpc(peer, `plugin:${definition.id}`, msg('tools/call', { name: `${definition.id}_${tool}`, arguments: args }), { approval })
  const poll = () => host.rpc('agent', 'plugin:events', msg('events/next', {}))
  const page = change => host.admin(change ? 'settingsSet' : 'settingsGet', { id: definition.id, ...(change && { change }),
    context: { peers: [{ id: 'agent', name: 'DESK-PC · Codex' }, { id: 'other', name: 'MacBook · Claude Code' }], companies: [{ id: COMPANY, name: '示例公司' }, { id: 'nonsense', name: 'x' }] } })
  return { state, directory, admin, read, call, poll, page, admitWriter: value => host.admitWriter(value),
    remote: (...args) => host.rpc('agent', `plugin:${definition.id}`, msg(...args)),
    events: (...args) => host.rpc('agent', 'plugin:events', msg(...args)),
    event: params => eventHandler(params),
    policyStamp: () => host.policyStamp(), company: (...args) => host.companyEvents(...args),
    describes: peer => host.description(peer),
    emit(name, fields = {}) {
      return eventHandler({ name: 'entry.created', eventId: name, accountId: a.accountId, resourceId: a.resourceId,
        timestamp: new Date(state.now).toISOString(), text: name, ...fields })
    },
    async restart() { await host.close(); host = create(); await host.start() },
  }
}

test('discovery shows the person a fixed vocabulary, and only what they chose can be used', async t => {
  const { state, admin, read, describes } = await fake(t)
  assert.deepEqual(state.receivedKeys, { local: 'owner', overlap: 'official' })
  const found = await admin('resources', { id: pluginId })
  assert.doesNotMatch(JSON.stringify(found), /hidden|发现可用资源/)
  assert.equal(found.accounts[0].resources[0].label, '示例 会话')
  assert.deepEqual(describes('agent'), [])
  await assert.rejects(read(addr))
  await assert.rejects(admin('bind', { id: pluginId, resources: [{ ...a, resourceId: 'invented' }] }), { code: 'PLUGIN_RESOURCE_STALE' })
  await admin('bind', { id: pluginId, resources: [a] })
  assert.equal(describes('agent')[0].tools.length, manifest.tools.length)
  assert.equal(decode(await read(addr)).ok, true)
  assert.deepEqual(state.calls.at(-1), { name: 'sample_lookup', args: { account_id: 'account-a', chat_id: 'shared-id' }, approved: false })
  for (const args of [{ ...addr, account_id: 'account-b' }, { ...addr, chat_id: 'different' }, { account_id: 'account-a' }, {}]) assert.match(refusal(await read(args)), /本人没有允许使用这项内容/)
  assert.equal(state.calls.length, 1)
})

test('what a plugin offers only to be read takes no write and no events', async t => {
  const { state, admin, call, read, describes } = await fake(t)
  state.resources = { accounts: [{ id: 'account-a', label: 'A', status: 'window_read_only', resources: [{ id: 'shared-id', label: '窗口' }] }] }
  assert.deepEqual((await admin('resources', { id: pluginId })).diagnostics, [pluginOwnerHint('APP_WINDOW_READ_ONLY')])
  await assert.rejects(admin('bind', { id: pluginId, resources: [a] }), { code: 'APP_WINDOW_READ_ONLY' })
  await admin('bind', { id: pluginId, resources: [{ ...a, receiveEvents: false }] })
  assert.deepEqual(describes('agent')[0].tools, ['sample_lookup', 'sample_plan'])
  assert.equal(decode(await read(addr)).ok, true)
  refusal(await call('add', addr))
  await assert.rejects(admin('route', rule), { code: 'PLUGIN_RECEIVE_FIRST' })
})

test('a plugin without a settings page gets one from linxiq: choose content, send its events to an agent, stop again', async t => {
  const { state, admin, page, read, emit, poll, restart, company } = await fake(t)
  const first = await page()
  assert.equal(first.title, '示例插件设置')
  const item = (shown, match) => shown.sections.flatMap(section => section.items).find(entry => match.test(entry.key ?? ''))
  const use = item(first, /^linxiq:use:/)
  assert.equal(use.value, false)
  assert.equal(first.sections.find(section => section.id === 'writers').items.length, 0)

  const chosen = await page({ key: use.key, value: true })
  assert.equal(item(chosen, /^linxiq:use:/).value, true)
  assert.equal(chosen.notice, '已保存。')
  assert.equal(decode(await read(addr)).ok, true)
  const events = item(chosen, /^linxiq:events:/)
  assert.deepEqual(events.options.map(option => option.value), ['', 'peer:agent', 'peer:other', `company:${COMPANY}`]); assert.equal(events.options.at(-1).label, 'AI 公司「示例公司」')
  assert.equal(item(chosen, /^linxiq:text:/), undefined)

  await assert.rejects(page({ key: events.key, value: 'peer:stranger' }), { code: 'PLUGIN_SETTINGS_INVALID' })
  const routed = await page({ key: events.key, value: 'peer:agent' })
  assert.equal(item(routed, /^linxiq:events:/).value, 'peer:agent')
  await emit('first')
  assert.equal((await poll()).result.event.text, undefined)
  await page({ key: item(routed, /^linxiq:text:/).key, value: true })
  await emit('second')
  assert.equal((await poll()).result.event.text, 'second')

  // To a company instead: offered to it under the name the content has here, and no Agent's any more.
  await page({ key: events.key, value: `company:${COMPANY}` }); await emit('third')
  assert.equal((await poll()).result.idle, true)
  const { event, label, title, of } = await company('next'); assert.deepEqual([event.text, label, title], ['third', '示例 会话', '示例插件'])
  const { events: [offer] } = await company('offers', { company: COMPANY }); assert.deepEqual([offer.of, offer.label, offer.text], [of, '示例 会话', true])

  // Still listed, by the name it had, while its application is closed; and off again from there.
  await restart()
  state.resources = { accounts: [] }
  const offline = await page()
  const kept = item(offline, /^linxiq:use:/)
  assert.deepEqual([kept.label, kept.value, kept.badge], ['示例 会话', true, '当前未检测到'])
  await page({ key: kept.key, value: false })
  assert.deepEqual((await admin('status')).rules, [])
  await assert.rejects(read(addr))
  for (const change of [{ key: 'linxiq:use:unknown', value: true }, { key: kept.key, value: true }, { action: 'refresh' }]) {
    await assert.rejects(page(change), error => ['PLUGIN_SETTINGS_INVALID', 'PLUGIN_RESOURCE_STALE'].includes(error.code))
  }
})

test('a window is woken only after the plugin said it is hidden, for any plugin', async t => {
  const { state, admin, page } = await fake(t)
  const woke = []
  state.onResources = options => { woke.push(options); return undefined }
  await assert.rejects(admin('resources', { id: pluginId, wake: true }), /先检测/)
  state.resources = { accounts: [], diagnostics: ['APP_HIDDEN'] }
  const hidden = await page()
  assert.deepEqual(hidden.actions.map(action => action.id), ['linxiq:refresh', 'linxiq:wake'])
  assert.match(hidden.warning, /窗口不可见/)
  state.resources = undefined
  assert.deepEqual((await page({ action: 'linxiq:wake' })).actions.map(action => action.id), ['linxiq:refresh'])
  assert.deepEqual(woke, [{}, { wake: true }])
})

test('a write asked every time shows all of it, and the answer runs exactly that call once', async t => {
  const { state, admin, call } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  const args = { ...addr, amount: 3, note: 'to\u202e Alex' }
  const { ask } = await call('pay', args)
  assert.equal(ask.once, false)
  assert.match(ask.content, /"amount": 3/)
  assert.match(ask.content, /\\u\{202e\} Alex/)
  assert.equal(state.calls.length, 0)
  assert.match(refusal(await call('pay', { ...args, amount: 4 }, 'agent', ask.token)), /失效/)
  assert.match(refusal(await call('pay', args, 'agent', ask.token)), /失效/)
  const again = await call('pay', args)
  assert.match(refusal(await call('pay', args, 'other', again.ask.token)), /失效/)
  const third = await call('pay', args)
  assert.equal(decode(await call('pay', args, 'agent', third.ask.token)).ok, true)
  assert.deepEqual(state.calls.map(({ name, approved }) => ({ name, approved })), [{ name: 'sample_pay', approved: true }])
  assert.ok((await call('pay', args)).ask)
  assert.deepEqual((await admin('status')).writers, [])
  assert.match(refusal(await call('pay', { ...addr, note: 'x'.repeat(20_000) })), /太长/)
})

test('a write that needs a preview shows the preview its own agent made', async t => {
  const { state, admin, call } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  assert.match(refusal(await call('publish', { ...addr, operation_id: 'made-up' })), /预览/)
  const { operation_id } = decode(await call('plan', { ...addr, text: '明天十点开会' }))
  assert.match(refusal(await call('publish', { ...addr, operation_id }, 'other')), /预览/)
  const { ask } = await call('publish', { ...addr, operation_id })
  assert.equal(ask.content, '明天十点开会')
  assert.equal(decode(await call('publish', { ...addr, operation_id }, 'agent', ask.token)).ok, true)
  // Published once: the preview is spent.
  assert.match(refusal(await call('publish', { ...addr, operation_id })), /预览/)
  // A number another preview already has does not replace what the person would be shown.
  state.draftId = 'same'
  await call('plan', { ...addr, text: 'first' })
  await call('plan', { ...addr, text: 'second' })
  assert.equal((await call('publish', { ...addr, operation_id: 'same' })).ask.content, 'first')
})

test('only the agent and the write scopes the person was asked about are let through', async t => {
  const { state, admin, call, admitWriter, page } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  const { ask } = await call('add', addr)
  assert.deepEqual([ask.once, ask.scopes, ask.title], [true, ['write'], '示例插件'])
  await assert.rejects(admitWriter({ pluginId, peerId: 'agent', scopes: ['pay', 'invented'] }))
  await admitWriter({ pluginId, peerId: 'agent', scopes: ['write', 'pay'], by: 'web' })
  assert.equal(decode(await call('add', addr)).ok, true)
  assert.ok((await call('pay', addr)).ask)
  assert.ok((await call('add', addr, 'other')).ask)
  const writers = (await page()).sections.find(section => section.id === 'writers').items
  assert.deepEqual(writers.map(({ label, badge, action, key }) => ({ label, badge, action, key })),
    [{ label: 'DESK-PC · Codex', badge: '收回', action: 'linxiq:revoke', key: 'agent' }])
  assert.match((await page({ action: 'linxiq:revoke', key: 'agent' })).notice, /收回/)
  assert.ok((await call('add', addr)).ask)
  assert.equal(state.calls.length, 1)
})

test('a write whose end is not known tells the agent to check, never to repeat it', async t => {
  const { state, admin, call, admitWriter, read } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admitWriter({ pluginId, peerId: 'agent', scopes: ['write'] })
  state.checkTool = async () => { throw Object.assign(new Error('private traceback'), { code: 'PLUGIN_TIMEOUT' }) }
  assert.match(refusal(await call('add', addr)), /不要直接重做/)
  assert.doesNotMatch(refusal(await read(addr)), /traceback/)
})

test('a plugin with its own settings page decides its content there, and linxiq still asks before a write', async t => {
  const { state, directory, admin, call, poll, describes, emit, page } = await fake(t, { ...manifest, settings: true })
  assert.deepEqual(describes('agent')[0].tools, manifest.tools.map(tool => tool.name))
  state.reply = (name, args, options) => ({ structuredContent: { name, args, approved: options.approved } })
  const read = decode(await call('lookup', { account_id: 'acc-1', resource_id: 'chat-1' }))
  assert.deepEqual([read.approved, read.args.chat_id], [false, 'chat-1'])
  assert.equal((await call('add', { account_id: 'acc-1', resource_id: 'chat-1' })).ask.once, true)

  state.onSettingsGet = context => ({ title: '插件设置', actions: [{ id: 'linxiq:wake', label: '冒充' }, { id: 'scan', label: '检测' }],
    sections: [{ id: 's', title: '常规', items: [{ kind: 'status', label: context.peers[0]?.name ?? '' },
      { kind: 'button', key: 'agent', action: 'linxiq:revoke', label: '冒充' }, { kind: 'toggle', key: 'linxiq:use:1', label: '冒充', value: true }] }] })
  const shown = await page()
  assert.deepEqual(shown.actions.map(action => action.id), ['scan'])
  assert.deepEqual(shown.sections.map(section => section.id), ['s', 'writers'])
  assert.deepEqual(shown.sections[0].items.map(item => item.label), ['DESK-PC · Codex'])

  state.onSettingsSet = () => ({ title: '插件设置', notice: '已开启推送', sections: [], sync: {
    bindings: [{ accountId: 'acc-1', resourceId: 'chat-1', receiveEvents: true }],
    routes: [{ id: 'acc-wildcard', name: 'entry.created', accountId: 'acc-1', chatId: '*', targetId: 'peer:agent', includeText: true }] } })
  const updated = await page({ key: 'capability:events', value: true })
  assert.equal(updated.notice, '已开启推送')
  assert.equal(updated.sync, undefined)
  const persisted = JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8'))
  assert.equal(persisted.bindings.sample[0].accountId, 'acc-1')
  assert.equal(persisted.rules[0].chatId, '*')
  assert.equal(await emit('evt-wild-1', { accountId: 'acc-1', resourceId: 'chat-999', text: 'hello wildcard' }), true)
  const delivered = (await poll()).result
  assert.deepEqual([delivered.event.chatId, delivered.event.text], ['chat-999', 'hello wildcard'])
  // The running plugin hears of it at once, and only when something changed.
  assert.deepEqual(state.appliedBindings, [[{ accountId: 'acc-1', resourceId: 'chat-1', receiveEvents: true }]])
  await page({ key: 'capability:events', value: true })
  assert.equal(state.appliedBindings.length, 1)

  // A list linxiq cannot keep, or a plugin that does not answer: the page opens and says so, and the rest is saved.
  const many = Array.from({ length: 513 }, (_, i) => ({ accountId: `acc-${i}`, resourceId: 'chat-1', receiveEvents: true }))
  const synced = (bindings, targetId) => () => ({ title: '插件设置', warning: '插件自己的提醒', sections: [], sync: { bindings,
    routes: [{ id: 'acc-wildcard', name: 'entry.created', accountId: 'acc-1', chatId: '*', targetId, includeText: true }] } })
  const saved = async () => JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8'))
  state.onSettingsGet = synced(many, 'peer:other')
  assert.match((await page()).warning, /没有保存这份名单.*插件自己的提醒/)
  assert.deepEqual([(await saved()).bindings.sample.length, (await saved()).rules[0].targetId], [1, 'peer:other'])
  state.onSettingsGet = synced(many.slice(0, 512), 'peer:agent')
  state.checkBindings = async () => { throw new Error('private detail') }
  const unheard = (await page()).warning
  assert.match(unheard, /没有应答/)
  assert.doesNotMatch(unheard, /private/)
  assert.deepEqual([(await saved()).bindings.sample.length, (await saved()).rules[0].targetId], [512, 'peer:agent'])
  state.checkBindings = undefined

  // Events that go nowhere because a route names none of the plugin's: said in its log.
  state.onSettingsGet = () => ({ title: '插件设置', sections: [], sync: { routes: [{ id: 'r', name: '新邮件通知', accountId: '*', chatId: '*', targetId: 'peer:agent' }] } })
  await page()
  assert.deepEqual((await saved()).rules, [])
  assert.match((await admin('logs', { id: pluginId })).text, /事件去向有 1 条没有保存/)

  // linxiq's own controls never reach the plugin.
  const asked = state.settingsCalls.filter(entry => entry.kind === 'set').length
  await page({ action: 'linxiq:revoke', key: 'agent' })
  assert.equal(state.settingsCalls.filter(entry => entry.kind === 'set').length, asked)
})

test('a plugin with neither content to choose nor a settings page works once enabled', async t => {
  const { page, call, describes } = await fake(t, { ...manifest, resources: undefined, tools: manifest.tools.slice(0, 1) })
  assert.deepEqual(describes('agent')[0].tools, ['sample_lookup'])
  assert.equal(decode(await call('lookup')).ok, true)
  assert.deepEqual((await page()).sections.map(section => section.id), ['about'])
})

test('startup keeps a recovering plugin in backoff and exposes a safe reason for a new scan', async t => {
  const { state, admin, restart } = await fake(t)
  state.backoff = true
  await restart()
  const status = await admin('status')
  assert.equal(status.running, true)
  assert.equal(status.plugins[0].state, 'backoff')
  assert.equal(status.plugins[0].problem, pluginOwnerHint('PLUGIN_TIMEOUT'))
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics, [pluginOwnerHint('PLUGIN_TIMEOUT')])
  assert.doesNotMatch(JSON.stringify(status), /private traceback/)
  assert.match((await admin('logs', { id: pluginId })).text, /PLUGIN_TIMEOUT/)
})

test('an untrusted old revision loses only its access, and a nonexistent rollback leaves the rest intact', async t => {
  const { state, admin, admitWriter, directory, describes, restart } = await fake(t)
  await admin('bind', { id:pluginId, resources:[a] })
  await admin('route', rule)
  await admitWriter({ pluginId, peerId: 'agent', scopes: ['write'] })
  const before = await admin('status')
  assert.equal(before.plugins[0].canRollback, false)
  await assert.rejects(admin('rollback', { id:pluginId }), { code:'PLUGIN_NO_ROLLBACK' })
  assert.deepEqual((await admin('status')).writers, before.writers)
  const file = join(directory, 'policy.json')
  const original = JSON.parse(await readFile(file, 'utf8'))
  const retired = 'retired-plugin', legacyConfig = join(directory, 'private-config.json')
  await writeFile(file, JSON.stringify({ ...original, enabled:[pluginId, retired], configs:{ [retired]:legacyConfig },
    bindings:{ ...original.bindings, [retired]:[a] }, writers:[...original.writers, { ...original.writers[0], pluginId:retired }],
    rules:[rule, { ...rule, id:'retired-rule', pluginId:retired }] }))
  state.unavailable = [retired]
  await restart()
  const status = await admin('status')
  assert.equal(status.running, true)
  assert.deepEqual(status.plugins.at(-1), { id:retired, enabled:false, state:'unavailable', canRollback:false, problem:pluginOwnerHint('PLUGIN_UNTRUSTED_SIGNER') })
  assert.equal(describes('agent')[0].type, `plugin:${pluginId}`)
  const updated = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(updated.enabled, [pluginId])
  assert.deepEqual(updated.writers, original.writers)
  assert.deepEqual(updated.rules, [rule])
  assert.deepEqual(Object.keys(updated.bindings), [pluginId])
  assert.equal(updated.configs[retired], legacyConfig)
  assert.doesNotMatch(JSON.stringify(status), /never use unverified metadata/)
})

test('taking content back stops its events and writes waiting for an answer, and nothing from before is replayed', async t => {
  const { state, admin, call, poll, emit, restart } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('route', rule)
  const { ask } = await call('pay', addr)
  assert.equal(await emit('queued'), true)
  assert.equal(await emit('conflicting-identity', { chatId: 'different' }), true)
  assert.equal(await emit('unbound-account', { accountId: 'account-b' }), true)
  assert.equal((await admin('status')).diagnostics.events.pending, 1)

  const old = new Date(state.now).toISOString()
  state.now += 1000
  await admin('bind', { id: pluginId, resources: [] })
  const revoked = await admin('status')
  assert.deepEqual(revoked.rules, [])
  assert.equal(revoked.diagnostics.events.pending, 0)

  await admin('bind', { id: pluginId, resources: [a] })
  assert.match(refusal(await call('pay', addr, 'agent', ask.token)), /失效/)
  await admin('route', rule)
  await restart()
  assert.equal(await emit('queued', { timestamp: old }), true)
  assert.equal(await emit('first-seen-after-unbind', { timestamp: old }), true)
  assert.equal((await poll()).result.idle, true)
  assert.equal(await emit('new-message', { text: 'new message' }), true)
  const delivery = (await poll()).result.event
  assert.equal(delivery.chatId, 'shared-id')
  assert.equal(delivery.text, 'new message')
  assert.equal(delivery.resourceId, undefined)

  await admin('bind', { id: pluginId, resources: [{ ...a, receiveEvents: false }] })
  assert.deepEqual((await admin('status')).rules, [])
  assert.equal((await poll()).result.idle, true)
})

test('a failed hot route change restores the previous choice and queue', async t => {
  const { state, directory, admin, call, poll, emit } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('route', rule)
  await emit('keep-pending')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const closed = state.closed, starts = state.startBindings.length
  state.checkBindings = async bindings => {
    if (bindings[0]?.receiveEvents) return
    entered.resolve()
    await release.promise
  }
  state.checkDestinations = ({ rules }) => { if (!rules.length) throw Error('mock destination startup failed') }
  const changed = assert.rejects(admin('bind', { id: pluginId, resources: [{ ...a, receiveEvents: false }] }), /mock destination startup failed/)
  await entered.promise
  try {
    await assert.rejects(call('lookup', addr))
    assert.equal(await emit('denied-during-transition'), false)
  } finally { release.resolve() }
  await changed
  assert.deepEqual(state.appliedBindings.slice(-2), [[{ ...a, receiveEvents: false }], [a]])
  assert.equal(state.closed, closed)
  assert.equal(state.startBindings.length, starts)
  assert.deepEqual((await admin('status')).rules, [rule])
  assert.equal((await poll()).result.event.text, 'keep-pending')
  assert.equal(decode(await call('lookup', addr)).ok, true)
  const saved = JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8'))
  assert.equal(saved.bindings.sample[0].receiveEvents, true)
  assert.deepEqual(saved.rules, [rule])
})

test('hot mutation closes unavailable policy if binding restoration fails', async t => {
  const { state, admin, call, describes } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  state.checkBindings = () => { throw Error('binding RPC unavailable') }
  await assert.rejects(admin('bind', { id: pluginId, resources: [] }), /binding RPC unavailable/)
  const status = await admin('status')
  assert.equal(status.running, false)
  assert.match(status.diagnostics.error, /无法恢复/)
  assert.deepEqual(describes('agent'), [])
  await assert.rejects(call('lookup', addr))
})

test('revoking an agent stops what it has running, and letting one in stops nothing', async t => {
  const { state, admin, call, admitWriter } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  const hold = () => {
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    state.checkTool = async (_name, { signal }) => { started.resolve(signal); await release.promise }
    return { started, release }
  }
  const first = hold(), reading = call('lookup', addr), signal = await first.started.promise
  await admitWriter({ pluginId, peerId: 'agent', scopes: ['write'] })
  assert.equal(signal.aborted, false)
  first.release.resolve()
  assert.equal(decode(await reading).ok, true)
  const second = hold(), writing = call('add', addr), stopped = await second.started.promise
  await admin('revoke', { pluginId, peerId: 'agent' })
  assert.equal(stopped.aborted, true)
  second.release.resolve()
  refusal(await writing)
})

const ephemeralProcess = `
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
const {id: plugin, tools, resources} = JSON.parse(readFileSync(new URL('plugin.json', import.meta.url)))
const resourceId = randomUUID(), accountId = 'account', send = message => console.log(JSON.stringify({jsonrpc:'2.0', ...message}))
let bindings = [], sequence = 0
for await (const line of createInterface({input:process.stdin})) {
  const {method,id,params} = JSON.parse(line)
  if (method === 'initialize') send({id,result:{protocolVersion:params.protocolVersion,serverInfo:{name:plugin,version:'1'},capabilities:{tools:{}}}})
  if (method === 'tools/list') send({id,result:{tools:tools.map(tool=>({name:tool.name,inputSchema:{type:'object',properties:{resource_id:{type:'string'}}}}))}})
  if (method === 'plugins/resources') send({id,result:{accounts:[{id:accountId,label:'Account',status:'online',resources:[{id:resourceId,label:'PID '+process.pid,kind:'chat'}]}]}})
  if (method === 'plugins/bind') {
    if (params.resources.some(binding => binding.accountId !== accountId || binding.resourceId !== resourceId)) {
      send({id,result:{accepted:false}})
      continue
    }
    bindings = params.resources
    send({id,result:{accepted:true}})
  }
  if (method === 'tools/call') {
    const {account_id,resource_id,notice} = params.arguments
    const binding = bindings.find(binding => binding.accountId === account_id && binding.resourceId === resource_id)
    if (resources && !binding) {
      send({id,result:{isError:true,content:[{type:'text',text:'unbound'}]}})
      continue
    }
    if (notice && binding?.receiveEvents) {
      sequence++
      send({id:'event-'+sequence,method:'plugins/emit',params:{eventId:'sample-'+sequence,name:'entry.created',accountId,resourceId,timestamp:new Date().toISOString(),text:notice}})
    }
    send({id,result:{structuredContent:{pid:process.pid,resourceId}}})
  }
}
`

test('choosing content and changing targets and routes keep every plugin process running', async t => {
  const root = await mkdtemp(join(tmpdir(), 'linxiq-live-resource-'))
  const pair = generateKeyPairSync('ed25519')
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' })
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const host = createPluginHost({ directory: join(root, 'host'), builtinKeys: { fixture: publicKey } })
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }) })
  await host.start()
  for (const id of ['ephemeral', 'other']) {
    const sourceDir = join(root, id)
    await mkdir(sourceDir)
    await writeFile(join(sourceDir, 'plugin.json'), JSON.stringify({ manifestVersion: 2, id, version: '1.0.0', runtime: 'node',
      platforms: [`${process.platform}-${process.arch}`], entry: 'main.mjs', resources: id === 'ephemeral',
      tools: [{ name: id + '_lookup', scope: 'read', effect: 'read' }], events: ['entry.created'] }))
    await writeFile(join(sourceDir, 'main.mjs'), ephemeralProcess)
    signPlugin(sourceDir, 'fixture', privateKey)
    await host.admin('install', { sourceDir })
  }
  await host.admin('enable', { id: 'ephemeral' })
  await host.admin('enable', { id: 'other' })
  const issue = (name, args) => host.rpc('agent', `plugin:${name}`, msg('tools/call', { name: name + '_lookup', arguments: args }))
  const list = async () => (await host.admin('resources', { id: 'ephemeral' })).accounts[0].resources[0]
  const resource = await list(), accountId = 'account'
  const addr = { account_id: accountId, resource_id: resource.id }
  const other = decode(await issue('other', {}))

  await host.admin('bind', { id: 'ephemeral', resources: [{ accountId, resourceId: resource.id, receiveEvents: true }] })
  const first = decode(await issue('ephemeral', addr))
  assert.equal(first.resourceId, resource.id)
  assert.equal('PID ' + first.pid, resource.label)
  await host.admin('target', { id: 'unused', type: 'codex' })
  const peerRule = { id: 'live', pluginId: 'ephemeral', accountId, chatId: resource.id, name: 'entry.created', targetId: 'peer:agent', includeText: true }
  await host.admin('route', peerRule)
  assert.deepEqual(decode(await issue('ephemeral', { ...addr, notice: 'live event' })), first)
  const delivery = (await host.rpc('agent', 'plugin:events', msg('events/next', { waitMs: 1000 }))).result
  assert.equal(delivery.event.chatId, resource.id)
  assert.equal(delivery.event.text, 'live event')
  await host.admin('unroute', { id: peerRule.id })
  await host.admin('untarget', { id: 'unused' })
  assert.deepEqual(decode(await issue('ephemeral', addr)), first)
  assert.deepEqual(decode(await issue('other', {})), other)
  await host.admin('bind', { id: 'ephemeral', resources: [] })
  assert.deepEqual(await list(), resource)
  await assert.rejects(issue('ephemeral', addr))
})

test('central settings cannot grant new resources or transfer event bodies', async t => {
  const { state, admin } = await fake(t, { ...manifest, settings: true })
  const params = { id: pluginId, centralAccess: true }
  state.onSettingsGet = () => ({ title: '插件设置', sections: [], sync: {
    bindings: [a], routes: [rule],
  } })
  const page = await admin('settingsGet', params)
  assert.match(page.warning, /未应用/)
  assert.deepEqual((await admin('status')).bindings, {})
  assert.deepEqual((await admin('status')).rules, [])
  await admin('bind', { ...params, resources: [{ ...a, receiveEvents: false, readOnly: true }] })
  assert.equal((await admin('status')).bindings[pluginId][0].readOnly, true)
})

test('resident WeChat route is source-restricted and stops immediately when the granted rule is removed', async t => {
  const companyId = '22222222-2222-4222-8222-222222222222', sourceDeviceId = 'fixture-source', routed = []
  const route = { id: 'resident-wx-fixture', pluginId: 'wechat', name: 'message.received', accountId: 'wechat-account:fixture',
    chatId: 'wechat-chat:employee-a', targetId: `company:${companyId}`, includeText: true, centralAccess: true }
  const { admin, company, event, state } = await fake(t, { ...manifest, id: 'wechat', tools: manifest.tools.map(tool => ({ ...tool, name: tool.name.replace('sample_', 'wechat_') })), events: ['message.received'] }, {
    deviceId: () => sourceDeviceId, onResidentWechat: async (envelope, stillAllowed) => {
      assert.equal(stillAllowed(), true); routed.push(envelope); return { state: 'accepted' }
    },
  })
  state.resources = { accounts: [{ id: route.accountId, resources: [{ id: route.chatId, label: '演示来件', kind: 'room' }] }] }
  await admin('bind', { id: 'wechat', resources: [{ accountId: route.accountId, resourceId: route.chatId, receiveEvents: true }] })
  await admin('route', route)
  const binding = await company('residentWechat', { op: 'connect', serviceId: 'fixture-service', companyId, approvedBindingId: route.id })
  assert.equal(binding.senderId, route.chatId)
  const message = { name: route.name, eventId: 'one', accountId: route.accountId, chatId: route.chatId, senderId: route.chatId,
    timestamp: new Date(state.now).toISOString(), text: '合成来源正文' }
  await event({ ...message, senderId: 'wechat-chat:not-approved' })
  assert.equal(routed.length, 0)
  await event(message)
  assert.equal(routed.length, 0)
  await company('residentWechat', { op: 'activate', serviceId: 'fixture-service', companyId, approvedBindingId: route.id, subscriptionId: binding.subscriptionId })
  await event(message)
  assert.equal(routed[0].event.text, message.text)
  await admin('unroute', { id: route.id })
  await event({ ...message, eventId: 'two' })
  assert.equal(routed.length, 1)
})

test('同账号批量更换微信接收方只切换一次，第二项冲突不改第一项', async t => {
  const { admin, state } = await fake(t, { ...manifest, id: 'wechat', tools: manifest.tools.map(tool =>
    ({ ...tool, name: tool.name.replace('sample_', 'wechat_') })), events: ['message.received'] })
  const accountId = 'wechat-account:fixture'
  const ids = ['wechat-chat:a', 'wechat-chat:b@chatroom', 'wechat-chat:untouched']
  state.resources = { accounts: [{ id: accountId, resources: ids.map((id, n) => ({ id, label: '会话' + n, kind: 'room' })) }] }
  await admin('bind', { id: 'wechat', resources: ids.map(resourceId => ({ accountId, resourceId, receiveEvents: true })) })
  const rule = { id: 'original', pluginId: 'wechat', name: 'message.received', accountId, targetId: 'peer:one', chatId: ids[0], includeText: true }
  await admin('route', rule)
  const before = await admin('status')
  const args = { id: 'wechat', expectedRevision: before.accessRevision, centralAccess: true }
  const routes = ids.slice(0, 2).map((chatId, n) => ({ ...rule, id: 'resident-wx-new-' + n, chatId,
    targetId: 'company:' + COMPANY, replace: n === 0 ? [rule.id] : [] }))
  await assert.rejects(admin('wechatBatch', { ...args, routes: [routes[0], { ...routes[1], replace: [rule.id] }] }), { code: 'PLUGIN_SCOPE_CHANGED' })
  assert.deepEqual((await admin('status')).rules, before.rules)
  await admin('wechatBatch', { ...args, routes })
  const after = await admin('status')
  assert.deepEqual(after.rules.map(r => r.chatId), ids.slice(0, 2))
  assert.ok(after.rules.every(r => r.targetId === routes[0].targetId && after.wechatRouteStates[r.id] === 'pending'))
  await assert.rejects(admin('wechatBatch', { ...args, routes }), { code: 'PLUGIN_SCOPE_CHANGED' })
})
