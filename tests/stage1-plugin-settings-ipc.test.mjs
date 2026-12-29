import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ALLOWED_IPC_COMMANDS,
  createWebViewIpcDispatcher,
  validateIpcCommandPayload,
} from '../products/linxiq-computer/webview-bridge.js'

test('33-command allowlist exposes full plugin settings commands without allowing forged context', () => {
  assert.equal(ALLOWED_IPC_COMMANDS.length, 33)
  for (const cmd of ['plugins.settingsGet', 'plugins.settingsSet', 'plugins.settingsPoll']) {
    assert.ok(ALLOWED_IPC_COMMANDS.includes(cmd), `${cmd} must be allowlisted`)
  }

  assert.deepEqual(validateIpcCommandPayload('plugins.settingsGet', { id: 'wechat' }), { id: 'wechat' })
  assert.deepEqual(validateIpcCommandPayload('plugins.settingsPoll', { id: 'wechat' }), { id: 'wechat' })
  // WebView payload must never supply context.peers (event receivers are resolved server-side).
  assert.throws(() => validateIpcCommandPayload('plugins.settingsGet', { id: 'wechat', context: { peers: [] } }), { code: 'INVALID_PAYLOAD' })

  assert.deepEqual(
    validateIpcCommandPayload('plugins.settingsSet', { id: 'wechat', change: { key: 'capability:mod_group', value: true } }),
    { id: 'wechat', change: { key: 'capability:mod_group', value: true } },
  )
  assert.deepEqual(
    validateIpcCommandPayload('plugins.settingsSet', { id: 'wechat', change: { key: 'linxiq:use:0123456789abcdef01234567', value: true } }),
    { id: 'wechat', change: { key: 'linxiq:use:0123456789abcdef01234567', value: true } },
  )
  assert.deepEqual(
    validateIpcCommandPayload('plugins.settingsSet', { id: 'wechat', change: { key: 'peer-1', action: 'linxiq:revoke' } }),
    { id: 'wechat', change: { key: 'peer-1', action: 'linxiq:revoke' } },
  )
  assert.deepEqual(
    validateIpcCommandPayload('plugins.settingsSet', { id: 'wechat', change: { action: 'refresh' } }),
    { id: 'wechat', change: { action: 'refresh' } },
  )

  for (const bad of [
    {},
    { id: '../escape', change: { key: 'a', value: true } },
    { id: 'wechat', change: {} },
    { id: 'wechat', change: { value: true } },
    { id: 'wechat', change: { key: 'has space', value: true } },
    { id: 'wechat', change: { key: '', value: true } },
    { id: 'wechat', change: { key: 'a', value: { nested: true } } },
    { id: 'wechat', change: { key: 'a', value: 'x'.repeat(513) } },
    { id: 'wechat', change: { key: 'a', value: Number.NaN } },
    { id: 'wechat', change: { key: 'a', value: true, extra: 1 } },
    { id: 'wechat', change: { key: 'a', value: true }, context: { peers: [{ id: 'evil' }] } },
  ]) {
    assert.throws(() => validateIpcCommandPayload('plugins.settingsSet', bad), { code: 'INVALID_PAYLOAD' }, JSON.stringify(bad))
  }
})

test('settings IPC dispatcher passes complete pages untouched and injects real peers from host', async () => {
  const calls = []
  const fullPage = {
    title: '微信设置',
    subtitle: '完整插件设置页',
    actions: [{ id: 'refresh', label: '重新检测' }],
    sections: [
      { id: 'instances', title: '本机微信实例', items: [{ kind: 'toggle', key: 'instance:wechat-account:wxid_1', label: '实例', value: true }, { kind: 'toggle', key: 'report:wechat-account:wxid_1', label: '把新消息报告给灵栖', value: false }] },
      { id: 'account-abc', title: '账号内容（linxiq 管理）', items: [{ kind: 'toggle', key: `linxiq:use:${'a'.repeat(24)}`, label: '允许使用', value: true }, { kind: 'select', key: `linxiq:events:${'a'.repeat(24)}`, label: '事件交给', value: '', options: [{ value: '', label: '不接收' }, { value: 'peer:p1', label: 'Mac' }] }] },
      { id: 'tool_modules', title: '扩展模块', items: [
        { kind: 'toggle', key: 'capability:mod_contacts', label: '通讯录与好友管理', value: true },
        { kind: 'toggle', key: 'capability:mod_group', label: '群聊管理', value: true },
        { kind: 'toggle', key: 'capability:mod_moments', label: '朋友圈与收藏夹', value: true },
        { kind: 'toggle', key: 'capability:mod_ui', label: '窗口与侧栏导航控制', value: true },
      ] },
      { id: 'writers', title: '可以执行写操作的 Agent', items: [{ kind: 'button', key: 'peer-1', action: 'linxiq:revoke', label: 'Agent peer', badge: '收回' }] },
    ],
  }
  const host = {
    owner: async request => {
      calls.push(request)
      if (request.action === 'peers') return { items: [{ id: 'peer-1', name: 'Mac 本机' }, { id: 'peer-2', name: 'Agent 2' }] }
      return fullPage
    },
  }
  const dispatch = createWebViewIpcDispatcher({ getPluginHost: () => host })

  const got = await dispatch('plugins.settingsGet', { id: 'wechat' })
  assert.deepEqual(got, fullPage, 'host page sections must not be trimmed or filtered')
  assert.deepEqual(calls[0], { action: 'peers' })
  assert.equal(calls[1].action, 'settingsGet')
  assert.equal(calls[1].params.id, 'wechat')
  assert.deepEqual(calls[1].params.context.peers, [{ id: 'peer-1', name: 'Mac 本机' }, { id: 'peer-2', name: 'Agent 2' }])

  // settingsPoll maps to the host's settingsGet (polling when refreshPending).
  calls.length = 0
  await dispatch('plugins.settingsPoll', { id: 'wechat' })
  assert.equal(calls[1].action, 'settingsGet')

  // settingsSet forwards every change kind (host linxiq:, plugin capability:/instance:/report:, and action buttons).
  for (const change of [
    { key: `linxiq:events:${'a'.repeat(24)}`, value: 'peer:peer-1' },
    { key: 'peer-1', action: 'linxiq:revoke' },
    { key: 'instance:wechat-account:wxid_1', value: true },
    { key: 'report:wechat-account:wxid_1', value: true },
    { key: 'capability:mod_contacts', value: false },
    { action: 'wake' },
  ]) {
    calls.length = 0
    const saved = await dispatch('plugins.settingsSet', { id: 'wechat', change })
    assert.deepEqual(saved, fullPage)
    assert.equal(calls[1].action, 'settingsSet')
    assert.deepEqual(calls[1].params.change, change)
    assert.deepEqual(calls[1].params.context.peers.length, 2)
  }

  // Unavailable host surfaces an UNAVAILABLE error instead of a blank page.
  const missing = createWebViewIpcDispatcher({ getPluginHost: () => null })
  await assert.rejects(() => missing('plugins.settingsGet', { id: 'wechat' }), err => err.code === 'UNAVAILABLE')
})
