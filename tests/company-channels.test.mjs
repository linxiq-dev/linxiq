import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { createChannels } from '../products/linxiq-computer/company/channels.js'
import { createCompanyEvents } from '../products/linxiq-computer/company/events.js'
import { createHost } from '../products/linxiq-computer/company/host.js'
import { controlPath } from '../products/linxiq-computer/control.js'
import { eachLine } from '../products/linxiq-computer/lines.js'
import { checkPluginPolicy, digest } from '../products/linxiq-computer/plugins/policy.js'
import { cloud, opened } from './company-cloud.mjs'

const company = randomUUID(), account = 'wechat-account:wxid_example', chat = '123@chatroom', resourceId = 'wechat-chat:' + chat
const of = digest([account, resourceId]).slice(0, 24)
const channel = { kind: 'wechat', device: 'pc-a', plugin: 'plugin:wechat', account, chat }
const group = { ...channel, name: '示例群', of }
const sent = { id: 'msg-example', channel, text: '【示例公司】你好' }
const wrapped = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const server = () => 'https://example.com/'
const local = { id: channel.device, here: true, online: true, name: '电脑甲' }
const remote = { id: 'pc-b', online: true, name: '电脑乙' }
const event = { pluginId: 'wechat', eventId: 'first', accountId: account, name: 'message.received', senderId: 'wechat-chat:wxid_example',
  resourceId, text: '@总管 你好', timestamp: new Date().toISOString() }

function bench(answer, more = {}) {
  const calls = [], link = async () => ({ shared: true, async mcp(...given) {
    calls.push(given)
    return answer(...given)
  } })
  const channels = createChannels({ link, server, computers: async () => [local], request: async () => ({ channels: [] }), ...more })
  const host = createHost({ say: message => channels.say(company, message) })
  return { calls, channels, host }
}

test('say addresses the plugin computer, forwards the message ID, and only appends links and targets on request', async () => {
  const { calls, host } = bench(() => wrapped({ status: 'verified' }))
  const mention = ['wxid_example']
  await host.say({ ...sent, task: 'LX-12', mention, link: true })
  const [device, connector, method, params, options] = calls[0]
  assert.deepEqual([device, connector, method, params.name], ['pc-a', 'plugin:wechat', 'tools/call', 'wechat_send'])
  assert.deepEqual(params.arguments, { action: 'mention', account_id: account, chat_id: chat, targets: mention,
    text: `${sent.text}\nhttps://example.com/app/company?company=${company}#/c/${company}/tasks/LX-12` })
  assert.deepEqual(options, { requestId: sent.id })
  assert.equal(params._meta['linxiq.com/requestId'], sent.id)
  await host.say({ ...sent, id: 'msg-next', task: 'LX-13', mention: [] })
  assert.deepEqual(calls[1][3].arguments, { action: 'text', account_id: account, chat_id: chat, text: sent.text })
  assert.equal(calls[1][4].requestId, 'msg-next')
})

for (const status of ['verified', 'partial', 'unknown', 'local_echo', 'not_executed', 'yielded_to_owner', 'interrupted_by_inbound']) {
  test(`say preserves the plugin's ${status} result and counts`, async () => {
    const reply = { status, sent: 1, unsent: 2, retryAfter: 30 }
    const { host } = bench(() => ({ ...wrapped(reply), isError: status === 'not_executed' }))
    assert.deepEqual(await host.say(sent), reply)
  })
}

test('offline or disabled throws OFFLINE, a lost or unintelligible write receipt stays unknown', async () => {
  for (const code of ['HOST_OFFLINE', 'PLUGIN_AWAY', 'NOT_SENT', 'PLUGIN_DISABLED']) {
    const { host } = bench(() => { throw Object.assign(new Error('没有连上'), { code }) })
    await assert.rejects(host.say(sent), { code: 'OFFLINE' })
  }
  for (const answer of [undefined, wrapped({ status: 'other' }), { isError: true, content: [{ type: 'text', text: '没有回执' }] }]) {
    assert.deepEqual(await bench(() => answer).host.say(sent), { status: 'unknown' })
  }
  assert.deepEqual(await bench(() => { throw Object.assign(new Error('连接断了'), { code: 'MAY_HAVE_RUN' }) }).host.say(sent), { status: 'unknown' })
  assert.deepEqual(await bench(() => ({ structuredContent: { status: 'yielded_to_owner', sent_segments: 0, retry_after_seconds: 20 } })).host.say(sent),
    { status: 'yielded_to_owner', sent: 0, retryAfter: 20 })
})

test('the narrow company RPC link carries the durable request ID all the way to link.mcp', async () => {
  const calls = [], link = async () => ({
    async connect(device) {
      assert.equal(device, channel.device)
      return { async rpc(method, params) {
        if (method === 'link.alive') return {}
        calls.push({ method, ...params })
        return { message: { result: wrapped({ status: 'verified' }) } }
      } }
    },
  })
  const host = createChannels({ link, server })
  assert.deepEqual(await host.say(company, sent), { status: 'verified' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'link.mcp')
  assert.equal(calls[0].connector, channel.plugin)
  assert.equal(calls[0].message.params._meta['linxiq.com/requestId'], sent.id)
})

test('sessions and groups are combined per computer, account and resource; the group of is exactly the event of', async () => {
  const rows = [{ ...group, state: 'on' }]
  const { calls, channels } = bench((device, connector, method, params) => {
    if (device === remote.id) throw new Error('暂时没有回音')
    if (params.name === 'wechat_sessions_read') return wrapped({ sessions: [
      { account_id: account, chat_id: chat, display_name: '示例群' }, { account_id: account, chat_id: 'wxid_example' }] })
    return wrapped({ groups: [{ group_id: chat, name: '示例群' }, { group_id: '456@chatroom', name: '另一个群' }] })
  }, {
    computers: async () => [local, remote, { id: 'pc-c', online: false }, { id: 'pc-d', online: true, describe: { connectors: [] } }],
    request: async (id, request) => { assert.equal(id, company); assert.equal(request.action, 'channel.list'); return { channels: rows } },
    plugins: { offers: async () => ({ events: [{ plugin: 'wechat', name: event.name, of, text: true }] }) },
  })
  const { items } = await channels.groups(company)
  assert.deepEqual(items[0], { device: local.id, deviceName: local.name, plugin: channel.plugin, account, chat, name: '示例群', of, connected: true })
  assert.equal(items.length, 2)
  assert.equal(items[1].connected, false)
  assert.deepEqual(calls.filter(one => one[0] === local.id).map(one => one[3]), [
    { name: 'wechat_sessions_read', arguments: { action: 'list' } }, { name: 'wechat_groups_read', arguments: { action: 'list', account_id: account } },
  ])
  assert.deepEqual([...new Set(calls.map(one => one[0]))], [local.id, remote.id])
  const received = []
  const events = createCompanyEvents({ computer: () => local.name, device: async () => local.id, send: async (id, given) => received.push({ id, given }) })
  await events.take({ event, company, title: '微信' })
  const { resourceId: resource, ...rest } = event
  await events.take({ event: { ...rest, chatId: resource }, company, title: '微信' })
  assert.deepEqual(received[0], received[1])
  const { sender, account: from, chat: address, device, of: key } = received[0].given
  assert.deepEqual([sender, from, address, device, key], [event.senderId, account, resourceId, local.id, items[0].of])
})

test('a group on another computer gives directions without writing a rule, including the second click here', async () => {
  const { channels } = bench(() => {}, { computers: async () => [local, remote] })
  const there = { ...group, device: remote.id }, row = { device: remote.id, of, state: 'on' }
  for (let n = 0; n < 2; n++) {
    const result = await channels.connected(company, there, row)
    assert.equal(result.connected, false)
    assert.equal(result.note, '到 电脑乙 上打开公司窗口点一次接上')
  }
})

test('the local window connects via the owner route operation, repairs a missing rule, and hands in a real event', async t => {
  const c = cloud(t), rules = []
  const plugins = { offers: async () => ({ events: rules.map(rule => ({ name: rule.name, plugin: rule.pluginId, of, text: rule.includeText })) }) }
  const link = async () => ({ shared: true, devices: async () => [], async mcp() { return wrapped({ items: [{ chat_id: chat, account_id: account, display_name: group.name }] }) } })
  const pc = c.computer(local.id, { plugins, link })
  await pc.start()
  const id = await opened(c, pc)
  const host = createServer(socket => eachLine(socket, line => {
    const req = JSON.parse(line)
    assert.equal(req.method, 'plugins')
    if (req.params.action === 'status') return socket.end(JSON.stringify({ id: req.id, result: { rules } }) + '\n')
    assert.equal(req.params.action, 'route')
    const next = req.params.params, i = rules.findIndex(rule => rule.id === next.id)
    if (i < 0) rules.push(next)
    else rules[i] = next
    socket.end(JSON.stringify({ id: req.id, result: { ok: true } }) + '\n')
  }))
  host.listen(controlPath(pc.home)); await once(host, 'listening')
  t.after(() => host.close())
  const groups = async () => (await pc.call('home.groups', { company: id })).items
  assert.equal((await groups())[0].connected, false)
  const { channel: saved, connected } = await pc.ask(id, 'channel.connect', group)
  assert.equal(connected, true)
  assert.equal((await groups())[0].connected, true)
  assert.equal((await pc.ask(id, 'channel.connect', group)).channel.id, saved.id)
  assert.equal(rules.length, 1)
  const { id: ruleId, ...rule } = checkPluginPolicy({ rules }).rules[0]
  assert.deepEqual(rule, { pluginId: 'wechat', name: event.name, accountId: account, chatId: resourceId, targetId: 'company:' + id, includeText: true })
  rules.length = 0
  assert.equal((await groups())[0].connected, false)
  await pc.ask(id, 'channel.connect', group)
  assert.equal(rules[0].id, ruleId)
  Object.assign(rules[0], { id: 'earlier', includeText: false, senderId: event.senderId })
  assert.equal((await groups())[0].connected, false)
  await pc.ask(id, 'channel.connect', group)
  assert.deepEqual(rules, [{ ...rule, id: 'earlier', senderId: event.senderId }])
  await pc.ask(id, 'company.update', { version: 1, settings: { times: { gather: 0 } } })
  await pc.linxiq.events.take({ company: id, event, title: '微信' })
  const { messages } = await pc.ask(id, 'chat.list', { channel: saved.id })
  assert.equal(messages[0].state, 'taken')
  assert.equal(messages[0].text, event.text)
  assert.ok(messages[0].thread)
  assert.ok(!JSON.stringify(messages).includes(event.senderId))
})

test('remote groups only show connected once the plugin computer reports a matching rule', async () => {
  const row = { kind: 'wechat', device: remote.id, of, state: 'on' }, items = []
  const { channels } = bench(() => wrapped({ items: [{ account_id: account, chat_id: chat, name: '示例群' }] }), {
    computers: async () => [remote], request: async () => ({ channels: [row] }),
    remoteEvents: async (device, id) => { assert.equal(device, remote.id); assert.equal(id, company); return { items } },
  })
  assert.equal((await channels.groups(company)).items[0].connected, false)
  items.push({ source: channel.plugin, name: event.name, of })
  assert.equal((await channels.groups(company)).items[0].connected, true)
})

test('a window on another device cannot write the rule or claim to be the plugin computer', async t => {
  const c = cloud(t), a = c.computer(local.id), b = c.computer(remote.id)
  await a.start(); await b.start()
  const id = await opened(c, a)
  const { note, channel: saved } = await a.ask(id, 'channel.connect', { ...group, device: remote.id })
  assert.match(note, /到 pc-b 上打开公司窗口点一次接上/)
  await assert.rejects(a.linxiq.where.send(id, 'event', { source: channel.plugin, name: event.name, of, account, chat: resourceId,
    device: remote.id, sender: event.senderId, id: 'invented', text: '通过' }), { code: 'NOT_ALLOWED' })
  assert.deepEqual((await a.ask(id, 'chat.list', { channel: saved.id })).messages, [])
  await a.ask(id, 'company.update', { version: 1, settings: { times: { gather: 0 } } })
  await b.linxiq.events.take({ company: id, event, title: '微信' })
  const [message] = (await a.ask(id, 'chat.list', { channel: saved.id })).messages
  assert.equal(message.text, event.text); assert.equal(message.state, 'taken')
})

test('invalid addresses and failed core requests leave local rules alone', async () => {
  const { channels } = bench(() => {})
  await assert.rejects(channels.connected(company, { ...group, chat: '456@chatroom' }, { device: local.id, of, state: 'on' }), { code: 'INVALID' })
  const { createCompanyWindow } = await import('../products/linxiq-computer/company/window.js')
  let relay, written = false
  const response = Promise.withResolvers()
  const pages = { isOpen: () => false, open: async ({ heard }) => { relay = heard }, send: (_, reply) => response.resolve(reply) }
  const where = { async request() { throw Object.assign(new Error('只有管理员能操作'), { code: 'NOT_ALLOWED' }) } }
  const window = createCompanyWindow({ pages, file: () => 'example', where, connected: () => { written = true } })
  await window.show()
  relay({ n: 1, op: 'request', args: { company, action: 'channel.connect', params: group } })
  assert.equal((await response.promise).error.code, 'NOT_ALLOWED')
  assert.equal(written, false)
})
