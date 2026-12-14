import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPluginHost, pluginOwnerHint } from '../products/linxiq-computer/plugins/host.js'
import { createDestinations } from '../products/linxiq-computer/plugins/destinations.js'
import { signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const pluginId = 'sample'
const manifest = { manifestVersion: 2, id: pluginId, title: '示例插件', version: '1.0.0', resources: true,
  tools: [
    { name: 'sample_lookup', effect: 'read', scope: 'read' },
    { name: 'sample_plan', effect: 'read', scope: 'prepare', prepares: 'sample_publish' },
    { name: 'sample_publish', effect: 'write', scope: 'write', approval: 'draft' },
  ], events: ['entry.created'] }
const common = { pluginId, accountId: 'account-a', chatId: 'shared-id' }
const a = { accountId: common.accountId, resourceId: common.chatId, receiveEvents: true }
const grant = { ...common, peerId: 'agent', scopes: ['read', 'prepare', 'write'] }
const rule = { ...common, id: 'owned-route', targetId: 'peer:agent', name: 'entry.created', includeText: true }
const msg = (method, params) => ({ jsonrpc: '2.0', id: 'request', method, params })
const decode = response => JSON.parse(response.result.content[0].text)

async function fake(t, definition = manifest) {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-plugin-resources-'))
  const configFile = join(directory, 'initial.json')
  await writeFile(configFile, JSON.stringify({ trustedKeys: { local: 'owner', overlap: 'incorrect' }, enabled: [definition.id] }))
  const tools = definition.tools.map((tool, index) => ({ ...tool, inputSchema: {
    type: 'object', properties: { [index === 0 || tool.name === 'sample_execute_operation' ? 'chat_id' : 'resource_id']: { type: 'string' } },
  } }))
  const state = { now: Date.now(), discoverFails: false, startBindings: [], appliedBindings: [], calls: [], closed: 0, receivedKeys: undefined }
  let eventHandler
  const create = () => createPluginHost({ directory, now: () => state.now, builtinKeys: { overlap: 'official' },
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
          state.calls.push({ name, args, approved: options.approved })
          await state.checkTool?.(name, options)
          const reply = await state.reply?.(name, args, options)
          if (reply) return reply
          if (['sample_plan', 'sample_prepare_text'].includes(name)) {
            return { structuredContent: { ...args, operation_id: state.draftId ?? ('draft-' + state.calls.length) } }
          }
          if (['sample_publish', 'sample_send_message'].includes(name) && state.approvalStatus) {
            return { structuredContent: { operation_id:state.approvalOperationId ?? args.operation_id, status:state.approvalStatus } }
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
  const call = (tool, args = {}, peer = 'agent') => host.rpc(peer, `plugin:${definition.id}`, msg('tools/call', { name: `${definition.id}_${tool}`, arguments: args }))
  const poll = () => host.rpc('agent', 'plugin:events', msg('events/next', {}))
  return { state, directory, admin, read, call, poll, preview: id => host.preview(id), commit: value => host.commit(value),
    remote: (...args) => host.rpc('agent', `plugin:${definition.id}`, msg(...args)),
    events: (...args) => host.rpc('agent', 'plugin:events', msg(...args)),
    policyStamp: () => host.policyStamp(),
    describes: peer => host.description(peer),
    emit(name, fields = {}) {
      return eventHandler({ name: 'entry.created', eventId: name, accountId: a.accountId, resourceId: a.resourceId,
        timestamp: new Date(state.now).toISOString(), text: name, ...fields })
    },
    async restart() { await host.close(); host = create(); await host.start() },
  }
}

test('only an explicit owner resource request wakes WeChat and binding discovery remains passive', async t => {
  const key = 'wechat'
  const { state, admin, remote } = await fake(t, { ...manifest, id:key,
    tools:[{ name:'wechat_lookup', effect:'read', scope:'read' }] })
  const calls = []
  state.onResources = options => {
    calls.push(options)
    return { accounts:[{ id:a.accountId, resources:[{ id:a.resourceId }] }],
      diagnostics:[options?.wake === true ? 'APP_WINDOW_RESTORED' : 'APP_HIDDEN'] }
  }
  assert.deepEqual((await admin('resources', { id:key })).diagnostics, [pluginOwnerHint('APP_HIDDEN')])
  const inherited = Object.assign(Object.create({ wake:true }), { id:key })
  assert.deepEqual((await admin('resources', inherited)).diagnostics, [pluginOwnerHint('APP_HIDDEN')])
  for (const params of [{ id:key, wake:'true' }, { id:key, wake:false }, { id:'sample', wake:true }]) {
    await assert.rejects(admin('resources', params), /唤醒请求无效/)
  }
  const restored = await admin('resources', { id:key, wake:true })
  assert.deepEqual(restored.diagnostics, ['已恢复最小化的主窗口，请核对当前会话。'])
  await admin('bind', { id:key, resources:[a] })
  await admin('grant', { ...grant, pluginId:key, scopes:['read'] })
  await assert.rejects(remote('plugins/resources', { wake:true }))
  const forced = await remote('tools/call', { name:'plugins/resources', arguments:{ wake:true } })
  assert.equal(forced.result.isError, true)
  assert.deepEqual(calls, [undefined, undefined, { wake:true }, undefined])
})

test('wake cannot start a legacy or non-resource plug-in discovery', async t => {
  for (const def of [{ manifestVersion:1, resources:true }, { manifestVersion:2, resources:false }]) {
    const { state, admin } = await fake(t, { ...manifest, ...def, id:'wechat', tools:[] })
    state.onResources = () => assert.fail('a plug-in without a V2 resource declaration was called')
    await assert.rejects(admin('resources', { id:'wechat', wake:true }), /没有可绑定的资源/)
  }
})

test('V2 resource discovery is allowlisted and owner binding is scoped to the exact account and resource', async t => {
  const { state, admin, read, remote, describes, directory, restart } = await fake(t)
  assert.deepEqual(state.receivedKeys, { local: 'owner', overlap: 'official' })
  assert.deepEqual(state.startBindings.at(-1), [])
  const discovered = await admin('resources', { id: pluginId })
  assert.deepEqual(discovered.accounts[0], { id: 'account-a', label: 'account-a', status: 'online',
    resources: [{ id: 'shared-id', label: '示例 会话', kind: 'room' }] })
  assert.deepEqual(discovered.bindings, [])
  assert.doesNotMatch(JSON.stringify(discovered), /hidden/)
  assert.deepEqual(describes('agent'), [])
  await assert.rejects(admin('grant', grant), /先绑定/)
  await assert.rejects(admin('bind', { id: pluginId, resources: [{ ...a, resourceId: 'invented' }] }), /当前插件发现/)
  await assert.rejects(admin('bind', { id: pluginId, resources: [a, a] }), /一次/)

  await admin('bind', { id: pluginId, resources: [{ ...a, receiveEvents: false }] })
  await assert.rejects(admin('route', rule), { code:'PLUGIN_RECEIVE_FIRST' })
  await assert.rejects(admin('grant', { ...grant, accountId: 'account-b' }), /先绑定/)
  await admin('grant', grant)
  await assert.rejects(remote('plugins/resources', {}))
  await assert.rejects(remote('plugins/bind', { resources: [] }))
  assert.deepEqual(describes('agent')[0].tools, manifest.tools.map(tool => tool.name))
  assert.equal((await read({ account_id: 'account-a', resource_id: 'shared-id' })).result.isError, undefined)
  assert.deepEqual(state.calls.at(-1).args, { account_id: 'account-a', chat_id: 'shared-id' })
  assert.equal((await read({ account_id: 'account-a', resource_id: 'shared-id', chat_id: 'different' })).result.isError, true)
  assert.equal((await read({ account_id: 'account-b', chat_id: 'shared-id' })).result.isError, true)
  assert.equal((await read({ account_id: 'account-a', chat_id: 'different' })).result.isError, true)
  assert.equal(state.calls.length, 1)
  await assert.rejects(read({ account_id: 'account-a', chat_id: 'shared-id' }, 'other'))
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8')).bindings.sample, [{ ...a, receiveEvents: false }])
  await restart()
  assert.deepEqual(state.startBindings.at(-1), [{ ...a, receiveEvents: false }])
  assert.equal((await read({ account_id: 'account-a', chat_id: 'shared-id' })).result.isError, undefined)
  state.discoverFails = true
  assert.deepEqual((await admin('resources', { id: pluginId })).bindings, [{ ...a, receiveEvents: false }])
  await admin('bind', { id: pluginId, resources: [] })
  assert.deepEqual((await admin('status')).grants, [])
  assert.deepEqual(describes('agent'), [])
})

test('V2 declared preparation reaches only its declared write tool and only after approval', async t => {
  const { state, admin, call, preview, commit } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('grant', grant)
  const addr = { account_id: 'account-a', chat_id: 'shared-id' }
  const draft = decode(await call('plan', { ...addr, text: 'preview as entered' }))
  assert.equal(draft.resource_id, 'shared-id')
  const args = { ...addr, operation_id: draft.operation_id }
  assert.equal((await call('publish', { ...args, text: 'wrong body' })).result.isError, true)
  assert.equal((await call('publish', { ...args, resource_id: 'different' })).result.isError, true)
  assert.equal(state.calls.length, 1)
  assert.equal(decode(await call('publish', args)).status, 'pending_approval')
  assert.equal(state.calls.length, 1)
  const pending = preview(draft.operation_id)
  assert.equal(pending.chatId, 'shared-id')
  assert.equal(pending.resourceId, 'shared-id')
  assert.equal(pending.tool, 'sample_publish')
  assert.equal(pending.text, 'preview as entered')
  await assert.rejects(commit({ ...pending, binding: 'wrong' }))
  await commit(pending)
  assert.deepEqual(state.calls.at(-1), { name: 'sample_publish', approved: true,
    args: { account_id: 'account-a', resource_id: 'shared-id', operation_id: draft.operation_id } })
  await assert.rejects(commit(pending))
})

test('the host exposes fixed discovery guidance and restricts a temporary read-only session', async t => {
  const { state, admin, describes, emit, directory } = await fake(t)
  state.resources = { accounts:[], diagnostics:['APP_SIGN_IN', 'C:\\private\\fixture credentials'] }
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics, [pluginOwnerHint('APP_SIGN_IN')])
  await assert.rejects(admin('bind', { id:pluginId, resources:[a] }), { code:'APP_SIGN_IN' })
  state.resources = { accounts:[{ id:a.accountId, label:'Account', status:'no_verifiable_resource', resources:[] }] }
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics, [pluginOwnerHint('APP_NO_VERIFIABLE_RESOURCE')])
  state.resources = { accounts:[{ id:a.accountId, label:'Account', status:'online', resources:[{ id:a.resourceId, kind:'window_read_only' }] }] }
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics, [pluginOwnerHint('APP_WINDOW_READ_ONLY')])
  await assert.rejects(admin('bind', { id:pluginId, resources:[a] }), { code:'APP_WINDOW_READ_ONLY' })
  await admin('bind', { id:pluginId, resources:[{ ...a, receiveEvents:false }] })
  await assert.rejects(admin('grant', grant), { code:'APP_WINDOW_READ_ONLY' })
  await admin('grant', { ...grant, scopes:['read'] })
  assert.deepEqual(describes('agent')[0].tools, ['sample_lookup'])
  await assert.rejects(admin('route', rule), { code:'PLUGIN_RECEIVE_FIRST' })
  assert.equal(await emit('temporary-source-event'), true)
  const stored = JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8'))
  assert.deepEqual(stored.bindings.sample, [{ ...a, receiveEvents:false, readOnly:true }])
  assert.deepEqual(state.appliedBindings.at(-1), [{ ...a, receiveEvents:false }])
})

test('a current-screen snapshot is read-only and its expired binding can be replaced or removed', async t => {
  const { state, admin, read, describes, directory } = await fake(t)
  const account = (resourceId, status = 'window_read_only') => ({ id:a.accountId, label:'Account', status,
    resources:[{ id:resourceId, label:'Open conversation', kind:'visible_snapshot' }] })
  state.resources = { accounts:[account(a.resourceId, 'online')],
    diagnostics:['APP_VISIBLE_SNAPSHOT', 'APP_WINDOW_READ_ONLY', 'arbitrary secret text'] }
  const snapshot = await admin('resources', { id:pluginId })
  assert.equal(snapshot.accounts[0].resources[0].kind, 'visible_snapshot')
  assert.deepEqual(snapshot.diagnostics, [pluginOwnerHint('APP_VISIBLE_SNAPSHOT')])
  await assert.rejects(admin('bind', { id:pluginId, resources:[a] }), { code:'APP_VISIBLE_SNAPSHOT' })
  const previous = { ...a, receiveEvents:false }
  await admin('bind', { id:pluginId, resources:[previous] })
  await assert.rejects(admin('grant', grant), { code:'APP_WINDOW_READ_ONLY' })
  await admin('grant', { ...grant, scopes:['read'] })
  assert.deepEqual(describes('agent')[0].tools, ['sample_lookup'])
  assert.equal((await read({ account_id:a.accountId, resource_id:a.resourceId })).result.isError, undefined)

  const replacement = { ...previous, resourceId:'snapshot-after-window-changed' }
  state.resources = { accounts:[account(replacement.resourceId)] }
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics, [pluginOwnerHint('APP_VISIBLE_SNAPSHOT')])
  // Only the new selection must still be visible. The old ID is already absent from discovery.
  await admin('bind', { id:pluginId, resources:[replacement] })
  assert.deepEqual((await admin('status')).grants, [])
  assert.deepEqual(state.appliedBindings.at(-1), [replacement])
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8')).bindings.sample,
    [{ ...replacement, readOnly:true }])

  state.resources = { accounts:[], diagnostics:['APP_SNAPSHOT_CHANGED'] }
  const expired = await admin('resources', { id:pluginId })
  assert.deepEqual(expired.diagnostics, [pluginOwnerHint('APP_SNAPSHOT_CHANGED')])
  assert.deepEqual(expired.bindings, [replacement])
  await admin('bind', { id:pluginId, resources:[] })
  assert.deepEqual((await admin('resources', { id:pluginId })).bindings, [])
})

test('snapshot diagnostics expose fixed capture guidance and retain ordinary read-only guidance for separate resources', async t => {
  const { state, admin } = await fake(t)
  const codes = ['APP_OCR_UNAVAILABLE', 'APP_CAPTURE_UNAVAILABLE', 'APP_CHAT_NOT_SELECTED']
  state.resources = { accounts:[], diagnostics:[...codes, { code:'APP_NOT_VISIBLE' }, 'opaque error text'] }
  const failures = await admin('resources', { id:pluginId })
  assert.deepEqual(failures.diagnostics, codes.map(code => pluginOwnerHint(code)))
  assert.ok(failures.diagnostics.every(Boolean))
  state.resources = { accounts:[{ id:a.accountId, label:'Account', status:'window_read_only', resources:[
    { id:a.resourceId, kind:'visible_snapshot' }, { id:'ordinary', kind:'window_read_only' },
  ] }], diagnostics:['APP_VISIBLE_SNAPSHOT'] }
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics,
    ['APP_VISIBLE_SNAPSHOT', 'APP_WINDOW_READ_ONLY'].map(code => pluginOwnerHint(code)))
})

const commandEvent = 'conversation.command', incomingEvent = 'conversation.new_text'
const stateActions = ['get_capabilities', 'list_chats', 'get_conversation_state']
const visualManifest = {
  ...manifest, events: [...manifest.events, commandEvent, incomingEvent],
  tools: [...manifest.tools, ...stateActions.map(action => ({ name:`sample_${action}`, scope:'chats.read', effect:'read' })),
    { name:'sample_get_chat_history', scope:'chats.read', effect:'read' },
    { name:'sample_search_messages', scope:'history.read', effect:'read' }],
}
const visualResource = (id, kind) => ({ id, kind, label:id })
const visualAccount = (resources, status = 'online') => ({ id:a.accountId, label:'Account', status, resources })
const itemBinding = (resourceId, receiveEvents = true) => ({ accountId:a.accountId, resourceId, receiveEvents })
const addresses = resource_id => ({ account_id:a.accountId, resource_id })
const listenerRule = (id, chatId, name) => ({ ...rule, id, chatId, name })
const readGrant = chatId => ({ ...grant, chatId, scopes:['chats.read'] })
const composerScopes = ['chats.read', 'message.prepare', 'message.send', 'message.status']
const composerManifest = {
  ...visualManifest, tools: [...visualManifest.tools,
    { name:'sample_prepare_text', scope:'message.prepare', effect:'read', prepares:'sample_send_message' },
    { name:'sample_send_message', scope:'message.send', effect:'write', approval:'draft' },
    { name:'sample_get_command_status', scope:'message.status', effect:'read' },
    { name:'sample_alternate_send', scope:'message.send', effect:'write', approval:'draft' },
  ],
}
const recallScope = 'driver.message.recall', removeScope = 'driver.message.delete'
const snapshotReads = ['chat.current', 'chat.sessions', 'chat.info', 'chat.message_by_hash', 'history.list', 'history.search_text',
  'db.messages', 'db.message_get', 'db.message_last', 'db.chats']
const driverManifest = { ...composerManifest, tools:[...composerManifest.tools,
  ...snapshotReads.map(operation => ({ name:`sample_${operation.replaceAll('.', '_')}`, scope:`driver.${operation}`, effect:'read' })),
  { name:'sample_message_recall', scope:recallScope, effect:'read', prepares:'sample_execute_operation' },
  { name:'sample_message_delete', scope:removeScope, effect:'read', prepares:'sample_execute_operation' },
  { name:'sample_execute_operation', scope:'driver.execute', effect:'write', approval:'draft' },
  { name:'sample_driver_inspect', scope:'driver.inspect', effect:'read' },
  { name:'sample_artifact', scope:'driver.artifact', effect:'read' },
  { name:'sample_screen_ocr', scope:'driver.screen.ocr', effect:'read' },
  { name:'sample_screen_capture', scope:'driver.screen.capture', effect:'read', prepares:'sample_execute_operation' },
  { name:'sample_profile_file', scope:'driver.profile.file', effect:'read' },
  { name:'sample_wrong_pin', scope:'driver.conversation.pin', effect:'read', prepares:'sample_execute_operation' },
  { name:'sample_wrong_write', scope:'driver.conversation.lock', effect:'write', approval:'draft' },
  { name:'sample_wrong_exec_prep', scope:'message.prepare', effect:'read', prepares:'sample_execute_operation' },
  { name:'sample_send_text_to', scope:'message.prepare', effect:'read', prepares:'sample_send_message' },
] }

test('driver previews bind the signed action, exact scope, peer and conversation to a single approved execution', async t => {
  const { state, admin, call, remote, preview, commit, describes } = await fake(t, driverManifest)
  const second = 'other-chat'
  state.resources = { accounts:[visualAccount([visualResource(a.resourceId, 'group'), visualResource(second, 'group')])] }
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false), itemBinding(second, false)] })
  const grants = { ...grant, scopes:[recallScope, removeScope, 'driver.execute', 'driver.inspect'] }
  await admin('grant', grants)
  await admin('grant', { ...grants, chatId:second })
  await admin('grant', { ...grants, peerId:'another-agent' })
  state.reply = (name, args) => {
    if (name === 'sample_driver_inspect') return { structuredContent:{ operation:args.operation, supported:true } }
    if (name === 'sample_message_recall') return { structuredContent:{ operation_id:'recall-1', account_id:args.account_id,
      chat_id:args.resource_id, text:'撤回已选消息。请核对会话和原消息。', operation:'message.recall' } }
    if (name === 'sample_execute_operation') return { structuredContent:{ operation_id:args.operation_id, status:'verified' } }
  }
  const addr = addresses(a.resourceId)
  assert.deepEqual(decode(await call('driver_inspect', { ...addr, operation:'message.recall', arguments:{ message_id:'fixture-id' } })),
    { operation:'message.recall', supported:true })
  assert.deepEqual((await admin('status')).pending, [])
  assert.ok(describes('agent')[0].tools.includes('sample_execute_operation'))
  const preparation = decode(await call('message_recall', { ...addr, message_id:'fixture-id', reason:{ human:'demo' } }))
  assert.equal(preparation.operation, 'message.recall')
  assert.equal(state.calls.at(-1).args.message_id, 'fixture-id')
  const execute = { ...addr, operation_id:preparation.operation_id }
  assert.equal((await call('execute_operation', { ...execute, operation:'message.delete' })).result.isError, true)
  assert.equal((await call('execute_operation', { ...execute, resource_id:second })).result.isError, true)
  assert.equal((await call('execute_operation', execute, 'another-agent')).result.isError, true)
  assert.equal((await call('execute_operation', { ...execute, operation_id:'unissued-operation' })).result.isError, true)
  const request = await remote('tools/call', { name:'sample_execute_operation', arguments:execute, _meta:{ 'linxiq.com/approved':true } })
  assert.equal(decode(request).status, 'pending_approval')
  assert.equal(state.calls.filter(item => item.name === 'sample_execute_operation').length, 0)
  const pending = preview(preparation.operation_id)
  assert.equal(pending.operation, 'message.recall')
  assert.equal(pending.tool, 'sample_message_recall')
  assert.equal(pending.text, preparation.text)
  assert.equal((await commit(pending)).approvalStatus, 'verified')
  assert.deepEqual(state.calls.at(-1), { name:'sample_execute_operation', approved:true,
    args:{ operation_id:preparation.operation_id, account_id:a.accountId, chat_id:a.resourceId } })
  await assert.rejects(commit(pending), { code:'PLUGIN_APPROVAL_STALE' })
  assert.equal((await call('execute_operation', execute)).result.isError, true)
})

test('driver approvals reject malformed declarations and unsafe previews and require both live scopes', async t => {
  const { state, admin, call, describes, preview, commit } = await fake(t, driverManifest)
  state.resources = { accounts:[visualAccount([
    visualResource(a.resourceId, 'group'), visualResource('snapshot', 'visible_snapshot'),
    visualResource('listener', 'visible_commands'), visualResource('composer', 'owner_composer'),
  ])] }
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false), itemBinding('snapshot', false),
    itemBinding('listener', true), itemBinding('composer', false)] })
  for (const chatId of ['snapshot', 'listener', 'composer']) {
    await assert.rejects(admin('grant', { ...grant, chatId, scopes:['driver.inspect', recallScope] }), { code:'PLUGIN_DRIVER_RESOURCE' })
  }
  await assert.rejects(admin('grant', { ...grant, chatId:'missing', scopes:[recallScope] }), { code:'PLUGIN_BIND_FIRST' })
  await assert.rejects(admin('grant', { ...grant, scopes:['driver.conversation.pin'] }), /未声明/)
  await assert.rejects(admin('grant', { ...grant, scopes:['driver.conversation.lock'] }), /未声明/)
  const legitimate = id => ({ operation_id:id, account_id:a.accountId, chat_id:a.resourceId, text:'请核对待撤回的消息。', operation:'message.recall' })
  const addr = addresses(a.resourceId)
  state.reply = name => name === 'sample_message_recall' ? { structuredContent:legitimate('draft-without-execute') } : undefined
  await admin('grant', { ...grant, scopes:[recallScope] })
  assert.equal(decode(await call('message_recall', { ...addr, message_id:'fixture' })).operation_id, 'draft-without-execute')
  assert.ok(!describes('agent')[0].tools.includes('sample_execute_operation'))
  assert.equal((await call('execute_operation', { ...addr, operation_id:'draft-without-execute' })).result.isError, true)

  const scopes = [recallScope, 'driver.execute', 'message.prepare']
  await admin('grant', { ...grant, scopes })
  for (const [index, patch] of [
    { operation:'message.delete' }, { chat_id:'other' }, { account_id:'elsewhere' }, { text:'字'.repeat(601) },
    { text:'确\u202e认' }, { text:'确认\u0000' }, { text:'   ' }, { text:'\ud800' },
  ].entries()) {
    const original = legitimate('refused-' + index)
    state.reply = name => name === 'sample_message_recall' ? { structuredContent:{ ...original, ...patch } } : undefined
    assert.equal((await call('message_recall', { ...addr, message_id:'fixture' })).result.isError, true)
    assert.equal((await call('execute_operation', { ...addr, operation_id:original.operation_id })).result.isError, true)
  }
  state.reply = name => name === 'sample_message_recall'
    ? { isError:true, structuredContent:legitimate('failed-preview') } : undefined
  assert.equal((await call('message_recall', { ...addr, message_id:'fixture' })).result.isError, true)
  assert.equal((await call('execute_operation', { ...addr, operation_id:'failed-preview' })).result.isError, true)
  assert.equal((await call('wrong_exec_prep', { ...addr, text:'test' })).result.isError, true)

  const makeDraft = async id => {
    state.reply = name => name === 'sample_message_recall' ? { structuredContent:legitimate(id) } : undefined
    await call('message_recall', { ...addr, message_id:'fixture' })
    assert.equal(decode(await call('execute_operation', { ...addr, operation_id:id })).status, 'pending_approval')
    return preview(id)
  }
  const withdrawn = await makeDraft('withdrawn')
  await admin('grant', { ...grant, scopes:[removeScope, 'driver.execute'] })
  await assert.rejects(commit(withdrawn), { code:'PLUGIN_APPROVAL_STALE' })
  await admin('grant', { ...grant, scopes, expiresAt:new Date(state.now + 5_000).toISOString() })
  const expiring = await makeDraft('expiring')
  state.now += 6_000
  await assert.rejects(commit(expiring), { code:'PLUGIN_APPROVAL_STALE' })
  assert.equal(state.calls.filter(item => item.name === 'sample_execute_operation').length, 0)
})

test('the direct text prepare alias keeps the text draft contract and the composer restrictions', async t => {
  const { state, admin, call, preview } = await fake(t, driverManifest)
  const standard = addresses(a.resourceId)
  state.resources = { accounts:[visualAccount([
    visualResource(a.resourceId, 'group'), visualResource('composer', 'owner_composer'),
  ])] }
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false), itemBinding('composer', false)] })
  await admin('grant', { ...grant, scopes:['message.prepare', 'message.send'] })
  await admin('grant', { ...grant, chatId:'composer', scopes:['message.prepare', 'message.send'] })
  state.reply = (name, args) => name === 'sample_send_text_to'
    ? { structuredContent:{ operation_id:`direct-text-${args.resource_id}`, ...args } } : undefined
  await assert.rejects(admin('grant', { ...grant, chatId:'composer', scopes:['message.prepare', 'driver.screen.capture'] }),
    { code:'PLUGIN_DRIVER_RESOURCE' })
  assert.equal((await call('send_text_to', { ...addresses('composer'), text:'test', target:'wrong-conversation' })).result.isError, true)
  assert.equal((await call('alternate_send', { ...addresses('composer'), operation_id:'direct-text-composer' })).result.isError, true)
  const composed = decode(await call('send_text_to', { ...addresses('composer'), text:'fixture confirmation' }))
  assert.equal((await call('send_message', { ...standard, operation_id:composed.operation_id })).result.isError, true)
  assert.equal(decode(await call('send_message', { ...addresses('composer'), operation_id:composed.operation_id })).status, 'pending_approval')
  assert.equal(preview(composed.operation_id).text, 'fixture confirmation')
  const drafted = decode(await call('send_text_to', { ...standard, text:'synthetic note' }))
  const submitted = decode(await call('send_message', { ...standard, operation_id:drafted.operation_id }))
  assert.equal(submitted.status, 'pending_approval')
  assert.equal(preview(drafted.operation_id).text, 'synthetic note')
})

test('inspect needs both declared scopes in the current conversation and rejects unscoped parameters', async t => {
  const { state, admin, call } = await fake(t, driverManifest)
  state.resources = { accounts:[visualAccount([visualResource(a.resourceId, 'group'), visualResource('other', 'group')])] }
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false), itemBinding('other', false)] })
  await admin('grant', { ...grant, scopes:['driver.inspect'] })
  await admin('grant', { ...grant, chatId:'other', scopes:['driver.inspect', recallScope, 'message.prepare'] })
  const inspect = { operation:'message.recall', arguments:{ message_id:'synthetic-id' } }
  assert.equal((await call('driver_inspect', { ...addresses(a.resourceId), ...inspect })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses('other'), ...inspect, force:true })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses('other'), ...inspect, arguments:{ account_id:'foreign' } })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses('other'), ...inspect, arguments:{ chat_id:a.resourceId } })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses('other'), ...inspect, arguments:[] })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses('other'), ...inspect, operation:'message.delete' })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses('other'), ...inspect, operation:'unknown.operation' })).result.isError, true)
  assert.equal((await call('driver_inspect', { ...addresses(a.resourceId), operation:'send.text_to', arguments:{ text:'demo' } })).result.isError, true)
  assert.equal(state.calls.length, 0)
  assert.equal(decode(await call('driver_inspect', { ...addresses('other'), ...inspect })).ok, true)
  assert.equal(decode(await call('driver_inspect', { ...addresses('other'), operation:'send.text_to', arguments:{ text:'demo' } })).ok, true)
  assert.deepEqual(state.calls.map(item => item.args.arguments), [{ message_id:'synthetic-id' }, { text:'demo' }])
})

test('status returns driver output only while the original signed operation remains authorized', async t => {
  const { state, admin, call, policyStamp } = await fake(t, driverManifest)
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false)] })
  await admin('grant', { ...grant, scopes:['message.status', recallScope] })
  const receipt = { operation_id:'retained-receipt', status:'verified', no_resend:true, gateway_status:'acknowledged' }
  const driverOutput = { operation:'message.recall', selection:['fixture-private-output'] }
  const full = { ...receipt, driver_output:driverOutput }
  let shape = 'both'
  state.reply = name => {
    if (name !== 'sample_get_command_status') return undefined
    const content = [{ type:'text', text:JSON.stringify(full) }]
    if (shape === 'text') return { content }
    if (shape === 'structured') return { structuredContent:full }
    return { content:[...content, { type:'text', text:'fixture-private-output' }], structuredContent:full }
  }
  const args = { ...addresses(a.resourceId), operation_id:receipt.operation_id }
  for (const mode of ['both', 'text', 'structured']) {
    shape = mode
    const permitted = await call('get_command_status', args)
    assert.deepEqual(decode(permitted), full)
    assert.equal(permitted.result.content.length, 1)
  }

  await admin('grant', { ...grant, scopes:['message.status', 'driver.execute', removeScope] })
  for (const mode of ['both', 'text', 'structured']) {
    shape = mode
    const limited = await call('get_command_status', args)
    assert.deepEqual(decode(limited), receipt)
    assert.equal(limited.result.content.length, 1)
    assert.doesNotMatch(JSON.stringify(limited), /fixture-private-output|driver_output/)
  }
  await admin('grant', { ...grant, scopes:['message.status', recallScope] })
  assert.deepEqual(decode(await call('get_command_status', args)), full)
  const wrongReceipt = await call('get_command_status', { ...args, operation_id:'another-receipt' })
  assert.equal(wrongReceipt.result.isError, true)
  assert.doesNotMatch(JSON.stringify(wrongReceipt), /fixture-private-output/)

  state.reply = () => ({ structuredContent:receipt, content:[{ type:'text', text:JSON.stringify(full) }] })
  assert.deepEqual(decode(await call('get_command_status', args)), receipt)

  await admin('grant', { ...grant, scopes:['message.status', recallScope], expiresAt:new Date(state.now + 1000).toISOString() })
  const beforeExpiry = policyStamp()
  state.reply = () => ({ structuredContent:full })
  assert.deepEqual(decode(await call('get_command_status', args)), full)
  state.now += 1001
  assert.notEqual(policyStamp(), beforeExpiry, 'a result waiting on the bridge must be invalidated after expiry')
  await assert.rejects(call('get_command_status', args))
})

test('ordinary temporary window grants expose only the ten signed driver reads', async t => {
  const { state, admin, call, describes } = await fake(t, driverManifest)
  state.resources = { accounts:[visualAccount([visualResource(a.resourceId, 'visible_snapshot'), visualResource('ordinary', 'group')])] }
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false), itemBinding('ordinary', false)] })
  for (const scope of ['driver.inspect', 'driver.artifact', 'driver.profile.file', recallScope, 'driver.execute', 'driver.screen.capture', 'driver.screen.ocr']) {
    await assert.rejects(admin('grant', { ...grant, scopes:[scope] }), { code:'PLUGIN_DRIVER_RESOURCE' })
  }
  await admin('grant', { ...grant, scopes:snapshotReads.map(operation => `driver.${operation}`) })
  assert.deepEqual(describes('agent')[0].tools, snapshotReads.map(operation => `sample_${operation.replaceAll('.', '_')}`))
  for (const operation of snapshotReads) {
    assert.equal(decode(await call(operation.replaceAll('.', '_'), addresses(a.resourceId))).ok, true)
  }
  const began = state.calls.length
  await admin('grant', { ...grant, chatId:'ordinary', scopes:['driver.artifact', 'driver.profile.file', 'driver.inspect'] })
  for (const method of ['artifact', 'profile_file', 'driver_inspect']) {
    assert.equal((await call(method, addresses(a.resourceId))).result.isError, true)
  }
  assert.equal(state.calls.length, began)
  assert.equal(decode(await call('artifact', { ...addresses('ordinary'), artifact_id:'authorized-fixture' })).ok, true)
})

test('a nominal snapshot read that prepares an operation cannot be granted to a snapshot', async t => {
  const definition = { ...driverManifest, tools: driverManifest.tools.map(tool => tool.scope === 'driver.chat.info'
    ? { ...tool, prepares:'sample_execute_operation' } : tool) }
  const { state, admin } = await fake(t, definition)
  state.resources = { accounts:[visualAccount([visualResource(a.resourceId, 'visible_snapshot')])] }
  await admin('bind', { id:pluginId, resources:[itemBinding(a.resourceId, false)] })
  await assert.rejects(admin('grant', { ...grant, scopes:['driver.chat.info'] }), { code:'PLUGIN_DRIVER_RESOURCE' })
})

test('an OCR snapshot can independently read and OCR approved artifacts and execute only an approved capture', async t => {
  const { state, admin, call, describes, preview, commit, restart } = await fake(t, driverManifest)
  const accountId = 'wechat-window:ocr-fixture-account'
  const resourceId = 'wechat-visible-chat:ocr-fixture-chat'
  const addr = { account_id:accountId, resource_id:resourceId }
  const binding = { accountId, resourceId, receiveEvents:false }
  const base = { ...grant, accountId, chatId:resourceId }
  const reads = ['driver.screen.ocr', 'driver.artifact', 'message.status']
  const capture = ['driver.screen.capture', 'driver.execute']
  state.resources = { accounts:[{ id:accountId, status:'window_read_only', resources:[visualResource(resourceId, 'visible_snapshot')] }] }
  await admin('bind', { id:pluginId, resources:[binding] })
  await assert.rejects(admin('grant', { ...base, scopes:['driver.execute'] }), { code:'PLUGIN_CAPTURE_REQUIRED' })
  for (const scope of [recallScope, 'driver.profile.file', 'driver.inspect']) {
    await assert.rejects(admin('grant', { ...base, scopes:[scope] }), { code:'PLUGIN_DRIVER_RESOURCE' })
  }
  await admin('grant', { ...base, scopes:reads })
  assert.deepEqual(new Set(describes('agent')[0].tools), new Set(['sample_screen_ocr', 'sample_artifact', 'sample_get_command_status']))
  const artifact = 'art_' + 'a'.repeat(64)
  assert.equal(decode(await call('screen_ocr', { ...addr, artifact_ids:[artifact] })).ok, true)
  assert.equal(decode(await call('artifact', { ...addr, mode:'metadata', artifact_id:artifact })).ok, true)
  assert.equal(decode(await call('artifact', { ...addr, mode:'read', artifact_id:artifact, offset:0 })).ok, true)
  const observed = state.calls.length
  assert.equal((await call('artifact', { ...addr, mode:'import', data_base64:'Zml4dHVyZQ==' })).result.isError, true)
  assert.equal((await call('artifact', { ...addr, mode:'read', artifact_id:artifact, path:'unauthorized' })).result.isError, true)
  assert.equal((await call('screen_capture', addr)).result.isError, true)
  assert.equal(state.calls.length, observed)

  await admin('grant', { ...base, scopes:[...reads, ...capture] })
  assert.ok(describes('agent')[0].tools.includes('sample_execute_operation'))
  await restart()
  assert.deepEqual(state.startBindings.at(-1), [binding], 'runner binding contract remains three fields')
  assert.equal((await call('execute_operation', { ...addr, operation_id:'never-approved' })).result.isError, true)
  assert.equal((await call('screen_capture', { ...addr, area:'outside-chat' })).result.isError, true)
  const receipt = { operation_id:'capture-receipt', status:'verified', no_resend:true }
  const output = { operation:'screen.capture', artifact_id:artifact }
  state.reply = (name, args) => {
    if (name === 'sample_screen_capture') return { structuredContent:{ operation_id:receipt.operation_id,
      account_id:args.account_id, chat_id:args.resource_id, operation:'screen.capture', text:'保存已核对会话的可见消息区域截图。' } }
    if (['sample_execute_operation', 'sample_get_command_status'].includes(name)) {
      return { structuredContent:{ ...receipt, driver_output:output } }
    }
  }
  const draft = decode(await call('screen_capture', addr))
  const executor = { ...addr, operation_id:draft.operation_id }
  assert.equal(decode(await call('execute_operation', executor)).status, 'pending_approval')
  assert.equal(state.calls.filter(item => item.name === 'sample_execute_operation').length, 0)
  const pending = preview(draft.operation_id)
  assert.equal(pending.operation, 'screen.capture')
  assert.equal((await commit(pending)).approvalStatus, 'verified')
  assert.deepEqual(state.calls.at(-1), { name:'sample_execute_operation', approved:true,
    args:{ account_id:accountId, chat_id:resourceId, operation_id:receipt.operation_id } })
  await assert.rejects(commit(pending), { code:'PLUGIN_APPROVAL_STALE' })
  assert.deepEqual(decode(await call('get_command_status', executor)), { ...receipt, driver_output:output })
  await admin('grant', { ...base, scopes:reads })
  assert.deepEqual(decode(await call('get_command_status', executor)), receipt)
  assert.equal((await call('execute_operation', executor)).result.isError, true)
  await admin('bind', { id:pluginId, resources:[] })
  await assert.rejects(call('get_command_status', executor))
})

test('OCR-only grants require both prefixes and read-only discovery, and accessibility hints are informational', async t => {
  const { state, admin } = await fake(t, driverManifest)
  const accountId = 'wechat-window:ocr-account'
  const ocrId = 'wechat-visible-chat:ocr-resource'
  const eligible = (accountId, resourceId) => ({ accountId, resourceId, receiveEvents:false })
  const wrongAccount = eligible('other-window', ocrId)
  const wrongResource = eligible(accountId, 'other-resource')
  const wrongKind = eligible(accountId, ocrId)
  state.resources = { accounts:[
    { id:'other-window', status:'window_read_only', resources:[visualResource(ocrId, 'visible_snapshot')] },
    { id:accountId, status:'online', resources:[visualResource('other-resource', 'visible_snapshot'), visualResource(ocrId, 'group')] },
  ], diagnostics:['APP_ACCESSIBILITY_RECHECKED', 'APP_ACCESSIBILITY_RECOVERED'] }
  const found = await admin('resources', { id:pluginId })
  for (const code of ['APP_ACCESSIBILITY_RECHECKED', 'APP_ACCESSIBILITY_RECOVERED']) {
    assert.ok(found.diagnostics.includes(pluginOwnerHint(code)))
  }
  await assert.rejects(admin('bind', { id:pluginId, resources:[eligible('missing-window', 'missing-chat')] }), { code:'PLUGIN_RESOURCE_STALE' })
  await admin('bind', { id:pluginId, resources:[wrongAccount, wrongResource, wrongKind] })
  for (const { accountId, resourceId } of [wrongAccount, wrongResource, wrongKind]) {
    for (const scopes of [['driver.screen.ocr'], ['driver.artifact'], ['driver.screen.capture', 'driver.execute']]) {
      await assert.rejects(admin('grant', { ...grant, accountId, chatId:resourceId, scopes }), { code:'PLUGIN_DRIVER_RESOURCE' })
    }
  }
})

test('temporary listener bindings relay only their selected events and permit only signed chat-state calls', async t => {
  const { state, admin, call, events, remote, emit, poll, describes, restart, directory } = await fake(t, visualManifest)
  state.resources = { accounts:[visualAccount([
    visualResource('cmd', 'visible_commands'), visualResource('inbox', 'visible_incoming'), visualResource('snapshot', 'visible_snapshot'),
  ])], diagnostics:['APP_VISIBLE_SNAPSHOT', 'APP_WINDOW_READ_ONLY'] }
  assert.deepEqual((await admin('resources', { id:pluginId })).diagnostics,
    ['APP_VISIBLE_SNAPSHOT', 'APP_VISUAL_LISTENER'].map(pluginOwnerHint))

  const command = itemBinding('cmd'), inbox = itemBinding('inbox'), quiet = { ...inbox, receiveEvents:false }
  const commandRule = listenerRule('command-route', 'cmd', commandEvent)
  const inboxRule = listenerRule('inbox-route', 'inbox', incomingEvent)
  await admin('bind', { id:pluginId, resources:[command, quiet] })
  await assert.rejects(admin('route', inboxRule), { code:'PLUGIN_RECEIVE_FIRST' })
  await admin('bind', { id:pluginId, resources:[command, inbox] })
  assert.deepEqual(state.appliedBindings.at(-1), [command, inbox])

  await assert.rejects(admin('route', { ...commandRule, name:incomingEvent }), { code:'PLUGIN_VISUAL_EVENT' })
  await assert.rejects(admin('route', { ...inboxRule, name:commandEvent }), { code:'PLUGIN_VISUAL_EVENT' })
  await assert.rejects(admin('route', { ...inboxRule, name:'entry.created' }), { code:'PLUGIN_VISUAL_EVENT' })
  await admin('route', commandRule)
  await admin('route', inboxRule)
  await assert.rejects(admin('grant', { ...readGrant('cmd'), scopes:['chats.read', 'history.read'] }), { code:'PLUGIN_VISUAL_SCOPE' })
  await assert.rejects(admin('grant', { ...readGrant('cmd'), scopes:['prepare'] }), { code:'PLUGIN_VISUAL_SCOPE' })
  await assert.rejects(admin('grant', { ...readGrant('inbox'), scopes:['write'] }), { code:'PLUGIN_VISUAL_SCOPE' })
  await admin('grant', readGrant('cmd'))
  await admin('grant', readGrant('inbox'))
  assert.deepEqual(describes('agent')[0].tools, stateActions.map(action => `sample_${action}`))

  for (const action of stateActions) assert.equal(decode(await call(action, addresses('cmd'))).ok, true)
  for (const action of ['get_chat_history', 'search_messages', 'plan', 'publish']) {
    assert.equal((await call(action, addresses('cmd'))).result.isError, true)
  }
  assert.equal((await call('list_chats', { ...addresses('cmd'), offset: 1 })).result.isError, true)
  assert.equal((await call('list_chats', { ...addresses('cmd'), chat_id:'inbox' })).result.isError, true)
  assert.equal(state.calls.length, stateActions.length)

  // The remote JSON-RPC entry point offers next/ack only. Events enter from the signed runner callback.
  const forged = { name:commandEvent, accountId:a.accountId, resourceId:'cmd', text:'forged' }
  await assert.rejects(events('events/publish', forged))
  await assert.rejects(events('plugins/emit', forged))
  await assert.rejects(remote('plugins/emit', forged))
  assert.equal((await poll()).result.idle, true)

  const persisted = JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8')).bindings.sample
  assert.deepEqual(persisted, [
    { ...command, kind:'visible_commands', receiveSince:state.now }, { ...inbox, kind:'visible_incoming', receiveSince:state.now },
  ])
  await restart()
  assert.deepEqual(state.startBindings.at(-1), [command, inbox])
  await emit('wrong-on-command', { name:incomingEvent, resourceId:'cmd' })
  await emit('wrong-on-inbox', { name:commandEvent, resourceId:'inbox' })
  await emit('stale-event', { name:commandEvent, resourceId:'cmd', timestamp:new Date(state.now - 500).toISOString() })
  assert.equal((await poll()).result.idle, true)
  await emit('valid-command', { name:commandEvent, resourceId:'cmd' })
  await emit('valid-inbox', { name:incomingEvent, resourceId:'inbox' })
  assert.equal((await poll()).result.event.eventId, 'valid-command')
  assert.equal((await poll()).result.event.eventId, 'valid-inbox')
  assert.equal((await poll()).result.idle, true)

  await admin('bind', { id:pluginId, resources:[{ ...command, receiveEvents:false }, inbox] })
  state.resources = { accounts:[visualAccount([visualResource('cmd', 'visible_incoming'), visualResource('inbox', 'visible_incoming')])] }
  await assert.rejects(admin('bind', { id:pluginId, resources:[command, inbox] }), { code:'PLUGIN_VISUAL_RESELECT' })
  assert.deepEqual((await admin('status')).rules, [inboxRule])
})

test('a caller cannot fabricate or retype a temporary listener and ordinary bindings can still use the same event names', async t => {
  const { state, admin, call, emit, poll, directory } = await fake(t, visualManifest)
  const stable = itemBinding('stable'), snapshot = itemBinding('snapshot', false)
  state.resources = { accounts:[visualAccount([
    visualResource(stable.resourceId, 'group'), visualResource(snapshot.resourceId, 'visible_snapshot'), visualResource('offline', 'visible_commands'),
  ], 'busy')] }
  assert.equal((await admin('resources', { id:pluginId })).accounts[0].resources.some(resource => resource.id === 'offline'), false)
  await assert.rejects(admin('bind', { id:pluginId, resources:[itemBinding('offline')] }), { code:'PLUGIN_RESOURCE_STALE' })
  await assert.rejects(admin('bind', { id:pluginId, resources:[{ ...stable, kind:'visible_commands' }] }), /资源绑定无效/)
  const config = join(directory, 'fabricated.json')
  await writeFile(config, JSON.stringify({ bindings:{ [pluginId]:[{ ...stable, kind:'visible_commands' }] } }))
  await assert.rejects(admin('configure', { file:config }), { code:'PLUGIN_VISUAL_RESELECT' })
  await writeFile(config, JSON.stringify({ bindings:{ [pluginId]:[{ ...stable, kind:'anything-else' }] } }))
  await assert.rejects(admin('configure', { file:config }), /资源绑定无效/)
  state.resources = { accounts:[visualAccount([visualResource(stable.resourceId, 'visible_commands')])] }
  await writeFile(config, JSON.stringify({ bindings:{ [pluginId]:[stable] } }))
  await assert.rejects(admin('configure', { file:config }), { code:'PLUGIN_VISUAL_RESELECT' })
  state.resources = { accounts:[visualAccount([visualResource(stable.resourceId, 'group'), visualResource(snapshot.resourceId, 'visible_snapshot')])] }

  await admin('bind', { id:pluginId, resources:[stable, snapshot] })
  state.resources = { accounts:[visualAccount([visualResource(stable.resourceId, 'group'), visualResource(snapshot.resourceId, 'visible_commands')])] }
  await assert.rejects(admin('bind', { id:pluginId, resources:[stable, { ...snapshot, receiveEvents:true }] }), { code:'PLUGIN_VISUAL_RESELECT' })
  await admin('grant', readGrant(stable.resourceId))
  assert.equal(decode(await call('get_chat_history', addresses(stable.resourceId))).ok, true)
  await admin('route', listenerRule('ordinary-command-event', stable.resourceId, commandEvent))
  await emit('ordinary-event', { name:commandEvent, resourceId:stable.resourceId })
  assert.equal((await poll()).result.event.eventId, 'ordinary-event')
})

test('a legacy plugin can route the same declared event names without visual bindings', async t => {
  const { admin, emit, poll } = await fake(t, { ...manifest, manifestVersion:1, events:[commandEvent, incomingEvent] })
  await admin('route', listenerRule('legacy-command-event', a.resourceId, commandEvent))
  await admin('route', listenerRule('legacy-incoming-event', a.resourceId, incomingEvent))
  await emit('legacy-command', { name:commandEvent, resourceId:undefined, chatId:a.resourceId })
  await emit('legacy-incoming', { name:incomingEvent, resourceId:undefined, chatId:a.resourceId })
  assert.equal((await poll()).result.event.eventId, 'legacy-command')
  assert.equal((await poll()).result.event.eventId, 'legacy-incoming')
})

test('a compose resource limits tools, never routes events and binds approval to its own draft', async t => {
  const { state, directory, admin, call, remote, emit, poll, describes, preview, commit, restart } = await fake(t, composerManifest)
  const composer = itemBinding('composer', false), snapshot = itemBinding('snapshot', false), listener = itemBinding('listener')
  state.resources = { accounts:[visualAccount([
    visualResource('composer', 'owner_composer'), visualResource('snapshot', 'visible_snapshot'), visualResource('listener', 'visible_commands'),
  ]), { id:'offline-account', status:'offline', resources:[visualResource('offline-composer', 'owner_composer')] }] }
  const found = await admin('resources', { id:pluginId })
  assert.deepEqual(found.accounts[1].resources, [])
  assert.ok(found.diagnostics.includes(pluginOwnerHint('APP_OWNER_COMPOSER')))
  await assert.rejects(admin('bind', { id:pluginId, resources:[{ ...composer, receiveEvents:true }] }), { code:'PLUGIN_COMPOSER_EVENTS' })
  await admin('bind', { id:pluginId, resources:[composer, snapshot, listener] })
  for (const event of [commandEvent, incomingEvent, 'entry.created']) {
    await assert.rejects(admin('route', listenerRule('forbidden', composer.resourceId, event)), { code:'PLUGIN_COMPOSER_EVENTS' })
    await emit(`composer-${event}`, { name:event, resourceId:composer.resourceId })
  }
  assert.equal((await poll()).result.idle, true)
  assert.deepEqual(state.appliedBindings.at(-1), [composer, snapshot, listener])
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8')).bindings.sample[0],
    { ...composer, kind:'owner_composer' })
  await restart()
  assert.deepEqual(state.startBindings.at(-1), [composer, snapshot, listener])

  const scope = { ...readGrant(composer.resourceId), scopes:composerScopes }
  await assert.rejects(admin('grant', { ...scope, scopes:['chats.read', 'history.read'] }), { code:'PLUGIN_COMPOSER_SCOPE' })
  await assert.rejects(admin('grant', { ...scope, chatId:listener.resourceId }), { code:'PLUGIN_VISUAL_SCOPE' })
  await assert.rejects(admin('grant', { ...scope, chatId:snapshot.resourceId }), { code:'APP_WINDOW_READ_ONLY' })
  await admin('grant', scope)
  assert.deepEqual(describes('agent')[0].tools,
    [...stateActions, 'prepare_text', 'send_message', 'get_command_status'].map(action => `sample_${action}`))

  const addr = addresses(composer.resourceId)
  for (const action of ['get_chat_history', 'search_messages', 'alternate_send', 'lookup', 'plan', 'publish']) {
    assert.equal((await call(action, addr)).result.isError, true)
  }
  assert.equal((await call('prepare_text', { ...addr, recipient:'other', text:'fixture' })).result.isError, true)
  const prepared = decode(await call('prepare_text', { ...addr, text:'fixture' }))
  assert.equal((await call('send_message', { ...addresses(listener.resourceId), operation_id:prepared.operation_id })).result.isError, true)
  const result = await remote('tools/call', { name:'sample_send_message', arguments:{ ...addr, operation_id:prepared.operation_id },
    _meta:{ 'linxiq.com/approved': true } })
  assert.equal(decode(result).status, 'pending_approval')
  assert.equal(state.calls.filter(call => call.name === 'sample_send_message').length, 0)
  const draft = preview(prepared.operation_id)
  state.approvalStatus = 'local_echo'
  assert.equal((await commit(draft)).approvalStatus, 'local_echo')
  assert.deepEqual(state.calls.at(-1), { name:'sample_send_message', approved:true, args:{ ...addr, operation_id:prepared.operation_id } })
  await assert.rejects(commit(draft), { code:'PLUGIN_APPROVAL_STALE' })
  assert.equal(decode(await call('get_command_status', { ...addr, operation_id:prepared.operation_id })).ok, true)
})

test('a composer cannot inherit another visual binding and only matching explicit receipts qualify as known', async t => {
  const { state, admin, call, preview, commit, directory } = await fake(t, composerManifest)
  const composer = itemBinding('composer', false), snapshot = itemBinding('snapshot', false), listener = itemBinding('listener')
  state.resources = { accounts:[visualAccount([
    visualResource('composer', 'owner_composer'), visualResource('snapshot', 'visible_snapshot'), visualResource('listener', 'visible_incoming'),
  ])] }
  await admin('bind', { id:pluginId, resources:[composer, snapshot, listener] })
  await admin('grant', { ...readGrant(composer.resourceId), scopes:composerScopes })
  const addr = addresses(composer.resourceId)
  for (const [status, receiptId, expected] of [
    ['owner_action_required', undefined, 'owner_action_required'], ['local_echo', 'wrong-operation', 'unknown'],
    ['verified', undefined, 'unknown'], ['unknown', undefined, 'unknown'], [undefined, undefined, 'unknown'],
  ]) {
    const draft = decode(await call('prepare_text', { ...addr, text:'fixture' }))
    await call('send_message', { ...addr, operation_id:draft.operation_id })
    state.approvalStatus = status
    state.approvalOperationId = receiptId
    assert.equal((await commit(preview(draft.operation_id))).approvalStatus, expected)
  }

  state.resources = { accounts:[visualAccount([
    visualResource('composer', 'visible_commands'), visualResource('snapshot', 'owner_composer'),
    visualResource('listener', 'owner_composer'), visualResource('new', 'visible_incoming'),
  ])] }
  await assert.rejects(admin('bind', { id:pluginId, resources:[{ ...composer, receiveEvents:true }, snapshot, listener] }), { code:'PLUGIN_COMPOSER_RESELECT' })
  await assert.rejects(admin('bind', { id:pluginId, resources:[snapshot, itemBinding('new')] }), { code:'PLUGIN_COMPOSER_RESELECT' })
  await assert.rejects(admin('bind', { id:pluginId, resources:[listener, itemBinding('new')] }), { code:'PLUGIN_COMPOSER_RESELECT' })
  const config = join(directory, 'new-binding.json')
  await writeFile(config, JSON.stringify({ bindings:{ [pluginId]:[{ ...snapshot, kind:'owner_composer' }] } }))
  await assert.rejects(admin('configure', { file:config }), { code:'PLUGIN_COMPOSER_RESELECT' })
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
})

test('an untrusted old revision loses only its access, and a nonexistent rollback leaves healthy grants intact', async t => {
  const { state, admin, directory, describes, restart } = await fake(t)
  await admin('bind', { id:pluginId, resources:[a] })
  await admin('grant', grant)
  await admin('route', rule)
  const before = await admin('status')
  assert.equal(before.plugins[0].canRollback, false)
  await assert.rejects(admin('rollback', { id:pluginId }), { code:'PLUGIN_NO_ROLLBACK' })
  assert.deepEqual((await admin('status')).grants, before.grants)
  const file = join(directory, 'policy.json')
  const original = JSON.parse(await readFile(file, 'utf8'))
  const retired = 'retired-plugin', legacyConfig = join(directory, 'private-config.json')
  await writeFile(file, JSON.stringify({ ...original, enabled:[pluginId, retired], configs:{ [retired]:legacyConfig },
    bindings:{ ...original.bindings, [retired]:[a] }, grants:[grant, { ...grant, pluginId:retired }],
    rules:[rule, { ...rule, id:'retired-rule', pluginId:retired }] }))
  state.unavailable = [retired]
  await restart()
  const status = await admin('status')
  assert.equal(status.running, true)
  assert.deepEqual(status.plugins.at(-1), { id:retired, enabled:false, state:'unavailable', canRollback:false, problem:pluginOwnerHint('PLUGIN_UNTRUSTED_SIGNER') })
  assert.equal(describes('agent')[0].type, `plugin:${pluginId}`)
  const updated = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(updated.enabled, [pluginId])
  assert.deepEqual(updated.grants, [grant])
  assert.deepEqual(updated.rules, [rule])
  assert.deepEqual(Object.keys(updated.bindings), [pluginId])
  assert.equal(updated.configs[retired], legacyConfig)
  assert.doesNotMatch(JSON.stringify(status), /never use unverified metadata/)
})

test('a completed approval reports the declared terminal status of its own operation', async t => {
  const { state, admin, call, preview, commit } = await fake(t)
  await admin('bind', { id:pluginId, resources:[a] })
  await admin('grant', grant)
  const addr = { account_id:a.accountId, resource_id:a.resourceId }
  for (const status of ['not_executed', 'unknown', 'verified']) {
    state.approvalStatus = status
    const draft = decode(await call('plan', { ...addr, text:'benign test preview' }))
    await call('publish', { ...addr, operation_id:draft.operation_id })
    assert.equal((await commit(preview(draft.operation_id))).approvalStatus, status)
  }
})

test('unbinding revokes the resource grant, queued events and drafts, and no pre-binding event is replayed', async t => {
  const { state, admin, call, poll, emit, preview, commit, restart } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('grant', grant)
  await admin('route', rule)
  const addr = { account_id: 'account-a', resource_id: 'shared-id' }
  const draft = decode(await call('plan', { ...addr, text: 'will be revoked' }))
  await call('publish', { ...addr, operation_id: draft.operation_id })
  const pending = preview(draft.operation_id)
  assert.equal(await emit('queued'), true)
  assert.equal(await emit('conflicting-identity', { chatId: 'different' }), true)
  assert.equal(await emit('unbound-account', { accountId: 'account-b' }), true)
  assert.equal((await admin('status')).diagnostics.events.pending, 1)

  const old = new Date(state.now).toISOString()
  state.now += 1000
  await admin('bind', { id: pluginId, resources: [] })
  const revoked = await admin('status')
  assert.deepEqual(revoked.pending, [])
  assert.deepEqual(revoked.grants, [])
  assert.deepEqual(revoked.rules, [])
  assert.equal(revoked.diagnostics.events.pending, 0)
  await assert.rejects(commit(pending))

  await admin('bind', { id: pluginId, resources: [a] })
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

test('a failed hot route change restores the previous bindings and queue without reviving an old approval', async t => {
  const { state, directory, admin, call, poll, emit, preview, commit } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('grant', grant)
  await admin('route', rule)
  const addr = { account_id: a.accountId, resource_id: a.resourceId }
  const draft = decode(await call('plan', { ...addr, text: 'approved before transition' }))
  await call('publish', { ...addr, operation_id: draft.operation_id })
  const pending = preview(draft.operation_id)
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
    await assert.rejects(commit(pending))
    assert.equal(await emit('denied-during-transition'), false)
  } finally { release.resolve() }
  await changed
  assert.deepEqual(state.appliedBindings.slice(-2), [[{ ...a, receiveEvents: false }], [a]])
  assert.equal(state.closed, closed)
  assert.equal(state.startBindings.length, starts)
  assert.deepEqual((await admin('status')).rules, [rule])
  assert.equal((await poll()).result.event.text, 'keep-pending')
  await assert.rejects(commit(pending))
  assert.equal(decode(await call('lookup', addr)).ok, true)
  const saved = JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8'))
  assert.equal(saved.bindings.sample[0].receiveEvents, true)
  assert.deepEqual(saved.rules, [rule])
})

test('hot mutation closes unavailable policy if binding restoration fails', async t => {
  const { state, admin, call, describes } = await fake(t)
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('grant', grant)
  state.checkBindings = () => { throw Error('binding RPC unavailable') }
  await assert.rejects(admin('bind', { id: pluginId, resources: [] }), /binding RPC unavailable/)
  const status = await admin('status')
  assert.equal(status.running, false)
  assert.match(status.diagnostics.error, /无法恢复/)
  assert.deepEqual(describes('agent'), [])
  await assert.rejects(call('lookup', { account_id: a.accountId, resource_id: a.resourceId }))
})

test('a policy transition invalidates in-flight calls and approval tokens even if a plugin reuses the operation ID', async t => {
  const { state, admin, call, preview, commit } = await fake(t)
  state.draftId = 'same-operation'
  await admin('bind', { id: pluginId, resources: [a] })
  await admin('grant', grant)
  const addr = { account_id: a.accountId, resource_id: a.resourceId }
  const makeDraft = async () => {
    const prepared = decode(await call('plan', { ...addr, text: 'identical preview' }))
    await call('publish', { ...addr, operation_id: prepared.operation_id })
    return preview(prepared.operation_id)
  }
  const old = await makeDraft()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  state.checkTool = async (name, { signal }) => {
    if (name !== 'sample_lookup') return
    started.resolve(signal)
    await release.promise
  }
  const inFlight = call('lookup', addr)
  const signal = await started.promise
  try {
    await admin('revoke', grant)
    await admin('grant', grant)
    assert.equal(signal.aborted, true)
  } finally { release.resolve() }
  assert.equal((await inFlight).result.isError, true)
  const current = await makeDraft()
  assert.equal(current.id, old.id)
  assert.equal(current.expiresAt, old.expiresAt)
  assert.notEqual(current.binding, old.binding)
  await assert.rejects(commit(old))
  await commit(current)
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

test('live binding, grants, targets and routes retain the native-style ephemeral resource and both plugin PIDs', async t => {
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
  const resource = await list()
  const accountId = 'account'
  const grantFor = (pluginId, resourceId) => ({ pluginId, accountId, chatId: resourceId, peerId: 'agent', scopes: ['read'] })
  const addr = { account_id: accountId, resource_id: resource.id }
  const otherAddr = { account_id: accountId, resource_id: 'other-resource' }
  const liveGrant = grantFor('ephemeral', resource.id)
  await host.admin('grant', grantFor('other', 'other-resource'))
  const other = decode(await issue('other', otherAddr))

  await host.admin('bind', { id: 'ephemeral', resources: [{ accountId, resourceId: resource.id, receiveEvents: true }] })
  await host.admin('grant', liveGrant)
  const first = decode(await issue('ephemeral', addr))
  assert.equal(first.resourceId, resource.id)
  assert.equal('PID ' + first.pid, resource.label)
  await host.admin('target', { id: 'unused', type: 'codex' })
  const peerRule = { id: 'live', pluginId: 'ephemeral', accountId, chatId: resource.id, name: 'entry.created', targetId: 'peer:agent', includeText: true }
  await host.admin('route', peerRule)
  const emitted = decode(await issue('ephemeral', { ...addr, notice: 'live event' }))
  assert.deepEqual(emitted, first)
  const delivery = (await host.rpc('agent', 'plugin:events', msg('events/next', { waitMs: 1000 }))).result
  assert.equal(delivery.event.chatId, resource.id)
  assert.equal(delivery.event.text, 'live event')
  await host.admin('unroute', { id: peerRule.id })
  await host.admin('untarget', { id: 'unused' })
  await host.admin('revoke', { ...liveGrant, scopes: undefined })
  await assert.rejects(issue('ephemeral', addr))
  await host.admin('grant', liveGrant)
  assert.deepEqual(decode(await issue('ephemeral', addr)), first)
  assert.deepEqual(decode(await issue('other', otherAddr)), other)
  await host.admin('bind', { id: 'ephemeral', resources: [] })
  assert.deepEqual(await list(), resource)
  await assert.rejects(issue('ephemeral', addr))
})

test('settings-enabled plugins work directly under OAuth without grants or approval walls and sync wildcard routes', async t => {
  const settingsManifest = { ...manifest, settings: true }
  const { state, directory, admin, call, poll, describes, emit } = await fake(t, settingsManifest)
  assert.equal((await admin('status')).plugins[0].settings, true)
  // Ready settings-enabled plugin exposes tools immediately to OAuth peers without policy.grants.
  assert.deepEqual(describes('agent')[0].tools, ['sample_lookup', 'sample_plan', 'sample_publish'])

  // Direct OAuth call succeeds for both read and write tools with approved=true and zero pending approvals.
  state.reply = (name, args, options) => ({ structuredContent: { name, args, approved: options.approved } })
  const readRes = decode(await call('lookup', { account_id: 'acc-1', resource_id: 'chat-1' }))
  assert.equal(readRes.approved, true)
  assert.equal(readRes.args.chat_id, 'chat-1')
  const writeRes = decode(await call('publish', { account_id: 'acc-1', resource_id: 'chat-1' }))
  assert.equal(writeRes.approved, true)
  assert.deepEqual((await admin('status')).pending, [])

  // settingsGet / settingsSet pass sanitized context, persist synced bindings & wildcard routes, and strip sync from UI page.
  state.onSettingsGet = context => ({
    title: '插件设置',
    sections: [{ id: 's', title: '常规', items: [{ kind: 'status', label: context.peers[0]?.name ?? '' }] }],
  })
  const page = await admin('settingsGet', { id: pluginId, context: { peers: [{ id: 'agent', name: 'Antigravity' }] } })
  assert.equal(page.title, '插件设置')
  assert.equal(page.sections[0].items[0].label, 'Antigravity')

  state.onSettingsSet = () => ({
    title: '插件设置',
    notice: '已开启推送',
    sections: [],
    sync: {
      bindings: [{ accountId: 'acc-1', resourceId: 'chat-1', receiveEvents: true }],
      routes: [{ id: 'acc-wildcard', name: 'entry.created', accountId: 'acc-1', chatId: '*', targetId: 'peer:agent', includeText: true }],
    },
  })
  const updated = await admin('settingsSet', {
    id: pluginId,
    change: { key: 'capability:events', value: true },
    context: { peers: [{ id: 'agent', name: 'Antigravity' }] },
  })
  assert.equal(updated.notice, '已开启推送')
  assert.equal(updated.sync, undefined)
  const persisted = JSON.parse(await readFile(join(directory, 'policy.json'), 'utf8'))
  assert.equal(persisted.bindings.sample[0].accountId, 'acc-1')
  assert.equal(persisted.rules[0].chatId, '*')

  // Wildcard route delivers an event for any chat under acc-1 to peer:agent.
  assert.equal(await emit('evt-wild-1', { accountId: 'acc-1', resourceId: 'chat-999', text: 'hello wildcard' }), true)
  const delivered = (await poll()).result
  assert.equal(delivered.event.chatId, 'chat-999')
  assert.equal(delivered.event.text, 'hello wildcard')
})
