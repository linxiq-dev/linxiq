import assert from 'node:assert/strict'
import test from 'node:test'
import { createPayments, sum } from '../products/linxiq-computer/payments.js'
import { asks, siteCalled } from '../products/linxiq-computer/site-names.js'
import { createConfirm } from '../products/linxiq-computer/confirm.js'
import { BrowserHub, browsersFile } from '../products/linxiq-computer/browsers.js'
import { tempFolder } from './temp-folder.mjs'

const buy = { peer: 'p-1', who: '小木（Mac 上的 Claude Code）', session: 'p-1 edge s', browser: 'Edge', url: 'https://buy.taobao.com/auction/order/confirm.htm?x=1', title: '确认订单', label: '确认付款', amount: '¥128.00', reason: '你让我买的机械键盘，就是这一款', task: '买键盘' }
/** The person, answering by hand. */
function person() {
  const steps = [], answers = []
  return { steps, yes: at => answers[at].resolve({ allowed: true, by: 'me@example.test' }), no: at => answers[at].reject(Object.assign(new Error('本人拒绝了这一步'), { refused: true })), late: at => answers[at].reject(new Error('本人没有在 10 分钟内确认')),
    confirm: step => { steps.push(step); const answer = Promise.withResolvers(); answers.push(answer); return answer.promise } }
}
const payments = (me, more) => createPayments({ confirm: me.confirm, device: () => 'MacBook', holdMs: 20, ...more })

test('a payment is asked in words: who, where, how much, why, with the picture', async () => {
  const me = person(), pay = payments(me, { holdMs: 5000 }), asked = pay.ask({ ...buy, shot: '/9j/x' })
  const [step] = me.steps
  assert.equal(step.title, '小木（Mac 上的 Claude Code）要在淘宝付款 ¥128.00')
  assert.deepEqual(step.details, ['为什么：你让我买的机械键盘，就是这一款（它自己说的）', '正在做的事：买键盘', '页面：确认订单，buy.taobao.com', '要点的按钮：确认付款', '在哪台电脑：MacBook 的 Edge', '同意只管这一笔，下一笔还会再问你'])
  assert.equal(step.shot, '/9j/x'); assert.equal(step.kind, 'payment'); assert.equal(step.payment, undefined, 'the Server takes that word for a step of a flow only')
  me.yes(0)
  assert.deepEqual(await asked, { allowed: true })
})

test('without a reason nobody is asked, and the Agent is told to give one', async () => {
  const me = person(), pay = payments(me)
  await assert.rejects(pay.ask({ ...buy, reason: ' ' }), error => error.needsReason && /reason/.test(error.message))
  assert.equal(me.steps.length, 0)
})

test('the same click again waits for the same answer; one yes is one payment', async () => {
  const me = person(), pay = payments(me)
  await assert.rejects(pay.ask(buy), { waiting: true })
  await assert.rejects(pay.ask(buy), { waiting: true })
  assert.equal(me.steps.length, 1)
  me.yes(0)
  const two = await Promise.allSettled([pay.ask(buy), pay.ask(buy)])
  assert.deepEqual(two.map(one => one.status), ['fulfilled', 'rejected'], 'one yes, one click')
  await assert.rejects(pay.ask(buy), { waiting: true })
  assert.equal(me.steps.length, 2, 'the next payment is asked again')
})

test('another amount is another question; a no holds for a while; no answer can be asked again', async () => {
  let now = 1_000
  const me = person(), pay = payments(me, { now: () => now })
  await assert.rejects(pay.ask(buy), { waiting: true })
  await assert.rejects(pay.ask({ ...buy, amount: '¥999.00' }), { waiting: true })
  assert.equal(me.steps.length, 2)
  me.no(0)
  await assert.rejects(pay.ask(buy), { refused: true })
  await assert.rejects(pay.ask(buy), { refused: true })
  assert.equal(me.steps.length, 2, 'not asked once more right after a no')
  me.late(1)
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(pay.ask({ ...buy, amount: '¥999.00' }), { waiting: true })
  assert.equal(me.steps.length, 3)
  now += 11 * 60_000
  await assert.rejects(pay.ask(buy), { waiting: true })
  assert.equal(me.steps.length, 4)
})

test('an order placed with a yes covers the payment after it, on the payment service too; not another amount', async () => {
  const me = person(), pay = payments(me, { holdMs: 5000 }), order = pay.ask({ ...buy, label: '提交订单', order: true })
  assert.match(me.steps[0].title, /要在淘宝下单 ¥128\.00$/)
  me.yes(0); await order
  const cashier = { ...buy, url: 'https://cashier.alipay.com/pay', label: '确认付款', amount: '128.00 元' }
  assert.deepEqual(await pay.ask(cashier), { allowed: true })
  assert.equal(me.steps.length, 1)
  const next = pay.ask(cashier); me.yes(1); await next
  assert.equal(me.steps.length, 2, 'used up by the payment')
})

test('an amount nobody could read is said so', () => {
  const me = person(); void payments(me).ask({ ...buy, amount: undefined }).catch(() => {})
  assert.match(me.steps[0].title, /金额没读出来，看截图/)
  assert.equal(sum('US$1,280.50'), 1280.5); assert.equal(sum(undefined), undefined)
  assert.deepEqual(siteCalled('https://buy.taobao.com/x'), { host: 'buy.taobao.com', name: '淘宝' })
  assert.equal(asks('Mac 上的 Codex', '要付款'), 'Mac 上的 Codex 要付款')
  assert.deepEqual(siteCalled('https://taobao.com.evil.example/x'), { host: 'taobao.com.evil.example', name: 'taobao.com.evil.example' })
})

test('a Server from before pictures is asked without them', async () => {
  const bodies = []
  const confirm = createConfirm({ server: () => 'https://linxiq.example', token: async () => 't', fetch: async (url, { method, body } = {}) => {
    if (method === 'POST') { const sent = JSON.parse(body); bodies.push(sent); if (sent.shot || sent.technical) return Response.json({ error: { code: 'INVALID_MESSAGE' } }, { status: 400 }); return Response.json({ id: 'a-1' }) }
    return Response.json({ status: 'allowed', by: 'me@example.test' })
  } })
  assert.equal((await confirm({ kind: 'payment', title: 't', details: ['d'], shot: '/9j/x', technical: 'code' })).allowed, true)
  assert.deepEqual(bodies.map(body => Object.keys(body).sort().join()), ['details,kind,shot,technical,title', 'details,kind,title'])
})

test('the browser asks over the call that clicks; a call that cannot pay is refused', async t => {
  const hub = new BrowserHub({ file: browsersFile(tempFolder('linxiq-pay-')) })
  t.after(() => hub.close())
  const sent = [], entry = hub.register({ send: message => sent.push(JSON.parse(message)), close() {} }, { type: 'hello', token: hub.token(), brand: 'chrome', profile: 'Default' })
  const asks = [], going = hub.call(entry.id, 'link.mcp', {}, null, { pays: async request => { asks.push(request); if (request.label === '转账') throw new Error('本人没有同意') } })
  const { id } = sent.at(-1), told = async () => { await new Promise(resolve => setImmediate(resolve)); return sent.at(-1) }
  hub.receive(entry, { type: 'pay.ask', id, ask: 1, request: { url: 'https://shop.example/', label: '确认付款' } })
  assert.deepEqual(await told(), { type: 'pay.answer', id, ask: 1, allowed: true })
  hub.receive(entry, { type: 'pay.ask', id, ask: 2, request: { url: 'https://shop.example/', label: '转账' } })
  assert.deepEqual(await told(), { type: 'pay.answer', id, ask: 2, error: '本人没有同意' })
  hub.receive(entry, { type: 'pay.ask', id: id + 7, ask: 3, request: { url: 'https://shop.example/', label: '确认付款' } })
  assert.ok((await told()).error)
  hub.receive(entry, { id, result: 'done' })
  assert.equal(await going, 'done'); assert.equal(asks.length, 2)
})
