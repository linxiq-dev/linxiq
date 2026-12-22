import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountVault, localKeeper, vaultFile } from '../products/linxiq-computer/vault.js'

/** The Server's vault routes, in memory (linxiq-remote products/remote-server/src/vault.ts does them for real). */
function fakeServer(password) {
  const account = { ownerId: 'owner-example', email: 'alex@example.test', generation: 0, login: 'password:' + password, kdf: null, vault: null, closed: null, directory: [] }
  const error = code => Object.assign(new Error(code), { code })
  const handle = async (deviceId, method, path, body) => {
    const url = new URL(path, 'https://example.test')
    if (url.searchParams.has('vaultOwner') && (url.searchParams.get('vaultOwner') !== account.ownerId || url.searchParams.get('vaultDevice') !== deviceId)) throw error('VAULT_ACCOUNT_MISMATCH')
    url.searchParams.delete('vaultOwner'); url.searchParams.delete('vaultDevice'); url.searchParams.delete('vaultProtocol'); url.searchParams.delete('vaultGeneration')
    path = url.pathname + url.search
    const scope = { account: account.email, ownerId: account.ownerId, deviceId, origin: url.origin, binding: account.vault?.binding ?? account.closed?.binding ?? account.email, generation: account.vault ? String(account.generation) : '' }
    const vault = account.vault
    if (path === '/api/v1/device/vault' && method === 'GET') return vault ? { ...scope, enabled: true, kdf: account.kdf, keyVersion: vault.keyVersion, wraps: vault.wraps, seq: vault.seq, items: Object.keys(vault.items).length, bytes: 0,
      devices: Object.entries(vault.devices).map(([id, d]) => ({ id, publicKey: d.publicKey, name: d.name, endorsement: d.endorsement, endorsedVersion: d.endorsedVersion })), ...(vault.commit ? { commit: vault.commit } : {}),
      ...(vault.devices[deviceId] ? { device: { registered: true, ...(vault.devices[deviceId].box ? { box: vault.devices[deviceId].box, keyVersion: vault.devices[deviceId].keyVersion } : {}) } } : {}),
      ...(vault.rotation ? { rotation: vault.rotation } : {}), legacyPasskey: Boolean(vault.legacyPasskey),
      handoffs: Object.entries(vault.handoffs ?? {}).map(([id, ask]) => ({ id, ...ask })) } : { ...scope, enabled: false, canEnable: true, ...(account.closed ? { closed: account.closed } : {}) }
    if (path === '/api/v1/me') return { deviceId }
    if (path === '/api/v1/device/vault/directory') return { devices: account.directory }
    if (path === '/api/v1/device/vault/handoff' && method === 'POST') { vault.handoffs = { ...(vault.handoffs ?? {}), [deviceId]: { publicKey: body.publicKey, name: body.name, at: Date.now() } }; return {} }
    const handoff = /^\/api\/v1\/device\/vault\/handoff\/(.+)$/.exec(path)
    if (handoff) {
      const id = decodeURIComponent(handoff[1]), ask = vault.handoffs?.[id]
      if (!ask) throw error('VAULT_HANDOFF_NOT_FOUND')
      delete vault.handoffs[id]
      if (method === 'POST') vault.devices[id] = { publicKey: ask.publicKey, name: ask.name, endorsement: body.endorsement, endorsedVersion: body.keyVersion, box: { ...body.box, keyVersion: body.keyVersion }, keyVersion: body.keyVersion }
      return {}
    }
    if (path === '/api/v1/device/vault/close' && method === 'POST') {
      if (body.verifier !== account.login) throw error('PASSWORD_INVALID')
      account.closed = { at: Date.now(), keyVersion: body.keyVersion, statement: body.statement, binding: vault.binding }; account.vault = null; account.login = 'password:' + body.password; account.kdf = null
      return { closed: true }
    }
    if (path === '/api/v1/device/vault/device' && method === 'PUT') {
      if (body.keyVersion !== vault.keyVersion) throw error('VAULT_KEY_STALE')
      const kept = vault.devices[deviceId]?.publicKey === body.publicKey ? { box: vault.devices[deviceId].box, keyVersion: vault.devices[deviceId].keyVersion } : {}
      vault.devices[deviceId] = { publicKey: body.publicKey, name: body.name, endorsement: body.endorsement, endorsedVersion: body.keyVersion, ...kept }; return {}
    }
    if (path === '/api/v1/device/vault/rotate' && method === 'POST') {
      if (body.verifier !== account.login) throw error('PASSWORD_INVALID')
      if (body.keyVersion !== vault.keyVersion + 1) throw error('VAULT_KEY_STALE')
      if (!body.commit) throw error('INVALID_MESSAGE')
      vault.keyVersion = body.keyVersion; vault.wraps = body.wraps; vault.legacyPasskey = false; vault.commit = body.commit; delete vault.rotation
      for (const [id, box] of Object.entries(body.items)) vault.items[id] = { version: vault.items[id].version + 1, box }
      for (const id of Object.keys(vault.devices)) { if (body.devices[id]) vault.devices[id] = { ...vault.devices[id], box: body.devices[id], keyVersion: body.keyVersion }; else delete vault.devices[id] }
      return {}
    }
    if (path === '/api/v1/device/vault/export' && method === 'POST') return { approved: true }
    if (path === '/api/v1/device/vault' && method === 'POST') {
      if (vault) throw error('VAULT_EXISTS')
      if (account.login !== 'password:' + body.password) throw error('PASSWORD_INVALID')
      account.login = body.verifier; account.kdf = body.kdf; account.generation++; account.vault = { binding: account.email, keyVersion: 1, wraps: body.wraps, seq: 0, items: {}, devices: {} }
      return { enabled: true }
    }
    if (path.startsWith('/api/v1/device/vault/items?')) return { seq: vault.seq, items: Object.entries(vault.items).map(([id, item]) => ({ id, ...item })) }
    const item = /^\/api\/v1\/device\/vault\/items\/(.+)$/.exec(path)
    if (item && method === 'PUT') {
      const id = decodeURIComponent(item[1]), current = vault.items[id]
      if ((current?.version ?? 0) !== body.baseVersion) throw error('VAULT_CONFLICT')
      if (body.box.keyVersion !== vault.keyVersion) throw error('VAULT_KEY_STALE')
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
  }
  return { account, api: (method, path, body) => handle('one', method, path, body), as: deviceId => (method, path, body) => handle(deviceId, method, path, body),
    removed: deviceId => { delete account.vault.devices[deviceId]; account.vault.rotation = { requestedAt: Date.now(), devices: [deviceId] } } }
}

const computer = (dir, name, server) => new AccountVault({ file: vaultFile(join(dir, name), 'https://example.test', 'Alex@Example.test'), account: () => 'Alex@Example.test', name: () => name,
  api: server.as(name), keeper: localKeeper({ home: join(dir, name), platform: 'linux' }) })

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
    const kept = readFileSync(tower.storageFile, 'utf8')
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

test('a computer removed: the next one where the password is typed makes a new key, the others take it by themselves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server), tower = computer(dir, 'tower', server), laptop = computer(dir, 'laptop', server)
    const { rescueCode: first } = await desk.enable('a long enough password')
    await tower.unlock('a long enough password'); await laptop.unlock('a long enough password')
    await desk.update('notebook', () => ({ a: 1 }))
    assert.deepEqual(Object.keys(server.account.vault.devices).sort(), ['desk', 'laptop', 'tower'])
    server.removed('laptop')
    assert.ok((await desk.status()).rotation)
    await assert.rejects(desk.rotate('not the password at all'), { code: 'PASSWORD_INVALID' })
    const { rescueCode } = await desk.rotate('a long enough password')
    assert.notEqual(rescueCode, first)
    assert.equal(server.account.vault.keyVersion, 2)
    // Tower took the new key from its box: it reads and writes as before.
    assert.equal((await tower.status()).open, true)
    assert.deepEqual((await tower.read('notebook')).value, { a: 1 })
    await tower.update('notebook', value => ({ ...value, b: 2 }))
    assert.deepEqual((await desk.read('notebook')).value, { a: 1, b: 2 })
    // The removed laptop has no box: its old key opens nothing new, and it counts as locked.
    assert.equal((await laptop.status()).open, false)
    await assert.rejects(computer(dir, 'other', server).unlockWithRescue(first), { code: 'VAULT_TAMPERED' })
    await computer(dir, 'other2', server).unlockWithRescue(rescueCode)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('改邮箱保留旧封装与本机钥匙；旧地址给另一个账号也不会共享本机钥匙', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-rebind-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { writeFileSync, existsSync } = await import('node:fs')
  const old = 'alex@example.test', next = 'new@example.test', endpoint = 'https://example.test', password = 'a long enough password'
  const remote = fakeServer(password)
  const engine = (email, service = remote, name = 'desk') => new AccountVault({ file: vaultFile(dir, endpoint, email), account: () => email, server: () => endpoint, api: service.as(name), keeper: localKeeper({ home: dir, platform: 'linux' }) })
  const before = engine(old)
  const { rescueCode } = await before.enable(password)
  await before.update('notebook', () => ({ text: 'local fixture' }))
  const saved = JSON.parse(readFileSync(before.storageFile, 'utf8'))
  const legacy = vaultFile(dir, endpoint, old)
  writeFileSync(legacy, JSON.stringify({ ...saved, version: 1, account: old }))
  rmSync(before.storageFile)
  const wraps = structuredClone(remote.account.vault.wraps)
  remote.account.email = next
  await assert.rejects(before.status(), { code: 'VAULT_ACCOUNT_MISMATCH' })
  const here = engine(next)
  assert.equal((await here.status()).open, true, 'the old file passed the device endorsement check')
  assert.equal(existsSync(legacy), false)
  assert.deepEqual((await here.read('notebook')).value, { text: 'local fixture' })
  assert.deepEqual(remote.account.vault.wraps, wraps)
  const passwordDevice = engine(next, remote, 'password-device'), rescueDevice = engine(next, remote, 'rescue-device')
  await passwordDevice.unlock(password)
  await rescueDevice.unlockWithRescue(rescueCode)
  assert.deepEqual(await passwordDevice.read('notebook'), await rescueDevice.read('notebook'))
  remote.account.vault.wraps.password = null
  await here.relock(password)
  await passwordDevice.unlock(password)
  const rotated = await here.rotate(password)
  assert.equal((await passwordDevice.status()).open, true)
  await engine(next, remote, 'after-rotation').unlockWithRescue(rotated.rescueCode)
  // Make the synthetic alias file present again. A second account with a different key cannot import it.
  writeFileSync(legacy, JSON.stringify({ ...saved, version: 1, account: old }))
  const other = fakeServer(password)
  other.account.ownerId = 'other-owner-example'
  const otherDesk = engine(old, other)
  assert.equal((await otherDesk.status()).open, false)
  await otherDesk.enable(password)
  assert.notEqual(otherDesk.storageFile, here.storageFile)
  assert.deepEqual(await otherDesk.read('notebook'), { version: 0, value: undefined })
  assert.equal(existsSync(legacy), true, 'an unproven file is not deleted or adopted')
  await here.close(password)
  assert.equal((await passwordDevice.status()).closed, 'verified')
})

test('同一地址重新登录时，在途邮箱批准和旧审计缓存不能串到新会话', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { randomUUID } = await import('node:crypto')
  const { SecretUses } = await import('../products/linxiq-computer/vault-secrets.js')
  const remote = fakeServer('a long enough password')
  let generation = 1, pending, release
  const wait = new Promise(resolve => { pending = resolve })
  const reply = new Promise(resolve => { release = resolve })
  const source = new AccountVault({ file: vaultFile(dir, 'https://example.test', 'alex@example.test'), account: () => 'alex@example.test',
    session: () => generation, keeper: localKeeper({ home: dir, platform: 'linux' }),
    api: (method, path, data) => {
      if (path.startsWith('/api/v1/device/vault/export')) return { approvalRequired: true, id: randomUUID(), expiresAt: Date.now() + 10_000 }
      if (path.startsWith('/api/v1/device/confirmations/')) { pending(); return reply }
      return remote.api(method, path, data)
    } })
  await source.enable('a long enough password')
  let current = source
  const uses = new SecretUses({ vault: () => current, device: () => 'Fixture' })
  uses.record({ agent: 'example', secret: 's1', name: 'fixture', mode: 'request', ok: true })
  const exportPending = assert.rejects(source.confirmExport('a long enough password'), { code: 'VAULT_NOT_ALLOWED' })
  await wait
  generation++
  current = { read: async () => ({ value: { uses: [] } }), update: async () => assert.fail('old audit would cross accounts') }
  release({ status: 'allowed', result: { approved: true } })
  await exportPending
  await uses.flush()
  assert.deepEqual(await uses.list(), [])
  assert.equal(source.isOpen(), false)
})

test('a Server that slips in a key of its own gets nothing: not in the list, nor as a new key it seals itself', async () => {
  const { newDeviceKey, sealToDevice, openWithDeviceKey } = await import('../products/linxiq-computer/vault-crypto.js')
  const { randomBytes } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server), tower = computer(dir, 'tower', server), laptop = computer(dir, 'laptop', server)
    await desk.enable('a long enough password'); await tower.unlock('a long enough password'); await laptop.unlock('a long enough password')
    await desk.update('notebook', () => ({ a: 1 }))
    // The Server adds a computer of its own (a key it holds), with a made-up endorsement and a friendly name.
    const evil = newDeviceKey()
    server.account.vault.devices.evil = { publicKey: evil.publicKey, name: 'TOWER-PC', endorsement: randomBytes(32).toString('base64url'), endorsedVersion: 1 }
    server.removed('laptop')
    const plan = await desk.rotationPlan()
    // The names shown are the ones each computer's endorsement covers: the Server's 'TOWER-PC' is not among them.
    assert.deepEqual(plan.recipients.map(item => [item.id, item.name]).sort(), [['desk', 'desk'], ['tower', 'tower']])
    assert.deepEqual(plan.refused.map(item => [item.id, item.why]).sort(), [['evil', 'unverified'], ['laptop', 'removed']])
    const { recipients } = await desk.rotate('a long enough password')
    assert.equal(recipients.length, 2)
    assert.equal(server.account.vault.devices.evil, undefined, 'no box for it, and it is gone from the list')
    // Tower takes the real new key; then the Server seals tower a key of its own choosing: refused, and tower locks.
    assert.deepEqual((await tower.read('notebook')).value, { a: 1 })
    const towerKey = server.account.vault.devices.tower.publicKey
    server.account.vault.keyVersion = 3
    server.account.vault.devices.tower.box = sealToDevice(towerKey, randomBytes(32)); server.account.vault.devices.tower.keyVersion = 3
    assert.equal((await tower.status()).open, false, 'a key that does not match its commitment is not taken')
    assert.throws(() => openWithDeviceKey(evil.privateKey, server.account.vault.devices.desk.box ?? { iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(120) }), { code: 'VAULT_TAMPERED' })
    // Opened again with the password, it reads as before (the forged version aside).
    server.account.vault.keyVersion = 2
    await tower.unlock('a long enough password')
    assert.deepEqual((await tower.read('notebook')).value, { a: 1 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a computer two new keys behind cannot check the newest: it locks until the password opens it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server), tower = computer(dir, 'tower', server)
    await desk.enable('a long enough password'); await tower.unlock('a long enough password')
    // Tower is away for two new keys (it is listed, so it gets a box each time, but its key is version 1).
    await desk.rotate('a long enough password')
    server.account.vault.devices.tower = { ...server.account.vault.devices.tower, endorsedVersion: 2, endorsement: (await import('../products/linxiq-computer/vault-crypto.js')).endorseDevice(await desk.vaultKey(), { account: desk.who, keyVersion: 2, publicKey: server.account.vault.devices.tower.publicKey, name: server.account.vault.devices.tower.name }) }
    await desk.rotate('a long enough password')
    assert.equal(server.account.vault.keyVersion, 3)
    assert.equal((await tower.status()).open, false)
    await tower.unlock('a long enough password')
    assert.equal((await tower.status()).open, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a new computer asks for the key; one where it is open hands it over once the person confirms with the password', async () => {
  const { sealToDevice, handoffCode } = await import('../products/linxiq-computer/vault-crypto.js')
  const { randomBytes } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server), tower = computer(dir, 'tower', server), lab = computer(dir, 'lab', server)
    await desk.enable('a long enough password')
    await desk.update('notebook', () => ({ a: '付款前先问我' }))
    const asked = await tower.askHandoff()
    const seen = (await desk.status()).handoffs
    assert.deepEqual(seen.map(item => [item.id, item.name, item.code]), [['tower', 'tower', asked.code]], 'the same six digits on both screens')
    assert.equal((await tower.status()).asked.code, asked.code)
    // Not without the person: a wrong password hands nothing over.
    await assert.rejects(desk.approveHandoff('tower', { password: 'not the password' }), { code: 'PASSWORD_INVALID' })
    await assert.rejects(desk.approveHandoff('tower', {}), { code: 'PASSWORD_REQUIRED' })
    await desk.approveHandoff('tower', { password: 'a long enough password' })
    assert.equal((await tower.status()).open, true)
    assert.deepEqual((await tower.read('notebook')).value, { a: '付款前先问我' })
    assert.equal(tower.readLocal().asked, undefined)
    // A key the Server seals to a computer itself opens none of the items: not taken.
    await lab.askHandoff()
    delete server.account.vault.handoffs.lab
    server.account.vault.devices.lab = { publicKey: (await lab.deviceKey()).publicKey, name: 'lab', box: { ...sealToDevice((await lab.deviceKey()).publicKey, randomBytes(32)), keyVersion: 1 }, keyVersion: 1 }
    assert.equal((await lab.status()).open, false)
    assert.match(handoffCode('a', 'b'), /^\d{3} \d{3}$/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('closing the vault: the others forget it on the statement made with the key; a Server that only says so is not believed', async () => {
  const { passwordProof } = await import('../products/linxiq-computer/vault-crypto.js')
  const { useVaultHooks, VaultDevices } = await import('../products/linxiq-computer/vault-devices.js')
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server), tower = computer(dir, 'tower', server)
    await desk.enable('a long enough password'); await tower.unlock('a long enough password')
    await assert.rejects(desk.close('the wrong password'), { code: 'PASSWORD_INVALID' })
    await desk.close('a long enough password')
    assert.equal(desk.expected(), false)
    assert.equal((await tower.status()).closed, 'verified')
    assert.equal(tower.expected(), false)

    // Again, but the Server claims it closed (no statement it could make): the computer keeps it, and refuses to send the password.
    const other = fakeServer('a long enough password')
    const a = computer(dir, 'a', other), b = computer(dir, 'b', other)
    await a.enable('a long enough password'); await b.unlock('a long enough password')
    other.account.closed = { at: Date.now(), keyVersion: 1, statement: 'A'.repeat(43) }; other.account.vault = null
    assert.equal((await b.status()).closed, 'unverified')
    assert.equal(b.expected(), true)
    const undo = useVaultHooks({ devices: new VaultDevices({ vault: () => b, device: () => 'b' }), vault: () => b, account: () => 'Alex@Example.test' })
    try {
      const noVault = async () => new Response(JSON.stringify({ kdf: null }), { status: 200, headers: { 'content-type': 'application/json' } })
      await assert.rejects(passwordProof('https://example.test', 'alex@example.test', 'a long enough password', noVault), { code: 'VAULT_DOWNGRADE' })
      assert.deepEqual(await passwordProof('https://example.test', 'someone@example.test', 'a long enough password', noVault), { password: 'a long enough password' })
      b.forgetClosed()
      assert.deepEqual(await passwordProof('https://example.test', 'alex@example.test', 'a long enough password', noVault), { password: 'a long enough password' })
    } finally { undo() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('taking the key or secrets away requires the password against the local key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server)
    await desk.enable('a long enough password')
    assert.equal(typeof desk.unlockWithPasskey, 'undefined')
    await assert.rejects(desk.confirmPerson({}), { code: 'PASSWORD_REQUIRED' })
    assert.ok(await desk.confirmPerson({ password: 'a long enough password' }))
    // A password lock the Server swapped for one of a key it chose: not this vault's key.
    const { deriveKeys, lockVaultKey } = await import('../products/linxiq-computer/vault-crypto.js')
    const { randomBytes } = await import('node:crypto')
    const { unlockKey } = await deriveKeys('a password of the server', server.account.kdf)
    server.account.vault.wraps.password = lockVaultKey(randomBytes(32), unlockKey, 'password', 'alex@example.test')
    await assert.rejects(desk.confirmPerson({ password: 'a password of the server' }), { code: 'VAULT_TAMPERED' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the device list the person confirmed: started from the account, a new device or a swapped key refused until confirmed', async () => {
  const { VaultDevices } = await import('../products/linxiq-computer/vault-devices.js')
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server)
    server.account.directory = [{ deviceId: 'mac', name: 'MacBook', platform: 'darwin', role: 'client', identityKey: 'k-mac' }, { deviceId: 'desk', name: 'DESK-PC', platform: 'win32', role: 'host', identityKey: 'k-desk' }]
    const told = []
    const devices = new VaultDevices({ vault: () => desk, device: () => 'DESK-PC', notify: item => told.push(item.name) })
    // Not open here: nobody refused for it.
    assert.equal(await devices.refusal({ deviceId: 'evil', identityKey: 'x', organization: false, assist: false }), undefined)
    await desk.enable('a long enough password')
    const first = await devices.review()
    assert.deepEqual([first.confirmed.length, first.pending.length], [2, 0], 'started from the devices the account has')
    assert.equal(await devices.refusal({ deviceId: 'mac', identityKey: 'k-mac', organization: false, assist: false }), undefined)
    // The Server adds a device, and swaps the MacBook's key.
    server.account.directory.push({ deviceId: 'evil', name: 'TOWER-PC', platform: 'win32', role: 'client', identityKey: 'k-evil' })
    server.account.directory[0] = { ...server.account.directory[0], identityKey: 'k-swapped' }
    assert.equal((await devices.refusal({ deviceId: 'evil', identityKey: 'k-evil', organization: false, assist: false }))?.code, 'PEER_NOT_CONFIRMED')
    assert.equal((await devices.refusal({ deviceId: 'mac', identityKey: 'k-swapped', organization: false, assist: false }))?.code, 'PEER_NOT_CONFIRMED')
    // Members of an organization and assistance have their own grant.
    assert.equal(await devices.refusal({ deviceId: 'evil', identityKey: 'k-evil', organization: true, assist: false }), undefined)
    assert.equal(await devices.refusal({ deviceId: 'guest', identityKey: 'g', organization: false, assist: true }), undefined)
    const second = await devices.review()
    assert.deepEqual(second.pending.map(item => [item.id, item.changed]).sort(), [['evil', false], ['mac', true]])
    assert.ok(told.includes('TOWER-PC'))
    // Another computer, with the vault open too, reads the same list (it is in the vault).
    const tower = computer(dir, 'tower', server)
    await tower.unlock('a long enough password')
    const there = new VaultDevices({ vault: () => tower, device: () => 'TOWER-PC' })
    assert.equal((await there.refusal({ deviceId: 'evil', identityKey: 'k-evil', organization: false, assist: false }))?.code, 'PEER_NOT_CONFIRMED')
    await devices.confirm('mac')
    there.forget()
    assert.equal(await there.refusal({ deviceId: 'mac', identityKey: 'k-swapped', organization: false, assist: false }), undefined)
    // A device gone from the account leaves the list.
    server.account.directory = server.account.directory.filter(item => item.deviceId !== 'desk')
    assert.deepEqual((await devices.review()).confirmed.map(item => item.id), ['mac'])
    assert.equal((await desk.read('devices')).value.devices.desk, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('secret uses are kept in the vault, a few at once, newest first; two computers\' writes merge', async () => {
  const { SecretUses } = await import('../products/linxiq-computer/vault-secrets.js')
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server), tower = computer(dir, 'tower', server)
    await desk.enable('a long enough password'); await tower.unlock('a long enough password')
    const here = new SecretUses({ vault: () => desk, device: () => 'DESK-PC', delayMs: 60_000 }), there = new SecretUses({ vault: () => tower, device: () => 'TOWER-PC', delayMs: 60_000 })
    here.record({ agent: 'MacBook · Claude Code', secret: 's1', name: 'openai', mode: 'request', host: 'api.openai.com', ok: true })
    await new Promise(resolve => setTimeout(resolve, 5))
    there.record({ agent: 'MacBook · Codex', secret: 's1', name: 'openai', mode: 'request', host: 'example.com', ok: false, refused: 'SECRET_HOST_REFUSED' })
    assert.equal((await here.list()).length, 1, 'a use not written yet is listed too')
    await here.flush(); await there.flush()
    clearTimeout(here.timer); clearTimeout(there.timer)
    const all = await here.list()
    assert.deepEqual(all.map(use => [use.device, use.ok]), [['TOWER-PC', false], ['DESK-PC', true]])
    assert.equal(all[0].refused, 'SECRET_HOST_REFUSED')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the Mac\'s vault guard keeps the key and the secrets: what reaches linxiq (and an Agent beside it), and what does not', async () => {
  const { runVaultGuard } = await import('../products/linxiq-computer/vault-guard.js')
  const { GuardVault, GuardSecrets } = await import('../products/linxiq-computer/vault-guard-client.js')
  const { readKeePass } = await import('../products/linxiq-computer/vault-export.js')
  const { createServer } = await import('node:http')
  const dir = mkdtempSync(join(tmpdir(), 'vault-guard-'))
  const echo = createServer((req, res) => res.end(JSON.stringify({ got: req.headers.authorization }))).listen(0, '127.0.0.1')
  await new Promise(resolve => echo.once('listening', resolve))
  try {
    const server = fakeServer('a long enough password')
    const ownerCalls = []
    // The guard reaches "the Server" itself; each token is a device of the account.
    const request = async (url, init = {}) => {
      if (init.headers?.['x-linxiq-ui'] && init.method !== 'GET') ownerCalls.push(new URL(url).pathname)
      const target = new URL(url), device = /^Bearer token-(.+)$/.exec(init.headers?.authorization ?? '')?.[1]
      if (!device) return new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED' } }), { status: 401 })
      try { return new Response(JSON.stringify(await server.as(device)(init.method ?? 'GET', target.pathname + target.search, init.body ? JSON.parse(init.body) : undefined)), { status: 200 }) }
      catch (error) { return new Response(JSON.stringify({ error: { code: error.code } }), { status: 409 }) }
    }
    const socket = join(dir, 'guard.sock')
    const guard = await runVaultGuard({ state: join(dir, 'state'), socket, version: 'test', request })
    const opened = []
    const client = (device, account = 'Alex@Example.test') => new GuardVault({ socket, origin: () => 'https://example.test', account: () => account, name: () => device, version: 'test',
      auth: async () => ({ authorization: `Bearer token-${device}` }), open: url => opened.push(url), api: server.as(device) })
    const mac = client('mac'), secrets = new GuardSecrets(() => mac)
    await mac.enable('a long enough password')
    assert.equal(mac.isOpen(), true)
    assert.ok(ownerCalls.includes('/api/v1/device/vault'))
    ownerCalls.length = 0
    await mac.update('notebook', () => ({ a: '付款前先问我' }))
    assert.deepEqual(ownerCalls, [], 'background sync is not an owner action')
    assert.deepEqual((await mac.read('notebook')).value, { a: '付款前先问我' })
    // The secrets item never leaves the guard, either way.
    await assert.rejects(mac.read('secrets'), { code: 'SECRET_WITHHELD' })
    await assert.rejects(mac.call('write', { id: 'secrets', baseVersion: 0, value: {} }), { code: 'SECRET_WITHHELD' })
    const port = echo.address().port
    await secrets.save({ name: 'openai', kind: 'api-key', value: 'sk-very-secret-value', hosts: ['localhost'] })
    await secrets.save({ name: 'db', kind: 'database', value: 'db-password-123', command: true })
    assert.equal((await secrets.find('openai')).value, undefined, 'no value comes out')
    const answer = await secrets.request(await secrets.find('openai'), { url: `http://localhost:${port}/`, headers: { authorization: 'Bearer {{secret}}' } })
    assert.match(answer.body, /\[秘密 openai\]/); assert.doesNotMatch(answer.body, /sk-very-secret-value/)
    await assert.rejects(secrets.request(await secrets.find('openai'), { url: 'https://example.com/', headers: { authorization: '{{secret}}' } }), { code: 'SECRET_HOST_REFUSED' })
    await assert.rejects(secrets.values([await secrets.find('openai')]), { code: 'SECRET_COMMAND_REFUSED' })
    assert.deepEqual(await secrets.values([await secrets.find('db')]), ['db-password-123'], 'only one the person allowed in commands')
    await secrets.saveBatch([{ name: 'mimo-imported', kind: 'api-key', value: 'mimo-secret-123', hosts: ['token-plan-cn.xiaomimimo.com'], command: true }], { imported: true })
    assert.deepEqual(await secrets.values([await secrets.find('mimo-imported')]), ['mimo-secret-123'], 'imported secret explicitly allowed in commands')
    // The keys of the person's AI companies: linxiq puts them in and learns a company's name; out they come for the person alone.
    const { sealLabel } = await import('../core/sdk/company-backup/label.js'), companyId = '5f16a03b-04bf-479a-8a76-ff9835a562f0', item = `company.${companyId}`, companyKey = Buffer.alloc(32, 7)
    await mac.changeCompanyKeys(item, { keep: companyKey.toString('base64url') })
    await assert.rejects(mac.read(item), { code: 'SECRET_WITHHELD' })
    await assert.rejects(mac.call('write', { id: item, baseVersion: 0, value: {} }), { code: 'SECRET_WITHHELD' })
    for (const wrong of [undefined, { password: 'not the password' }]) await assert.rejects(mac.companyKeys(item, wrong), error => ['PASSWORD_REQUIRED', 'PASSWORD_INVALID'].includes(error.code))
    assert.equal((await mac.companyKeys(item, { password: 'a long enough password' })).key, companyKey.toString('base64url'))
    await assert.rejects(mac.companyKeys('secrets', { password: 'a long enough password' }), { code: 'INVALID_ARGUMENT' })
    assert.equal(await mac.companyLabel(item, sealLabel(companyKey, companyId, '示例公司')), '示例公司')
    // The KeePass file: only with the account password, made in the guard.
    await assert.rejects(mac.exportKeePass('a file password 123', 'not the password', [], []), { code: 'PASSWORD_INVALID' })
    const made = await mac.exportKeePass('a file password 123', 'a long enough password', [], [])
    assert.equal((await readKeePass(Buffer.from(made.data, 'base64'), 'a file password 123')).groups['秘密'].length, 3)
    // An Agent with a token of another device (or account) opens another vault in the guard, never this one.
    const other = client('agent-box')
    assert.equal((await other.status()).open, false)
    await assert.rejects(other.read('notebook'), { code: 'VAULT_LOCKED' })
    // The same device under another account name is refused.
    await assert.rejects(client('mac', 'someone@example.test').status(), { code: 'GUARD_ACCOUNT_MISMATCH' })
    // A key handed to it (moved from linxiq) is taken only when it opens the vault's items.
    const { randomBytes } = await import('node:crypto')
    const tower = computer(dir, 'tower', server)
    await tower.unlock('a long enough password')
    const towerGuard = client('tower')
    await assert.rejects(towerGuard.adopt(randomBytes(32), 1), { code: 'VAULT_TAMPERED' })
    assert.deepEqual(await towerGuard.adopt(await tower.vaultKey(), 1), { adopted: true })
    assert.deepEqual((await towerGuard.read('notebook')).value, { a: '付款前先问我' })
    // Nothing in the guard's folder is readable as the key in the clear by linxiq's account (here it is the test's own; the mode is what matters).
    const { statSync } = await import('node:fs')
    assert.equal(statSync(join(dir, 'state')).mode & 0o077, 0)
    assert.equal(statSync(socket).mode & 0o077, 0)
    await guard.close()
  } finally { echo.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('the guard\'s install script checks a copy of linxiq.app in root\'s folder, and keeps the certificate for updates', async () => {
  const { installScript, removeScript, asAdministrator } = await import('../products/linxiq-computer/vault-guard-install.js')
  const script = installScript({ app: "/Users/Alex/Applications/linxiq.app", uid: 501 })
  const copy = script.indexOf('/usr/bin/ditto'), check = script.indexOf('codesign --verify'), take = script.indexOf('cp "$S/linxiq.app/Contents/Resources/linxiq-vault-guard.mjs"')
  assert.ok(copy > 0 && check > copy && take > check, 'copied first, checked there, then taken from the copy')
  assert.match(script, /signed by another certificate/)
  assert.match(script, /launchctl bootstrap system/)
  assert.match(script, /<string>--uid<\/string><string>501<\/string>/)
  assert.throws(() => installScript({ app: '/x.app', uid: -1 }))
  assert.match(removeScript(), /launchctl bootout system\/com\.linxiq\.vault-guard/)
  // The script goes to macOS's administrator dialog inside the AppleScript, base64: nothing on disk to change.
  let ran
  await asAdministrator('echo hi', '灵栖"要"', { exec: async (file, args) => { ran = [file, args]; return { stdout: '' } } })
  assert.equal(ran[0], '/usr/bin/osascript')
  assert.match(ran[1][1], /^do shell script "echo [A-Za-z0-9+/=]+ \| \/usr\/bin\/base64 -D \| \/bin\/sh" with administrator privileges with prompt "灵栖要"$/)
  await assert.rejects(asAdministrator('x', 'p', { exec: async () => { throw Object.assign(new Error('x'), { stderr: 'execution error: User canceled. (-128)' }) } }), { code: 'GUARD_CANCELLED' })
})

test('a Mac (its key in the Secure Enclave, nothing written here yet) asks for the key and takes it', async () => {
  const { newDeviceKey, openWithDeviceKey } = await import('../products/linxiq-computer/vault-crypto.js')
  const dir = mkdtempSync(join(tmpdir(), 'vault-'))
  try {
    const server = fakeServer('a long enough password')
    const desk = computer(dir, 'desk', server)
    await desk.enable('a long enough password')
    await desk.update('notebook', () => ({ a: 1 }))
    const enclave = newDeviceKey(), file = localKeeper({ home: join(dir, 'mac'), platform: 'linux' })
    const keeper = { ...file, kind: 'secure-enclave', enclaveKey: async () => ({ publicKey: enclave.publicKey, open: async box => openWithDeviceKey(enclave.privateKey, box) }) }
    const mac = new AccountVault({ file: vaultFile(join(dir, 'mac'), 'https://example.test', 'Alex@Example.test'), account: () => 'Alex@Example.test', name: () => 'mac', api: server.as('mac'), keeper })
    const asked = await mac.askHandoff()
    assert.equal(mac.readLocal()?.asked?.code, asked.code)
    await desk.approveHandoff('mac', { password: 'a long enough password' })
    assert.equal((await mac.status()).open, true)
    assert.deepEqual((await mac.read('notebook')).value, { a: 1 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the guard takes a new linxiq.app when its copy checks; one that did not is tried again an hour later', async () => {
  const { updateFromApp } = await import('../products/linxiq-computer/vault-guard-install.js')
  const { writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'guard-home-'))
  try {
    writeFileSync(join(home, 'version'), '0.10.23-rc.23\n')
    let copies = 0, exited = 0, ok = false
    const exec = async (file, args) => {
      if (file === '/usr/bin/plutil') return { stdout: '0.10.23-rc.24\n' }
      copies++; if (!ok) throw Object.assign(new Error('x'), { stderr: 'code object is not signed at all' }); return { stdout: '' }
    }
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), false)
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), false)
    assert.equal(copies, 1, 'not again right away')
    writeFileSync(join(home, 'skipped'), `0.10.23-rc.24 ${Date.now() - 3_700_000}\n`)
    ok = true
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), true)
    assert.deepEqual([copies, exited], [2, 1])
    writeFileSync(join(home, 'version'), '0.10.23-rc.24\n')
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), false, 'the same version: nothing')
    const system = '/Applications/linxiq.app'
    const move = async (file, args) => {
      if (file === '/usr/bin/plutil') return { stdout:args.at(-1).startsWith(system) ? '0.10.23-rc.26' : '0.10.23-rc.24' }
      assert.ok(args.at(-1).includes(system))
      assert.ok(!args.at(-1).includes('/Users/me'))
      assert.match(args.at(-1), /codesign --verify --deep --strict/)
      return { stdout:'' }
    }
    const afterMove = { app:'/Users/me/Applications/linxiq.app', home, exec:move, exit:() => exited++ }
    assert.equal(await updateFromApp(afterMove), true)
    writeFileSync(join(home, 'version'), '0.10.23-rc.27')
    assert.equal(await updateFromApp(afterMove), false, 'never revert to an old bundle')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
