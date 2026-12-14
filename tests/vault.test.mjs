import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountVault, localKeeper, vaultFile } from '../products/linxiq-computer/vault.js'

/** The Server's vault routes, in memory (linxiq-remote products/remote-server/src/vault.ts does them for real). */
function fakeServer(password) {
  const account = { login: 'password:' + password, kdf: null, vault: null }
  const error = code => Object.assign(new Error(code), { code })
  return { account, api: async (method, path, body) => {
    const vault = account.vault
    if (path === '/api/v1/device/vault' && method === 'GET') return vault ? { enabled: true, kdf: account.kdf, keyVersion: 1, wraps: vault.wraps, seq: vault.seq, items: Object.keys(vault.items).length, bytes: 0 } : { enabled: false, canEnable: true }
    if (path === '/api/v1/device/vault' && method === 'POST') {
      if (vault) throw error('VAULT_EXISTS')
      if (account.login !== 'password:' + body.password) throw error('PASSWORD_INVALID')
      account.login = body.verifier; account.kdf = body.kdf; account.vault = { wraps: body.wraps, seq: 0, items: {} }
      return { enabled: true }
    }
    if (path.startsWith('/api/v1/device/vault/items?')) return { seq: vault.seq, items: Object.entries(vault.items).map(([id, item]) => ({ id, ...item })) }
    const item = /^\/api\/v1\/device\/vault\/items\/(.+)$/.exec(path)
    if (item && method === 'PUT') {
      const id = decodeURIComponent(item[1]), current = vault.items[id]
      if ((current?.version ?? 0) !== body.baseVersion) throw error('VAULT_CONFLICT')
      vault.items[id] = { version: (current?.version ?? 0) + 1, box: body.box }
      return { version: vault.items[id].version, seq: ++vault.seq }
    }
    if (path === '/api/v1/device/vault/wraps' && method === 'PUT') {
      if (body.verifier !== account.login) throw error('PASSWORD_INVALID')
      vault.wraps = { password: body.password ?? vault.wraps.password, rescue: body.rescue ?? vault.wraps.rescue }
      return {}
    }
    if (path === '/api/v1/device/vault/login' && method === 'PUT') {
      if (body.currentVerifier !== account.login) throw error('PASSWORD_INVALID')
      account.login = body.verifier; account.kdf = body.kdf; vault.wraps.password = body.wrap
      return {}
    }
    throw error('METHOD_NOT_FOUND')
  } }
}

const computer = (dir, name, server) => new AccountVault({ file: vaultFile(join(dir, name), 'https://example.test', 'Alex@Example.test'), account: () => 'Alex@Example.test',
  api: server.api, keeper: localKeeper({ home: join(dir, name), platform: 'linux' }) })

test('open the vault for the account, then on another computer with the password or the rescue code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server)
    assert.deepEqual(await desk.status(), { enabled: false, canEnable: true, open: false })
    await assert.rejects(desk.enable('the wrong password'), { code: 'PASSWORD_INVALID' })
    const { rescueCode } = await desk.enable('a long enough password')
    assert.match(rescueCode, /^[2-9A-Z]{5}(-[2-9A-Z]{5}){4}-[2-9A-Z]$/)
    assert.equal(server.account.login.length, 43)
    assert.equal((await desk.status()).open, true)
    await desk.update('notebook', () => ({ entries: { a: '付款前先问我' } }))

    const tower = computer(dir, 'tower', server)
    assert.equal(tower.isOpen(), false)
    await assert.rejects(tower.unlock('not the password at all'), { code: 'VAULT_TAMPERED' })
    await tower.unlock('a long enough password')
    assert.deepEqual((await tower.read('notebook')).value, { entries: { a: '付款前先问我' } })
    const laptop = computer(dir, 'laptop', server)
    await laptop.unlockWithRescue(rescueCode.toLowerCase())
    assert.equal((await laptop.read('notebook')).version, 1)
    // What is kept here is the key (only linxiq's own account reads the file), not the password.
    const kept = readFileSync(vaultFile(join(dir, 'tower'), 'https://example.test', 'Alex@Example.test'), 'utf8')
    assert.ok(!kept.includes('a long enough password'))
    // Another computer of the account signs out: it forgets the key.
    laptop.forget()
    assert.equal(laptop.isOpen(), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('two computers writing the same item: the second merges what the first wrote meanwhile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server)
    await desk.enable('a long enough password')
    await desk.update('notebook', () => ({ a: 1 }))
    // Tower's first write finds that desk wrote in between: it reads again and merges again.
    let raced = false
    const tower = new AccountVault({ file: vaultFile(join(dir, 'tower'), 'https://example.test', 'Alex@Example.test'), account: () => 'Alex@Example.test',
      keeper: localKeeper({ home: join(dir, 'tower'), platform: 'linux' }),
      api: async (method, path, body) => {
        if (method === 'PUT' && path.includes('/items/') && !raced) { raced = true; await desk.update('notebook', value => ({ ...value, b: 2 })) }
        return server.api(method, path, body)
      } })
    await tower.unlock('a long enough password')
    const seen = []
    const merged = await tower.update('notebook', current => { seen.push(current); return { ...current, c: 3 } })
    assert.deepEqual(merged, { a: 1, b: 2, c: 3 })
    assert.deepEqual(seen, [{ a: 1 }, { a: 1, b: 2 }])
    assert.deepEqual((await desk.read('notebook')).value, { a: 1, b: 2, c: 3 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the password changed where the key was not at hand: a computer that has it locks it again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server)
    await desk.enable('a long enough password')
    await desk.changePassword('a long enough password', 'another long password')
    const tower = computer(dir, 'tower', server)
    await tower.unlock('another long password')
    // On the web: the new verifier, the password's lock dropped.
    server.account.vault.wraps.password = null
    const laptop = computer(dir, 'laptop', server)
    await assert.rejects(laptop.unlock('another long password'), { code: 'VAULT_PASSWORD_LOCK_MISSING' })
    await desk.relock('another long password')
    await laptop.unlock('another long password')
    const { rescueCode } = await desk.newRescueCode('another long password')
    await computer(dir, 'phone', server).unlockWithRescue(rescueCode)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a copy merged in another order is the same: no write back and forth', async () => {
  const { canonical } = await import('../products/linxiq-computer/vault.js')
  assert.equal(canonical({ b: 1, a: { d: [2, 1], c: 3 } }), canonical({ a: { c: 3, d: [2, 1] }, b: 1 }))
  assert.notEqual(canonical({ a: [1, 2] }), canonical({ a: [2, 1] }))
})

test('on Windows the vault folder keeps SYSTEM and administrators only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const fake = join(dir, 'icacls.sh'), log = join(dir, 'icacls.log')
    const { writeFileSync, chmodSync } = await import('node:fs')
    writeFileSync(fake, `#!/bin/sh\necho "$@" > '${log}'\n`); chmodSync(fake, 0o755)
    await localKeeper({ home: dir, platform: 'win32', icacls: fake, serviceFolder: true }).prepare(join(dir, 'vault'))
    assert.equal(readFileSync(log, 'utf8').trim(), `${join(dir, 'vault')} /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
