import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Script } from 'node:vm'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { generateKeyPair, signWithIdentity, verifyIdentity } from '../core/sdk/remote-crypto/dist/index.js'
import { paramsHash, sharedPermissionCard, sharedPermissionQuestion, sharedPermissionShown } from '../core/sdk/company/approvals.js'
import { createCompany } from '../core/sdk/company/company.js'
import { createSigner, verifyApproval } from '../products/linxiq-computer/company/sign.js'
import { canonical } from '../core/sdk/company/canonical.js'
import { createAgentRuntime } from '../products/linxiq-computer/agent-runtime/client.js'
import { foreignMethodAllowed, peerGrant } from '../products/linxiq-computer/peer-grant.js'
import { companyShares, confirmSharedPermission, guardShares, signSharedPermission } from '../products/linxiq-computer/company/shares.js'
import { createKeeper } from '../products/linxiq-computer/agent-runtime/keeper.js'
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
const posix = { skip: process.platform === 'win32' && '测试程序用本地套接字' }

test('普通共享和协助没有公司操作权限，仅给公司用不允许看屏幕、终端或其他 Agent 操作', () => {
  for (const grant of [peerGrant({ organization: { permissions: { ...base, mode: 'control', agents: true } } }), peerGrant({ assist: organization(rules) })]) {
    for (const action of ['describe', 'sessions', 'start', 'send', 'stop', 'answer']) assert.equal(foreignMethodAllowed('link.agents', grant, { action }), false)
  }
  const grant = peerGrant({ organization: organization(rules) })
  for (const params of [undefined, null, {}, { action: null }]) assert.equal(foreignMethodAllowed('link.agents', grant, params), false)
  for (const name of ['deviceTools/screenOpen', 'deviceTools/screenFrame', 'deviceTools/screenRtcOpen', 'link.mcp', 'link.terminal', 'link.company']) assert.equal(foreignMethodAllowed(name, grant, start), false)
  for (const action of ['describe', 'sessions', 'start', 'send', 'stop', 'answer']) assert.equal(foreignMethodAllowed('link.agents', grant, { action }), true)
  for (const action of ['agents', 'read', 'wait', 'close', 'depth']) assert.equal(foreignMethodAllowed('link.agents', grant, { action }), false)
})

function connection(t, acl, ask, { keys, runtime: runtimeOptions, ...options } = {}) {
  let current = view(acl), idle = 120_000, at = Date.parse('2026-12-21T09:00:00Z')
  const release = guardShares({ request: async (method, path) => {
    if (path === '/api/v1/device/company-approval-keys') return keys?.()
    assert.deepEqual([method, path], ['GET', '/api/v1/organizations/org/devices'])
    return current
  }, now: () => at, idle: async () => ({ idle }), owner: () => '主人', platform: 'darwin', ...options })
  const runtime = createAgentRuntime({ home: 'test', version: 'test', ask: (_, action, params, signal) => ask(action, params, signal), ...runtimeOptions })
  t.after(() => { runtime.close(); release() })
  function connect(deviceId = 'controller', signal) {
    const peer = { organization: organization(acl), deviceId, signal }
    return params => runtime.shared({ grant: peerGrant(peer), device: peer.deviceId }, params, peer.signal)
  }
  return { runtime, call: connect('controller', new AbortController().signal), connect, now: () => at, time(ms) { at += ms }, idle(ms) { idle = ms }, revoke() { current = { devices: [], holders: {} } } }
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
    if (action === 'hello') return { sharedPermissions: true }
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

async function permissionBench(t, { local = false } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'shared-permission-')))
  const agent = 'fake', cwd = home, acl = { ...rules, folders: [cwd], agents: [agent], access: 'edit' }
  const keeper = createKeeper({ home, version: 'test', environment: async () => ({ FAKE_STORE: home }),
    agents: () => [{ id: agent, name: '测试程序', command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url))], modes: { edit: 'accept-edits' } }] })
  t.after(async () => { await keeper.close(); await rm(home, { recursive: true, force: true }) })
  const owner = { ...generateKeyPair(), endpoint: 'owner-host' }, foreign = { ...generateKeyPair(), endpoint: 'company-host' }
  const pair = generateKeyPairSync('ed25519'), signer = { user: 'user', id: 'signer', kind: 'device',
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }
  const devices = [{ endpoint: owner.endpoint, identityKey: owner.publicKey }], logs = [], windows = [], passkeys = []
  const origin = 'https://example.com'
  const pages = { available: () => true, open: async spec => { windows.push(spec) }, close() {} }
  let beforeKeys
  const link = connection(t, acl, (action, params, signal) => keeper.handle(action, params, signal), { verifyIdentity,
    keys: () => { beforeKeys?.(); if (local) throw new Error('断线'); return { user: 'user', devices, passkeys, origin } },
    confirmHere: (question, signal) => confirmSharedPermission(pages, question, signal),
    runtime: { trusting: () => true, allowed: { has: () => true }, confirm: () => assert.fail('共享权限不能用普通确认'), log: line => logs.push(line) },
    log: line => logs.push(line) })
  const ask = (patch = {}) => link.call({ ...start, agent, cwd, access: 'ask', task: 'permit', ...patch })
  const pending = async (session, run = work, call = link.call) => until('等共享提问', async () => {
    const { session: info } = await call({ action: 'sessions', session, work: run })
    return info.asks.find(one => one.permission)
  })
  const request = (item, patch = {}) => ({ action: 'answer', session: item.permission.session, ask: item.id, work, answer: '允许', ...patch })
  function proof(item, { change = {}, envelope = {}, device = owner, values, subject, expires = link.now() + 30_000 } = {}) {
    const { challenge, session, turn, run } = item.permission, card = sharedPermissionCard(challenge), title = '测试程序申请'
    const binding = { challenge, session, turn, run, company: 'co', device: 'desk', ask: item.id, question: sharedPermissionQuestion(item), answer: '允许', title, ...change }
    const payload = { v: 1, company: binding.company, action: 'card.answer', subject: subject ?? `card:${card}@1`,
      params: paramsHash({ card, version: 1, values: { answer: values ?? binding.answer } }), nonce: 'example-nonce-012345',
      expires, shown: createHash('sha256').update(sharedPermissionShown(binding)).digest('hex') }
    const approval = { payload, signer: signer.id, sig: sign(null, Buffer.from(canonical(payload)), pair.privateKey).toString('base64url') }
    return { approval: device ? signSharedPermission(approval, device, signWithIdentity) : approval, signer, title, ...envelope }
  }
  const finished = session => until('等测试程序结束', async () => {
    const { session: found } = await keeper.handle('wait', { session, waitMs: 0 })
    return found.state === 'idle' && found.last?.reply
  })
  return { ...link, home, acl, owner, ask, pending, request, proof, finished, logs, windows, devices, foreign, passkeys, origin,
    beforeKeys(given) { beforeKeys = given } }
}

test('从共享程序提问到主人签卡再到程序放行，全程使用公司的实际签名和答复', posix, async t => {
  const f = await permissionBench(t), logs = [], deliveries = []
  const keys = who => createSigner({ file: join(f.home, who + '.json'), label: () => who,
    seal: async bytes => bytes.toString('base64'), unseal: async text => Buffer.from(text, 'base64') })
  const people = { boss: keys('boss'), user: keys('user') }
  let session
  const tell = (action, params) => core.handle({ actor: { kind: 'host' }, action, params })
  const holder = companyShares(async (_, path) => path.includes('/companies/') ? { organization: 'org', people: 1 } : view(f.acl)).open({ id: 'co', tell })
  const employees = createEmployees({ file: join(f.home, 'company-run.json'), id: 'co', computers: async () => holder.computers([]),
    ask: holder.ask(async (_, params) => f.call(params)), times: { wait: 100 }, log: text => logs.push(text),
    report: ({ run, update }) => {
      if (update.ask?.permission) session = update.ask.permission.session
      return tell('run.update', { run, ...update })
    } })
  const core = await createCompany({ file: join(f.home, 'company.db'), key: randomBytes(32), now: f.now, log: text => logs.push(text),
    host: { verify: async given => verifyApproval(given, f.origin), runStart: order => employees.runStart({ ...order, prompt: 'permit' }),
      runAnswer: reply => { deliveries.push(reply); return employees.runAnswer(reply) }, memberTry: async () => ({ ok: true }) },
    create: { id: 'co', name: '示例公司', owner: { name: '老板', user: 'boss' }, signer: await people.boss.signer() } })
  const ask = (user, action, params = {}, approval) => core.handle({ actor: { kind: 'person', user }, action, params, approval })
  const signed = async (user, action, params) => {
    const preview = await ask(user, action, { ...params, preview: true })
    const proof = await people[user].sign({ ...preview, company: 'co' }, (await ask(user, 'company.get')).signers)
    return ask(user, action, params, signSharedPermission(proof, f.owner, signWithIdentity))
  }
  async function hire(name, reach) {
    const { member } = await ask('boss', 'member.propose', { name, role: '同事', description: '测试共享权限', reach })
    await signed('boss', 'member.approve', { member: member.id, yes: true })
    await until('成员到岗', async () => (await ask('boss', 'members.list')).members.some(m => m.id === member.id && m.state === 'active'))
    return member.id
  }
  try {
    await hire('电脑主人', { by: 'person', user: 'user' })
    await signed('boss', 'signer.add', { user: 'user', ...await people.user.signer() })
    const worker = await hire('程序甲', { by: 'computer', device: 'desk', agent: 'fake', cwd: f.home, access: 'edit' })
    await holder.refresh()
    await ask('user', 'task.create', { title: '检查', description: '需要电脑主人同意', to: worker })
    const card = await until('主人卡片', async () => (await ask('user', 'card.list', { mine: true })).cards.find(c => c.layer === 'device'), 5000)
    const params = { card: card.id, version: card.version, values: { answer: '允许' } }
    await assert.rejects(signed('boss', 'card.answer', params), { code: 'NOT_ALLOWED' })
    await signed('user', 'card.answer', params)
    const delivered = await until('程序收到允许', () => deliveries[0])
    assert.equal(delivered.proof.approval.payload.subject, 'card:' + card.id + '@1')
    assert.equal(await f.finished(session), 'Decision: yes')
    assert.equal(deliveries.length, 1)
    assert.deepEqual(f.windows, [])
  } catch (error) {
    error.message += '\n' + logs.join('\n')
    throw error
  } finally { holder.close(); await employees.close(); await core.close() }
})

test('本账号主人签名放行或拒绝，链路断开后原签名重试，放行只交给程序一次', posix, async t => {
  const f = await permissionBench(t)
  const { session } = await f.ask()
  const item = await f.pending(session.id), proof = f.proof(item)
  const broken = new AbortController()
  broken.abort()
  await assert.rejects(f.connect('controller', broken.signal)(f.request(item, { proof })), { name: 'AbortError' })
  assert.equal((await f.pending(session.id)).id, item.id)
  await f.connect()(f.request(item, { proof, decision: 'reject' }))
  assert.equal(await f.finished(session.id), 'Decision: yes')
  await assert.rejects(f.connect()(f.request(item, { proof })), { code: 'ASK_GONE' })
  await f.call({ action: 'send', session: session.id, work: { ...work, run: 'next.test' }, text: 'permit', requestId: 'next.1.send', queue: true })
  const next = await f.pending(session.id)
  assert.equal(next.permission.run, 'next')
  assert.notEqual(next.permission.challenge, item.permission.challenge)
  await assert.rejects(f.call(f.request(next, { proof })), { code: 'ASK_APPROVAL_BAD' })
  const refusal = f.proof(next, { change: { answer: '不允许' } })
  await f.call(f.request(next, { proof: refusal, answer: '不允许', decision: 'allow' }))
  assert.equal(await f.finished(session.id), 'Decision: no')
  assert.deepEqual(f.windows, [])
})

test('共享电脑拒绝无签名、他人钥匙及签名中的卡片、电脑、会话、派活、轮次、提问和决定错配', posix, async t => {
  const f = await permissionBench(t)
  const { session } = await f.ask(), item = await f.pending(session.id)
  await assert.rejects(f.runtime.handle({ action: 'answer', session: session.id, ask: item.id, decision: 'allow', person: true, challenge: item.permission.challenge }), { code: 'PERSON_ONLY' })
  const bad = [
    {},
    { proof: f.proof(item, { device: null }) },
    { proof: f.proof(item, { device: f.foreign }), keys: [f.foreign.publicKey] },
    { proof: { ...f.proof(item), title: { toString: 'example' } } },
    { proof: f.proof(item, { subject: 'card:c' + 'f'.repeat(32) + '@1' }) },
    { proof: f.proof(item, { subject: `card:${sharedPermissionCard(item.permission.challenge)}@2` }) },
    { proof: f.proof(item, { change: { device: 'other-desk' } }) },
    { proof: f.proof(item, { change: { session: 'other-session' } }) },
    { proof: f.proof(item, { change: { run: 'other-run' } }) },
    { proof: f.proof(item, { change: { turn: 2 } }) },
    { proof: f.proof(item, { change: { ask: 'other-ask' } }) },
    { proof: f.proof(item, { change: { question: '另一个问题' } }) },
    { proof: f.proof(item, { values: '不允许' }) },
    { proof: f.proof(item, { change: { answer: '不允许' } }) },
    { proof: f.proof(item, { expires: f.now() }) },
  ]
  for (const patch of bad) await assert.rejects(f.call(f.request(item, { person: true, ...patch })), { code: 'ASK_APPROVAL_BAD' })
  const other = (await f.ask({ requestId: 'run.2.start' })).session, notThis = await f.pending(other.id)
  await assert.rejects(f.call(f.request(notThis, { proof: f.proof(item) })), { code: 'ASK_APPROVAL_BAD' })
  assert.equal((await f.pending(session.id)).id, item.id)
  assert.equal((await f.pending(other.id)).id, notThis.id)
  assert.ok(f.logs.length >= bad.length)
  assert.deepEqual(f.windows, [])
})

test('签名设备撤权后不能答复，读取钥匙期间撤掉共享也不能放行', posix, async t => {
  const f = await permissionBench(t), { session } = await f.ask(), item = await f.pending(session.id)
  const request = f.request(item, { proof: f.proof(item) }), old = f.devices.pop()
  await assert.rejects(f.call(request), { code: 'ASK_APPROVAL_BAD' })
  f.devices.push(old)
  f.beforeKeys(f.revoke)
  await assert.rejects(f.call(request), { code: 'PERMISSION_DENIED' })
  const { session: waiting } = await f.runtime.handle({ action: 'wait', session: session.id, waitMs: 0 })
  assert.equal(waiting.asks[0].id, item.id)
})

test('只接受本账号登记并通过本人核验的通行密钥', posix, async t => {
  const f = await permissionBench(t), { session } = await f.ask(), item = await f.pending(session.id)
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const signer = { id: 'passkey', user: 'user', kind: 'passkey', credential: 'example-credential',
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }
  const hash = content => createHash('sha256').update(content).digest()
  const make = (flags, origin = f.origin) => {
    const proof = f.proof(item, { device: null }), { payload } = proof.approval
    const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: hash(canonical(payload)).toString('base64url'), origin }))
    const auth = Buffer.concat([hash(new URL(origin).hostname), Buffer.from([flags, 0, 0, 0, 0])])
    const signature = sign('sha256', Buffer.concat([auth, hash(client)]), pair.privateKey)
    return { ...proof, signer, approval: { payload, signer: signer.id, sig: {
      clientDataJSON: client.toString('base64url'), authenticatorData: auth.toString('base64url'), signature: signature.toString('base64url') } } }
  }
  const send = proof => f.call(f.request(item, { proof }))
  await assert.rejects(send(make(5)), { code: 'ASK_APPROVAL_BAD' })
  f.passkeys.push({ credential: signer.credential, publicKey: signer.publicKey })
  await assert.rejects(send(make(1)), { code: 'ASK_APPROVAL_BAD' })
  await assert.rejects(send(make(5, 'https://other.example')), { code: 'ASK_APPROVAL_BAD' })
  await send(make(5))
  assert.equal(await f.finished(session.id), 'Decision: yes')
})

test('员工宿主上报共享电脑生成的挑战，断线补送同一份签名', posix, async t => {
  const f = await permissionBench(t), reports = [], deliveries = []
  const holder = companyShares(async (_, path) => path.includes('/companies/') ? { organization: 'org', people: 1 } : view(f.acl)).open({ id: 'co', tell: async () => {} })
  await holder.refresh()
  let broken = true
  const ask = holder.ask(async (_, params) => {
    if (params.action === 'answer') {
      deliveries.push(params)
      if (broken) throw Object.assign(new Error('测试断线'), { code: 'CONNECTION_LOST' })
    }
    return f.call(params)
  })
  const employees = createEmployees({ file: join(f.home, 'company-run.json'), id: 'co', ask, computers: async () => holder.computers([]),
    times: { wait: 100 }, report: async ({ update }) => { reports.push(update); return {} } })
  t.after(async () => { holder.close(); await employees.close() })
  await employees.runStart({ run: 'run', key: 'test', member: 'member', prompt: 'permit', limits: { ms: 60_000, steps: 100 },
    reach: { by: 'computer', device: 'desk', cwd: f.home, agent: 'fake', access: 'edit' }, task: { id: 'LX-1', title: '任务' } })
  const report = await until('等权限报告', () => reports.find(one => one.state === 'asking'))
  const { session, challenge, turn } = report.ask.permission, item = await f.pending(session)
  assert.deepEqual([report.device, report.ask.id, challenge, turn], ['desk', item.id, item.permission.challenge, item.permission.turn])
  const answer = { run: 'run', ask: item.id, answer: '允许', proof: f.proof(item) }
  await assert.rejects(employees.runAnswer(answer), { code: 'CONNECTION_LOST' })
  assert.equal((await f.pending(session)).id, item.id)
  broken = false
  await employees.runAnswer(answer)
  assert.deepEqual(deliveries[0], deliveries[1])
  assert.equal(await f.finished(session), 'Decision: yes')
})

test('无法取得本账号公钥时只接受共享电脑窗口上的这次点击', posix, async t => {
  const f = await permissionBench(t, { local: true }), { session } = await f.ask(), item = await f.pending(session.id)
  const open = await until('等本机窗口', () => f.windows[0])
  assert.match(open.text, /Run a command/)
  await assert.rejects(f.call(f.request(item, { person: true })), { code: 'ASK_APPROVAL_BAD' })
  open.heard({ turn: 2, button: '允许' })
  assert.equal((await f.pending(session.id)).id, item.id)
  open.heard({ turn: 1, button: '允许' })
  assert.equal(await f.finished(session.id), 'Decision: yes')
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
