import test from 'node:test'
import assert from 'node:assert/strict'
import { createWebViewIpcDispatcher } from '../products/linxiq-computer/webview-bridge.js'

test('local plugin list supports the pluginBridge owner facade', async () => {
  const calls = []
  const host = {
    owner: async request => {
      calls.push(request)
      if (request.action === 'status') return { plugins: [{ id: 'wechat', state: 'ready', enabled: true }] }
      return { ok: true }
    },
  }
  const dispatch = createWebViewIpcDispatcher({ getPluginHost: () => host })
  const listed = await dispatch('plugins.listLocal', {})
  assert.deepEqual(listed, { plugins: [{ id: 'wechat', state: 'ready', enabled: true }] })
  assert.deepEqual(calls, [{ action: 'status' }])

  await dispatch('plugins.action', { action: 'enable', id: 'wechat', version: '1.0.0' })
  assert.deepEqual(calls[1], { action: 'enable', params: { id: 'wechat', version: '1.0.0' } })
})

test('local plugin list keeps direct PluginHost compatibility', async () => {
  const dispatch = createWebViewIpcDispatcher({
    getPluginHost: () => ({ status: async () => ({ installed: [{ id: 'mail' }] }) }),
  })
  assert.deepEqual(await dispatch('plugins.listLocal', {}), { plugins: [{ id: 'mail' }] })
})
