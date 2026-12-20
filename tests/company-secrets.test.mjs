import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { SecretUses } from '../products/linxiq-computer/vault-secrets.js'
import { USER, cloud, opened, programOf } from './company-cloud.mjs'
import { until } from './company-bench.mjs'

// The product build resolves this alias for the SDK's controller.
const hooks = registerHooks({ resolve: (name, context, next) => name === '@local/linxiq-runtime'
  ? { url: new URL('../core/runtime/dist/index.js', import.meta.url).href, shortCircuit: true }
  : next(name, context) })
const { LinkController } = await import('../core/sdk/remote-controller/index.js')
hooks.deregister()

const company = { id: 'co-a', name: '公司甲', online: true }
const item = { id: 'v1', name: '接口甲', kind: 'token', hosts: ['example.com'], command: true }
const value = 'example-$&-test-value'
const hidden = (out, word = value) => {
  for (const text of [word, Buffer.from(word).toString('base64'), encodeURIComponent(word)]) assert.ok(!JSON.stringify(out).includes(text))
}

// Same MCP, company routing and request code as in the client. Both the encrypted link and the HTTP peer are fakes.
function bench(t, { open = true, commands = true, work, companies = [company], personal = [], list, give, fetch } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vault-mcp-')), home = join(root, 'agents', 'agent-a')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ controller: { server: 'https://example.com' } }))
  const sent = [], calls = [], asked = [], uses = [], received = []
  const record = SecretUses.prototype.record
  t.mock.method(SecretUses.prototype, 'record', function (use) { uses.push(use); return record.call(this, use) })
  t.mock.method(LinkController.prototype, 'start', async function () { this.runtime.identities.current = () => ({ deviceId: 'a1' }) })
  t.mock.method(LinkController.prototype, 'close', async () => {})
  t.mock.method(LinkController.prototype, 'connect', async device => ({ client: { async rpc(method, params) {
    if (method === 'link.alive') return {}
    sent.push({ device, method, params })
    return give ? give(params) : { value, name: item.name, hosts: item.hosts, command: true }
  } } }))
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    received.push({ url: String(url), init })
    return fetch ? fetch(url, init) : new Response(init.body ?? init.headers.Authorization, { headers: { location: encodeURIComponent(value) } })
  })
  const device = { deviceId: 'pc-a', name: '电脑甲', online: true, describe: { product: 'linxiq', machineId: 'local', vault: { open },
    connectors: [{ type: 'computer', tools: commands ? ['computer', 'command'] : ['computer'] }] } }
  const controller = { home, agentName: 'agent-a', devices: async () => [device], tools: async () => ({ tools: [] }),
    feedback: async () => ({ items: companies.map(one => ({ ...one, place: { device: 'pc-b', online: true } })) }),
    secrets: async (id, params) => { calls.push({ id, params }); return params.action === 'list' ? { commands, secrets: personal } : { body: '个人的' } },
    membership: { known: () => true, signedIn: () => true, mine: async () => work, desk: { peek: async () => ({}), store: async () => assert.fail('不能进待发箱') },
      companies: { list: async () => companies, request: async (id, request) => {
        asked.push({ id, ...request })
        return { secrets: list ? await list(id, request) : [item] }
      } } } }
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  const serving = serveLocalMcp({ input, output, version: 'test', controller, masterId: 'local', masterName: '电脑甲' })
  t.after(async () => { input.end(); await serving; rmSync(root, { recursive: true, force: true }) })
  createInterface({ input: output }).on('line', line => {
    const msg = JSON.parse(line)
    if (msg.id) waiting.get(msg.id)(msg.result)
  })
  let n = 0
  const call = (args, name = 'link_secrets') => new Promise(resolve => {
    waiting.set(++n, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }) + '\n')
  })
  return { call, sent, calls, asked, uses, received, root }
}

const request = { action: 'request', secret: item.name, url: 'https://api.example.com:8443/resource', method: 'POST', headers: { Authorization: 'Bearer {{secret}}' } }
const command = { action: 'run', env: { EXAMPLE_VAR: item.id }, command: process.platform === 'win32'
  ? '[Console]::Out.Write($env:EXAMPLE_VAR); [Console]::Error.Write($env:EXAMPLE_VAR)'
  : 'printf "%s" "$EXAMPLE_VAR"; printf "%s" "$EXAMPLE_VAR" >&2' }

test('列出个人和在岗公司的条目，离线、未受聘的公司不影响其它条目，值和公司备注不显示', async t => {
  const b = bench(t, { companies: [company, { id: 'co-b', name: '公司乙' }, { id: 'co-c', online: false }],
    personal: [{ ...item, name: '个人接口', id: 'p1', value }],
    list(id) { if (id !== company.id) throw new Error(value); return [{ ...item, note: value, value }] } })
  const answer = await b.call({ action: 'list' }), text = answer.content[0].text
  assert.match(text, /个人接口/); assert.match(text, /接口甲.*公司的：公司甲/); assert.doesNotMatch(text, /公司乙/)
  assert.deepEqual(b.asked.map(one => one.id), ['co-a', 'co-b'])
  assert.equal(b.sent.length, 0); hidden(answer)
})

test('派活身份只发给对应公司，个人保险箱没开也能按名字请求，地址只传域名，回答和用量记录不带值', async t => {
  const work = { company: company.id, run: 'r1.example' }, b = bench(t, { open: false, work })
  const answer = await b.call({ ...request, body: { echo: '{{secret}}' } })
  assert.equal(answer.isError, undefined, answer.content[0].text)
  assert.deepEqual(b.asked, [{ id: company.id, action: 'secret.list', run: work.run }])
  assert.deepEqual(b.sent, [{ device: 'pc-b', method: 'link.company', params: { op: 'secret', as: 'window', company: company.id, secret: item.id, for: 'request', host: 'api.example.com', run: work.run } }])
  assert.equal(b.received[0].init.headers.Authorization, 'Bearer ' + value); assert.equal(JSON.parse(b.received[0].init.body).echo, value)
  assert.equal(b.received[0].init.redirect, 'manual'); assert.equal(b.calls.length, 0)
  assert.match(answer.content[0].text, /秘密 接口甲/); assert.equal(b.uses[0].ok, true)
  hidden([answer, b.uses, b.sent, b.asked])
})

test('公司和个人重名先问 company，指定公司或条目编号可用，指定错了绝不回退到个人', async t => {
  const b = bench(t, { personal: [{ ...item, id: 'p1' }] })
  const conflict = await b.call(request)
  assert.ok(conflict.isError); assert.match(conflict.content[0].text, /company/); assert.equal(b.sent.length, 0)
  assert.ok((await b.call({ ...request, company: '不存在' })).isError)
  assert.ok((await b.call({ ...request, company: company.name, secret: 'p1' })).isError)
  for (const params of [{ company: company.id }, { company: company.name }, { secret: item.id }]) {
    const answer = await b.call({ ...request, ...params })
    assert.equal(answer.isError, undefined); hidden(answer)
  }
  assert.equal(b.sent.length, 3); assert.ok(b.calls.every(one => one.params.action === 'list'))
  assert.match((await b.call({ ...request, secret: 'p1' })).content[0].text, /个人的/)
})

test('两家公司同名条目须指定公司，不能把一家的派活钥匙带到另一家', async t => {
  const b = bench(t, { companies: [company, { id: 'co-b', name: '公司乙' }], work: { company: company.id, run: 'r1.example' } })
  assert.match((await b.call(command)).content[0].text, /company/)
  assert.equal(b.sent.length, 0)
  assert.equal((await b.call({ ...request, company: 'co-b' })).isError, undefined)
  assert.equal(b.sent[0].params.company, 'co-b'); assert.ok(!('run' in b.sent[0].params))
})

test('请求失败时即使错误里有请求头和真实内容，工具、使用记录也不回显', async t => {
  const b = bench(t, { fetch(_url, init) { throw Object.assign(new Error(init.headers.Authorization), { code: value }) } })
  const answer = await b.call(request)
  assert.ok(answer.isError); assert.equal(b.uses[0].ok, false); hidden([answer, b.uses])
})

test('短值也遮住，换行在 JSON 里被转义后仍然遮住', async t => {
  let word = 'XY'
  const b = bench(t, { give: () => ({ ...item, value: word }), fetch: () => new Response(JSON.stringify({ echo: word })) })
  for (word of ['XY', 'example\nline-two']) {
    const answer = await b.call(request)
    assert.equal(JSON.parse(JSON.parse(answer.content[0].text).body).echo, '[秘密 接口甲]')
  }
})

test('公司断线不排队，不用旧值，重试重新取，发往别处的请求在本机也会被拦下', async t => {
  let first = true
  const b = bench(t, { give() { if (first) { first = false; throw new Error(value) } return { ...item, value } } })
  const answer = await b.call(request)
  assert.ok(answer.isError); hidden(answer)
  assert.ok((await b.call({ ...request, url: 'https://wrong.example.org' })).isError)
  assert.equal(b.received.length, 0)
  assert.equal((await b.call(request)).isError, undefined)
  assert.equal(b.received.length, 1); assert.equal(b.sent.length, 3)
})

test('命令只在本机执行，同一条目只取一次，标准输出和错误输出都遮住', async t => {
  const b = bench(t)
  const answer = await b.call({ ...command, env: { ...command.env, EXAMPLE_TWO: item.name } })
  assert.equal(answer.isError, undefined, answer.content[0].text)
  const result = JSON.parse(answer.content[0].text)
  assert.equal(result.exitCode, 0); assert.equal(result.stdout, '[秘密 接口甲]'); assert.equal(result.stderr, '[秘密 接口甲]')
  assert.equal(b.sent.length, 1)
  assert.deepEqual(b.sent[0].params, { op: 'secret', company: company.id, as: 'window', secret: item.id, for: 'run' })
  assert.deepEqual(b.calls.map(one => one.params.action), ['list']); hidden([answer, b.uses])
})

test('命令关闭、环境变量非法、个人和公司混用、公司不准进入命令都不执行', async t => {
  const b = bench(t, { commands: false })
  assert.ok((await b.call(command)).isError); assert.equal(b.sent.length, 0)
  const other = bench(t, { give: () => ({ ...item, value, command: false }) })
  assert.ok((await other.call({ ...command, env: { 'bad-name': item.id } })).isError)
  assert.ok((await other.call({ ...command, env: { ...command.env, EXAMPLE_TWO: '个人的' } })).isError)
  assert.equal(other.sent.length, 0)
  const denied = await other.call(command)
  assert.ok(denied.isError); assert.equal(other.sent.length, 1); hidden(denied)
})

test('本机收窄了 Agent 的命令权限、要求逐条确认时，连取值请求也不发', async t => {
  const b = bench(t), server = 'https://example.com'
  writeFileSync(join(b.root, 'agent-scopes.json'), JSON.stringify({ server, items: { a1: ['files'] } }))
  assert.ok((await b.call(command)).isError)
  writeFileSync(join(b.root, 'agent-scopes.json'), JSON.stringify({ server, items: {} }))
  writeFileSync(join(b.root, 'device-policy.json'), JSON.stringify({ [server]: { view: { items: { 'command.each': 'confirm' } } } }))
  assert.ok((await b.call(command)).isError)
  assert.equal(b.sent.length, 0)
})

test('link_company 直接索取值被拒，既不发也不排队', async t => {
  const b = bench(t), result = await b.call({ action: 'secret.use', secret: item.id, via: 'linxiq' }, 'link_company')
  assert.ok(result.isError); assert.match(result.content[0].text, /公司保险箱的值只能由灵栖自己去拿，用 link_secrets/)
  for (const action of ['secret.save', 'secret.remove']) assert.ok((await b.call({ action, value: 'example-only' }, 'link_company')).isError)
  assert.equal(b.asked.length + b.sent.length, 0)
})

test('放公司的电脑从连接认员工和设备，只有专用请求带 via，普通请求伪造身份或 via 无效', async t => {
  const c = cloud(t), pc = c.computer('pc-a'); await pc.start()
  const id = await opened(c, pc)
  const caller = { user: USER, identity: 'pc-b', agent: true, name: '员工甲' }
  const params = { secret: 'v1', for: 'request', host: 'example.com' }
  const send = { company: id, op: 'secret', ...params, actor: { kind: 'person' }, device: 'pc-c', member: 'other' }
  const service = programOf(pc, id)
  await assert.rejects(pc.linxiq.device({ company: id, op: 'request', action: 'secret.use', params, via: 'linxiq' }, caller), { code: 'NOT_ALLOWED', message: /灵栖/ })
  await assert.rejects(pc.linxiq.device(send, { ...caller, user: 'outside' }), { code: 'NOT_FOUND' })
  await assert.rejects(pc.linxiq.device(send, { ...caller, agent: false, person: true }), { code: 'NOT_ALLOWED' })
  await assert.rejects(pc.linxiq.device({ ...send, run: 'wrong' }, caller), { code: 'INVALID' })
  const handle = service.handle, received = []
  t.mock.method(service, 'handle', async request => {
    if (request.action !== 'secret.use') return handle(request)
    received.push(request); return { value }
  })
  assert.deepEqual(await pc.linxiq.device(send, caller), { value })
  assert.deepEqual(received[0], { actor: { kind: 'agent', identity: 'pc-b', name: '员工甲', device: 'pc-b' }, via: 'linxiq', action: 'secret.use', params })
  await pc.linxiq.device({ ...send, run: 'r1.example' }, caller)
  assert.deepEqual(received[1].actor, { kind: 'run', run: 'r1', key: 'example', device: 'pc-b' })
  hidden(pc.logs)
})

test('从 MCP 经模拟的公司通道到真实核心，按连接设备授权，撤掉设备后下次请求就被拒绝', async t => {
  const c = cloud(t), pc = c.computer('pc-a'); await pc.start()
  const id = await opened(c, pc), caller = { user: USER, agent: true, identity: 'pc-b', name: '员工甲' }
  async function signed(action, params) {
    const look = await pc.call('preview', { company: id, action, params })
    return pc.ask(id, action, params, { approval: await pc.call('sign', { company: id, ...look }) })
  }
  const { member } = await pc.ask(id, 'member.propose', { name: caller.name, role: '测试', description: '检查接口', reach: { by: 'online', identity: caller.identity } })
  await pc.linxiq.device({ op: 'online', company: id, session: 'session-a' }, caller)
  await signed('member.approve', { member: member.id, yes: true })
  await until('员工到岗', async () => (await pc.ask(id, 'members.list')).members.some(one => one.id === member.id && one.state === 'active'))
  const input = { name: item.name, kind: item.kind, hosts: item.hosts, command: false, members: [member.id], devices: [caller.identity] }
  const { secret } = await signed('secret.save', { ...input, value })
  const b = bench(t, { companies: [{ ...company, id }], give: params => pc.linxiq.device(params, caller),
    list: async (company, request) => (await pc.linxiq.device({ op: 'request', company, ...request }, caller)).secrets })
  const answer = await b.call(request)
  assert.equal(answer.isError, undefined, answer.content[0].text); assert.match(answer.content[0].text, /秘密 接口甲/)
  await signed('secret.save', { ...input, id: secret.id, version: secret.version, devices: [] })
  const denied = await b.call(request)
  assert.ok(denied.isError); assert.equal(b.received.length, 1)
  const { records } = await pc.ask(id, 'records.list', { member: member.id, device: caller.identity })
  assert.deepEqual(records.filter(one => one.about === secret.id).map(one => one.refused), ['NOT_ALLOWED', undefined])
  hidden([answer, denied, records, pc.logs, b.uses])
})
