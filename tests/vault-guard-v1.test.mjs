import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountVault, localKeeper, vaultFile } from '../products/linxiq-computer/vault.js'
import { runVaultGuard } from '../products/linxiq-computer/vault-guard.js'
import { GuardSecrets, GuardVault } from '../products/linxiq-computer/vault-guard-client.js'

function fakeV1Backend() {
  let epoch = 0, serial = 0, conflicts = 0
  const items = new Map()
  const as = device => async (method, rawPath, body) => {
    const path = rawPath.split('?', 1)[0]
    if (path === '/api/v1/vault/status' && method === 'GET') return { userId: 'user-1', deviceId: device, vaultEpoch: epoch, state: epoch ? 'ready' : 'uninitialized' }
    if (path === '/api/v1/vault/init' && method === 'POST') {
      if (epoch) throw Object.assign(new Error('awaiting handoff'), { code: 'VAULT_AWAITING_HANDOFF', status: 409 })
      epoch = 1
      return { epoch }
    }
    if (path === '/api/v1/vault/items' && method === 'GET') return { items: [...items.values()] }
    if (path === '/api/v1/vault/items' && method === 'POST') {
      // Only the legacy aggregate fixture keeps its historical ID; new 1.0 items use server-generated IDs.
      const aadId = JSON.parse(Buffer.from(body.ciphertextB64, 'base64').toString('utf8'))?.aadId
      const id = aadId === 'secrets' ? 'secrets' : `item-${++serial}`
      const item = { id, epoch, rev: 1, deletedAt: null, updatedAt: Date.now(), ...body }
      items.set(id, item)
      return { item }
    }
    const match = /^\/api\/v1\/vault\/items\/([^/]+)$/.exec(path)
    if (match && method === 'GET') {
      const item = items.get(match[1])
      if (!item) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', status: 404 })
      return { item }
    }
    if (match && method === 'PUT') {
      const existing = items.get(match[1])
      if (!existing || existing.rev !== body.baseRev) throw Object.assign(new Error('conflict'), { code: 'CONFLICT', status: 409 })
      if (conflicts > 0) {
        conflicts--
        items.set(existing.id, { ...existing, rev: existing.rev + 1, updatedAt: existing.updatedAt + 1 })
        throw Object.assign(new Error('concurrent edit'), { code: 'CONFLICT', status: 409 })
      }
      const item = { ...existing, ...body, id: existing.id, rev: existing.rev + 1, updatedAt: existing.updatedAt + 1 }
      items.set(item.id, item)
      return { item }
    }
    if (match && method === 'DELETE') {
      const existing = items.get(match[1])
      const baseRev = Number(new URL(rawPath, 'https://example.test').searchParams.get('baseRev'))
      if (!existing || existing.rev !== baseRev) throw Object.assign(new Error('conflict'), { code: 'CONFLICT', status: 409 })
      items.set(existing.id, { ...existing, deletedAt: Date.now(), rev: existing.rev + 1 })
      return { ok: true }
    }
    throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', status: 404 })
  }
  return { as, items, collide: () => { conflicts++ } }
}

const macOnly = { skip: process.platform !== 'darwin' && 'macOS Unix-socket vault-guard only' }

test('1.0 vault guard binds status, adopts only a working key, and encrypts local edits', macOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-vault-guard-v1-'))
  const backend = fakeV1Backend()
  const socket = join(dir, 'guard.sock')
  let guard
  try {
    const source = new AccountVault({
      file: vaultFile(join(dir, 'source'), 'https://example.test', 'owner@example.test'),
      account: () => 'owner@example.test', userId: () => 'user-1', deviceId: () => 'source', server: () => 'https://example.test',
      api: backend.as('source'), keeper: localKeeper({ home: join(dir, 'source'), platform: 'linux' }),
    })
    await source.initVault()
    const created = await source.put('unused-create-aad', 0, { value: 'synthetic-vault-fixture' }, {
      kind: 'api_key', name: 'QA fixture', meta: { domains: ['api.example.com'], allowCommand: true },
    })
    await source.put('secrets', 0, { version: 1, secrets: { legacy1: {
      id: 'legacy1', name: 'Legacy fixture', kind: 'api-key', value: 'legacy-synthetic-fixture', hosts: ['legacy.example.com'], command: false, createdAt: 1, updatedAt: 1, by: 'source',
    } }, grants: {} }, { kind: 'other', name: 'Legacy compatibility' })
    const masterKey = await source.vaultKey()
    assert.equal((await source.read(created.id)).value.value, 'synthetic-vault-fixture')
    assert.ok(!backend.items.get(created.id).ciphertextB64.includes('synthetic-vault-fixture'))

    guard = await runVaultGuard({
      state: join(dir, 'guard-state'), socket, version: 'test',
      request: async (url, init = {}) => {
        const device = /^Bearer (.+)$/.exec(init.headers?.authorization ?? '')?.[1] ?? ''
        const target = new URL(url)
        try {
          const data = await backend.as(device)(init.method ?? 'GET', target.pathname + target.search, init.body ? JSON.parse(init.body) : undefined)
          return new Response(JSON.stringify(data), { status: 200 })
        } catch (error) {
          return new Response(JSON.stringify({ error: { code: error.code, message: error.message } }), { status: error.status ?? 500 })
        }
      },
    })
    const target = new GuardVault({
      socket, origin: () => 'https://example.test', account: () => 'owner@example.test', name: () => 'target', version: 'test',
      auth: async () => ({ authorization: 'Bearer target' }), open: () => {},
    })
    assert.equal((await target.syncStatus()).open, false)
    await assert.rejects(target.adopt(randomBytes(32)), { code: 'VAULT_TAMPERED' })
    assert.deepEqual(await target.adopt(masterKey), { adopted: true })
    assert.equal((await target.read(created.id)).value.value, 'synthetic-vault-fixture')
    const updated = await target.put(created.id, 1, { value: 'edited-synthetic-fixture' }, {
      kind: 'api_key', name: 'QA fixture edited', meta: { domains: ['api.example.com'], allowCommand: false },
    })
    assert.equal(updated.rev, 2)
    assert.equal(updated.name, 'QA fixture edited')
    assert.equal(updated.meta.allowCommand, false)
    assert.ok(!updated.ciphertextB64.includes('edited-synthetic-fixture'))

    const agent = new GuardSecrets(() => target)
    assert.equal((await agent.approval()).unattended, true, '1.0 defaults account Agents to open use')
    const listed = await agent.list()
    assert.deepEqual(listed.map(item => item.name).sort(), ['Legacy fixture', 'QA fixture edited'])
    assert.ok(listed.every(item => item.value === undefined))
    const current = await agent.find(created.id)
    assert.equal(current.rev, 2)
    assert.ok(current.updatedAt > 0)
    assert.ok(!JSON.stringify(current).includes('edited-synthetic-fixture'), 'the guard wire has neither plaintext nor its hidden backlink')

    backend.collide()
    await agent.grant(created.id, 'request:target', 'account', { label: 'QA Agent · request' })
    assert.equal(await agent.granted(created.id, 'request:target'), true)
    assert.equal((await agent.grants()).length, 1, 'a 409 is retried without dropping the new grant')
    const granted = await agent.find(created.id)
    const beforeReplacement = await target.read(created.id)
    await target.put(created.id, beforeReplacement.version, beforeReplacement.value, {
      kind: beforeReplacement.kind, name: beforeReplacement.name, meta: beforeReplacement.meta,
    })
    await assert.rejects(agent.grant(created.id, 'run:target', 'account', { baseRev: granted.rev, revision: granted.updatedAt }), { code: 'SECRET_CHANGED' })
    await agent.revoke(created.id, 'request:target')
    assert.equal(await agent.granted(created.id, 'request:target'), false)
    assert.equal(await agent.revoked(created.id, 'request:target'), true)
    await agent.remove('QA fixture edited')
    assert.deepEqual((await agent.list()).map(item => item.name), ['Legacy fixture'])
    await guard.close()
    guard = undefined
  } finally {
    await guard?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
