import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rename, rm, stat, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { createCompanyRunSupervisor } from '../products/linxiq-computer/company-run-supervisor.js'
import { bindCompanyRunSupervisor, companyRunHelperEnv } from '../products/linxiq-computer/company-run-supervisor/protocol.js'
import { createCompanyResidentRuns } from '../products/linxiq-computer/company-resident-runs.js'

const prompt = '仅为合成测试的任务\u2028输入'
const clock = () => ({ wallMs: Date.now(), monotonicMs: Number(process.hrtime.bigint() / 1_000_000n) })
const deadline = (ms = 30_000) => { const now = clock(); return { expiresAt: now.wallMs + ms, monotonicExpiresAt: now.monotonicMs + ms } }
const capabilities = {
  mode: 'macos-vm-v1', directory: 'pinned-directory-only', lease: 'independent-dual-clock',
  fence: 'native-durable-single-use', tree: 'no-breakaway', network: 'none', hostCredentials: 'none', maxLeaseMs: 45_000,
}

// In-memory courier + protocol fixture. No native isolation, persistent storage, or OS tree-kill
// assertions are implied by this simulation; it tests only what the production JS accepts/forwards.
function fixture(tune = {}) {
  const sent = [], ledger = new Map(), pending = new Map()
  function launch() {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    let closed = false, buffer = '', start
    const close = (code = 0, signal = null) => {
      if (closed) return
      closed = true
      child.stdout.end()
      child.emit('close', code, signal)
    }
    child.kill = () => close(null, 'SIGTERM')
    function handle(req) {
      sent.push(req)
      const send = (payload, end = true) => {
        const msg = { ...payload, id: req.id, v: 1, op: req.op === 'deliver' ? 'start' : req.op }
        const frame = tune.frame?.(req, msg) ?? JSON.stringify(msg) + '\n'
        child.stdout.write(frame)
        if (end) close(tune.exit?.(req))
      }
      const fence = req.run?.fence ?? req.fence
      if (tune.handle?.({ req, send, close, child, ledger })) return
      if (req.op === 'capabilities') send({ state: 'ready', hello: capabilities, clock: clock() })
      else if (req.op === 'prove') send({ state: 'proven', scope: req.scope, inode: req.inode, fence, clock: clock() })
      else if (req.op === 'stop') {
        ledger.set(fence, { state: 'cancelled' })
        send({ state: 'stopped', fence, journal: 'cancelled', tree: 'empty' })
        pending.delete(fence)
      } else if (req.op === 'start') {
        if (ledger.has(fence)) { send({ state: 'rejected', fence }); return }
        ledger.set(fence, { state: 'prepared', deadline: req.deadline })
        start = req
        send({ state: 'prepared', fence, inode: req.inode, scope: req.scope, deadline: req.deadline,
          journal: 'admitted', watchdog: 'armed' }, false)
      } else if (req.op === 'deliver') {
        if (!start || ledger.get(fence)?.state !== 'prepared') { send({ state: 'rejected', fence }); return }
        ledger.get(fence).state = 'running'
        pending.set(fence, {
          complete(update) {
            ledger.get(fence).state = 'terminal'
            send({ state: 'terminal', fence, update, journal: 'terminal', tree: 'empty' })
          },
          loseCourier: () => close(0),
        })
        send({ state: 'running', fence, inode: start.inode, scope: start.scope, deadline: start.deadline,
          journal: 'admitted', watchdog: 'armed' }, false)
      } else if (req.op === 'renew') {
        const row = ledger.get(fence)
        if (row?.state !== 'running' || JSON.stringify(row.deadline) !== JSON.stringify(req.previous)) { send({ state: 'conflict', fence }); return }
        row.deadline = req.next
        send({ state: 'renewed', fence, inode: req.inode, previous: req.previous, deadline: req.next, watchdog: 'armed' })
      } else { throw new Error('fixture received an unexpected opcode') }
    }
    child.stdin.setEncoding('utf8').on('data', chunk => {
      buffer += chunk
      const lines = buffer.split('\n'); buffer = lines.pop()
      for (const line of lines) handle(JSON.parse(line))
    })
    return child
  }
  return { launch, sent, ledger, pending, ...bindCompanyRunSupervisor(launch) }
}

async function scenario(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'linxiq-run-supervisor-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'scope'); await mkdir(cwd)
  const s = await stat(cwd, { bigint: true })
  const spec = {
    companyId: '12345678-abcd-1234-1234-abcdef012345', serviceId: 'fixture-daemon', endpointId: 'fixture-agent-id',
    expectedDeviceId: 'fixture-target', targetDeviceId: 'fixture-target', targetUserId: 'fixture-owner',
    residentUserId: 'fixture-resident', residentDeviceId: 'fixture-source', memberId: 'fixture-member', dispatcherMemberId: null,
    taskSource: 'window', runId: 'r8a77', taskId: 'LX-7', lease: 1, round: 0, grantId: 'fixture-grant', fence: 'a'.repeat(64),
    scope: { cwd, access: 'read', agent: 'fixture-approved-agent' }, inode: `${s.dev}:${s.ino}`,
  }
  const order = { kind: 'resume', task: { id: spec.taskId, title: '合成标题', number: 7 }, prompt,
    limits: { ms: 60_000, steps: 5 }, deadline: deadline() }
  return { dir, spec, order, signal: new AbortController().signal }
}

const ops = f => f.sent.map(x => x.op)
const unconfirmed = { code: 'RUN_UNCONFIRMED' }

 test('未出货签名原生实现时，不创建执行器也不注册公司派活方法', async () => {
  const executor = await createCompanyRunSupervisor({ launch: () => assert.fail('不采用调用者传入的启动器') })
  assert.equal(executor, undefined)
  assert.deepEqual(createCompanyResidentRuns({ executor }).methods, [])
  assert.deepEqual(companyRunHelperEnv, { LC_ALL: 'C', NODE_V8_COVERAGE: '' })
})

 test('探针核对固定模式、双时钟、目录资料；不接收会话、任务数据或额外字段', async t => {
  const { spec, signal } = await scenario(t), f = fixture()
  assert.equal(await f.available(), true)
  assert.equal(await f.executor.prove({ ...spec, prompt, bearerToken: 'ignored' }, signal), true)
  assert.deepEqual(ops(f), ['capabilities', 'prove'])
  assert.deepEqual(Object.keys(f.sent[1]).sort(), ['v', 'id', 'op', 'run', 'scope', 'inode'].sort())
  assert.equal(JSON.stringify(f.sent).includes(prompt), false)
  assert.equal(JSON.stringify(f.sent).includes('fixture-source'), false)

  const modified = fixture({ handle({ req, send }) {
    if (req.op === 'capabilities') { send({ state: 'ready', hello: { ...capabilities, lease: 'js-timer' }, clock: clock() }); return true }
    if (req.op === 'prove') { send({ state: 'proven', fence: req.run.fence, scope: req.scope, inode: req.inode, clock: { ...clock(), monotonicMs: 0 } }); return true }
  } })
  assert.equal(await modified.available(), false)
  assert.equal(await modified.executor.prove(spec, signal), false)
})

 test('目录替换、路径别名或超期租约不发送准备帧或任务材料', async t => {
  const { spec, signal, order } = await scenario(t), f = fixture()
  await assert.rejects(f.executor.start(spec, { ...order, deadline: deadline(60_000) }, signal), unconfirmed)
  await assert.rejects(f.executor.start(spec, { ...order, deadline: { ...deadline(), monotonicExpiresAt: 1 } }, signal), unconfirmed)
  assert.equal(await f.executor.prove({ ...spec, scope: { ...spec.scope, cwd: spec.scope.cwd + '/.' } }, signal), false)
  await rename(spec.scope.cwd, spec.scope.cwd + '-old')
  await mkdir(spec.scope.cwd)
  assert.equal(await f.executor.prove(spec, signal), false)
  await assert.rejects(f.executor.start(spec, order, signal), unconfirmed)
  assert.deepEqual(ops(f), [])
})

 test('原生准备后才发 prompt；续租匹配旧值；仅整树空且终态落盘时返回结果', async t => {
  const { spec, order, signal } = await scenario(t), f = fixture()
  const { done } = await f.executor.start(spec, order, signal)
  assert.deepEqual(ops(f), ['start', 'deliver'])
  assert.equal('prompt' in f.sent[0], false)
  assert.equal(f.sent[1].prompt, prompt)
  assert.deepEqual(f.sent[1].task, order.task)
  assert.equal(f.sent[0].id, f.sent[1].id)
  const next = deadline(35_000)
  assert.equal(await f.executor.renew(spec, order.deadline, next, signal), true)
  assert.equal(await f.executor.renew(spec, order.deadline, deadline(), signal), false)
  assert.equal(await f.executor.renew(spec, next, deadline(60_000), signal), false)
  f.pending.get(spec.fence).complete({ state: 'ended', reply: '合成结果', steps: 2 })
  assert.deepEqual(await done, { stopped: true, update: { state: 'ended', reply: '合成结果', steps: 2 } })
  assert.deepEqual(ops(f), ['start', 'deliver', 'renew', 'renew'])
})

 test('准备证明缺失、目录身份调换或取消，绝不交付任务材料', async t => {
  const { spec, order, signal } = await scenario(t)
  const cancelled = new AbortController()
  for (const defect of ['journal', 'inode', 'deadline', 'scope', 'watchdog', 'cancel']) {
    const f = fixture({ handle({ req, send }) {
      if (req.op !== 'start') return false
      const answer = { state: 'prepared', fence: req.run.fence, scope: req.scope, inode: req.inode,
        deadline: req.deadline, journal: 'admitted', watchdog: 'armed' }
      if (defect === 'cancel') cancelled.abort()
      else answer[defect] = 'wrong'
      send(answer)
      return true
    } })
    await assert.rejects(f.executor.start(spec, order, defect === 'cancel' ? cancelled.signal : signal), unconfirmed)
    assert.deepEqual(ops(f), ['start', 'stop'])
    assert.equal(JSON.stringify(f.sent).includes(prompt), false)
  }
})

 test('停止先于准备时发送不含本地路径的 fence，重建适配器后也不能复用它', async t => {
  const { spec, order, signal } = await scenario(t), f = fixture()
  const { scope, inode, ...recovery } = spec
  assert.equal(await f.executor.stop(recovery), true)
  const reconnected = bindCompanyRunSupervisor(f.launch).executor
  await assert.rejects(reconnected.start(spec, order, signal), unconfirmed)
  assert.deepEqual(ops(f), ['stop', 'start', 'stop'])
  assert.equal(f.ledger.get(spec.fence).state, 'cancelled')
  assert.equal(JSON.stringify(f.sent[0]).includes(scope.cwd), false)
  assert.equal(JSON.stringify(f.sent[0]).includes(inode), false)
})

 test('受理回执、树未空、未落盘或跨 fence 的停止响应都不能当成停活', async t => {
  const { spec } = await scenario(t)
  for (const overrides of [{ state: 'accepted' }, { tree: 'active' }, { journal: 'pending' }, { fence: 'b'.repeat(64) }]) {
    const f = fixture({ handle({ req, send }) {
      if (req.op !== 'stop') return false
      send({ state: 'stopped', fence: spec.fence, journal: 'cancelled', tree: 'empty', ...overrides }); return true
    } })
    assert.equal(await f.executor.stop(spec), false)
  }
})

 test('IPC 退出、终态未知或整树未空，都抛出未确认并另发停止', async t => {
  const { spec, order, signal } = await scenario(t)
  for (const defect of ['lost', 'tree', 'unknown']) {
    const f = fixture({ frame(req, msg) {
      if (msg.state === 'terminal' && defect === 'tree') return JSON.stringify({ ...msg, tree: 'active' }) + '\n'
    } })
    const { done } = await f.executor.start(spec, order, signal)
    const pending = f.pending.get(spec.fence)
    if (defect === 'lost') pending.loseCourier()
    else pending.complete({ state: defect === 'unknown' ? 'queued' : 'ended' })
    await assert.rejects(done, unconfirmed)
    assert.deepEqual(ops(f), ['start', 'deliver', 'stop'])
  }
})

 test('无响应的信使被 IPC 超时取消不会被记为停活', async t => {
  const { spec } = await scenario(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let killed = false
  const f = fixture({ handle({ child }) { child.kill = () => { killed = true }; return true } })
  const result = f.executor.stop(spec)
  t.mock.timers.tick(6000)
  assert.equal(await result, false)
  assert.equal(killed, true)
})

 test('错误关联、附加帧、无效 UTF-8、过大帧或信使退出异常均不确认结果', async t => {
  const { spec } = await scenario(t)
  for (const frame of [(_req, msg) => JSON.stringify({ ...msg, id: 'not-our-request' }) + '\n',
    (_req, msg) => JSON.stringify(msg) + '\n{}\n', () => Buffer.from([0xff, 10]), () => 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    assert.equal(await fixture({ frame }).executor.stop(spec), false)
  }
  assert.equal(await fixture({ exit: () => 3 }).executor.stop(spec), false)
})
