import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCompany } from '../core/sdk/company/company.js'
import { createOnline } from '../products/linxiq-computer/company/online.js'

test('authenticated first poll joins the company before listing work and never trusts the body token ID', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hire-poll-'))
  const owner = { kind: 'person', user: 'owner-id' }
  const company = await createCompany({ file: join(folder, 'company.db'), key: randomBytes(32),
    create: { name: 'Test company', owner: { user: owner.user, name: 'Owner' }, signer: { kind: 'device', publicKey: 'test-key', label: 'test device' } } })
  const look = (action, params) => company.handle({ actor: owner, action, params })
  const { version } = await look('company.get')
  const enrollTokenId = 'test-batch'
  await look('company.autoHire.update', { version, rules: [{ enrollTokenId, maxHires: 1, role: 'worker', description: 'verify', welcomeTask: 'check' }] })
  const online = createOnline({ file: join(folder, 'online.json'), look,
    presence: params => company.handle({ actor: { kind: 'host' }, action: 'presence', params }) })
  t.after(async () => { await online.close(); await company.close(); await rm(folder, { force: true, recursive: true }) })
  const request = { session: 'test-session', waitMs: 0, enrollTokenId }
  assert.equal((await online.online({ identity: 'other', agent: true, name: 'other' }, request)).member, false)
  const caller = { identity: 'controller-id', agent: true, name: 'worker', enrollTokenId }
  assert.notEqual((await online.online(caller, request)).member, false)
  await online.online(caller, request)
  const members = (await look('members.list')).members.filter(m => m.kind === 'agent')
  assert.equal(members.length, 1)
  assert.equal(members[0].presence, 'online')
  assert.equal((await look('task.list')).tasks.length, 1)
  assert.equal((await look('company.autoHire.list')).rules[0].used, 1)
})
