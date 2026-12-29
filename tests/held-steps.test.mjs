import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevicePolicy, DEVICE_DEFAULTS } from '../products/linxiq-computer/device-policy.js'
import { createConfirm, authorizationKindFor as authorizationKindSafe } from '../products/linxiq-computer/confirm.js'

const signer = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
  return (items, at = 1) => ({ account: 'u1', items, at, key, signature: sign(null, Buffer.from(JSON.stringify({ account: 'u1', items, at })), privateKey).toString('base64url') })
}

test('电脑策略：只认签名对的答复，第一次见到的钥匙固定下来；换了钥匙的不认；答复存盘，没答复前按默认值', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-policy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const server = signer(), impostor = signer()
  let answer
  const fetch = async () => new Response(JSON.stringify(answer))
  const make = () => createDevicePolicy({ home, server: () => 'https://remote.example', token: async () => 'host', fetch, every: 3_600_000 })
  const policy = make()
  t.after(() => policy.close())
  assert.equal(policy.value('assist.invite'), DEVICE_DEFAULTS['assist.invite'])
  assert.equal(policy.value('command.each'), 'allow')
  answer = server({ 'command.each': 'confirm', 'assist.invite': 'allow' })
  await policy.refresh()
  assert.equal(policy.value('command.each'), 'confirm'); assert.equal(policy.value('assist.invite'), 'allow')
  answer = impostor({ 'command.each': 'allow' }, 2)
  await policy.refresh()
  assert.equal(policy.value('command.each'), 'confirm', 'another key is not taken')
  answer = { ...server({ 'command.each': 'allow' }, 3), signature: 'x'.repeat(86) }
  await policy.refresh()
  assert.equal(policy.value('command.each'), 'confirm', 'a bad signature is not taken')
  const again = make()
  t.after(() => again.close())
  assert.equal(again.value('command.each'), 'confirm', 'kept on disk')
})

test('本人确认：推到 1.0 授权单（/a/<id> 与 /app/access），同意或拒绝；到时没人答复就不做；没连上服务器直接拒绝', async () => {
  const calls = []
  const bodies = []
  let decision = 'pending'
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    calls.push(`${init.method ?? 'GET'} ${pathname}`)
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      bodies.push(body)
      return Response.json({ authorization: { id: '00000000-0000-4000-8000-000000000001', status: 'pending', expiresAt: Date.now() + body.ttlMs }, approveUrl: `https://remote.example/a/${body.kind}` })
    }
    await new Promise(resolve => setTimeout(resolve, 15))
    return Response.json({ authorization: { id: '00000000-0000-4000-8000-000000000001', status: decision, decidedAt: decision === 'pending' ? null : Date.now() } })
  }
  const told = []
  const confirm = createConfirm({ server: () => 'https://remote.example', token: async () => 'host', fetch, here: step => told.push(step), waitMs: 400, pollMs: 20 })

  decision = 'approved'
  const ok = await confirm({ kind: 'command.each', title: '执行远程命令', details: ['Agent「codex」', 'ls'] })
  assert.equal(ok.allowed, true)
  assert.equal(ok.by, '本人')
  assert.equal(calls[0], 'POST /api/v1/authorizations')
  assert.equal(bodies[0].kind, 'plugin_action')
  assert.equal(bodies[0].scope['事项'], '执行远程命令')
  assert.equal(told[0].id, '00000000-0000-4000-8000-000000000001')
  assert.ok(!calls.some(c => c.startsWith('DELETE')), '1.0 authorizations are left to expire rather than legacy DELETE')

  decision = 'rejected'
  await assert.rejects(confirm({ kind: 'agent.new', title: '新 Agent' }), error => error.code === 'NOT_CONFIRMED' && error.refused === true)
  decision = 'pending'
  await assert.rejects(confirm({ kind: 'conventions.change', title: 'Codex 想在账号记事本里新增一条', waitMs: 120 }), error => error.code === 'NOT_CONFIRMED' && error.refused !== true && error.expired === true && /没有在 \d+ 分钟内确认/.test(error.message))

  // Answered another way meanwhile: it stops asking.
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 50)
  await assert.rejects(createConfirm({ server: () => 'https://remote.example', token: async () => 'host', fetch, waitMs: 5000, pollMs: 20 })({ kind: 'conventions.change', title: 'x', signal: stop.signal }), /别处处理了/)

  // No Server, or the Server refuses to hold it: refused at once with NOT_CONFIRMED.
  const nowhere = createConfirm({ server: () => undefined, token: async () => 'x', fetch })
  await assert.rejects(nowhere({ kind: 'command.each', title: 'x' }), error => error.code === 'NOT_CONFIRMED')
  const old = createConfirm({ server: () => 'https://remote.example', token: async () => 'x', fetch: async () => Response.json({ error: { code: 'INVALID_MESSAGE' } }, { status: 400 }) })
  await assert.rejects(old({ kind: 'ssh.deploy', title: 'x' }), error => error.code === 'NOT_CONFIRMED' && /没能把请求推给你/.test(error.message))

  // Internal legacy kinds map onto valid 1.0 AuthorizationKind values.
  assert.ok(bodies.length >= 4)
  assert.ok(bodies.every(b => b.kind === 'plugin_action'))
  assert.equal(authorizationKindSafe('agent.new'), 'plugin_action')
  assert.equal(authorizationKindSafe('payment.flow'), 'payment_confirm')

  // One asked before a restart is waited for again, not asked twice; gone from the Server, the caller is told (GONE).
  const seen = []
  const again = createConfirm({ server: () => 'https://remote.example', token: async () => 'host', here: step => seen.push(step), waitMs: 300, pollMs: 20,
    fetch: async (url, init = {}) => {
      const { pathname } = new URL(url)
      if (init.method === 'POST') { seen.push('POST'); return Response.json({ authorization: { id: '00000000-0000-4000-8000-000000000009', status: 'approved', expiresAt: Date.now() + 1000 } }) }
      if (pathname.endsWith('0000000000aa')) return Response.json({ error: { code: 'AUTHORIZATION_NOT_FOUND' } }, { status: 404 })
      return Response.json({ authorization: { id: 'x', status: 'approved', decidedAt: 1 } })
    } })
  const asked = []
  assert.equal((await again({ kind: 'conventions.change', title: 'x', asked: '00000000-0000-4000-8000-000000000001' })).allowed, true)
  assert.deepEqual(seen, [], 'neither asked again nor told again')
  await assert.rejects(again({ kind: 'conventions.change', title: 'x', asked: '00000000-0000-4000-8000-0000000000aa' }), error => error.code === 'GONE')
  assert.equal((await again({ kind: 'conventions.change', title: 'x', onAsked: id => asked.push(id) })).allowed, true)
  assert.deepEqual(asked, ['00000000-0000-4000-8000-000000000009'])
})
