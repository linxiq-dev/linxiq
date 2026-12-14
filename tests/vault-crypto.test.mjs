import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { checkKdf, deriveKeys, lockVaultKey, newKdf, newRescueCode, normalRescueCode, open, openItem, rescueKey, seal, sealItem, unlockVaultKey, KDF_DEFAULT } from '../products/linxiq-computer/vault-crypto.js'

const quick = { alg: 'argon2id', memoryKiB: 19456, iterations: 1, parallelism: 1, salt: 'c2FsdHNhbHRzYWx0c2FsdA' }

test('the password gives the same verifier and unlock key every time, apart from each other', async () => {
  const a = await deriveKeys('correct horse battery', quick), b = await deriveKeys('correct horse battery', quick)
  assert.equal(a.verifier, b.verifier)
  assert.deepEqual(a.unlockKey, b.unlockKey)
  assert.notEqual(a.verifier, a.unlockKey.toString('base64url'))
  assert.notEqual((await deriveKeys('correct horse batterz', quick)).verifier, a.verifier)
  assert.notEqual((await deriveKeys('correct horse battery', { ...quick, salt: 'b3RoZXJzYWx0b3RoZXJzYWx0' })).verifier, a.verifier)
  // A known answer: the Remote SDK (vault-login.ts) and the web give the same (WASM Argon2id, HKDF).
  assert.equal(a.verifier, '_xJg5Mx4R72TxcHBC6F7MEnmRadZqYgptmQrKVeZY98')
})

test('the default parameters take about a second', async () => {
  const started = Date.now()
  await deriveKeys('a long enough password', newKdf())
  const ms = Date.now() - started
  assert.ok(ms < 5000, `${ms} ms`)
  assert.equal(newKdf().memoryKiB, KDF_DEFAULT.memoryKiB)
})

test('a Server cannot ask for parameters out of bounds', () => {
  assert.throws(() => checkKdf({ ...quick, memoryKiB: 8 }), /out of bounds/)
  assert.throws(() => checkKdf({ ...quick, iterations: 1000 }), /out of bounds/)
  assert.throws(() => checkKdf({ ...quick, alg: 'pbkdf2' }), /argon2id/)
  assert.throws(() => checkKdf({ ...quick, salt: 'c2hvcnQ' }), /16–64 bytes/)
})

test('a box opens only with its key and what it was sealed for', () => {
  const key = randomBytes(32), box = seal(key, Buffer.from('秘密'), 'item|a')
  assert.equal(open(key, box, 'item|a').toString(), '秘密')
  assert.throws(() => open(randomBytes(32), box, 'item|a'), { code: 'VAULT_TAMPERED' })
  assert.throws(() => open(key, box, 'item|b'), { code: 'VAULT_TAMPERED' })
  const changed = { ...box, ct: box.ct.slice(0, -2) + (box.ct.endsWith('A') ? 'BB' : 'AA') }
  assert.throws(() => open(key, changed, 'item|a'), { code: 'VAULT_TAMPERED' })
})

test('the vault key opens with the password or the rescue code, for this account only', async () => {
  const vaultKey = randomBytes(32), { unlockKey } = await deriveKeys('correct horse battery', quick)
  const code = newRescueCode()
  assert.match(code, /^[2-9A-HJ-NP-Z]{5}(-[2-9A-HJ-NP-Z]{5}){4}-[2-9A-HJ-NP-Z]$/)
  const byPassword = lockVaultKey(vaultKey, unlockKey, 'password', 'user-1'), byRescue = lockVaultKey(vaultKey, rescueKey(code, 'user-1'), 'rescue', 'user-1')
  assert.deepEqual(unlockVaultKey(byPassword, unlockKey, 'password', 'user-1'), vaultKey)
  assert.deepEqual(unlockVaultKey(byRescue, rescueKey(code.toLowerCase().replaceAll('-', ' '), 'user-1'), 'rescue', 'user-1'), vaultKey)
  assert.throws(() => unlockVaultKey(byPassword, unlockKey, 'password', 'user-2'), { code: 'VAULT_TAMPERED' })
  assert.throws(() => unlockVaultKey(byPassword, unlockKey, 'rescue', 'user-1'), { code: 'VAULT_TAMPERED' })
  assert.throws(() => normalRescueCode('ABC'), /26 letters/)
})

test('an item moved to another ID, or to another key version, does not open', () => {
  const vaultKey = randomBytes(32), box = sealItem(vaultKey, { id: 'notebook', keyVersion: 1 }, { entries: { a: 1 } })
  assert.deepEqual(openItem(vaultKey, { id: 'notebook' }, box), { entries: { a: 1 } })
  assert.throws(() => openItem(vaultKey, { id: 'flows' }, box), { code: 'VAULT_TAMPERED' })
  assert.throws(() => openItem(vaultKey, { id: 'notebook' }, { ...box, keyVersion: 2 }), { code: 'VAULT_TAMPERED' })
})
