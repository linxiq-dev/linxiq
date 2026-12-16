import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevicePolicy, DEVICE_DEFAULTS } from '../products/linxiq-computer/device-policy.js'
import { createConfirm } from '../products/linxiq-computer/confirm.js'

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

test('本人确认：推到账号上，在网页的「权限」里同意或拒绝；本机弹通知、打开浏览器；到时没人答复就不做；没连上服务器直接拒绝', async () => {
  const calls = []
  let decision = 'pending'
  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url)
    calls.push(`${init.method ?? 'GET'} ${pathname}`)
    if (init.method === 'POST') { calls.push(JSON.parse(init.body)); return Response.json({ id: '00000000-0000-4000-8000-000000000001', expiresAt: Date.now() + 120_000 }) }
    if (init.method === 'DELETE') return Response.json({ status: 'cancelled' })
    await new Promise(resolve => setTimeout(resolve, Math.min(20, Number(searchParams.get('wait')) || 0)))
    return Response.json(decision === 'pending' ? { status: 'pending' } : { status: decision, by: 'MacBook' })
  }
  const told = []
  const confirm = createConfirm({ server: () => 'https://remote.example', token: async () => 'host', fetch, here: step => told.push(step), waitMs: 300 })

  decision = 'allowed'
  assert.deepEqual(await confirm({ kind: 'command.each', title: '执行远程命令', details: ['Agent「codex」', 'ls'] }), { allowed: true, by: 'MacBook' })
  assert.deepEqual(calls[1], { kind: 'command.each', title: '执行远程命令', details: ['Agent「codex」', 'ls'] })
  assert.deepEqual(told[0], { kind: 'command.each', title: '执行远程命令', details: ['Agent「codex」', 'ls'], id: '00000000-0000-4000-8000-000000000001', emailed: false }, 'told here once it is asked, with its id (the 权限 page opens at it)')
  assert.ok(!calls.includes('DELETE /api/v1/device/confirmations/00000000-0000-4000-8000-000000000001'), 'an answered one is not withdrawn')

  decision = 'denied'
  await assert.rejects(confirm({ kind: 'agent.new', title: '新 Agent' }), error => error.code === 'NOT_CONFIRMED' && error.refused === true && /拒绝.*MacBook/.test(error.message))
  decision = 'pending'
  await assert.rejects(confirm({ kind: 'conventions.change', title: 'Codex 想在账号记事本里新增一条' }), error => error.refused !== true && error.expired === true && /没有在 \d+ 分钟内确认/.test(error.message))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(calls.includes('DELETE /api/v1/device/confirmations/00000000-0000-4000-8000-000000000001'), 'an unanswered one leaves the account\'s list')
  // Answered another way meanwhile (the notebook window): it stops asking.
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 30)
  await assert.rejects(createConfirm({ server: () => 'https://remote.example', token: async () => 'host', fetch, waitMs: 5000 })({ kind: 'conventions.change', title: 'x', signal: stop.signal }), /别处处理了/)

  // No Server, or the Server refuses to hold it: refused at once.
  const nowhere = createConfirm({ server: () => undefined, token: async () => 'x', fetch })
  await assert.rejects(nowhere({ kind: 'command.each', title: 'x' }), error => error.code === 'NOT_CONFIRMED')
  const old = createConfirm({ server: () => 'https://remote.example', token: async () => 'x', fetch: async () => Response.json({ error: { code: 'INVALID_MESSAGE' } }, { status: 400 }) })
  await assert.rejects(old({ kind: 'ssh.deploy', title: 'x' }), /没能把请求推给你/)
  // A kind that is newer than the Server is asked under the one it was asked under before.
  const kinds = [], older = createConfirm({ server: () => 'https://remote.example', token: async () => 'x', fetch: async (_url, init = {}) => {
    if (init.method !== 'POST') return Response.json({ status: 'allowed', by: '网页' })
    const { kind } = JSON.parse(init.body)
    kinds.push(kind)
    return kind === 'agent.new' ? Response.json({ id: '00000000-0000-4000-8000-000000000002', expiresAt: Date.now() + 1000 }) : Response.json({ error: { code: 'INVALID_MESSAGE' } }, { status: 400 })
  } })
  assert.equal((await older({ kind: 'company.takeOver', before: 'agent.new', title: 'x' })).allowed, true)
  assert.deepEqual(kinds, ['company.takeOver', 'agent.new'])
  // One asked before a restart is waited for again, not asked twice; gone from the Server, the caller is told (GONE).
  const seen = []
  const again = createConfirm({ server: () => 'https://remote.example', token: async () => 'host', here: step => seen.push(step), waitMs: 300,
    fetch: async (url, init = {}) => {
      const { pathname } = new URL(url)
      if (init.method === 'POST') { seen.push('POST'); return Response.json({ id: '00000000-0000-4000-8000-000000000009', expiresAt: Date.now() + 1000 }) }
      if (pathname.endsWith('0000000000aa')) return Response.json({ error: { code: 'CONFIRMATION_NOT_FOUND' } }, { status: 404 })
      return Response.json({ status: 'allowed', by: '网页' })
    } })
  const asked = []
  assert.deepEqual(await again({ kind: 'conventions.change', title: 'x', asked: '00000000-0000-4000-8000-000000000001' }), { allowed: true, by: '网页' })
  assert.deepEqual(seen, [], 'neither asked again nor told again')
  await assert.rejects(again({ kind: 'conventions.change', title: 'x', asked: '00000000-0000-4000-8000-0000000000aa' }), error => error.code === 'GONE')
  assert.deepEqual(await again({ kind: 'conventions.change', title: 'x', onAsked: id => asked.push(id) }), { allowed: true, by: '网页' })
  assert.deepEqual(asked, ['00000000-0000-4000-8000-000000000009'])
})
