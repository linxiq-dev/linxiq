/**
 * The part of a plugin's settings linxiq itself draws, in the same page format a plugin returns (plugins/settings.get):
 *
 *   managed   for a plugin with resources and no settings page of its own: which of its accounts' content Agents may
 *             use, and which Agent or controller hears of its events
 *   shared    for every plugin: the Agents allowed to write with it, each with 收回
 *
 * Keys and actions of linxiq's items start with "linxiq:"; a plugin's own items never do (ownPage drops those), so a
 * plugin cannot draw a control that changes linxiq's decisions.
 */
import { pluginOwnerError } from './hints.js'
import { bindingFor, bindingsOf, checkBindings, digest, displayText, isId, isObject, ruleScope } from './policy.js'

const OURS = 'linxiq:'
const AUTO = 'auto:'
const MAX_OWN_SECTIONS = 14
const reserved = value => typeof value === 'string' && value.startsWith(OURS)
const tag = (accountId, resourceId) => digest([accountId, resourceId]).slice(0, 24)
const STATUS = { online: '在线', ready: '已就绪', offline: '离线', signed_out: '未登录', busy: '忙', read_only: '只读' }

/** Whether a change asked on the page is linxiq's to make, not the plugin's. */
export const isHostChange = change => isObject(change) && (reserved(change.key) || reserved(change.action))

/** A plugin's own page without anything that passes for linxiq's. */
export function ownPage(page) {
  const keep = item => isObject(item) && !reserved(item.id) && !reserved(item.key) && !reserved(item.action)
  return { ...page,
    actions: Array.isArray(page.actions) ? page.actions.filter(keep) : [],
    sections: Array.isArray(page.sections) ? page.sections.filter(isObject).slice(0, MAX_OWN_SECTIONS)
      .map(section => ({ ...section, items: Array.isArray(section.items) ? section.items.filter(keep) : [] })) : [] }
}

/** The Agents, controllers and AI companies events can go to, as options. */
const receivers = context => [...context.peers.map(peer => ({ value: `peer:${peer.id}`, label: peer.name })),
  ...context.targets.map(target => ({ value: target.id, label: target.type === 'company' ? `AI 公司「${target.name}」` : `${target.id}（${target.type}）` }))]

const autoRules = (policy, key, accountId, resourceId) => policy.rules.filter(rule =>
  rule.pluginId === key && rule.accountId === accountId && rule.chatId === resourceId && rule.id.startsWith(AUTO))

/** Everything the page can list: what the plugin found now, and what was chosen before and is not there at the moment. */
function offered(policy, key, found) {
  const accounts = found.accounts.map(account => ({ ...account, resources: [...account.resources] }))
  for (const binding of bindingsOf(policy, key)) {
    let account = accounts.find(item => item.id === binding.accountId)
    if (!account) accounts.push(account = { id: binding.accountId, label: binding.accountId, status: 'offline', resources: [] })
    if (!account.resources.some(resource => resource.id === binding.resourceId)) {
      account.resources.push({ id: binding.resourceId, label: binding.label ?? binding.resourceId, missing: true, ...(binding.readOnly && { readOnly: true }) })
    }
  }
  return accounts
}

export function managedPage({ manifest, policy, found, context }) {
  const key = manifest.id
  const options = receivers(context)
  const sections = offered(policy, key, found).map(account => ({
    id: `account-${tag(account.id, '')}`, title: account.label,
    ...(STATUS[account.status] && { description: STATUS[account.status] }),
    empty: '没有检测到可以使用的内容。',
    items: account.resources.flatMap(resource => {
      const binding = bindingFor(policy, key, account.id, resource.id)
      const mark = tag(account.id, resource.id)
      const items = [{ kind: 'toggle', key: `${OURS}use:${mark}`, label: resource.label, value: !!binding,
        description: binding ? '已授权使用这个插件的 Agent 可以使用。' : '关闭时 Agent 看不到，也不能使用。',
        ...(resource.missing ? { badge: '当前未检测到', badgeTone: 'warning' } : resource.readOnly && { badge: '只读', badgeTone: 'neutral' }) }]
      if (!binding || binding.readOnly || !manifest.events.length) return items
      const rules = autoRules(policy, key, account.id, resource.id)
      const target = binding.receiveEvents ? rules[0]?.targetId ?? '' : ''
      const known = options.some(option => option.value === target)
      items.push({ kind: 'select', key: `${OURS}events:${mark}`, label: `「${resource.label}」的事件交给`, value: target,
        options: [{ value: '', label: '不接收' }, ...options, ...(target && !known ? [{ value: target, label: '当前不在线的接收方' }] : [])] })
      if (target) items.push({ kind: 'toggle', key: `${OURS}text:${mark}`, label: '连同正文一起交出去', value: rules.every(rule => rule.includeText),
        description: '关闭时只告诉对方有新事件，不带内容和发送人。' })
      return items
    }),
  }))
  return {
    title: `${displayText(manifest.title, 160) || key}设置`,
    subtitle: '选择 Agent 可以使用哪些内容。哪些 Agent 能用插件，在账号的权限页里定。',
    actions: [{ id: `${OURS}refresh`, label: '重新检测' }, ...(found.hidden ? [{ id: `${OURS}wake`, label: '唤醒窗口并检测' }] : [])],
    ...(found.diagnostics?.length && { warning: found.diagnostics.join(' ') }),
    sections: sections.length ? sections : [{ id: 'accounts', title: '账号和内容', items: [], empty: '没有检测到账号。请打开对应应用，再重新检测。' }],
  }
}

/** The sections every plugin's page ends with. */
export function sharedSections({ manifest, policy, context }) {
  if (!manifest.tools.some(tool => tool.effect === 'write')) return []
  const names = new Map(context.peers.map(peer => [peer.id, peer.name]))
  return [{ id: 'writers', title: '可以执行写操作的 Agent', empty: '还没有。Agent 第一次执行写操作时会先问你。',
    description: '同意过一次就一直有效。插件标明每次都要确认的操作不在此列，仍会每次问你。',
    items: policy.writers.filter(writer => writer.pluginId === manifest.id).map(writer => ({
      kind: 'button', key: writer.peerId, action: `${OURS}revoke`, label: names.get(writer.peerId) ?? `Agent ${writer.peerId.slice(0, 8)}`,
      description: `${writer.at.slice(0, 10)} 同意`, badge: '收回', tone: 'destructive' })) }]
}

/** A plugin with neither resources nor a page of its own. */
export const plainPage = manifest => ({ title: `${displayText(manifest.title, 160) || manifest.id}设置`, actions: [],
  sections: [{ id: 'about', title: '使用', items: [{ kind: 'status', label: '不用另外设置', description: '启用后，账号里允许「使用插件」的 Agent 可以直接使用。' }] }] })

/** The policy after one change on linxiq's part of the page. Throws when what it names is no longer there. */
export function applyHostChange({ manifest, policy, found, context, change, now }) {
  const key = manifest.id
  const next = structuredClone(policy)
  if (change.action === `${OURS}revoke`) {
    next.writers = next.writers.filter(writer => writer.pluginId !== key || writer.peerId !== change.key)
    return next
  }
  const [, name, mark] = /^linxiq:(use|events|text):([0-9a-f]{24})$/.exec(change.key ?? '') ?? []
  if (!name) throw pluginOwnerError('PLUGIN_SETTINGS_INVALID')
  const [account, resource] = offered(policy, key, found).flatMap(item => item.resources.map(entry => [item, entry]))
    .find(([item, entry]) => tag(item.id, entry.id) === mark) ?? []
  if (!resource) throw pluginOwnerError('PLUGIN_SETTINGS_INVALID')
  const accountId = account.id, resourceId = resource.id
  const at = { accountId, resourceId }
  const others = bindingsOf(next, key).filter(binding => binding.accountId !== accountId || binding.resourceId !== resourceId)
  const before = bindingFor(next, key, accountId, resourceId)
  const save = binding => {
    const bindings = checkBindings(binding ? [...others, binding] : others, true)
    if (bindings.length) next.bindings[key] = bindings
    else delete next.bindings[key]
  }
  const withoutAuto = () => next.rules.filter(rule => rule.pluginId !== key || rule.accountId !== accountId || rule.chatId !== resourceId || !rule.id.startsWith(AUTO))
  if (name === 'use') {
    if (change.value !== true) {
      save(undefined)
      next.rules = next.rules.filter(rule => rule.pluginId !== key || rule.accountId !== accountId || rule.chatId !== resourceId)
    } else if (!before) {
      if (resource.missing) throw pluginOwnerError('PLUGIN_RESOURCE_STALE')
      save({ ...at, receiveEvents: false, label: resource.label, ...(resource.readOnly && { readOnly: true }) })
    }
    return next
  }
  if (!before || before.readOnly) throw pluginOwnerError('PLUGIN_SETTINGS_INVALID')
  const rules = autoRules(next, key, accountId, resourceId)
  const target = name === 'events' ? change.value : rules[0]?.targetId
  const includeText = name === 'text' ? change.value === true : rules.length > 0 && rules.every(rule => rule.includeText)
  if (name === 'text' && !target) throw pluginOwnerError('PLUGIN_SETTINGS_INVALID')
  if (target !== '' && (!isId(target) || target !== rules[0]?.targetId && !receivers(context).some(option => option.value === target))) throw pluginOwnerError('PLUGIN_SETTINGS_INVALID')
  next.rules = withoutAuto()
  const { receiveSince, ...plain } = before
  if (!target) { save({ ...plain, receiveEvents: false }); return next }
  save({ ...plain, receiveEvents: true, receiveSince: before.receiveEvents ? receiveSince ?? now() : now() })
  const taken = new Set(next.rules.map(rule => digest(ruleScope(rule))))
  for (const event of manifest.events) {
    const rule = { id: `${AUTO}${tag(`${key}\0${event}`, mark)}`, pluginId: key, name: event, accountId, chatId: resourceId, targetId: target, includeText }
    if (!taken.has(digest(ruleScope(rule)))) next.rules.push(rule)
  }
  return next
}

