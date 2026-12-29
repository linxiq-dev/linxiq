import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('plugins.action maps install/update with packageUrl to staged sourceDir install and uninstall to remove', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'linxiq-plugin-ipc-test-'))
  try {
    const calls = []
    let stagedPath = ''
    let stagedBytes = null
    const payloadBytes = Buffer.from('LINXIQ-LXP1-TEST-BYTES')
    const host = {
      owner: async request => {
        calls.push(request)
        if (request.action === 'install') {
          stagedPath = request.params.sourceDir
          stagedBytes = readFileSync(stagedPath)
          return { ok: true, id: 'wechat', kept: true }
        }
        return { ok: true }
      },
    }
    const dispatch = createWebViewIpcDispatcher({
      getPluginHost: () => host,
      pathsApi: { resolvePaths: () => ({ dataDir }) },
      fetchPluginPackage: async url => {
        assert.equal(url, 'https://dev.linxiq.com/downloads/wechat-1.8.1.lxp')
        return new Response(payloadBytes, { status: 200, headers: { 'content-length': String(payloadBytes.length) } })
      },
    })

    // Upgrade (kept: true) downloads .lxp, installs via sourceDir, cleans up temp staging, does not re-enable unnecessarily
    const updated = await dispatch('plugins.action', {
      action: 'install',
      id: 'wechat',
      version: '1.8.1',
      packageUrl: 'https://dev.linxiq.com/downloads/wechat-1.8.1.lxp',
    })
    assert.deepEqual(updated, { ok: true, id: 'wechat', kept: true })
    assert.deepEqual(stagedBytes, payloadBytes)
    assert.equal(existsSync(stagedPath), false, 'staging .lxp file must be cleaned up after install')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'install')

    // Install without packageUrl falls back to installCatalog
    await dispatch('plugins.action', { action: 'install', id: 'wechat' })
    assert.deepEqual(calls[1], { action: 'installCatalog', params: { id: 'wechat' } })

    // Uninstall maps to host.owner({ action: 'remove' })
    await dispatch('plugins.action', { action: 'uninstall', id: 'wechat', clearData: true })
    assert.deepEqual(calls[2], { action: 'remove', params: { id: 'wechat' } })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
