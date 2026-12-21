import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FlowLibrary, approvalLines, checkLibraryFlow, flowChangeLines, flowStats, flowsFile, libraryBrief, mergeDocs, suggestFlows } from '../products/linxiq-computer/flows.js'

const flow = { name: '查车票', sites: ['example.com'], params: [{ name: 'from', description: '出发地' }],
  steps: [{ action: 'open', url: 'https://example.com/' }, { action: 'fill', target: { name: '出发地' }, text: '{{from}}' }, { action: 'click', target: { name: '查询' } }] }

const library = (dir, name, now) => new FlowLibrary({ file: flowsFile(dir, 'https://example.test', 'acct'), device: () => name, ...(now ? { now } : {}) })

test('a flow comes in only through a proposal the person allows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flows-'))
  try {
    const here = library(dir, 'DESK-PC')
    const proposal = here.propose({ change: { kind: 'add', flow }, reason: '每周都查', by: 'Claude Code', from: 'DESK-PC' })
    assert.equal(libraryBrief(here.doc).count, 0)
    assert.equal(libraryBrief(here.doc).pending, 1)
    const { entry } = here.decide(proposal.id, true)
    assert.equal(entry.version, 1)
    assert.equal(here.find('查车票').id, entry.id)
    assert.equal(here.find(entry.id).flow.steps.length, 3)
    // An edit, then a removal, each a proposal of its own.
    const edit = here.propose({ change: { kind: 'edit', id: entry.id, flow: { ...flow, name: '查火车票' } }, by: 'Claude Code' })
    assert.equal(here.decide(edit.id, true).entry.version, 2)
    const gone = here.propose({ change: { kind: 'remove', id: '查火车票' }, by: 'Claude Code' })
    assert.equal(here.decide(gone.id, false).outcome, 'rejected')
    assert.equal(libraryBrief(here.doc).count, 1)
    // Read back from disk the same.
    assert.equal(library(dir, 'DESK-PC').find('查火车票').version, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('no secret is written into a flow, and malformed ones are refused', () => {
  assert.throws(() => checkLibraryFlow({ ...flow, steps: [flow.steps[0], { action: 'fill', target: { name: '密码' }, text: 'password: hunter2hunter2' }] }), { code: 'SECRET_LIKE' })
  assert.throws(() => checkLibraryFlow({ ...flow, steps: [flow.steps[0], { action: 'fill', target: { name: 'key' }, text: 'sk-abcdefghijklmnopqrstuv' }] }), { code: 'SECRET_LIKE' })
  assert.throws(() => checkLibraryFlow({ ...flow, sites: ['other.org'] }), /not one of sites/)
})

test('two computers merge: the later change wins, a decided proposal goes, a malformed flow is not taken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flows-'))
  try {
    let clock = 1000
    const a = library(join(dir, 'a'), 'DESK-PC', () => clock++), b = library(join(dir, 'b'), 'TOWER-PC', () => clock++)
    const { entry } = a.decide(a.propose({ change: { kind: 'add', flow } }).id, true)
    b.merge(a.doc)
    assert.equal(b.find(entry.id).flow.name, '查车票')
    b.decide(b.propose({ change: { kind: 'edit', id: entry.id, flow: { ...flow, name: '新名字' } } }).id, true)
    a.merge(b.doc)
    assert.equal(a.find(entry.id).flow.name, '新名字')
    const bad = { ...a.doc, flows: { ...a.doc.flows, xxxxxxxx: { id: 'xxxxxxxx', version: 1, updatedAt: 5, flow: { name: 'x', sites: ['example.com'], steps: [{ action: 'evaluate' }] } } } }
    assert.equal(mergeDocs(a.doc, bad).rejected, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('site memory needs no allowing: notes, the pace, forgetting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flows-'))
  try {
    const here = library(dir, 'DESK-PC')
    here.remember({ host: 'www.12306.cn', note: '登录要扫码', pace: 'human' })
    here.remember({ host: 'www.12306.cn', note: '晚上 11 点后维护' })
    assert.deepEqual(here.doc.sites['www.12306.cn'].notes, ['登录要扫码', '晚上 11 点后维护'])
    assert.equal(here.doc.sites['www.12306.cn'].pace, 'human')
    here.remember({ host: 'www.12306.cn', forget: '扫码', pace: null })
    assert.deepEqual(here.doc.sites['www.12306.cn'].notes, ['晚上 11 点后维护'])
    assert.equal(here.doc.sites['www.12306.cn'].pace, undefined)
    assert.equal(here.sitesFor('www.12306.cn').length, 1)
    assert.throws(() => here.remember({ host: 'example.com', note: 'token: abcdefabcdef' }), { code: 'SECRET_LIKE' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the person is shown what the flow does, in at most eight lines', () => {
  const long = { ...flow, steps: [flow.steps[0], ...Array.from({ length: 39 }, (_, index) => ({ action: 'click', target: { name: `第 ${index + 1} 个${'很长'.repeat(40)}的按钮` } }))] }
  const lines = approvalLines(checkLibraryFlow(long), '每周都查')
  assert.ok(lines.length <= 8)
  assert.ok(lines.every(line => line.length <= 400))
  assert.match(lines[0], /网站：example\.com；每次填的：from（出发地）/)
  assert.match(lines.at(-2), /还有 \d+ 步/)
  assert.match(lines.at(-1), /为什么/)
  assert.match(approvalLines(checkLibraryFlow(flow))[1], /1\. 打开 https:\/\/example\.com\/；2\. 在「出发地」里填 \{\{from\}\}；3\. 点「查询」/)
})

test('a repair changes only existing locators and is displayed for approval; restore creates a new version', t => {
  const dir = mkdtempSync(join(tmpdir(), 'flows-repair-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const here = library(dir, 'DESK-PC')
  const original = { ...flow, steps: [...flow.steps.slice(0, 2), { ...flow.steps[2], expect: { text: '完成' }, irreversible: true }] }
  const first = here.apply({ flow: original })
  const changed = { ...original, steps: [...original.steps.slice(0, 2), { ...original.steps[2], target: { name: '查找' } }] }
  const repair = definition => here.propose({ change: { kind: 'repair', id: first.id, flow: definition }, by: 'Alex' })
  for (const step of [{ expect: { text: '失败' } }, { irreversible: 'payment' }, { optional: true }]) {
    assert.throws(() => repair({ ...changed, steps: [...changed.steps.slice(0, 2), { ...changed.steps[2], ...step }] }), /只能调整已有的定位/)
  }
  const proposal = repair(changed)
  assert.match(flowChangeLines(proposal.change).join(' '), /第 3 步.*查询.*查找/)
  assert.equal(here.find(first.id).version, 1)
  const { entry } = here.decide(proposal.id, true)
  assert.equal(entry.version, 2)
  assert.equal(entry.history[0].version, 1)
  const restoring = here.propose({ change: { kind: 'restore', id: first.id, version: 1 }, by: 'Alex' })
  assert.match(flowChangeLines(restoring.change).join(' '), /恢复第 1 版/)
  const restored = here.decide(restoring.id, true).entry
  assert.equal(restored.version, 3)
  assert.deepEqual(restored.flow, first.flow)
  assert.equal(restored.stepApprovals, undefined)
  const stale = repair(changed)
  here.apply({ id: first.id, flow: { ...original, guide: '后来修改' } })
  assert.equal(here.decide(stale.id, true).stale, true)
  assert.equal(here.find(first.id).flow.guide, '后来修改')
})

test('replay statistics deduplicate and merge copies, and suggestions need both site and task', t => {
  const dir = mkdtempSync(join(tmpdir(), 'flows-stats-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = library(join(dir, 'a'), 'DESK-PC'), b = library(join(dir, 'b'), 'TOWER-PC')
  const entry = a.apply({ flow })
  b.merge(a.doc)
  a.recordRun('a'.repeat(32), entry, true)
  a.recordRun('a'.repeat(32), entry, false)
  b.recordRun('b'.repeat(32), entry, false)
  a.merge(b.doc)
  assert.deepEqual(flowStats(a.doc, entry.id, 1), { runs: 2, passed: 1, percent: 50 })
  assert.deepEqual(flowStats(a.doc, entry.id, 2), { runs: 0, passed: 0 })
  assert.deepEqual(suggestFlows(a.doc, 'shop.example.com', '明天查车票'), [{ id: entry.id, name: flow.name }])
  assert.deepEqual(suggestFlows(a.doc, 'shop.example.test', '明天查车票'), [])
  assert.deepEqual(suggestFlows(a.doc, 'shop.example.com', '查询快递'), [])
})

test('the 做法库 page: removing a flow and a site note is the person\'s, at once; proposals go to the web', async () => {
  const { createFlowsPage } = await import('../products/linxiq-computer/flows-window.js')
  const done = [], sent = []
  let url = 'https://example.test/app/access'
  const page = createFlowsPage({ view: () => ({ flows: [{ id: 'f1', name: '查车票' }], sites: [], proposals: [] }), remove: id => done.push(['remove', id]),
    revoke: (id, version, updatedAt, step) => done.push(['revoke', id, version, updatedAt, step]),
    forget: (host, note) => done.push(['forget', host, note]), approvals: async () => { if (!url) throw new Error('请先在客户端登录灵栖'); return url } })
  const panel = page.open(message => sent.push(message))
  assert.equal(sent.at(-1).flows[0].name, '查车票')
  panel.handle({ type: 'remove', id: 'f1' })
  assert.match(sent.at(-1).notice, /已删除/)
  panel.handle({ type: 'forget', host: 'example.com', note: '登录要扫码' })
  panel.handle({ type: 'forget', host: 'example.com' })
  panel.handle({ type: 'revoke', id: 'f1', version: 2, updatedAt: 100, step: 3 })
  assert.equal(sent.at(-1).notice, '已收回授权')
  assert.deepEqual(done, [['remove', 'f1'], ['forget', 'example.com', '登录要扫码'], ['forget', 'example.com', undefined], ['revoke', 'f1', 2, 100, 3]])
  await panel.handle({ type: 'approvals' })
  assert.match(sent.at(-1).notice, /同一账号/)
  url = undefined
  await panel.handle({ type: 'approvals' })
  assert.match(sent.at(-1).error, /先在客户端登录/)
})

test('a form step: its fields by label, params in their values, and said in words', () => {
  const formFlow = { name: '注册', sites: ['example.com'], params: [{ name: 'email' }], steps: [{ action: 'open', url: 'https://example.com/' }, { action: 'form', fields: { 邮箱: '{{email}}', 同意条款: true } }] }
  assert.deepEqual(checkLibraryFlow(formFlow).steps[1], { action: 'form', fields: { 邮箱: '{{email}}', 同意条款: true } })
  assert.match(approvalLines(checkLibraryFlow(formFlow)).join('\n'), /填表：「邮箱」填 \{\{email\}\}，勾选「同意条款」/)
  assert.throws(() => checkLibraryFlow({ ...formFlow, steps: [formFlow.steps[0], { action: 'form', fields: {} }] }), /needs fields/)
  assert.throws(() => checkLibraryFlow({ ...formFlow, steps: [formFlow.steps[0], { action: 'click', target: { name: 'x' }, fields: { a: 'b' } }] }), /fields is for form/)
})

test('a guide can stand alone, with character and UTF-8 byte limits', () => {
  const manual = { name: '查车票', sites: ['example.test'], guide: '先登录，再查询。' }
  assert.deepEqual(checkLibraryFlow(manual).steps, [])
  assert.equal(checkLibraryFlow({ ...manual, guide: '🚉'.repeat(4000), steps: [] }).guide.length, 8000)
  assert.throws(() => checkLibraryFlow({ ...manual, guide: '字'.repeat(4001) }), /4000 characters/)
  assert.throws(() => checkLibraryFlow({ ...manual, guide: [] }), /guide must be text/)
  assert.throws(() => checkLibraryFlow({ ...manual, guide: '   ' }), /unless the flow has a guide/)
  assert.throws(() => checkLibraryFlow({ ...manual, steps: null }), /steps is/)
  const field = { action: 'fill', target: { name: '备注' }, text: '字'.repeat(2000) }
  const large = { ...flow, guide: '字'.repeat(4000), steps: [flow.steps[0], field, field] }
  assert.doesNotThrow(() => checkLibraryFlow(large))
  assert.throws(() => checkLibraryFlow({ ...large, steps: [...large.steps, field] }), /24 KB/)
  assert.throws(() => checkLibraryFlow({ ...manual, guide: 'token: abcdefabcdef' }), { code: 'SECRET_LIKE' })
})

test('check, irreversible and person are validated and shown on the approval', () => {
  const step = { action: 'click', target: { name: '提交' } }
  const manual = { ...flow, guide: '先登录\n看回执\n保存编号\n这一行在预览中省略' }
  const good = { ...manual, steps: [flow.steps[0], { ...step, irreversible: true, expect: { text: '回执 {{from}}', url: '/done', gone: '处理中' } },
    { ...step, irreversible: 'payment' }, { action: 'person', note: '请扫码' }] }
  const lines = approvalLines(checkLibraryFlow(good)).join('\n')
  assert.match(lines, /先登录\n看回执\n保存编号…/)
  assert.doesNotMatch(lines, /预览中省略/)
  assert.match(lines, /不可逆，回放前先问你.*做完应看到.*回执.*\/done.*处理中/)
  assert.match(lines, /付款，每次都问/)
  assert.match(lines, /请扫码（由你来做）/)
  for (const invalid of [
    { ...step, expect: true }, { ...step, expect: {} }, { ...step, expect: { text: false } },
    { ...step, expect: { gone: ' ' } }, { ...step, expect: { selector: '#out' } },
    { ...step, expect: { text: '字'.repeat(201) } }, { ...step, expect: { url: 'x'.repeat(2001) } },
    { ...step, expect: { text: '{{undeclared}}' } }, { ...step, irreversible: false }, { ...step, irreversible: 'transfer' },
    { action: 'person' }, { action: 'person', note: ' ' }, { action: 'person', note: '字'.repeat(201) },
    { action: 'person', note: '请扫码', optional: true },
  ]) assert.throws(() => checkLibraryFlow({ ...manual, steps: [flow.steps[0], invalid] }), { code: 'INVALID_ARGUMENT' })
})

test('step grants sync independently, revocation survives a stale copy, and editing drops grants', t => {
  const dir = mkdtempSync(join(tmpdir(), 'flows-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = library(join(dir, 'a'), 'DESK-PC', () => 1000)
  const b = library(join(dir, 'b'), 'TOWER-PC', () => 1000)
  const steps = [flow.steps[0], ...[true, true, 'payment'].map(irreversible => ({ ...flow.steps[2], irreversible }))]
  const entry = a.apply({ flow: { ...flow, steps } })
  b.merge(a.doc)
  const proof = { receipt: 'a'.repeat(64), approvedAt: 1000 }
  a.setStepApproval(entry, 2, true, proof)
  b.setStepApproval(entry, 3, true, proof)
  assert.throws(() => a.setStepApproval(entry, 4, true), /不能保存授权/)
  const old = a.doc
  a.merge(b.doc)
  b.merge(a.doc)
  assert.deepEqual(a.find(entry.id).stepApprovals, b.find(entry.id).stepApprovals)
  b.setStepApproval(entry, 2, false)
  a.merge(b.doc)
  a.merge(old)
  const grants = library(join(dir, 'a'), 'DESK-PC').find(entry.id).stepApprovals
  assert.equal(grants[2].allowed, false)
  assert.equal(grants[3].allowed, true)
  const changed = a.apply({ id: entry.id, flow: { ...entry.flow, guide: '新版说明' } })
  assert.equal(changed.version, 2)
  assert.equal(changed.stepApprovals, undefined)
  b.merge(a.doc)
  assert.equal(b.find(entry.id).stepApprovals, undefined)
})

test('本人恢复做法会直接创建新版，保留其他待审提议并拒绝过时的页面', t => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-here-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  const here = library(dir, 'Mac')
  const first = here.apply({ flow })
  const second = here.apply({ id:first.id, flow:{ ...flow, name:'新版' } })
  const pending = here.propose({ change:{ kind:'restore', id:first.id, version:1 }, by:'Agent' })
  const restored = here.restoreHere(first.id, 1, second.updatedAt)
  assert.equal(restored.version, 3)
  assert.deepEqual(restored.flow, first.flow)
  assert.deepEqual(Object.keys(here.doc.proposals), [pending.id])
  assert.throws(() => here.restoreHere(first.id, 1, second.updatedAt), /已变化/)
  assert.throws(() => here.restoreHere(first.id, 9, restored.updatedAt), /不可用/)
})
