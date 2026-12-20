// An in-process link.agents with the real keeper and a fake program. No computer or model is contacted.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createKeeper } from '../products/linxiq-computer/agent-runtime/keeper.js'
import { createEmployees } from '../products/linxiq-computer/company/employees.js'
import { createHost } from '../products/linxiq-computer/company/host.js'
import { until } from './company-bench.mjs'

const program = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url))

function desk(t, { steering = 'method', before, after } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'lx-tell-')), file = join(home, 'employees.json'), reports = [], sends = []
  const keeper = createKeeper({ home, version: 'test', environment: async () => ({ PATH: process.env.PATH, FAKE_STEER: steering }),
    agents: () => [{ id: 'fake', name: '示例', command: process.execPath, args: [program], modes: { edit: 'accept-edits' } }] })
  async function ask(device, params, signal) {
    await before?.(params)
    const result = await keeper.handle(params.action, params, signal)
    if (params.action === 'send') sends.push({ device, ...params, delivered: result.delivered })
    await after?.(params)
    return result
  }
  let employees, host
  function open() {
    employees = createEmployees({ file, ask, id: 'co-example', times: { wait: 50, retry: 20 }, computers: async () => [],
      report: async ({ run, update }) => { reports.push({ run, ...update }); return {} } })
    host = createHost({ employees })
    employees.start()
  }
  open()
  t.after(async () => { await employees.close(); await keeper.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  return { file, sends, reports, get host() { return host }, async restart() { await employees.close(); open() },
    start: (run, prompt = 'slow', device = '电脑甲') => host.runStart({ run, key: 'example', task: { id: 'LX-1', title: '整理' }, prompt,
      reach: { by: 'computer', device, agent: 'fake', cwd: home, access: 'edit' }, limits: { ms: 60_000, steps: 100 } }),
    report: (run, state) => until(`${run} 的 ${state}`, () => reports.find(one => one.run === run && one.state === state && (state !== 'alive' || one.note))),
    read: session => keeper.handle('read', { session }) }
}

test('同一时间两次派活：只插给指定电脑的这段会话，写清谁在群里补充，保留原话里的冒号', async t => {
  const d = desk(t)
  await d.start('r1'); await d.start('r2', 'slow', '电脑乙')
  await d.report('r1', 'alive'); await d.report('r2', 'alive')
  const session = JSON.parse((await d.report('r2', 'accepted')).session)[1]
  await d.host.runTell({ run: 'r2', text: '同事甲：只改标题：第二版' })
  const [one] = d.sends
  assert.deepEqual([one.device, one.session, one.delivered, one.text], ['电脑乙', session, 'steered', '同事甲在群里补充：只改标题：第二版'])
  assert.deepEqual(one.work, { company: 'co-example', run: 'r2.example' })
  assert.match((await d.report('r2', 'ended')).reply, /同事甲在群里补充：只改标题：第二版/)
  assert.equal((await d.read(session)).session.turns, 1)
  assert.ok(!d.reports.some(one => one.run === 'r1' && one.state === 'ended'))
  await d.host.runTell({ run: 'r1', text: '保留日期' })
  assert.match((await d.report('r1', 'ended')).reply, /老板在群里补充：保留日期/)
})

test('不支持插话：第一轮还在等答复时按顺序排着，答完才送，最后一轮说完只报一次结束', async t => {
  const d = desk(t, { steering: 'none' }), run = 'r1'
  await d.start(run, 'ask')
  const { ask } = await d.report(run, 'asking')
  await Promise.all(['老板：先改标题', '同事乙：再改正文'].map(text => d.host.runTell({ run, text })))
  assert.deepEqual(d.sends.map(one => one.delivered), ['queued', 'queued'])
  const { session } = d.sends[0], first = await d.read(session)
  assert.deepEqual([first.session.turns, first.session.queued], [1, 2])
  assert.doesNotMatch(first.text, /先改标题|再改正文/)
  assert.doesNotMatch(readFileSync(d.file, 'utf8'), /先改标题|再改正文/)
  assert.ok(!d.reports.some(one => one.state === 'ended'))
  await d.host.runAnswer({ run, ask: ask.id, answer: 'blue' })
  assert.equal((await d.report(run, 'ended')).reply, '同事乙在群里补充：再改正文')
  const last = await d.read(session)
  assert.deepEqual([last.session.turns, last.session.queued], [3, 0])
  assert.match(last.text, /Answer: accept blue[\s\S]*老板在群里补充：先改标题[\s\S]*同事乙在群里补充：再改正文/)
  assert.equal(d.reports.filter(one => one.state === 'ended').length, 1)
})

test('启动回执还没到，先收下补充的话，拿到会话才送；不认识、结束或已叫停的 run 都不送', async t => {
  const ready = Promise.withResolvers(), d = desk(t, { steering: 'none', before: p => p.action === 'start' && ready.promise })
  await d.host.runTell({ run: 'unknown', text: '不应送出' })
  await d.start('r1', 'say 第一轮')
  await d.host.runTell({ run: 'r1', text: '老板：启动中补充' })
  assert.equal(d.sends.length, 0)
  ready.resolve()
  assert.equal((await d.report('r1', 'ended')).reply, '老板在群里补充：启动中补充')
  await d.host.runTell({ run: 'r1', text: '已经结束' })
  await d.start('r2'); await d.report('r2', 'alive')
  await d.host.runStop({ run: 'r2' })
  await d.host.runTell({ run: 'r2', text: '已经叫停' })
  assert.equal(d.sends.length, 1)
})

test('宿主重启后仍找到原会话，排队回执断在半路用同一请求号重试，补充只说一遍', async t => {
  let lost = true
  const d = desk(t, { steering: 'none', after(p) {
    if (p.action === 'send' && lost) { lost = false; throw Object.assign(new Error('连接中断'), { code: 'CONNECTION_LOST' }) }
  } })
  const run = 'r1'
  await d.start(run, 'ask')
  const { ask } = await d.report(run, 'asking'), session = JSON.parse((await d.report(run, 'accepted')).session)[1]
  await d.restart()
  await assert.rejects(d.host.runTell({ run, text: '同事甲：补上日期' }), { code: 'CONNECTION_LOST' })
  await until('重试', () => d.sends.length === 2)
  assert.equal(d.sends[0].session, session)
  assert.ok(d.sends[0].requestId)
  assert.equal(d.sends[1].requestId, d.sends[0].requestId)
  assert.equal((await d.read(session)).session.queued, 1)
  await d.host.runAnswer({ run, ask: ask.id, answer: 'red' })
  assert.equal((await d.report(run, 'ended')).reply, '同事甲在群里补充：补上日期')
  assert.equal((await d.read(session)).session.turns, 2)
})

test('正在排队时叫停：连同这一轮后面的补充一起停掉', async t => {
  const d = desk(t, { steering: 'none' }), run = 'r1'
  await d.start(run); await d.report(run, 'alive')
  await d.host.runTell({ run, text: '同事甲：补充内容' })
  const [{ session }] = d.sends
  assert.equal((await d.read(session)).session.queued, 1)
  await d.host.runStop({ run })
  const result = await d.read(session)
  assert.deepEqual([result.session.turns, result.session.queued], [1, 0])
  assert.doesNotMatch(result.text, /补充内容/)
})
