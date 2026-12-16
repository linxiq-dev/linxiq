import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindParams, checkFlow, describeStep, onSites, pickTarget, siteOf } from '../products/linxiq-browser/src/flow.js'
import { allowFlowStep, FlowLibrary, replayFlow } from '../products/linxiq-computer/flows.js'
import { BrowserHub, browsersFile } from '../products/linxiq-computer/browsers.js'

const flow = {
  name: '查车票', sites: ['example.com'], params: [{ name: 'from', description: '出发地' }, { name: 'day' }],
  steps: [
    { action: 'open', url: 'https://www.example.com/search?from={{from}}' },
    { action: 'fill', target: { name: '出发地' }, text: '{{from}}' },
    { action: 'select', target: { name: '日期' }, text: '{{day}}' },
    { action: 'click', target: { name: '查询', role: 'button' } },
    { action: 'wait', waitFor: { text: '共' } },
    { action: 'text' },
  ],
}

test('a flow is checked: sites, params, steps', () => {
  const checked = checkFlow(flow)
  assert.deepEqual(checked.sites, ['example.com'])
  assert.equal(checked.steps.length, 6)
  assert.equal(checked.steps[3].target.role, 'button')
  assert.throws(() => checkFlow({ ...flow, steps: flow.steps.slice(1) }), /starts with open/)
  assert.throws(() => checkFlow({ ...flow, sites: [] }), /sites lists/)
  assert.throws(() => checkFlow({ ...flow, sites: ['https://example.com/x'] }), /not a host name/)
  assert.throws(() => checkFlow({ ...flow, params: [] }), /does not declare/)
  assert.throws(() => checkFlow({ ...flow, steps: [flow.steps[0], { action: 'fill', text: 'x' }] }), /needs target/)
  assert.throws(() => checkFlow({ ...flow, steps: [{ action: 'open', url: 'https://other.org/' }] }), /not one of sites/)
  assert.throws(() => checkFlow({ ...flow, steps: [flow.steps[0], { action: 'evaluate', text: 'alert(1)' }] }), /action is one of/)
  assert.throws(() => checkFlow({ ...flow, steps: [flow.steps[0], { action: 'click', target: { name: 'a', selector: '#x' } }] }), /has no selector/)
  assert.throws(() => checkFlow({ ...flow, script: 'x' }), /has no script/)
  assert.throws(() => checkFlow({ ...flow, params: [{ name: 'from' }, { name: 'from' }, { name: 'day' }] }), /same name/)
  // A host that comes from a param is checked when it runs.
  assert.doesNotThrow(() => checkFlow({ name: 'x', sites: ['example.com'], params: [{ name: 'sub' }], steps: [{ action: 'open', url: 'https://{{sub}}.example.com/' }] }))
})

test('params go in, URL-encoded in an address; unknown or missing ones are refused', () => {
  const steps = bindParams(checkFlow(flow), { from: '北京 南', day: '明天' })
  assert.equal(steps[0].url, 'https://www.example.com/search?from=%E5%8C%97%E4%BA%AC%20%E5%8D%97')
  assert.equal(steps[1].text, '北京 南')
  assert.equal(steps[2].text, '明天')
  assert.throws(() => bindParams(checkFlow(flow), { from: 'a' }), /needs day/)
  // In the path the slashes stay (owner/repo); in the host only a host name's letters go in.
  const repo = checkFlow({ name: 'x', sites: ['example.com'], params: [{ name: 'repo' }, { name: 'sub' }], steps: [{ action: 'open', url: 'https://{{sub}}.example.com/{{repo}}/releases?q={{repo}}#{{repo}}' }] })
  assert.equal(bindParams(repo, { repo: 'trycua/cua x', sub: 'docs' })[0].url, 'https://docs.example.com/trycua/cua%20x/releases?q=trycua%2Fcua%20x#trycua%2Fcua%20x')
  assert.throws(() => bindParams(repo, { repo: 'a', sub: 'evil.org/x' }), /host name takes letters/)
  assert.throws(() => bindParams(checkFlow(flow), { from: 'a', day: 'b', to: 'c' }), /takes no to/)
})

test('sites take their subdomains, nothing else', () => {
  assert.equal(siteOf('*.Example.COM'), 'example.com')
  assert.equal(onSites('https://kyfw.example.com/a', ['example.com']), true)
  assert.equal(onSites('https://example.com.evil.org/', ['example.com']), false)
  assert.equal(onSites('https://notexample.com/', ['example.com']), false)
  assert.equal(onSites('file:///etc/passwd', ['example.com']), false)
})

test('the target: its role, an exact label first, then the roles its action means', () => {
  const found = [{ ref: '@e1', role: 'text', name: '出发地' }, { ref: '@e2', role: 'textbox', name: '出发地' }, { ref: '@e3', role: 'textbox', name: '出发地（可选）' }]
  assert.equal(pickTarget(found, { name: '出发地' }, 'fill'), '@e2')
  assert.equal(pickTarget(found, { name: '出发地', role: 'textbox', nth: 2 }, 'fill'), '@e3')
  assert.equal(pickTarget(found, { name: '出发地', exact: true, role: 'textbox', nth: 2 }, 'fill'), undefined)
  // find matched on the element's own text though its label is another: still found.
  assert.equal(pickTarget([{ ref: '@e9', role: 'text', name: '查询结果' }], { text: '结果：' }, 'text'), '@e9')
  assert.equal(pickTarget([{ ref: '@e4', role: 'link', name: '查询' }, { ref: '@e5', role: 'button', name: '查询' }], { name: '查询' }, 'click'), '@e5')
})

test('each step is said in the person\'s words for the approval', () => {
  const steps = bindParams(checkFlow(flow), { from: '北京', day: '明天' })
  assert.equal(describeStep(steps[1]), '在「出发地」里填 北京')
  assert.equal(describeStep(steps[3]), '点「查询」（button）')
  assert.equal(describeStep(steps[4]), '等页面出现「共」')
  assert.equal(describeStep({ action: 'click', target: { name: '优惠券' }, optional: true }), '点「优惠券」（找不到就跳过）')
})

function heldFlow(t) {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-flow-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const library = new FlowLibrary({ file: join(dir, 'flows.json'), device: () => 'DESK-PC' })
  const definition = { ...flow, steps: [flow.steps[0],
    { ...flow.steps[3], irreversible: true, expect: { text: '已查 {{from}}', gone: '稍等', url: '/search' } },
    { ...flow.steps[3], irreversible: 'payment' }, { action: 'person', note: '请扫码' }] }
  let entry = library.apply({ flow: definition })
  const args = () => ({ flow: entry.flow, params: { from: '北京', day: '明天' },
    flowRef: { id: entry.id, version: entry.version, updatedAt: entry.updatedAt } })
  const ask = (step, confirm, signal) => allowFlowStep({ library, entry, steps: replayFlow(library, args()).steps, step,
    url: 'https://example.com/confirm?private=fixture#session', agent: 'Alex', computer: 'DESK-PC', confirm, signal })
  return { library, args, ask, dir, edit: () => { entry = library.apply({ id: entry.id, flow: { ...entry.flow, guide: '新版' } }); return entry } }
}

test('bound checks use the run params; an unapproved lookalike cannot request a playback grant', t => {
  const { library, args } = heldFlow(t)
  assert.deepEqual(replayFlow(library, args()).steps[1].expect, { text: '已查 北京', gone: '稍等', url: '/search' })
  assert.throws(() => replayFlow(library, { ...args(), flowRef: undefined }), { code: 'FLOW_CHANGED' })
  assert.throws(() => replayFlow(library, { ...args(), flow: { ...args().flow, guide: '其他说明' } }), { code: 'FLOW_CHANGED' })
  assert.throws(() => replayFlow(library, { ...args(), flowRef: { ...args().flowRef, version: 2 } }), { code: 'FLOW_CHANGED' })
})

test('replay holds before the step, refuses denial and expiry, and asks again for a new version', async t => {
  const { ask, edit } = heldFlow(t)
  for (const message of ['本人拒绝', '确认超时']) {
    await assert.rejects(ask(2, async () => { throw new Error(message) }), { message })
  }
  const prompts = []
  const allow = async prompt => {
    prompts.push(prompt)
    return { allowed: true, receipt: prompt.scope, approvedAt: 1000 }
  }
  allow.verifyFlowReceipt = async ({ scope, receipt, approvedAt }) => receipt === scope && approvedAt === 1000
  await ask(2, allow)
  await ask(2, allow)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].kind, 'flow.step')
  assert.match(prompts[0].title, /^Alex 要在example\.com做一步撤不回来的事/)
  assert.deepEqual(prompts[0].details.slice(2, 4), ['页面：https://example.com/confirm', '在哪台电脑：DESK-PC'])
  edit()
  await ask(2, allow)
  assert.match(prompts[1].details[1], /第 2 步（第 2 版/)
})

test('synced approval flags cannot replace a web receipt', async t => {
  const { ask, library, args } = heldFlow(t)
  const { id } = args().flowRef
  library.setStepApproval(library.find(id), 2, true, { receipt: 'a'.repeat(64), approvedAt: 1000 })
  const decline = async () => { throw new Error('本人拒绝') }
  decline.verifyFlowReceipt = async () => false
  await assert.rejects(ask(2, decline), /本人拒绝/)
})

test('payment and transfers request a new approval each time; cancellation makes a late allowance unusable', async t => {
  const { ask, library, args } = heldFlow(t)
  const prompts = []
  const allow = async prompt => { prompts.push(prompt); return { allowed: true } }
  await ask(3, allow)
  await ask(3, allow)
  assert.equal(prompts.length, 2)
  assert.ok(prompts.every(prompt => prompt.payment))
  assert.equal(library.find(args().flowRef.id).stepApprovals, undefined)
  const controller = new AbortController()
  await assert.rejects(ask(2, async () => { controller.abort(); return { allowed: true } }, controller.signal), { code: 'NOT_CONFIRMED' })
  assert.equal(library.find(args().flowRef.id).stepApprovals, undefined)
})

test('the browser confirmation is tied to the authenticated socket call and cannot run twice', async t => {
  const { ask, dir } = heldFlow(t)
  const hub = new BrowserHub({ file: browsersFile(dir) })
  t.after(() => hub.close())
  const messages = [], socket = { send: message => messages.push(JSON.parse(message)), close() {} }
  const entry = hub.register(socket, { type: 'hello', token: hub.token(), brand: 'chrome', profile: 'Default' })
  const url = 'https://example.com/confirm'
  let approve
  const permission = new Promise(resolve => { approve = resolve })
  const pending = hub.call(entry.id, 'link.mcp', {}, null, { confirmFlowStep: ({ step, signal }) => ask(step, () => permission, signal) })
  const { id } = messages.at(-1)
  hub.receive(entry, { type: 'flow.step', id: id + 1, step: 2, url })
  assert.match(messages.at(-1).error, /没有可用/)
  hub.receive(entry, { type: 'flow.step', id, step: 2, url })
  await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(messages.at(-1).allowed, true)
  approve({ allowed: true, receipt: 'b'.repeat(64), approvedAt: 1000 })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(messages.at(-1), { type: 'flow.step.result', id, step: 2, allowed: true })
  hub.receive(entry, { type: 'flow.step', id, step: 2, url })
  assert.match(messages.at(-1).error, /没有可用/)
  hub.receive(entry, { id, result: { success: true } })
  assert.deepEqual(await pending, { success: true })
})
