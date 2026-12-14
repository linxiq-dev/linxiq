import test from 'node:test'
import assert from 'node:assert/strict'
import { bindParams, checkFlow, describeStep, onSites, pickTarget, siteOf } from '../products/linxiq-browser/src/flow.js'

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
