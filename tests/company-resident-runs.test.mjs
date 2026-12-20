import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { companyRunAuthority, createCompanyResidentRuns, LEASE_MS, RUN_LEASE, RUN_REPORT, RUN_START, RUN_STOP } from '../products/linxiq-computer/company-resident-runs.js'
import { digestRun } from '../products/linxiq-computer/company-resident-runs-state.js'

const epoch = 1_800_000_000_000
const refs = { companyId: '11111111-1111-4111-8111-111111111111', serviceId: 'fixture-service', taskId: 'LX-1', runId: 'rabc1',
  lease: 2, endpointId: 'fixture-endpoint', expectedDeviceId: 'fixture-target', memberId: 'fixture-member', round: 1,
  dispatcherMemberId: 'fixture-dispatcher', taskSource: 'routine' }
const target = { deviceId: refs.expectedDeviceId, ownerUserId: 'fixture-owner' }
const identity = { companyId: refs.companyId, serviceId: refs.serviceId, residentDeviceId: 'fixture-resident', residentUserId: target.ownerUserId,
  targetDeviceId: target.deviceId, targetUserId: target.ownerUserId }
const grantId = 'fixture-explicit-company-run-grant'
const wire = (r, op, fields = {}) => ({ ...r, ...(op === 'stop' ? {} : { op }), ...fields,
  requestId: `run-${op === 'stop' ? 'stop' : 'start'}:${digestRun([r.companyId, r.serviceId, r.runId, r.lease])}` })
const next = { ...refs, lease: 3, round: 2, runId: 'rabc2' }
const rejected = (p, code) => assert.rejects(p, { code })
async function eventually(check) {
  const end = performance.now() + 1500
  do { if (check()) return; await setImmediate() } while (performance.now() < end)
  assert.ok(check(), '异步条件未满足')
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'company-run-test-'))), privateDir = join(root, 'host'), cwd = join(root, 'work')
  mkdirSync(privateDir); mkdirSync(cwd)
  const file = join(privateDir, 'fences.sqlite'), scope = { agent: 'fixture-sandboxed-agent', cwd, access: 'folder' }
  const clock = { wall: epoch, mono: 0, tick(ms, wall = ms) { this.wall += wall; this.mono += ms; t.mock.timers.tick(ms) } }
  const calls = { prove: [], starts: [], stops: [], renew: [], report: [], lease: [] }
  const life = new AbortController(), done = Promise.withResolvers(), open = []
  const controls = {
    proof: () => true, start: () => ({ done: done.promise }), stopped: () => true, renewed: () => true,
    grant: (r, a) => ({ binding: { ...r, ...a }, state: 'active', ownerApproved: true, deviceAccess: 'owned', grantId,
      notBefore: epoch - 100, expiresAt: epoch + 900_000, scope }),
    lease: p => ({ valid: true, validUntil: p.validUntil }), report: () => ({}),
  }
  const executor = {
    async prove(spec) { calls.prove.push(spec); return controls.proof(spec) },
    async start(spec, job, signal) { calls.starts.push({ spec, job, signal }); return controls.start(spec, job, signal) },
    async stop(spec) { calls.stops.push(spec); return controls.stopped(spec) },
    async renew(spec, old, deadline) { calls.renew.push({ spec, old, deadline }); return controls.renewed(spec, old, deadline) },
  }
  const authenticate = (overrides = {}) => ({ ...identity, signal: life.signal, async rpc(method, body, signal) {
    assert.ok(signal instanceof AbortSignal)
    if (method === RUN_LEASE) { calls.lease.push(body); return controls.lease(body) }
    assert.equal(method, RUN_REPORT)
    calls.report.push(body)
    return controls.report(body)
  }, ...overrides })
  const context = authenticate()
  const options = { file, target, resolveCurrent: (r, a, signal) => controls.grant(r, a, signal), executor, now: () => clock.wall, monotonic: () => clock.mono }
  const create = (overrides = {}) => { const host = createCompanyResidentRuns({ ...options, ...overrides }); open.push(host); return host }
  const host = create()
  t.after(async () => { for (const one of open.reverse()) await one.close(); rmSync(root, { recursive: true, force: true }) })
  const authorize = (r = refs, a = context, h = host) => h.handle(RUN_START, wire(r, 'authorize'), a)
  const args = (permit, r = refs, fields = {}) => wire(r, 'start', { grantId: permit.grantId, validUntil: permit.validUntil,
    scope: permit.scope, task: { id: r.taskId, number: 1, title: '合成任务' }, prompt: '合成任务正文', kind: 'work', limits: { ms: 120_000, steps: 9 }, ...fields })
  const start = (permit, r = refs, fields, a = context, h = host) => h.handle(RUN_START, args(permit, r, fields), a)
  const stop = (r = refs, fields = {}, a = context, h = host) => h.handle(RUN_STOP, wire(r, 'stop', { grantId, ...fields }), a)
  const reconcile = (r = refs, a = context, h = host) => h.handle(RUN_START, wire(r, 'reconcile', { grantId }), a)
  return { host, create, controls, calls, clock, life, done, scope, file, cwd, root, context, authenticate, authorize, args, start, stop, reconcile }
}

test('当前无真实执行器或授权来源时，不注册方法，也不物化请求', async t => {
  const f = fixture(t)
  for (const missing of [{ executor: undefined }, { resolveCurrent: undefined }, { executor: { start() {} } }]) {
    const host = f.create(missing)
    assert.deepEqual(host.methods, [])
    await rejected(host.handle(RUN_START, { get prompt() { assert.fail('不应读取正文') } }, {}), 'HOST_CAPABILITY_MISSING')
  }
  assert.deepEqual(f.host.methods, [RUN_START, RUN_STOP])
})

test('只信认证通道和当前机主显式授权，不信旧共享权限、错误轮次或未支持权限档位', async t => {
  const f = fixture(t), grant = f.controls.grant
  for (const a of [undefined, {}, { ...f.context, serviceId: 'other' }, { ...f.context, targetDeviceId: 'other' },
    { ...f.context, targetUserId: 'other' }, { ...f.context, residentUserId: 'other' }, { ...f.context, rpc: undefined }]) {
    await rejected(f.host.handle(RUN_START, wire(refs, 'authorize'), a), 'PERMISSION_DENIED')
  }
  await rejected(f.authorize({ ...refs, expectedDeviceId: 'arbitrary-device' }), 'PERMISSION_DENIED')
  await rejected(f.host.handle(RUN_START, { ...wire(refs, 'authorize'), command: 'not-a-task-field' }, f.context), 'INVALID')
  await rejected(f.host.handle('link.agents', wire(refs, 'authorize'), f.context), 'INVALID')
  for (const override of [null, { ownerApproved: false }, { state: 'revoked' }, { notBefore: epoch + 1 }, { expiresAt: epoch },
    { scope: { ...f.scope, access: 'edit' } }, { scope: { ...f.scope, cwd: f.root } }, { scope: { ...f.scope, cwd: join(f.root, 'absent') } }]) {
    f.controls.grant = (r, a) => override && { ...grant(r, a), ...override }
    await rejected(f.authorize(), 'PERMISSION_DENIED')
  }
  for (const field of ['round', 'memberId', 'dispatcherMemberId', 'taskSource', 'endpointId', 'residentDeviceId']) {
    f.controls.grant = (r, a) => ({ ...grant(r, a), binding: { ...r, ...a, [field]: 'other' } })
    await rejected(f.authorize(), 'PERMISSION_DENIED')
  }
  assert.equal(f.calls.prove.length, 0)
  f.controls.grant = grant
  f.controls.proof = () => false
  await rejected(f.authorize(), 'HOST_CAPABILITY_MISSING')
  f.controls.proof = () => true
  f.controls.grant = (r, a) => ({ ...grant(r, a), deviceAccess: 'shared' })
  assert.equal((await f.authorize(refs, f.authenticate({ residentUserId: 'fixture-shared-user' }))).ownerApproved, true)
  assert.deepEqual(f.calls.starts, [])
})

test('外部会话只有经机主批准的 full 可启动，降低本机上限即停活', async t => {
  const f = fixture(t), fromChat = { ...refs, taskSource: 'chat' }, original = f.controls.grant
  const scope = { ...f.scope, access: 'full' }
  f.controls.grant = (r, a) => ({ ...original(r, a), scope, ownerApproved: false })
  await rejected(f.authorize(fromChat), 'PERMISSION_DENIED')
  f.controls.grant = (r, a) => ({ ...original(r, a), scope })
  const p = await f.authorize(fromChat)
  assert.equal(p.scope.access, 'full')
  await rejected(f.start(p, fromChat, { scope: { ...scope, agent: 'other' } }), 'PERMISSION_DENIED')
  await rejected(f.start(p, fromChat, { scope: { ...scope, cwd: f.root } }), 'PERMISSION_DENIED')
  assert.equal((await f.start(p, fromChat)).state, 'running')
  assert.equal(f.calls.starts[0].spec.scope.access, 'full')
  f.controls.proof = () => false
  f.clock.tick(0)
  await eventually(() => f.calls.stops.length === 1)
  assert.equal(f.calls.stops[0].fence, f.calls.starts[0].spec.fence)
})

test('同轮回执去重；认证连接、授权、目录、任务轮次都不可改绑', async t => {
  const f = fixture(t), p = await f.authorize()
  f.clock.tick(100)
  const again = await f.authorize()
  assert.equal(again.validUntil, p.validUntil)
  for (const [r, fields, a] of [[{ ...refs, round: 2 }], [{ ...refs, lease: 3 }], [refs, { grantId: 'wrong' }],
    [refs, { scope: { ...f.scope, access: 'full' } }], [refs, { validUntil: p.validUntil + 1 }], [refs, { scope: { ...f.scope, access: 'read' } }], [refs, {}, f.authenticate({ signal: new AbortController().signal })]]) {
    await rejected(f.start(p, r, fields, a), 'PERMISSION_DENIED')
  }
  const answer = await f.start(p)
  assert.deepEqual(answer, { runId: refs.runId, lease: refs.lease, requestId: p.requestId, state: 'running' })
  assert.deepEqual(await f.start(p), answer)
  await rejected(f.start(p, refs, { prompt: '同一回执号但换了正文' }), 'RUN_UNCONFIRMED')
  assert.deepEqual(await f.reconcile(), answer)
  assert.equal(f.calls.starts.length, 1)
  assert.equal(f.calls.lease[0].ownerAuthorized, true)
  assert.deepEqual(f.calls.starts[0].spec.scope, f.scope)
  await rejected(f.authorize(next), 'STALE')
  await rejected(f.stop({ ...refs, round: refs.round + 1 }), 'PERMISSION_DENIED')
  assert.equal(f.calls.stops.length, 0)
  assert.equal((await f.stop()).state, 'stopped')
  assert.equal((await f.stop()).state, 'stopped')
  assert.equal(f.calls.stops.length, 1)
  await rejected(f.reconcile(), 'RUN_UNCONFIRMED')
  await rejected(f.authorize({ ...next, lease: refs.lease }), 'STALE')
  assert.equal((await f.start(await f.authorize(next), next)).state, 'running')
})

test('即使授权成功，核心的第一份租约回执缺失也不交付正文', async t => {
  const f = fixture(t)
  const p = await f.authorize()
  f.controls.lease = () => ({ valid: true, validUntil: epoch + LEASE_MS + 1 })
  await rejected(f.start(p), 'STALE')
  await eventually(() => f.calls.stops.length === 1)
  assert.deepEqual(f.calls.starts, [])
  await rejected(f.reconcile(), 'RUN_UNCONFIRMED')
})

test('推进续租必须得到执行器确认；撤权后本地停活', async t => {
  const f = fixture(t)
  await f.start(await f.authorize())
  f.clock.tick(1000)
  f.controls.lease = () => ({ valid: true, validUntil: f.clock.wall + LEASE_MS })
  await eventually(() => f.calls.report.length === 1)
  assert.equal(f.calls.renew[0].deadline.expiresAt, epoch + 1000 + LEASE_MS)
  const seen = f.calls.lease.length
  f.controls.grant = () => null
  f.clock.tick(10_000)
  await eventually(() => f.calls.stops.length === 1)
  assert.equal(f.calls.lease.length, seen)
  assert.equal(f.calls.starts[0].signal.aborted, true)
})

test('核心延长租约但执行器拒绝更新监督期限时，不能继续工作', async t => {
  const f = fixture(t)
  await f.start(await f.authorize())
  f.controls.lease = () => ({ valid: true, validUntil: f.clock.wall + LEASE_MS })
  f.controls.renewed = () => false
  f.clock.tick(1000)
  await eventually(() => f.calls.stops.length === 1)
  assert.equal(f.calls.renew.length, 1)
  assert.equal(f.calls.starts[0].signal.aborted, true)
  assert.deepEqual(f.calls.report, [])
})

test('执行上下限不得被 45 秒租约覆盖', async t => {
  const f = fixture(t), p = await f.authorize()
  await f.start(p, refs, { limits: { ms: 2500, steps: 3 } })
  assert.deepEqual(f.calls.starts[0].job.deadline, { expiresAt: epoch + 2500, monotonicExpiresAt: 2500 })
  f.clock.tick(2499)
  assert.equal(f.calls.starts[0].signal.aborted, false)
  f.clock.tick(1)
  await eventually(() => f.calls.stops.length === 1)
  assert.equal(f.calls.starts[0].signal.aborted, true)
})

test('续租请求挂起时仍在第 45 秒停活；墙钟倒退和晚到回执不能恢复', async t => {
  const f = fixture(t)
  await f.start(await f.authorize())
  f.clock.tick(0)
  await eventually(() => f.calls.report.length === 1)
  const pending = Promise.withResolvers()
  f.controls.lease = () => pending.promise
  f.clock.tick(10_000)
  await eventually(() => f.calls.lease.length === 3)
  f.clock.tick(34_999, -1000)
  assert.equal(f.calls.stops.length, 0)
  f.clock.tick(1, 0)
  await eventually(() => f.calls.stops.length === 1)
  assert.equal(f.calls.starts[0].signal.aborted, true)
  pending.resolve({ valid: true, validUntil: f.clock.wall + LEASE_MS })
  await setImmediate()
  assert.equal(f.calls.renew.length, 0)
  await rejected(f.reconcile(), 'RUN_UNCONFIRMED')
  await rejected(f.authorize(), 'STALE')
})

test('与执行器提交竞争时断线：只取消这一轮，不确认启动，重连也不恢复', async t => {
  const f = fixture(t), pending = Promise.withResolvers()
  f.controls.start = () => pending.promise
  const p = await f.authorize(), start = rejected(f.start(p), 'STALE')
  await eventually(() => f.calls.starts.length === 1)
  f.life.abort()
  assert.equal(f.calls.starts[0].signal.aborted, true)
  await eventually(() => f.calls.stops.length === 1)
  pending.resolve({ done: f.done.promise })
  await start
  const fresh = f.authenticate({ signal: new AbortController().signal })
  assert.equal(f.calls.stops[0].fence, f.calls.starts[0].spec.fence)
  assert.equal((await f.stop(refs, {}, fresh)).state, 'stopped')
  await rejected(f.authorize(refs, fresh), 'STALE')
})

test('先到的停活请求持久化拦截启动；重开后也拒绝同一轮', async t => {
  const f = fixture(t), pending = Promise.withResolvers(), base = f.controls.grant
  f.controls.grant = () => pending.promise
  const auth = rejected(f.authorize(), 'STALE')
  assert.equal((await f.stop()).state, 'not_started')
  pending.resolve(base(refs, identity))
  await auth
  assert.deepEqual(f.calls.starts, [])
  assert.deepEqual(f.calls.stops, [])
  await f.host.close()
  const replacement = f.create()
  await rejected(f.authorize(refs, f.context, replacement), 'STALE')
})

test('执行器没有确认停活时不发成功回执，也不放行下一轮；重开后仍可定点停活', async t => {
  const f = fixture(t)
  await f.start(await f.authorize())
  f.controls.stopped = () => false
  await rejected(f.stop(), 'RUN_UNCONFIRMED')
  await rejected(f.authorize(next), 'STALE')
  await f.host.close()
  const replacement = f.create()
  f.controls.grant = () => null // Stop never depends on the retracted grant.
  await rejected(f.reconcile(refs, f.context, replacement), 'RUN_UNCONFIRMED')
  f.controls.stopped = () => true
  assert.equal((await f.stop(refs, {}, f.context, replacement)).state, 'stopped')
  assert.equal(f.calls.stops[1].fence, f.calls.starts[0].spec.fence)
  assert.equal(f.calls.starts.length, 1)
})

test('停活确认超时不阻死宿主，收到新的同轮请求可以再次定点确认', async t => {
  const f = fixture(t), pending = Promise.withResolvers()
  await f.start(await f.authorize())
  f.controls.stopped = () => pending.promise
  const stop = rejected(f.stop(), 'RUN_UNCONFIRMED')
  await eventually(() => f.calls.stops.length === 1)
  f.clock.tick(8000)
  await stop
  f.controls.stopped = () => true
  assert.equal((await f.stop()).state, 'stopped')
  pending.resolve(true)
})

test('回报丢回执时重发同一个 n；完成只发经确认的唯一终态', async t => {
  const f = fixture(t)
  f.controls.report = () => { throw new Error('合成回执丢失') }
  await f.start(await f.authorize())
  f.clock.tick(0)
  await eventually(() => f.calls.report.length === 1)
  f.controls.report = p => p.update.n === 1 ? { ignored: true, n: 1 } : {}
  f.clock.tick(10_000)
  await eventually(() => f.calls.report.length === 2)
  assert.deepEqual(f.calls.report[0], f.calls.report[1])
  f.done.resolve({ stopped: true, update: { state: 'ended', stop: 'end', reply: '合成交付' } })
  await setImmediate()
  await eventually(() => { f.clock.tick(0); return f.calls.report.length === 3 })
  assert.deepEqual(f.calls.report[2].update, { n: 2, state: 'ended', stop: 'end', reply: '合成交付' })
  assert.equal(f.calls.report[2].grantId, grantId)
  assert.equal(f.calls.report[2].deviceId, target.deviceId)
  assert.equal((await f.stop()).state, 'already_ended')
  f.clock.tick(LEASE_MS)
  assert.equal(f.calls.report.length, 3)
  assert.deepEqual(f.calls.stops, [])
})

test('拒绝路径别名和授权后替换的工作目录', async t => {
  const f = fixture(t), base = f.controls.grant, alias = join(f.root, 'alias')
  symlinkSync(f.cwd, alias, 'junction')
  f.controls.grant = (r, a) => ({ ...base(r, a), scope: { ...f.scope, cwd: alias } })
  await rejected(f.authorize(), 'PERMISSION_DENIED')
  f.controls.grant = base
  const p = await f.authorize()
  renameSync(f.cwd, join(f.root, 'original-work')); mkdirSync(f.cwd)
  await rejected(f.start(p), 'PERMISSION_DENIED')
  assert.deepEqual(f.calls.starts, [])
})

test('目标端只接受当前公司服务、设备、成员、租约和机主批准的组合', async () => {
  const signal = new AbortController().signal
  let match = true, active = true
  const scope = { agent: 'codex', cwd: '/fixture/workspace', access: 'read' }
  const resolve = companyRunAuthority({ now: () => epoch, grantFor: async () => grantId,
    async lookup(selection) {
      assert.deepEqual(selection, { id: grantId, company: refs.companyId, service: refs.serviceId, target: refs.expectedDeviceId, enrolledAgent: refs.endpointId })
      return { ...selection, source: match ? identity.residentDeviceId : 'unrelated-host', sourceUser: identity.residentUserId,
        targetUser: identity.targetUserId, ownerApproved: true, state: 'active', deviceAccess: 'owned', notBefore: epoch - 1,
        expiresAt: epoch + 45_000, scope }
    },
    async assigned(candidate, given) { return active && candidate.runId === refs.runId && candidate.lease === refs.lease && given.targetDeviceId === identity.targetDeviceId },
  })
  assert.deepEqual((await resolve(refs, identity, signal)).scope, scope)
  await assert.rejects(() => resolve({ ...refs, lease: refs.lease + 1 }, identity, signal), { code: 'PERMISSION_DENIED' })
  active = false
  await assert.rejects(() => resolve(refs, identity, signal), { code: 'PERMISSION_DENIED' })
  active = true; match = false
  await assert.rejects(() => resolve(refs, identity, signal), { code: 'PERMISSION_DENIED' })
})
