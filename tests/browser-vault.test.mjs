import assert from 'node:assert/strict'
import test from 'node:test'
import { checkFlow } from '../products/linxiq-browser/src/flow.js'
import { authorizeVaultFill } from '../products/linxiq-computer/browser-vault.js'
import { checkSecret, requestWithSecret } from '../products/linxiq-computer/vault-secrets.js'

const url = 'https://shop.example.test'
const reference = { secret: '示例账号', field: 'password' }

test('vault fields are structured references and stay unavailable to commands and HTTP requests', async () => {
  const vault = { kind: 'website-login', name: reference.secret, fields: { username: 'Alex', password: 'synthetic fixture' }, hosts: ['shop.example.test'] }
  const entry = checkSecret(vault)
  assert.equal(entry.command, false)
  assert.throws(() => checkSecret({ ...vault, command: true }), /不能用于命令/)
  assert.throws(() => checkSecret({ ...vault, fields: { otp: 'placeholder' } }), /保险箱字段/)
  await assert.rejects(requestWithSecret(entry, { url }), /不能用于 HTTP 请求/)
  const flow = checkFlow({ name: '测试登录', sites: ['shop.example.test'], steps: [{ action: 'open', url }, { action: 'fill', text: reference, target: { name: '密码' } }] })
  assert.deepEqual(flow.steps[1].text, reference)
})

test('vault authorization checks both sites and approves each login and payment separately', async () => {
  const requested = [], stored = new Set()
  let reads = 0
  let item = { id: 'fixture-account', kind: 'website-login', name: reference.secret, hosts: ['shop.example.test'], updatedAt: 1 }
  const options = {
    reference, document: { top: url, frame: url }, agent: 'Alex', agentId: 'fixture-agent', device: 'DESK-PC', protectProfile: async () => {},
    confirm: async prompt => { requested.push(prompt); return { allowed: true, by: '网页' } },
    secrets: {
      find: async () => item, granted: async (id, scope) => stored.has(id + scope),
      grant: async (id, scope) => { stored.add(id + scope) }, browserField: async () => { reads++; return 'synthetic fixture' },
    },
  }
  await assert.rejects(authorizeVaultFill({ ...options, document: { top: url, frame: 'https://else.example.test' } }), /不在保险箱/)
  await assert.rejects(authorizeVaultFill({ ...options, document: { frame: url, top: 'https://else.example.test' } }), /不在保险箱/)
  assert.equal(reads, 0)
  await authorizeVaultFill(options)
  await authorizeVaultFill(options)
  assert.deepEqual(requested.map(p => p.kind), ['secret.use', 'secret.use'])
  item = { ...item, kind: 'payment-password' }
  const payment = { ...options, document: { ...options.document, checkout: { total: 'CNY 19.90', summary: '模拟订单' } } }
  await authorizeVaultFill(payment)
  await authorizeVaultFill(payment)
  await assert.rejects(authorizeVaultFill({ ...payment, confirm: async () => ({ allowed: false }) }), /没有同意/)
  assert.deepEqual(requested.map(p => p.kind), ['secret.use', 'secret.use', 'payment', 'payment'])
  assert.equal(requested.at(-1).title, 'Alex 要在shop.example.test付款 CNY 19.90，用你存的「示例账号」')
  assert.match(requested.at(-1).details.join(' '), /模拟订单/)
  assert.equal(reads, 4)
  // The other fields of the card for the same purchase are the same question.
  const agreed = new Set(), once = { ...payment, covered: amount => agreed.has(amount), agreed: amount => agreed.add(amount) }
  await authorizeVaultFill(once); await authorizeVaultFill(once)
  assert.equal(requested.filter(p => p.kind === 'payment').length, 3)
})
