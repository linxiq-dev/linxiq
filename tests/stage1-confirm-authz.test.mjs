import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createConfirm, authorizationKindFor } from '../products/linxiq-computer/confirm.js'

async function startFakeAuthzServer(t) {
  const rows = new Map()
  const requests = []
  let seq = 0
  let onCreated = null, onPoll = null
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : undefined
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization })
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.headers.authorization !== 'Bearer device-token-1') return send(401, { error: { code: 'AUTH_INVALID' } })
    if (req.method === 'POST' && url.pathname === '/api/v1/authorizations') {
      const id = `authz-${++seq}`
      const ttl = Math.min(Math.max(body.ttlMs ?? 600_000, 30_000), 24 * 3600_000)
      const row = { id, kind: body.kind, scope: body.scope ?? {}, status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + ttl, decidedAt: null, ttl }
      rows.set(id, row)
      if (onCreated) queueMicrotask(() => onCreated(row))
      return send(201, { authorization: { ...row }, deduplicated: false, approveUrl: `https://dev.example.test/a/${id}` })
    }
    const match = /^\/api\/v1\/authorizations\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'GET' && match) {
      const row = rows.get(decodeURIComponent(match[1]))
      if (!row) return send(404, { error: { code: 'AUTHORIZATION_NOT_FOUND', message: 'missing' } })
      if (onPoll) onPoll(row)
      return send(200, { authorization: { ...row } })
    }
    return send(404, { error: { code: 'NOT_FOUND' } })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, rows, requests, setOnCreated: fn => { onCreated = fn }, setOnPoll: fn => { onPoll = fn } }
}

const decideLater = (rows, predicate, status, delay = 1) => {
  let polls = 0
  return () => {
    polls++
    if (polls >= delay) {
      const row = [...rows.values()].find(predicate)
      if (row && row.status === 'pending') { row.status = status; row.decidedAt = 1_000_000 + polls }
    }
  }
}

test('1.0 授权单：secret.use 映射 plugin_action（免邮箱码），轮询 approved 后放行且只打 /api/v1/authorizations', async t => {
  const fake = await startFakeAuthzServer(t)
  let clock = Date.now()
  const seen = []
  const hereCalls = []
  fake.setOnPoll(decideLater(fake.rows, r => r.kind === 'plugin_action', 'approved', 2))
  const confirm = createConfirm({
    server: () => fake.base, token: async () => 'device-token-1',
    now: () => clock, sleep: async ms => { clock += ms; await new Promise(r => setTimeout(r, 5)) }, pollMs: 2000,
    onAsked: undefined,
    here: step => hereCalls.push(step),
  })
  const out = await confirm({ kind: 'secret.use', title: 'claude-code 想用保险箱里的「openai」', details: ['在 Mac 上执行命令时放进环境变量'], onAsked: id => seen.push(id) })
  assert.equal(out.allowed, true)
  assert.equal(out.by, '本人')
  assert.ok(out.receipt)
  assert.deepEqual(seen, [out.id])
  assert.equal(hereCalls.length, 1)
  assert.equal(hereCalls[0].id, out.id)
  assert.ok(fake.requests.every(r => r.path.startsWith('/api/v1/authorizations')), 'only 1.0 authorization routes called')
  assert.equal(fake.requests[0].body.kind, 'plugin_action')
  assert.ok(!JSON.stringify(fake.requests[0].body).includes('sk-live'))
})

test('1.0 授权单：payment:true 走 payment_confirm 并带 summary/merchant；rejected/expired/超时/abort/404 分支符合契约', async t => {
  assert.equal(authorizationKindFor('secret.use', false), 'plugin_action')
  assert.equal(authorizationKindFor('flow.step', true), 'payment_confirm')
  assert.equal(authorizationKindFor('payment.step', false), 'payment_confirm')
  assert.equal(authorizationKindFor('vault_reset', false), 'vault_reset')
  assert.equal(authorizationKindFor('assist_elevate', false), 'assist_elevate')

  // payment_confirm approved
  {
    const fake = await startFakeAuthzServer(t)
    let clock = Date.now()
    fake.setOnPoll(decideLater(fake.rows, () => true, 'approved', 1))
    const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1', now: () => clock, sleep: async ms => { clock += ms; await new Promise(r => setTimeout(r, 5)) }, pollMs: 1000 })
    const out = await confirm({ kind: 'flow.step', payment: true, title: '付款 99 元', details: ['页面：https://shop.example.com/checkout'] })
    assert.equal(out.allowed, true)
    assert.equal(fake.requests[0].body.kind, 'payment_confirm')
    assert.equal(fake.requests[0].body.scope.merchant, 'shop.example.com')
    assert.ok(String(fake.requests[0].body.scope.summary).includes('付款 99 元'))
  }
  // rejected
  {
    const fake = await startFakeAuthzServer(t)
    let clock = Date.now()
    fake.setOnPoll(decideLater(fake.rows, () => true, 'rejected', 1))
    const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1', now: () => clock, sleep: async ms => { clock += ms; await new Promise(r => setTimeout(r, 5)) }, pollMs: 1000 })
    await assert.rejects(confirm({ kind: 'plugin.action', title: '危险写入' }), err => err.code === 'NOT_CONFIRMED' && err.refused === true)
  }
  // expired on server
  {
    const fake = await startFakeAuthzServer(t)
    let clock = Date.now()
    fake.setOnPoll(decideLater(fake.rows, () => true, 'expired', 1))
    const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1', now: () => clock, sleep: async ms => { clock += ms; await new Promise(r => setTimeout(r, 5)) }, pollMs: 1000 })
    await assert.rejects(confirm({ kind: 'plugin.action', title: '过期测试' }), err => err.code === 'NOT_CONFIRMED' && err.expired === true)
  }
  // local timeout with fake clock advances instantly
  {
    const fake = await startFakeAuthzServer(t)
    let clock = Date.now()
    const start = Date.now()
    const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1', now: () => clock, sleep: async ms => { clock += ms; await new Promise(r => setTimeout(r, 5)) }, pollMs: 1000 })
    await assert.rejects(confirm({ kind: 'secret.use', title: '无人处理', waitMs: 15_000 }), err => err.code === 'NOT_CONFIRMED' && err.expired === true)
    assert.ok(Date.now() - start < 500, 'timeout simulated by fake clock without real waiting')
  }
  // abort via signal
  {
    const fake = await startFakeAuthzServer(t)
    let clock = Date.now()
    const ac = new AbortController()
    const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1', now: () => clock, sleep: async ms => { clock += ms; if (clock - t0 >= 2000) ac.abort(); await new Promise(r => setTimeout(r, 5)) }, pollMs: 2000 })
    const t0 = clock
    await assert.rejects(confirm({ kind: 'plugin.action', title: '中止测试', signal: ac.signal }), err => err.code === 'NOT_CONFIRMED' && err.expired === false)
  }
  // asked pointing to missing authorization -> GONE
  {
    const fake = await startFakeAuthzServer(t)
    const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1' })
    await assert.rejects(confirm({ kind: 'flows.change', title: '重连旧单', asked: 'authz-does-not-exist' }), err => err.code === 'GONE')
  }
})

test('verifyFlowReceipt 核对 approved 状态、scope 哈希与 decidedAt，任一不符返回 false', async t => {
  const fake = await startFakeAuthzServer(t)
  let clock = Date.now()
  fake.setOnCreated(row => { row.status = 'approved'; row.decidedAt = 123456 })
  const confirm = createConfirm({ server: () => fake.base, token: async () => 'device-token-1', now: () => clock, sleep: async ms => { clock += ms; await new Promise(r => setTimeout(r, 5)) }, pollMs: 1000 })
  const answer = await confirm({ kind: 'flow.step', scope: 'flow-hash-abc', title: '不可逆步骤' })
  assert.equal(await confirm.verifyFlowReceipt({ scope: 'flow-hash-abc', receipt: answer.receipt, approvedAt: 123456 }), true)
  assert.equal(await confirm.verifyFlowReceipt({ scope: 'other-flow-hash', receipt: answer.receipt, approvedAt: 123456 }), false)
  assert.equal(await confirm.verifyFlowReceipt({ scope: 'flow-hash-abc', receipt: answer.receipt, approvedAt: 999 }), false)
  const row = [...fake.rows.values()][0]
  row.status = 'rejected'
  assert.equal(await confirm.verifyFlowReceipt({ scope: 'flow-hash-abc', receipt: answer.receipt, approvedAt: 123456 }), false)
})
