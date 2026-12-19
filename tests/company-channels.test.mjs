import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import test from 'node:test'
import { createChannels } from '../products/linxiq-computer/company/channels.js'
import { createCompanyEvents } from '../products/linxiq-computer/company/events.js'
import { createHost } from '../products/linxiq-computer/company/host.js'
import { controlPath } from '../products/linxiq-computer/control.js'
import { eachLine } from '../products/linxiq-computer/lines.js'
import { createEventRouter } from '../products/linxiq-computer/plugins/event-router.js'
import { checkPluginPolicy, digest } from '../products/linxiq-computer/plugins/policy.js'
import { cloud, opened, USER } from './company-cloud.mjs'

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
  assert.equal(items.length, 3)
  assert.deepEqual(items[2], { device: local.id, deviceName: local.name, plugin: channel.plugin, account, chat: '*', name: 'wxid_example的私聊', connected: false })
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

async function pluginPipe(t, pc, rules) {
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
}

test('the local window connects via the owner route operation, repairs a missing rule, and hands in a real event', async t => {
  const c = cloud(t), rules = []
  const plugins = { offers: async () => ({ events: rules.map(rule => ({ name: rule.name, plugin: rule.pluginId, of, text: rule.includeText })) }) }
  const link = async () => ({ shared: true, devices: async () => [], async mcp() { return wrapped({ items: [{ chat_id: chat, account_id: account, display_name: group.name }] }) } })
  const pc = c.computer(local.id, { plugins, link })
  await pc.start()
  const id = await opened(c, pc)
  await pluginPipe(t, pc, rules)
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
  // Only people on the roster are heard (s19 3.1); the sender is one of them here.
  await pc.ask(id, 'contact.save', { kind: 'wechat', handle: event.senderId, state: 'allowed' })
  await pc.linxiq.events.take({ company: id, event, title: '微信' })
  // It reached triage: with no lead in this company, the owner is told nobody looks at it (s19 3.2).
  assert.ok((await pc.ask(id, 'card.list')).cards.some(card => card.title.includes('这句话没人看') && card.body.text.includes(event.text)))
  const { messages } = await pc.ask(id, 'chat.list', { channel: saved.id })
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
  await a.ask(id, 'contact.save', { kind: 'wechat', handle: event.senderId, state: 'allowed' })
  await b.linxiq.events.take({ company: id, event, title: '微信' })
  assert.ok((await a.ask(id, 'card.list')).cards.some(card => card.title.includes('这句话没人看') && card.body.text.includes(event.text)))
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

const privateRule = { id: 'private', pluginId: 'wechat', name: event.name, accountId: account, chatId: '*',
  exceptChatSuffix: '@chatroom', targetId: 'company:' + company, includeText: true }

test('exceptChatSuffix rejects only matching suffixes; older wildcard rules keep matching groups', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'company-routes-'))
  const { exceptChatSuffix, ...original } = privateRule
  const rules = checkPluginPolicy({ rules: [
    privateRule, { ...original, id: 'old', targetId: 'peer:old' },
    { ...original, id: 'custom', targetId: 'peer:custom', exceptChatSuffix: '.example' },
  ] }).rules
  assert.equal(rules[0].exceptChatSuffix, exceptChatSuffix)
  assert.ok(!('exceptChatSuffix' in rules[1]))
  const router = createEventRouter({ directory, rules })
  t.after(async () => { await router.close(); await rm(directory, { recursive: true, force: true }) })
  const publish = chatId => router.publish({ ...event, eventId: randomUUID(), chatId, timestamp: new Date().toISOString() })
  assert.equal((await publish(resourceId)).queued, 2)
  assert.equal(await router.companyNext(), null)
  assert.equal((await router.poll('old')).event.chatId, resourceId)
  assert.equal((await publish('peer.example')).queued, 2)
  assert.equal((await router.companyNext()).event.chatId, 'peer.example')
  assert.equal((await publish('peer@chatroom-extra')).queued, 3)
  assert.equal((await router.companyNext()).event.chatId, 'peer@chatroom-extra')
})

test('policy refuses malformed suffixes and preserves the exclusion across serialization', () => {
  for (const exceptChatSuffix of ['', null, true, {}, 'x'.repeat(257), 'bad\nvalue']) {
    assert.throws(() => checkPluginPolicy({ rules: [{ ...privateRule, exceptChatSuffix }] }))
  }
  const saved = checkPluginPolicy({ rules: [privateRule] })
  assert.deepEqual(checkPluginPolicy(JSON.parse(JSON.stringify(saved))).rules, [privateRule])
})

test('private events carry the actual account, chat and sender, leaving of for the core', async () => {
  const received = []
  const events = createCompanyEvents({ computer: () => local.name, device: async () => local.id, send: async (_id, given) => received.push(given) })
  const { resourceId: ignored, ...rest } = event
  const peer = 'wechat-chat:wxid_example'
  await events.take({ company, event: { ...rest, resourceId: peer }, title: '微信' })
  await events.take({ company, event: { ...rest, chatId: peer }, title: '微信', of: 'individual-chat' })
  assert.deepEqual(received[0], received[1])
  assert.ok(!('of' in received[0]))
  assert.deepEqual([received[0].account, received[0].chat, received[0].sender, received[0].device], [account, peer, peer, local.id])
  assert.equal((await bench(() => wrapped({ status: 'verified' })).host.say({ ...sent, channel: { ...channel, chat: peer } })).status, 'verified')
  await assert.rejects(bench(() => assert.fail('a wildcard cannot receive a reply')).host.say({ ...sent, channel: { ...channel, chat: '*' } }), { code: 'INVALID' })
})

test('each account has one private entry, even with no groups, and only the plugin window can bind the wildcard', async t => {
  const c = cloud(t), rules = [], other = 'wechat-account:example-two'
  const sessions = { accounts: [
    { account_id: account, nickname: '账号甲', sessions: [{ chat_id: 'wxid_example', display_name: '示例好友' }] },
    { account_id: other, account_name: '账号乙', sessions: [] },
  ] }
  const link = async () => ({ shared: true, devices: async () => [], async mcp(_device, _plugin, _method, { name }) {
    return wrapped(name === 'wechat_sessions_read' ? sessions : { groups: [] })
  } })
  const pc = c.computer(local.id, { link })
  await pc.start()
  const id = await opened(c, pc)
  await pluginPipe(t, pc, rules)
  const entries = async () => (await pc.call('home.groups', { company: id })).items
  const [first, second] = await entries()
  assert.deepEqual((await entries()).map(one => [one.name, one.account, one.chat, one.connected]), [
    ['账号甲的私聊', account, '*', false], ['账号乙的私聊', other, '*', false],
  ])
  assert.ok(!('of' in first)); assert.ok(!('of' in second))
  const connect = ({ account, chat, name, device, plugin }) => pc.ask(id, 'channel.connect', { kind: 'wechat', account, chat, name, device, plugin })
  const result = await connect(first)
  assert.equal(result.connected, true); assert.equal(result.channel.private, true)
  assert.match(result.channel.of, /^dm:[a-f0-9]{24}$/)
  assert.equal((await connect(first)).channel.id, result.channel.id)
  assert.equal(rules.length, 1)
  const [rule] = checkPluginPolicy({ rules }).rules
  assert.deepEqual(rule, { ...privateRule, id: rule.id, targetId: 'company:' + id })
  assert.deepEqual((await entries()).map(item => item.connected), [true, false])
  await connect(second)
  assert.deepEqual((await entries()).map(item => item.connected), [true, true])
  delete rules[0].exceptChatSuffix
  assert.deepEqual((await entries()).map(item => item.connected), [false, true])
  await connect(first)
  assert.equal(rules[0].exceptChatSuffix, '@chatroom'); assert.equal(rules.length, 2)
  await pc.ask(id, 'channel.update', { channel: result.channel.id, version: 1, state: 'off' })
  assert.deepEqual((await entries()).map(item => item.connected), [false, true])
  const caller = { user: USER, agent: false, person: true }
  const read = { op: 'events', company: id, privateRules: true }
  const routes = await pc.linxiq.device(read, caller)
  assert.equal(routes.privateRules.length, 2)
  assert.ok(!JSON.stringify(routes.privateRules).includes(account))
  assert.equal((await pc.linxiq.device(read, { ...caller, person: false })).privateRules, undefined)
  await assert.rejects(pc.linxiq.device(read, { ...caller, agent: true }), { code: 'NOT_ALLOWED' })
  const elsewhere = createChannels({ server, link, computers: async () => [{ ...local, here: false }],
    request: async () => pc.ask(id, 'channel.list'), remoteEvents: async () => routes })
  assert.deepEqual((await elsewhere.groups(id)).items.map(item => item.connected), [false, true])
  assert.equal((await elsewhere.connected(id, first, result.channel)).note, '到 电脑甲 上打开公司窗口点一次接上')
  assert.equal(rules.length, 2)
})
