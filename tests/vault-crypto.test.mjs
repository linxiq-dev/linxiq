import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { open, openItem, seal, sealItem } from '../products/linxiq-computer/vault-crypto.js'
import { canonical } from '../products/linxiq-computer/vault.js'

// Route A deliberately has no password KDF or rescue-code tests here. The current
// cryptographic boundary is a random 256-bit master key plus AES-256-GCM binding.
test('a box opens only with its key and what it was sealed for', () => {
  const key = randomBytes(32), box = seal(key, Buffer.from('秘密'), 'item|a')
  assert.equal(open(key, box, 'item|a').toString(), '秘密')
  assert.throws(() => open(randomBytes(32), box, 'item|a'), { code: 'VAULT_DECRYPT_FAILED' })
  assert.throws(() => open(key, box, 'item|b'), { code: 'VAULT_DECRYPT_FAILED' })
  const changed = { ...box, ct: (box.ct.startsWith('A') ? 'B' : 'A') + box.ct.slice(1) }
  assert.throws(() => open(key, changed, 'item|a'), { code: 'VAULT_DECRYPT_FAILED' })
})

test('an item moved to another ID, key version, or epoch does not open', () => {
  const vaultKey = randomBytes(32), box = sealItem(vaultKey, { id: 'item-1', epoch: 1, keyVersion: 1 }, { fields: { TOKEN: 'fixture' } })
  assert.deepEqual(openItem(vaultKey, { id: 'item-1', epoch: 1 }, box), { fields: { TOKEN: 'fixture' } })
  assert.throws(() => openItem(vaultKey, { id: 'item-2', epoch: 1 }, box), { code: 'VAULT_DECRYPT_FAILED' })
  assert.throws(() => openItem(vaultKey, { id: 'item-1', epoch: 1 }, { ...box, epoch: 2 }), { code: 'VAULT_DECRYPT_FAILED' })
  assert.throws(() => openItem(vaultKey, { id: 'item-1', epoch: 1 }, { ...box, keyVersion: 2 }), { code: 'VAULT_DECRYPT_FAILED' })
})

test('canonical serialization is stable across object key order but not array order', () => {
  assert.equal(canonical({ b: 1, a: { d: [2, 1], c: 3 } }), canonical({ a: { c: 3, d: [2, 1] }, b: 1 }))
  assert.notEqual(canonical({ a: [1, 2] }), canonical({ a: [2, 1] }))
})
