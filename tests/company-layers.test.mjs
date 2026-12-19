import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployees } from '../products/linxiq-computer/company/employees.js'
import { until } from './company-bench.mjs'

const device = 'computer-a', company = 'company-a'
const permission = { id: 'p1', kind: 'permission', title: '安装工具', details: ['只在这次使用'] }
const question = { id: 'q1', kind: 'question', title: '选哪个？', fields: [{ name: 'color', required: true, choices: ['蓝', '绿'] }] }

// A link to a single waiting session. Each new signal makes wait return all the questions still outstanding.
async function bench(t, { shared, companies, access = 'edit', asks = [permission], failures = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'company-layers-')), file = join(dir, 'employees.json')
  const session = { id: 'session-a', signal: 1, state: 'waiting', turns: 1, asks }, calls = [], reports = [], attempts = []
  const changed = new EventTarget()
  const signal = () => { session.signal++; changed.dispatchEvent(new Event('change')) }
  async function link(to, p, stop) {
    calls.push({ to, ...p })
    if (p.action === 'agents') return { agents: [{ id: 'demo' }] }
    if (p.action === 'sessions') return { sessions: [] }
    if (p.action === 'start') return { session, turn: 1 }
    if (p.action === 'wait' && p.after === session.signal && p.waitMs && !stop.aborted) {
      await new Promise(resolve => {
        const wake = () => { changed.removeEventListener('change', wake); stop.removeEventListener('abort', wake); resolve() }
        changed.addEventListener('change', wake); stop.addEventListener('abort', wake)
      })
    }
    if (p.action === 'answer') { session.asks = session.asks.filter(one => one.id !== p.ask); signal() }
    return { session }
  }
  const order = { run: 'run-a', key: 'example', task: { id: 'LX-1', title: '准备工具' }, prompt: '准备工具', limits: { ms: 60_000, steps: 20 },
    reach: { by: 'computer', device, agent: 'demo', cwd: '/work/demo', access }, shared }
  const open = () => createEmployees({ file, id: company, company: () => '示例公司', ask: link, times: { retry: 5 },
    computers: async () => [{ id: device, name: '电脑甲', online: true, ...(companies ? { organizationShare: { permissions: { company: { companies } } } } : {}) }],
    async report({ run, update }) {
      if (update.state === 'asking') {
        attempts.push({ run, ...update })
        if (failures-- > 0) throw new Error('断线')
      }
      reports.push({ run, ...update })
      return {}
    } })
  let employees = open()
  t.after(async () => { await employees.close(); await rm(dir, { recursive: true, force: true }) })
  const alive = () => reports.filter(one => one.state === 'alive').length
  const next = async act => { const before = alive(); await act(); await until('等到这轮上报', () => alive() > before) }
  await next(() => employees.runStart(order))
  return { file, calls, reports, attempts, start: calls.find(one => one.action === 'start'),
    asking: () => reports.filter(one => one.state === 'asking'), answers: () => calls.filter(one => one.action === 'answer'),
    answer: (ask, answer) => employees.runAnswer({ run: order.run, ask, answer }), repeat: () => next(signal),
    async restart() { await employees.close(); employees = open(); await next(() => { employees.start(); signal() }) } }
}

test('普通电脑只报表单，首次问和答错重问都带实际设备 ID，权限沿用原来的处理', async t => {
  const f = await bench(t, { asks: [permission, question] })
  assert.equal(f.start.access, 'edit')
  assert.deepEqual(f.asking().map(one => [one.device, one.ask.id, one.ask.options]), [[device, 'q1', ['蓝', '绿']]])
  assert.match(f.reports.at(-1).note, /等本人在网页上点头/)
  await f.answer('p1', '允许')
  await f.answer('q1', '不知道')
  await until('重新问', () => f.asking().length === 2)
  assert.deepEqual(f.asking().map(one => [one.device, one.ask.id]), [[device, 'q1'], [device, 'q1~1']])
  assert.deepEqual(f.answers(), [])
  await f.answer('q1~1', '蓝')
  assert.deepEqual(f.answers()[0].values, { color: '蓝' })
})

test('共享电脑逐个上报权限和表单，反复看不会再问，收到公司答复之前不放行', async t => {
  const f = await bench(t, { shared: true, asks: [permission, { ...permission, id: 'p2', title: '使用登录' }, question] })
  assert.equal(f.start.access, 'ask')
  assert.equal(f.start.work.company, company)
  await f.repeat()
  assert.deepEqual(f.asking().map(one => [one.run, one.device, one.ask.id]), ['p1', 'p2', 'q1'].map(id => ['run-a', device, id]))
  assert.deepEqual(f.asking()[0].ask, { id: 'p1', question: '安装工具\n只在这次使用', options: ['允许', '不允许'] })
  assert.deepEqual(f.asking()[2].ask.options, ['蓝', '绿'])
  assert.match(f.reports.at(-1).note, /等电脑主人答复/)
  assert.deepEqual(f.answers(), [])
  await f.answer('p2', '不允许'); await f.answer('p1', '允许'); await f.answer('p1', '允许')
  await f.answer('q1', '绿')
  assert.deepEqual(f.answers().map(one => [one.ask, one.decision, one.values]), [
    ['p2', 'reject', undefined], ['p1', 'allow', undefined], ['q1', undefined, { color: '绿' }],
  ])
  assert.ok(f.calls.every(one => one.to === device))
  assert.ok(f.answers().every(one => one.session === 'session-a' && !one.person))
})

test('只认借给本公司的电脑，保留文件夹和只读限制', async t => {
  const other = await bench(t, { companies: ['company-b'] })
  assert.equal(other.start.access, 'edit')
  assert.deepEqual(other.asking(), [])
  for (const access of ['edit', 'folder', 'read']) {
    const f = await bench(t, { companies: ['company-b', company], access })
    assert.equal(f.start.access, access === 'edit' ? 'ask' : access)
    assert.deepEqual(f.asking().map(one => one.ask.id), ['p1'])
    assert.deepEqual(f.answers(), [])
  }
})

test('断线重报沿用编号，重启仍记得共享但不保存问题，不把含有“允许”的拒绝当同意', async t => {
  const f = await bench(t, { shared: true, failures: 1 })
  assert.equal(f.attempts.length, 2)
  assert.deepEqual(f.attempts[0], f.attempts[1])
  assert.doesNotMatch(await readFile(f.file, 'utf8'), /安装工具|只在这次使用/)
  await f.restart()
  assert.equal(f.calls.filter(one => one.action === 'start').length, 1)
  assert.deepEqual(f.asking().map(one => [one.device, one.ask.id]), [[device, 'p1'], [device, 'p1']])
  assert.deepEqual(f.answers(), [])
  await f.answer('p1', '这次不允许')
  assert.equal(f.answers()[0].decision, 'reject')
})

test('主人离开时直接拒绝程序，包括选项里有“允许”的表单', async t => {
  const f = await bench(t, { shared: true, asks: [permission, { ...question, fields: [{ name: 'choice', choices: ['允许', '否'] }] }] })
  const reason = '不允许，这台电脑的主人不在公司里了'
  await f.answer('p1', reason); await f.answer('q1', reason)
  assert.deepEqual(f.answers().map(one => [one.ask, one.decision, one.reason]), [['p1', 'reject', reason], ['q1', 'reject', reason]])
})
