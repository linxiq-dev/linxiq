/**
 * Controlled operations surface for the AI-company COO.
 *
 * Company membership is still decided by the company service. This module is
 * the local, explicit action-to-scope contract used by MCP callers and tests.
 * A missing scope is a denial for management actions. Existing member actions
 * do not pass through this table and therefore keep their company policy.
 */

import { COMPANY_MANAGEMENT_SCOPES } from './agent-scopes.js'
export const COMPANY_OPS_SCOPES = Object.freeze([...COMPANY_MANAGEMENT_SCOPES])

const ACTION_SCOPES = new Map([
  ['ops.overview', 'company.ops.read'],
  ['ops.heartbeat', 'company.ops.read'],
  ['ops.roster', 'company.ops.read'],
  ['ops.candidates', 'company.ops.read'],
  ['ops.tasks', 'company.ops.read'],
  ['ops.cards', 'company.ops.read'],
  ['ops.roster.hire', 'company.ops.roster'],
  ['ops.roster.update', 'company.ops.roster'],
  ['ops.roster.pause', 'company.ops.roster'],
  ['ops.roster.resume', 'company.ops.roster'],
  ['ops.roster.remove', 'company.ops.roster'],
  ['ops.hiring-rules.list', 'company.ops.roster'],
  ['ops.hiring-rules.upsert', 'company.ops.roster'],
  ['ops.hiring-rules.remove', 'company.ops.roster'],
  ['ops.dispatch.create', 'company.ops.dispatch'],
  ['ops.dispatch.assign', 'company.ops.dispatch'],
  ['ops.dispatch.remind', 'company.ops.dispatch'],
  ['ops.dispatch.retry', 'company.ops.dispatch'],
  ['ops.dispatch.cancel', 'company.ops.dispatch'],
  ['ops.approvals.list', 'company.ops.approval_relay'],
  ['ops.approvals.relay', 'company.ops.approval_relay'],
  ['ops.policy.get', 'company.ops.policy'],
  ['ops.policy.propose', 'company.ops.policy'],
])

// These operations remain owner-confirmed even when an Agent has every COO
// scope. Keep the list conservative and match aliases used by older clients.
const OWNER_ONLY = /(?:^|[.:_])(pay|payment|purchase|charge|publish|delete(?:[.:_]|$)|destroy|wipe|send-as-owner|external-post)(?:[.:_]|$)/i

export function companyOpsScopeForAction(action) {
  if (typeof action !== 'string') return undefined
  return ACTION_SCOPES.get(action)
}

export function isCompanyOpsAction(action) {
  return Boolean(companyOpsScopeForAction(action))
}

export function isOwnerOnlyCompanyAction(action, params = {}) {
  if (typeof action === 'string' && OWNER_ONLY.test(action)) return true
  return params?.irreversible === true || params?.requiresOwnerConfirmation === true
}

/**
 * Validate a management call before it leaves the local MCP process.
 * `scopes` may be supplied by the signed company membership. Undefined is
 * intentionally denied for COO calls so an absent policy cannot authorize.
 */
export function authorizeCompanyOpsAction(action, { scopes, ownerConfirmed = false, params } = {}) {
  const required = companyOpsScopeForAction(action)
  if (!action?.startsWith('ops.')) return { ok: true }
  if (!required || isOwnerOnlyCompanyAction(action, params)) {
    return { ok: false, code: 'OWNER_CONFIRMATION_REQUIRED', required, reason: '该操作涉及不可逆或高敏动作，必须由老板本人确认' }
  }
  const available = new Set(Array.isArray(scopes) ? scopes : [])
  if (!available.has(required)) {
    return { ok: false, code: 'NOT_ALLOWED', required, reason: `缺少 AI 公司管理权限 ${required}` }
  }
  return { ok: true, required }
}

export function createCompanyOpsPolicy({ scopes = [], ownerConfirmed = false } = {}) {
  const normalized = [...new Set(scopes)].filter(scope => COMPANY_OPS_SCOPES.includes(scope))
  return Object.freeze({ scopes: normalized, ownerConfirmed: ownerConfirmed === true })
}

export const COMPANY_OPS_ACTIONS = Object.freeze(Object.fromEntries(ACTION_SCOPES))
