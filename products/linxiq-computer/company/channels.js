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
      const { message } = await client.rpc('link.mcp', { connector, message: { jsonrpc: '2.0', id: randomUUID(), method, params } }, signal, { timeoutMs: 25_000 })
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

async function say(link, server, company, { id, channel, text, mention, link: open, task }) {
  const { device, account, chat, plugin } = channel
  if (plugin !== WECHAT && plugin !== 'wechat') throw offline()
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
      { name: 'wechat_send', arguments: args, _meta: { 'linxiq.com/requestId': id } }, { requestId: id })
  } catch (error) {
    if (['PLUGIN_WRITE_UNKNOWN', 'PLUGIN_WRITE_ANSWERED'].includes(error.code)) return { status: 'unknown' }
    if (error.code === 'MAY_HAVE_RUN' && !/timeout|timed out/i.test(`${error.cause?.code} ${error.cause?.message}`)) return { status: 'unknown' }
    throw offline()
  }
  const value = unpack(answer), reply = value?.result ?? value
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

function ruleFor(company, { account, chat, of }) {
  const chatId = resource(chat)
  if (of !== eventOf(account, chatId)) throw companyError('INVALID', '这个群和所选的微信账号对不上，请刷新后重选')
  const rule = { pluginId: 'wechat', name: EVENT, accountId: account, chatId, targetId: `company:${company}`, includeText: true }
  return { id: 'company-' + digest(ruleScope(rule)).slice(0, 32), ...rule }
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
  const found = new Map(), accounts = new Set()
  function collect(value, account) {
    if (!value) return
    if (Array.isArray(value)) { for (const item of value) collect(item, account); return }
    if (typeof value !== 'object') return
    account = value.account_id ?? value.accountId ?? account
    if (account) accounts.add(account)
    const key = value.chat_id ?? value.group_id ?? value.resourceId ?? value.chatId
    if (account && typeof key === 'string' && key.endsWith('@chatroom')) {
      const chat = bare(key), of = eventOf(account, resource(chat))
      const name = value.display_name || value.group_name || value.name || value.remark || found.get(of)?.name || chat
      found.set(of, { device, deviceName, plugin: WECHAT, account, chat, name, of })
    }
    for (const name of ['accounts', 'sessions', 'groups', 'items', 'data']) if (value[name]) collect(value[name], account)
  }
  collect(await call('wechat_sessions_read').catch(() => null))
  for (const account of accounts.size ? [...accounts] : [undefined]) collect(await call('wechat_groups_read', account).catch(() => null), account)
  return [...found.values()]
}

export function createChannels({ home, link, server, computers, request, plugins, remoteEvents }) {
  return {
    say: (company, message) => say(link, server(), company, message),
    async groups(company, signal) {
      const [{ channels }, all, controller, offers] = await Promise.all([
        request(company, { action: 'channel.list' }, signal), computers(), link(), plugins?.offers?.(company),
      ])
      const results = await Promise.all(all.filter(one => one.online).map(async one => {
        const groups = await inTime(groupsOn(controller, one, signal), 15_000, offline()).catch(() => [])
        const active = channels.filter(row => row.kind === 'wechat' && row.state === 'on' && row.device === one.id)
        // A successful connect on another computer may still be missing the local routing rule.
        const there = !one.here && active.length && remoteEvents ? await remoteEvents(one.id, company).catch(() => null) : null
        const hasRule = of => one.here ? routed(offers, of) : there?.items?.some(item => item.source === WECHAT && item.name === EVENT && item.of === of)
        return groups.map(group => ({ ...group, connected: active.some(row => row.of === group.of) && !!hasRule(group.of) }))
      }))
      return { items: results.flat() }
    },

    /** Called by window.js only after channel.connect succeeded, including a second click on the plugin computer. */
    async connected(company, params, channel) {
      const computer = (await computers()).find(one => one.id === channel.device)
      if (!computer?.here) return { channel, connected: false, note: `到 ${computer?.name ?? '装微信插件的电脑'} 上打开公司窗口点一次接上` }
      if (channel.state !== 'on') return { channel, connected: false, note: '请先在公司里开启这个群' }
      if (channel.of !== params.of || params.device !== channel.device) throw companyError('INVALID', '群所在的电脑变了，请刷新后重选')
      const rule = ruleFor(company, params)
      const offers = await plugins?.offers?.(company)
      if (!routed(offers, params.of)) {
        // A rule the person made earlier without text has the same scope. Reuse its ID and preserve its filters.
        if (offers?.events?.some(one => one.plugin === 'wechat' && one.name === EVENT && one.of === params.of)) {
          const { rules } = await localPlugin(home, 'status')
          const previous = rules.find(one => digest(ruleScope(one)) === digest(ruleScope(rule)))
          if (previous) Object.assign(rule, previous, { includeText: true })
        }
        const saved = await localPlugin(home, 'route', rule)
        if (!saved.ok) throw companyError('INVALID', '没有保存这个群的消息规则，请在插件中心检查微信设置')
      }
      return { channel, connected: true }
    },
  }
}
