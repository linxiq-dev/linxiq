/**
 * What the person decided about the plugins on this computer (<home>/plugins/<account>/policy.json), and its check.
 *
 *   trustedKeys  publishers whose packages install here: key id → public PEM
 *   configs      a plugin's own configuration file, when it is not the default one
 *   enabled      plugins that run
 *   bindings     plugin → the accounts and resources the person chose for it ({ accountId, resourceId, receiveEvents,
 *                receiveSince?, readOnly?, label? }); a plugin with a settings page of its own keeps its own choice
 *   writers      Agents the person let write with a plugin: { pluginId, peerId, scopes, at, by? }. Asked once
 *                (plugin.write) and kept until revoked; a write scope a later version adds is asked again
 *   targets, rules   where a plugin's events go (event-router.js): one of `targets`, an Agent (peer:<ID>), a wake rule
 *                (wake:<ID>) or nobody (drop)
 *
 * Who may use a plugin at all is the account's 「使用插件」 permission of each Agent (agent-scopes.js), not kept here.
 * Until 0.10.23-rc.35 the file had `grants` (one Agent, one chat, a list of scopes): read and dropped.
 */
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isWake, normalizeRule } from './event-router.js'
import { isRetiredPluginId } from './lxp.js'

const RESERVED = ['events', 'computer', 'browser', 'command', 'files', 'services', 'devices', 'assist', 'conventions', 'preview', 'feedback', 'show']
const TARGET_TYPES = ['codex', 'workspace-agent', 'webhook', 'dsh', 'mcp-events']
const RULE_FIELDS = ['id', 'pluginId', 'name', 'accountId', 'chatId', 'targetId', 'includeText', 'contains', 'senderId', 'exceptChatSuffix', 'fallback', 'wake']
const LIMIT = 512

export const isId = value => typeof value === 'string' && /^[^\s\p{C}]{1,256}$/u.test(value)
export const isPluginId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) && !RESERVED.includes(value) && !isRetiredPluginId(value)
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const check = (ok, reason = '插件配置或请求无效') => { if (!ok) throw new Error(reason) }
export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
export const displayText = (value, size) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, size) : ''

export const emptyPolicy = () => ({ trustedKeys: {}, configs: {}, bindings: {}, targets: [], rules: [], writers: [], enabled: [] })
export const resourceKey = ({ accountId, resourceId }) => JSON.stringify([accountId, resourceId])
export const bindingsOf = (policy, key) => Object.hasOwn(policy.bindings, key) ? policy.bindings[key] : []
export const bindingFor = (policy, key, accountId, resourceId) => bindingsOf(policy, key).find(binding =>
  binding.accountId === accountId && binding.resourceId === resourceId)

/** The resources a person chose, as they come in (`saved`: as the policy file keeps them). */
export function checkBindings(value, saved = false) {
  check(Array.isArray(value) && value.length <= LIMIT, '插件资源绑定无效')
  const fields = ['accountId', 'resourceId', 'receiveEvents', ...(saved ? ['receiveSince', 'readOnly', 'label'] : [])]
  check(value.every(binding => isObject(binding) && Object.keys(binding).every(field => fields.includes(field)) &&
    isId(binding.accountId) && isId(binding.resourceId) && typeof binding.receiveEvents === 'boolean' &&
    (binding.readOnly === undefined || binding.readOnly === true && !binding.receiveEvents) &&
    (binding.label === undefined || typeof binding.label === 'string' && binding.label.length <= 160) &&
    (binding.receiveSince === undefined || Number.isSafeInteger(binding.receiveSince) && binding.receiveSince >= 0)), '插件资源绑定无效')
  check(new Set(value.map(resourceKey)).size === value.length, '插件资源只能绑定一次')
  return value
}

/** A policy file of an earlier version in today's shape: grants dropped, and the bindings of kinds no longer known. */
function current(input) {
  const { grants, ...policy } = input
  if (isObject(policy.bindings)) {
    policy.bindings = Object.fromEntries(Object.entries(policy.bindings).map(([key, bindings]) =>
      [key, Array.isArray(bindings) ? bindings.filter(binding => binding?.kind === undefined) : bindings]))
  }
  return policy
}

/** Strip legacy retired plugins and retired routes from an existing on-disk policy during upgrade. */
export function stripRetiredPolicy(input) {
  if (!isObject(input)) return input
  const policy = { ...input }
  if (isObject(policy.configs)) {
    policy.configs = Object.fromEntries(Object.entries(policy.configs).filter(([key]) => !isRetiredPluginId(key)))
  }
  if (isObject(policy.bindings)) {
    policy.bindings = Object.fromEntries(Object.entries(policy.bindings).filter(([key]) => !isRetiredPluginId(key)))
  }
  if (Array.isArray(policy.enabled)) {
    policy.enabled = policy.enabled.filter(key => !isRetiredPluginId(key))
  }
  if (Array.isArray(policy.writers)) {
    policy.writers = policy.writers.filter(writer => !isRetiredPluginId(writer?.pluginId))
  }
  if (Array.isArray(policy.rules)) {
    policy.rules = policy.rules.filter(rule => !isRetiredPluginId(rule?.pluginId) &&
      !(typeof rule?.targetId === 'string' && rule.targetId.startsWith('company:')) &&
      !(typeof rule?.id === 'string' && rule.id.startsWith('resident-wx-')))
  }
  return policy
}

export function checkPluginPolicy(input) {
  check(isObject(input))
  const policy = { ...emptyPolicy(), ...current(input) }
  check(Object.keys(policy).every(key => Object.hasOwn(emptyPolicy(), key)))
  check(isObject(policy.trustedKeys) && isObject(policy.configs) && Object.entries(policy.configs).every(([key, file]) =>
    isPluginId(key) && typeof file === 'string' && isAbsolute(file) && !/[\0\r\n]/.test(file)))
  check(isObject(policy.bindings) && Object.keys(policy.bindings).length <= LIMIT, '插件资源配置无效')
  policy.bindings = Object.fromEntries(Object.entries(policy.bindings).map(([key, value]) => {
    check(isPluginId(key), '插件资源配置无效')
    return [key, checkBindings(value, true)]
  }))
  for (const key of ['targets', 'writers', 'rules', 'enabled']) check(Array.isArray(policy[key]) && policy[key].length <= LIMIT)
  check(policy.enabled.every(isPluginId) && new Set(policy.enabled).size === policy.enabled.length)
  check(policy.targets.every(target => isObject(target) && typeof target.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(target.id) && TARGET_TYPES.includes(target.type)))
  const targets = new Set(policy.targets.map(target => target.id))
  check(targets.size === policy.targets.length)
  policy.rules = policy.rules.map(value => {
    check(isObject(value) && Object.keys(value).every(field => RULE_FIELDS.includes(field)), '事件规则含不支持的过滤条件')
    const rule = normalizeRule(value)
    check(rule && isPluginId(rule.pluginId) && (rule.targetId === 'drop' || targets.has(rule.targetId) || rule.targetId.startsWith('peer:') || isWake(rule.targetId)), '事件范围无效或目标未配置')
    return rule
  })
  check(new Set(policy.rules.map(rule => rule.id)).size === policy.rules.length &&
    new Set(policy.rules.map(rule => digest(ruleScope(rule)))).size === policy.rules.length, '重复的事件路由')
  policy.writers = policy.writers.map(writer => {
    check(isObject(writer) && isPluginId(writer.pluginId) && isId(writer.peerId) && Number.isFinite(Date.parse(writer.at)) &&
      Array.isArray(writer.scopes) && writer.scopes.length > 0 && writer.scopes.length <= 256 && writer.scopes.every(isId), '插件写操作授权无效')
    return { pluginId: writer.pluginId, peerId: writer.peerId, scopes: [...new Set(writer.scopes)], at: writer.at,
      ...(typeof writer.by === 'string' && { by: writer.by.slice(0, 128) }) }
  })
  check(new Set(policy.writers.map(writer => digest([writer.pluginId, writer.peerId]))).size === policy.writers.length, '同一个 Agent 和插件只能有一份写操作授权')
  return policy
}

export const ruleScope = rule => [rule.pluginId, rule.name, rule.accountId, rule.chatId, rule.targetId]

/** A policy without any access of some plugins (their package is no longer trusted, or another publisher's took over). */
export function withoutAccess(policy, plugins) {
  if (!plugins.size) return policy
  return {
    ...policy,
    enabled: policy.enabled.filter(key => !plugins.has(key)),
    bindings: Object.fromEntries(Object.entries(policy.bindings).filter(([key]) => !plugins.has(key))),
    writers: policy.writers.filter(writer => !plugins.has(writer.pluginId)),
    rules: policy.rules.filter(rule => !plugins.has(rule.pluginId)),
  }
}
