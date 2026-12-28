import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountVault } from '../products/linxiq-computer/vault.js'

test('AccountVault.ready provides the same status synchronization used by GuardVault', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-vault-ready-'))
  const calls = []
  try {
    const session = {}
    const vault = new AccountVault({
      file: join(dir, 'unused.json'),
      account: () => 'owner@example.com',
      server: () => 'https://example.com',
      session: () => session,
      vaultEnabled: () => true,
      keeper: {},
      api: async (method, path) => {
        calls.push([method, path])
        return { vaultEpoch: 0, userId: 'user-1', deviceId: 'device-1' }
      },
    })
    const status = await vault.ready()
    assert.deepEqual(calls, [['GET', '/api/v1/vault/status']])
    assert.equal(status.state, 'uninitialized')
    assert.equal(status.open, false)
    assert.equal(vault.identity.userId, 'user-1')
    assert.equal(vault.identity.deviceId, 'device-1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
