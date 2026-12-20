/** The company's WeChat channels. Only a local window can change the local plugin's routing policy. */
import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { controlPath } from '../control.js'
import { askPlugin } from '../link-lost.js'
import { eachLine } from '../lines.js'
import { digest, ruleScope } from '../plugins/policy.js'
import { eventOf } from './events.js'
import { companyError, inTime } from './service.js'

const WECHAT = 'plugin:wechat', EVENT = 'message.received'
const SENT = ['verified', 'partial', 'unknown', 'local_echo', 'not_executed', 'yielded_to_owner', 'interrupted_by_inbound']
const GROUP_SUFFIX = '@chatroom'
const bare = chat => chat.replace(/^wechat-chat:/, '')
const resource = chat => 'wechat-chat:' + bare(chat)
const offline = () => companyError('OFFLINE', '联系不上那台电脑的微信插件，请确认电脑在线、插件已启用')

/** main.mjs gives companies an RPC client. Adapt that narrow link to askPlugin without opening a second controller. */
function pluginLink(link) {
  if (link.mcp) return link
  return {
    connect: async device => ({ client: await link.connect(device) }),
    drop: device => link.drop?.(device),
    async mcp(device, connector, method, params, { signal } = {}) {
      const client = await link.connect(device)
      const waitingForOwner = connector === WECHAT && params?.name === 'wechat_send' &&
        /^wx:[0-9a-f]{64}$/.test(params._meta?.['linxiq.com/requestId'])
      const { message } = await client.rpc('link.mcp', { connector, message: { jsonrpc: '2.0', id: randomUUID(), method, params } }, signal, { timeoutMs: waitingForOwner ? 640_000 : 25_000 })
      if (message?.error) throw companyError(message.error.code, message.error.message)
      return message?.result
    },
  }
}

/** The plugin bridge forwards text parts, including JSON serialized from structuredContent. */
function unpack(answer) {
  if (answer?.structuredContent) return answer.structuredContent
  if (!answer?.content) return answer
  for (const part of answer.content) {
    if (part.type !== 'text') continue
    try { return JSON.parse(part.text) } catch { /* Other parts can be human-readable. */ }
  }
}

async function say(link, server, company, { id, channel, text, mention, link: open, task }, signal) {
  const { device, account, chat, plugin } = channel
  if (plugin !== WECHAT && plugin !== 'wechat') throw offline()
  if (!chat || bare(chat) === '*') throw companyError('INVALID', '私聊回复缺少收件人')
  if (open && task) {
    const page = new URL('/app/company', server)
    page.searchParams.set('company', company)
    page.hash = `/c/${encodeURIComponent(company)}/tasks/${encodeURIComponent(task)}`
    text += '\n' + page.href
  }
  const args = { action: mention?.length ? 'mention' : 'text', account_id: account, chat_id: bare(chat), text,
    ...(mention?.length ? { targets: mention } : {}) }
  let answer
  try {
    // The plugin host reads _meta, not the JSON-RPC sequence number. Keep it across transport retries and restarts.
    answer = await askPlugin(pluginLink(await link()), device, WECHAT, 'tools/call',
      { name: 'wechat_send', arguments: args, _meta: { 'linxiq.com/requestId': id } }, { requestId: id, ...(signal ? { signal } : {}) })
  } catch (error) {
    if (['PLUGIN_WRITE_UNKNOWN', 'PLUGIN_WRITE_ANSWERED'].includes(error.code)) return { status: 'unknown' }
    if (error.code === 'MAY_HAVE_RUN' && !/timeout|timed out/i.test(`${error.cause?.code} ${error.cause?.message}`)) return { status: 'unknown' }
    throw offline()
  }
  const value = unpack(answer), reply = value?.result ?? value
  if (/^wx:[0-9a-f]{64}$/.test(id) && answer?.isError === true && ['declined', 'expired', 'not_confirmed'].includes(reply?.status))
    return { status: reply.status }
  if (!SENT.includes(reply?.status)) {
    if (/PLUGIN_(AWAY|DISABLED|UNAVAILABLE|PAUSED|NOT_FOUND)|插件(未配置|没开|未启用)/.test(answer?.content?.[0]?.text)) throw offline()
    return { status: 'unknown' }
  }
  const { status, sent = reply.sent_segments, unsent = reply.unsent_segments, retryAfter = reply.retry_after_seconds } = reply
  return { status, ...(sent != null ? { sent } : {}), ...(unsent != null ? { unsent } : {}), ...(retryAfter != null ? { retryAfter } : {}) }
}

/** The same owner-only route operation as the plugin settings and CLI. Never edit policy.json behind a running plugin. */
function localPlugin(home, action, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(controlPath(home))
    const failed = () => { socket.destroy(); reject(companyError('OFFLINE', '没有连上本机插件中心，请打开灵栖再点一次接上')) }
    socket.setTimeout(15_000, failed)
    socket.once('error', failed)
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method: 'plugins', params: { action, params } }) + '\n'))
    eachLine(socket, line => {
      socket.destroy()
      try {
        const reply = JSON.parse(line)
        if (reply.error) reject(companyError(reply.code ?? 'INVALID', reply.error))
        else if (reply.result) resolve(reply.result)
        else failed()
      } catch { failed() }
    }, failed)
  })
}

const ruleKey = rule => 'company-' + digest(ruleScope(rule)).slice(0, 32)
const scopeFor = (company, accountId, chatId) => ({ pluginId: 'wechat', name: EVENT, accountId, chatId, targetId: 'company:' + company })
function ruleFor(company, { account, chat, of }, reference) {
  const dm = chat === '*', chatId = dm ? '*' : resource(chat)
  if (!dm && of !== eventOf(account, chatId)) throw companyError('INVALID', '这个群和所选的微信账号对不上，请刷新后重选')
  const rule = { ...scopeFor(company, account, chatId), includeText: true }
  // Wildcard offers carry no account or of. Remember the core's opaque reference in the rule ID for multi-account lookups.
  return dm ? { id: ruleKey(rule) + '-' + reference, ...rule, exceptChatSuffix: GROUP_SUFFIX } : { id: ruleKey(rule), ...rule }
}

/** Only the scope digest and the core's reference go to another window of this account. */
async function privateRules(home, company) {
  const { rules } = await localPlugin(home, 'status').catch(() => ({ rules: [] }))
  return rules.filter(rule => rule.pluginId === 'wechat' && rule.name === EVENT && rule.targetId === 'company:' + company &&
    rule.chatId === '*' && rule.exceptChatSuffix === GROUP_SUFFIX && rule.includeText).map(rule => {
    const key = ruleKey(rule)
    return { key, of: rule.id.startsWith(key + '-') ? rule.id.slice(key.length + 1) : null }
  })
}

const routed = (offers, of) => offers?.events?.some(one => one.plugin === 'wechat' && one.name === EVENT && one.of === of && one.text === true)

/** Both lists may contain a group. Sessions also contain private chats, and groups may include quiet ones without a session. */
async function groupsOn(link, computer, signal) {
  const { id: device, name: deviceName } = computer
  let connectors = computer.describe?.connectors
  if (!connectors && !link.mcp) {
    const client = await link.connect(device)
    connectors = (await client.rpc('harness.transport.describe', {}, signal, { timeoutMs: 5000 }))?.connectors
  }
  if (connectors && !connectors.some(one => one.type === WECHAT)) return []
  const call = async (name, account) => {
    const answer = await askPlugin(pluginLink(link), device, WECHAT, 'tools/call',
      { name, arguments: { action: 'list', ...(account ? { account_id: account } : {}) } }, { signal })
    if (answer?.isError) return
    const value = unpack(answer)
    return value?.result ?? value
  }
  const found = new Map(), accounts = new Map()
  function collect(value, account) {
    if (!value) return
    if (Array.isArray(value)) { for (const item of value) collect(item, account); return }
    if (typeof value !== 'object') return
    account = value.account_id ?? value.accountId ?? account
    const key = value.chat_id ?? value.group_id ?? value.resourceId ?? value.chatId
    if (typeof account === 'string' && account) {
      const label = value.account_name || value.accountName || value.account_nickname || (!key && (value.nickname || value.display_name || value.name))
      accounts.set(account, label || accounts.get(account) || account.replace(/^wechat-account:/, ''))
    }
    if (account && typeof key === 'string' && key.endsWith(GROUP_SUFFIX)) {
      const chat = bare(key), of = eventOf(account, resource(chat))
      const name = value.display_name || value.group_name || value.name || value.remark || found.get(of)?.name || chat
      found.set(of, { device, deviceName, plugin: WECHAT, account, chat, name, of })
    }
    for (const name of ['accounts', 'sessions', 'groups', 'items', 'data']) if (value[name]) collect(value[name], account)
  }
  collect(await call('wechat_sessions_read').catch(() => null))
  for (const account of accounts.size ? [...accounts.keys()] : [undefined]) collect(await call('wechat_groups_read', account).catch(() => null), account)
  const personal = [...accounts].map(([account, name]) => ({ device, deviceName, plugin: WECHAT, account, chat: '*', name: name + '的私聊' }))
  return [...found.values(), ...personal]
}

export function createChannels({ home, link, server, computers, request, plugins, remoteEvents }) {
  return {
    say: (company, message, signal) => say(link, server(), company, message, signal),
    privateRules: company => privateRules(home, company),
    async groups(company, signal) {
      const [{ channels }, all, controller, offers] = await Promise.all([
        request(company, { action: 'channel.list' }, signal), computers(), link(), plugins?.offers?.(company),
      ])
      const results = await Promise.all(all.filter(one => one.online).map(async one => {
        const groups = await inTime(groupsOn(controller, one, signal), 15_000, offline()).catch(() => [])
        const active = channels.filter(row => row.kind === 'wechat' && row.state === 'on' && row.device === one.id)
        // A successful connect on another computer may still be missing the local routing rule.
        const personal = active.filter(row => row.private)
        const there = !one.here && active.length && remoteEvents ? await remoteEvents(one.id, company, !!personal.length).catch(() => null) : null
        const rules = one.here && personal.length ? await privateRules(home, company) : there?.privateRules ?? []
        const hasRule = of => one.here ? routed(offers, of) : there?.items?.some(item => item.source === WECHAT && item.name === EVENT && item.of === of)
        return groups.map(group => {
          if (group.chat !== '*') return { ...group, connected: active.some(row => row.of === group.of) && !!hasRule(group.of) }
          const key = ruleKey(scopeFor(company, group.account, '*'))
          const known = rules.find(rule => rule.key === key)
          return { ...group, connected: !!known && personal.some(row => !known.of || row.of === known.of) }
        })
      }))
      return { items: results.flat() }
    },

    /** Called by window.js only after channel.connect succeeded, including a second click on the plugin computer. */
    async connected(company, params, channel) {
      const computer = (await computers()).find(one => one.id === channel.device)
      if (!computer?.here) return { channel, connected: false, note: `到 ${computer?.name ?? '装微信插件的电脑'} 上打开公司窗口点一次接上` }
      if (channel.state !== 'on') return { channel, connected: false, note: '请先在公司里开启这个对话' }
      const dm = params.chat === '*'
      if (dm !== !!channel.private || (!dm && channel.of !== params.of) || params.device !== channel.device) throw companyError('INVALID', '对话所在的电脑变了，请刷新后重选')
      const rule = ruleFor(company, params, channel.of)
      const offers = !dm && await plugins?.offers?.(company)
      if (!dm && routed(offers, params.of)) return { channel, connected: true }
      // Reuse an existing ID and keep any filters the owner set, without losing the private rule's exclusion.
      if (dm || offers?.events?.some(one => one.plugin === 'wechat' && one.name === EVENT && one.of === params.of)) {
        const { rules } = await localPlugin(home, 'status')
        const previous = rules.find(one => ruleKey(one) === ruleKey(rule))
        if (previous) {
          if (dm && previous.includeText && previous.exceptChatSuffix === GROUP_SUFFIX) return { channel, connected: true }
          Object.assign(rule, previous, { includeText: true }, dm ? { exceptChatSuffix: GROUP_SUFFIX } : {})
        }
      }
      const saved = await localPlugin(home, 'route', rule)
      if (!saved.ok) throw companyError('INVALID', '没有保存消息规则，请在插件中心检查微信设置')
      return { channel, connected: true }
    },
  }
}
