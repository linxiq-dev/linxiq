import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Script } from 'node:vm'
import { createAgentRuntime } from '../products/linxiq-computer/agent-runtime/client.js'
import { foreignMethodAllowed, peerGrant } from '../products/linxiq-computer/peer-grant.js'
import { companyShares, guardShares } from '../products/linxiq-computer/company/shares.js'
import { createEmployees } from '../products/linxiq-computer/company/employees.js'
import { createAccountManage } from '../products/linxiq-computer/account-manage.js'
import { companyShareWindow } from '../products/linxiq-computer/account-window.js'
import { folderOperation } from '../products/linxiq-computer/company/folders.js'
import { playedAgent } from './played-agent.mjs'
import { until } from './company-bench.mjs'

const base = { mode: 'off', files: false, commands: false, agents: false }
const rules = { companies: ['co'], folders: ['/work'], agents: ['codex'], access: 'folder', dispatchers: [], urgent: false, whileUsed: 'hold' }
const organization = company => ({ grantId: 'grant', organizationId: 'org', permissions: { ...base, company } })
const view = company => ({ holders: { co: 'controller', another: 'controller' }, devices: [
  { deviceId: 'desk', name: '电脑甲', ownerId: 'user', online: true, mine: true, ...organization(company) },
] })
const work = { company: 'co', run: 'run.test' }
const start = { action: 'start', agent: 'codex', access: 'folder', work, requestId: 'run.1.start', task: '检查一下' }

test('普通共享和协助没有公司操作权限，仅给公司用不允许看屏幕、终端或其他 Agent 操作', () => {
  for (const grant of [peerGrant({ organization: { permissions: { ...base, mode: 'control', agents: true } } }), peerGrant({ assist: organization(rules) })]) {
    for (const action of ['describe', 'sessions', 'start', 'send', 'stop']) assert.equal(foreignMethodAllowed('link.agents', grant, { action }), false)
  }
  const grant = peerGrant({ organization: organization(rules) })
  for (const params of [undefined, null, {}, { action: null }]) assert.equal(foreignMethodAllowed('link.agents', grant, params), false)
  for (const name of ['deviceTools/screenOpen', 'deviceTools/screenFrame', 'deviceTools/screenRtcOpen', 'link.mcp', 'link.terminal', 'link.company']) assert.equal(foreignMethodAllowed(name, grant, start), false)
  for (const action of ['describe', 'sessions', 'start', 'send', 'stop']) assert.equal(foreignMethodAllowed('link.agents', grant, { action }), true)
  for (const action of ['agents', 'read', 'wait', 'answer', 'close', 'depth']) assert.equal(foreignMethodAllowed('link.agents', grant, { action }), false)
})

function connection(t, acl, ask, options = {}) {
  let current = view(acl), idle = 120_000, at = Date.parse('2026-12-21T09:00:00Z')
  const release = guardShares({ request: async (method, path) => {
    assert.deepEqual([method, path], ['GET', '/api/v1/organizations/org/devices'])
    return current
  }, now: () => at, idle: async () => ({ idle }), owner: () => '主人', platform: 'darwin', ...options })
  const runtime = createAgentRuntime({ home: 'test', version: 'test', ask: (_, action, params, signal) => ask(action, params, signal) })
  t.after(() => { runtime.close(); release() })
  function connect(deviceId = 'controller', signal) {
    const peer = { organization: organization(acl), deviceId, signal }
    return params => runtime.shared({ grant: peerGrant(peer), device: peer.deviceId }, params, peer.signal)
  }
  return { runtime, call: connect('controller', new AbortController().signal), connect, time(ms) { at += ms }, idle(ms) { idle = ms }, revoke() { current = { devices: [], holders: {} } } }
}

test('组织连接没有 signal 仍按共享名单和主控端检查，协助和普通共享不能使用任何 Agent', async t => {
  const calls = []
  const { runtime, connect } = connection(t, rules, async action => {
    calls.push(action)
    return { agents: [{ id: 'codex' }, { id: 'private' }] }
  })
  const call = connect()
  await assert.rejects(call({ ...start, agent: 'private' }), { code: 'PERMISSION_DENIED', message: /没有允许公司使用/ })
  await assert.rejects(call({ action: 'agents' }), { code: 'PERMISSION_DENIED' })
  await assert.rejects(call(undefined), { code: 'PERMISSION_DENIED' })
  await assert.rejects(connect('other')({ ...start, device: 'controller' }), { code: 'PERMISSION_DENIED', message: /放公司的那台/ })
  for (const peer of [{ organization: organization() }, { assist: organization(rules) }]) {
    await assert.rejects(runtime.shared({ grant: peerGrant(peer), device: 'controller' }, start), { code: 'PERMISSION_DENIED' })
  }
  assert.deepEqual(calls, [])
  assert.deepEqual((await call({ action: 'describe', work })).agents, [{ id: 'codex' }])
  assert.deepEqual(calls, ['agents'])
})

test('完整的远端入口只接同账号电脑，缺身份、组织和协助都拒绝，参数不能替代连接身份', async t => {
  const calls = []
  const { runtime } = connection(t, rules, async (action, params) => { calls.push({ action, params }); return { agents: [{ id: 'private' }] } })
  const own = { deviceId: 'controller' }, request = { action: 'agents', caller: 42, peer: own }
  for (const peer of [undefined, {}, { ...own, organization: organization() }, { ...own, organization: organization(rules) }, { ...own, assist: organization(rules) }]) {
    await assert.rejects(runtime.handle(request, undefined, { elsewhere: true, peer }), { code: 'PERMISSION_DENIED' })
  }
  assert.deepEqual(calls, [])
  assert.equal(peerGrant(own), undefined)
  const result = await runtime.handle(request, undefined, { elsewhere: true, peer: own })
  assert.deepEqual(result.agents, [{ id: 'private' }])
  assert.equal(calls[0].params.caller, undefined)
  await runtime.handle({ action: 'agents', caller: 42 })
  assert.equal(calls[1].params.caller, 42)
})

test('启动逐项检查主控端、公司、Agent、真实路径、档位、时段和两分钟空闲，拒绝时不碰程序', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'share-')), root = join(dir, 'work'), outside = join(dir, 'work-b'), child = join(root, 'child')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(child, { recursive: true }); await mkdir(outside)
  await symlink(outside, join(root, 'jump'), 'junction')
  await symlink(child, join(root, 'inside'), 'junction')
  const acl = { ...rules, folders: [root], agents: ['codex', 'claude-code'], hours: { days: [1], zone: 'UTC', from: '09:00', to: '10:00' } }
  const calls = []
  const link = connection(t, acl, async (action, params) => {
    calls.push([action, params])
    return { session: { id: 'abc', state: 'idle', requests: [{ id: params.requestId }] } }
  })
  const run = patch => link.call({ ...start, cwd: root, ...patch })
  const deny = (patch, message) => assert.rejects(run(patch), { code: 'PERMISSION_DENIED', message })
  await assert.rejects(link.connect('someone')({ ...start, cwd: child }), /放公司的那台/)
  await deny({ work: undefined }, /公司/)
  await deny({ work: { ...work, company: 'other' } }, /没有把这台电脑共享给这家公司/)
  await deny({ agent: 'other' }, /没有允许公司使用这个 Agent/)
  for (const cwd of ['relative', outside, join(root, 'jump'), join(root, 'missing')]) await deny({ cwd }, /共享的文件夹/)
  await deny({ access: 'edit' }, /档位/)
  await deny({ access: 'ask' }, /档位/)
  await deny({ agent: 'claude-code' }, /系统不能/)
  await deny({ action: 'read' }, /不允许/)
  await deny({ resume: 'private' }, /其他对话/)
  await deny({ images: [outside] }, /文件/)
  link.time(3600_000); await deny({}, /不在可用时段/); link.time(-3600_000)
  link.idle(119_999); await deny({}, /主人正在用这台电脑/)
  assert.deepEqual(calls, [])
  link.idle(120_000)
  assert.equal((await run({ cwd: join(root, 'inside') })).session.id, 'abc')
  assert.equal(calls[0][1].cwd, await realpath(child))
  assert.equal(calls[0][1].access, 'folder')
  acl.whileUsed = 'take'; link.idle(0); await run({ cwd: root })
  assert.equal(calls.length, 2)
  link.revoke(); await deny({}, /共享已失效/)
})

test('放公司的电脑开张、people 改变后同步全量，断线不误撤，重连再读，按公司和组织分开', async () => {
  const calls = [], reports = [], logs = []
  let people = 1, offline = false, organization = 'org'
  const request = async (method, path) => {
    calls.push(path)
    if (path.startsWith('/api/v1/company-mail/')) return { people, items: [] }
    if (path === '/api/v1/companies/co') return { people, organization }
    assert.equal(path, '/api/v1/organizations/org/devices')
    if (offline) throw new Error('断线了')
    return { devices: [...view(rules).devices, { permissions: {} }, ...view({ ...rules, companies: ['other'] }).devices] }
  }
  const shares = companyShares(request, line => logs.push(line)), company = { id: 'co', tell: async (action, params) => reports.push([action, params]) }
  const home = shares.open(company), poll = () => shares.request('GET', '/api/v1/company-mail/co?epoch=1')
  await home.refresh(); await poll(); await poll()
  const update = ['devices.update', { devices: [{ device: 'desk', owner: 'user', name: '电脑甲', rules }] }]
  assert.deepEqual(reports, [update])
  assert.equal(calls.filter(path => path.endsWith('devices')).length, 1)
  const ask = home.ask(async (_, params) => params)
  assert.deepEqual(await ask('desk', { action: 'agents' }), { action: 'describe', work: { company: 'co' } })
  assert.deepEqual(await ask('own', { action: 'agents' }), { action: 'agents' })
  people++; offline = true; await poll(); assert.equal(logs.length, 1); assert.deepEqual(reports, [update])
  offline = false; await poll(); assert.deepEqual(reports, [update, update])
  people++; organization = undefined; await poll()
  assert.deepEqual(reports.at(-1), ['devices.update', { devices: [] }])
  await assert.rejects(ask('desk', start), /停止共享/)
  home.close(); people++; await poll(); assert.equal(reports.length, 3)
})

const posix = { skip: process.platform === 'win32' && '测试程序用本地套接字' }
test('公司会话重连可找回，同一请求只做一次，不能读、续、停个人或另一家公司的对话', posix, async t => {
  const agent = await playedAgent()
  t.after(() => agent.close())
  let turns = 0
  agent.agent(async () => { turns++; return '完成' })
  const acl = { ...rules, companies: ['co', 'another'], folders: [agent.cwd], agents: ['demo'], access: 'edit' }
  const { call, connect } = connection(t, acl, agent.keeper.handle)
  const body = { ...start, agent: 'demo', cwd: agent.cwd, access: 'edit' }
  const personal = (await agent.keeper.handle('start', { ...body, requestId: start.requestId, work: undefined })).session.id
  const { session } = await call(body)
  assert.notEqual(session.id, personal)
  const next = connect()
  assert.equal((await next(body)).session.id, session.id)
  assert.equal((await next({ action: 'describe', work })).agents[0].id, 'demo')
  const result = await next({ action: 'sessions', request: 'run.', work })
  assert.deepEqual(result.sessions.map(one => one.id), [session.id])
  assert.equal(result.sessions[0].requests[0].id, start.requestId)
  for (const action of ['sessions', 'send', 'stop']) {
    await assert.rejects(next({ action, session: personal, text: '继续', work }), { code: 'NO_SESSION' })
    await assert.rejects(next({ action, session: session.id, text: '继续', work: { ...work, company: 'another' } }), { code: 'NO_SESSION' })
  }
  await until('两段对话结束', () => turns === 2)
  await next({ action: 'send', session: session.id, work, text: '继续', requestId: 'next', queue: true })
  await until('继续的那一轮', () => turns === 3)
  assert.equal((await next({ action: 'stop', session: session.id, work })).session.id, session.id)
})

test('员工程序收到主人忙的 away 和原因，恢复后正常开工，撤权断开主控端后本机也会叫停', posix, async t => {
  const agent = await playedAgent()
  const acl = { ...rules, folders: [agent.cwd], agents: ['demo'], access: 'edit' }, reports = []
  const link = connection(t, acl, agent.keeper.handle, { interval: 30 })
  const home = companyShares(async (_, path) => path.includes('/companies/') ? { organization: 'org', people: 1 } : view(acl)).open({ id: 'co', tell: async () => {} })
  await home.refresh()
  const employees = createEmployees({ file: join(agent.dir, 'test.json'), id: 'co', company: () => '示例公司',
    computers: async () => home.computers([]), ask: home.ask((_, params) => link.call(params)), presence() {}, times: { wait: 100 },
    report: async ({ update }) => { reports.push(update); return {} } })
  t.after(async () => { home.close(); await employees.close(); await agent.close() })
  let stopped = false
  agent.agent(({ signal }) => new Promise(done => signal.addEventListener('abort', () => { stopped = true; done('停止') })))
  const reach = { by: 'computer', device: 'desk', cwd: agent.cwd, agent: 'demo', access: 'edit' }
  assert.equal((await employees.memberTry({ reach })).ok, true)
  const order = { key: 'demo', reach, member: 'member', prompt: '检查一下', limits: { ms: 60_000, steps: 100 }, task: { id: 'LX-1', title: '任务' } }
  link.idle(100); await employees.runStart({ ...order, run: 'first' })
  assert.match((await until('退回', () => reports.find(one => one.state === 'away'))).why, /主人正在用这台电脑/)
  link.idle(200_000); await employees.runStart({ ...order, run: 'second' })
  await until('接手', () => reports.find(one => one.state === 'accepted'))
  link.revoke(); await until('共享电脑叫停', () => stopped)
})

test('账号的组织共享在提交前选公司、成员和目标电脑的文件夹，取消不写，原有控制权限和公司权限可独立保存', async t => {
  const calls = [], messages = [], panels = [], files = []
  const pages = { available: () => true, open: async spec => { panels.push(spec); files.push(await readFile(spec.file, 'utf8')) },
    close() {}, send(id, message) { messages.push(message) } }
  const dir = await mkdtemp(join(tmpdir(), 'folders-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const release = companyShareWindow({ pages, companies: async () => ({ items: [{ id: 'co', name: '公司甲', place: { device: 'host' } }, { id: 'other', name: '公司乙', place: {} }] }),
    members: async () => ({ members: [{ id: 'm1', state: 'active', name: '同事甲' }, { id: 'm2', state: 'left', name: '已离开' }] }),
    folders: async ({ device, path }) => { assert.equal(device, 'desk'); return folderOperation({ path }) } })
  t.after(release)
  const manage = createAccountManage({ server: () => 'https://example.com', account: () => 'member@example.com',
    deviceToken: async () => 'test', sharing: { async change(...args) { calls.push(args) } },
    fetch: async url => Response.json(url.pathname.endsWith('/org/devices') ? { ...view(rules), companies: ['co'] } : { items: [] }) })
  const panel = manage.clients.open(() => {})
  const share = () => panel.handle({ type: 'share', organizationId: 'org', deviceId: 'desk', permissions: { mode: 'control', files: true } })
  const first = share()
  await until('窗口', () => files.length)
  assert.doesNotThrow(() => new Script(files[0].split('<script>')[1].split('</script>')[0]))
  assert.ok(!files[0].includes('公司甲'))
  const { heard } = panels[0]
  await heard({ ready: true })
  assert.deepEqual(messages.at(-1).data.choices, [{ id: 'co', name: '公司甲' }])
  assert.deepEqual(messages.at(-1).data.before, rules)
  await heard({ list: true, path: dir })
  assert.equal(messages.at(-1).directory.path, dir)
  await heard({ members: 'co' })
  assert.deepEqual(messages.at(-1).members, [{ id: 'm1', name: '同事甲' }])
  await heard({ save: true, company: { ...rules, folders: [] } })
  assert.match(messages.at(-1).error, /文件夹/)
  await heard({ cancel: true }); await first; assert.deepEqual(calls, [])
  const second = share(), selected = { ...rules, dispatchers: ['m1'], folders: [dir] }
  await until('再打开', () => files.length === 2)
  await panels[1].heard({ save: true, company: selected, off: true }); await second
  assert.deepEqual(calls[0], ['/api/v1/organizations/org/devices/desk', 'PUT', { ...base, company: selected }])
  const third = share()
  await until('保留组织权限', () => files.length === 3)
  await panels[2].heard({ save: true }); await third
  assert.deepEqual(calls[1][2], { mode: 'control', files: true, agents: false, commands: false })
  await panel.handle({ type: 'share', organizationId: 'org', deviceId: 'desk', share: false })
  assert.equal(calls[2][1], 'DELETE')
})

test('灵栖重开后重新看守还在运行的共享会话，断网不误停，确认撤掉后连队列一起停', async t => {
  let attempts = 0, stopped
  const info = { id: 'work', turns: 2, state: 'running', queued: 1, requests: [{ id: 'company/org/grant/co/controller/run' }] }
  const release = guardShares({ interval: 20, request: async () => {
    if (++attempts === 1) throw new Error('断网')
    return { devices: [], holders: {} }
  } })
  const runtime = createAgentRuntime({ version: 'test', home: 'test', ask: async (_, action, params) => {
    if (action === 'hello') return { busy: 2 }
    if (action === 'sessions') return { sessions: [info, { id: 'private', state: 'running' }] }
    if (action === 'stop') stopped = { id: params.session, turn: params.turn, attempts }
    return { session: info }
  } })
  t.after(() => { runtime.close(); release() })
  await runtime.resume()
  await until('重开后叫停', () => stopped)
  assert.deepEqual(stopped, { id: 'work', turn: undefined, attempts: 2 })
})
