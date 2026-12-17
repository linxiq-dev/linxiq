import test from 'node:test'
import assert from 'node:assert/strict'
import {
  COMPANY_OPS_SCOPES,
  authorizeCompanyOpsAction,
  companyOpsScopeForAction,
  createCompanyOpsPolicy,
  isOwnerOnlyCompanyAction,
} from '../products/linxiq-computer/company-ops.js'

test('maps COO actions to independent scopes', () => {
  assert.equal(companyOpsScopeForAction('ops.overview'), 'company.ops.read')
  assert.equal(companyOpsScopeForAction('ops.dispatch.assign'), 'company.ops.dispatch')
  assert.equal(companyOpsScopeForAction('ops.policy.propose'), 'company.ops.policy')
  assert.equal(companyOpsScopeForAction('task.create'), undefined)
})

test('denies management actions without the exact scope', () => {
  assert.equal(authorizeCompanyOpsAction('ops.roster.pause', { scopes: ['company.ops.read'] }).ok, false)
  const allowed = authorizeCompanyOpsAction('ops.roster.pause', { scopes: ['company.ops.roster'] })
  assert.equal(allowed.ok, true)
})

test('owner confirmation remains required for irreversible actions', () => {
  assert.equal(isOwnerOnlyCompanyAction('ops.dispatch.delete'), true)
  assert.equal(authorizeCompanyOpsAction('ops.dispatch.delete', { scopes: ['company.ops.dispatch'] }).code, 'OWNER_CONFIRMATION_REQUIRED')
  assert.equal(authorizeCompanyOpsAction('ops.dispatch.delete', { scopes: ['company.ops.dispatch'], ownerConfirmed: true }).ok, false)
})

test('normal member actions remain governed by company membership', () => {
  assert.deepEqual(authorizeCompanyOpsAction('task.progress', { scopes: [] }), { ok: true })
})

test('policy normalizes unknown and duplicate scopes', () => {
  const policy = createCompanyOpsPolicy({ scopes: ['company.ops.read', 'company.ops.read', 'company.ops.nope'] })
  assert.deepEqual(policy.scopes, ['company.ops.read'])
  assert.deepEqual([...COMPANY_OPS_SCOPES].sort(), [...policy.scopes, 'company.ops.roster', 'company.ops.dispatch', 'company.ops.approval_relay', 'company.ops.policy'].sort())
})
