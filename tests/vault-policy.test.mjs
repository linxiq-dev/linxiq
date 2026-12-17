import test from 'node:test'
import assert from 'node:assert/strict'
import { VaultDevices } from '../products/linxiq-computer/vault-devices.js'

test('vaultPolicy none skips directory review and notifications', async () => {
  let calls = 0
  const devices = new VaultDevices({ vaultPolicy: () => 'none', device: () => 'worker', vault: () => ({
    api: async () => { calls++; throw new Error('must not call vault') },
    isOpen: () => true,
    ready: async () => {},
    read: async () => ({ devices: {} }),
  }) })
  assert.deepEqual(await devices.review(), { confirmed: [], pending: [], skipped: true })
  devices.allowed = new Map()
  assert.equal((await devices.refusal({ deviceId: 'device', identityKey: 'key' }))?.code, 'PEER_NOT_CONFIRMED')
  assert.equal(calls, 0)
})

test('legacy vault policy remains on-demand', async () => {
  let calls = 0
  const devices = new VaultDevices({ device: () => 'owner', vault: () => ({
    api: async () => { calls++; return { devices: [] } },
    update: async (_id, merge) => merge(undefined),
    isOpen: () => false,
    ready: async () => {},
  }) })
  assert.deepEqual(await devices.review(), { confirmed: [], pending: [] })
  assert.equal(calls, 1)
})

test('none blocks both background handoff and local vault material; workers stay out of the owner approval queue', async () => {
  const { AccountVault } = await import('../products/linxiq-computer/vault.js')
  const vault = new AccountVault({ vaultPolicy: () => 'none', api: async () => assert.fail('no server call') })
  assert.equal((await vault.status()).open, false)
  await assert.rejects(vault.vaultKey(), { code: 'VAULT_NOT_ALLOWED' })
  await assert.rejects(vault.askHandoff(), { code: 'VAULT_NOT_ALLOWED' })
  const notifications = []
  const devices = new VaultDevices({ device: () => 'desktop', notify: item => notifications.push(item),
    vault: () => ({
      api: async () => ({ devices: [{ deviceId: 'new', vaultPolicy: 'none' }, { deviceId: 'explicit', vaultPolicy: 'on_demand' }] }),
      update: async (_, merge) => merge({ version: 1, devices: {} }),
    }) })
  assert.deepEqual((await devices.review()).pending, [])
  assert.deepEqual(notifications, [])
})
