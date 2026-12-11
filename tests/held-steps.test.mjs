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

test('本人确认：本机对话框和账号上的待确认同时问，先答复的算；本机取消就是拒绝；别处同意后本机对话框收起；两分钟没人答复就不做', async () => {
  const calls = []
  let decision = 'pending', localAnswer
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    calls.push(`${init.method ?? 'GET'} ${pathname}`)
    if (init.method === 'POST') return Response.json({ id: '00000000-0000-4000-8000-000000000001', expiresAt: Date.now() + 120_000 })
    if (init.method === 'DELETE') return Response.json({ status: 'cancelled' })
    await new Promise(resolve => setTimeout(resolve, 20))
    return Response.json(decision === 'pending' ? { status: 'pending' } : { status: decision, by: 'MacBook' })
  }
  const dialogs = []
  const local = () => ({ sign: (text, { signal }) => new Promise((resolve, reject) => {
    dialogs.push(text)
    signal.addEventListener('abort', () => reject(Object.assign(new Error('gone'), { code: 'NOT_CONFIRMED' })))
    if (localAnswer === 'yes') setTimeout(resolve, 10)
    if (localAnswer === 'no') setTimeout(() => reject(Object.assign(new Error('cancelled'), { code: 'NOT_CONFIRMED' })), 10)
  }) })
  const confirm = createConfirm({ server: () => 'https://remote.example', token: async () => 'host', fetch, signer: local, waitMs: 2000 })

  localAnswer = 'yes'
  assert.deepEqual(await confirm({ kind: 'command.each', title: '执行远程命令', details: ['Agent「codex」', 'ls'] }), { allowed: true, by: '本机' })
  assert.equal(dialogs[0], '执行远程命令\nAgent「codex」\nls')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(calls.includes('DELETE /api/v1/device/confirmations/00000000-0000-4000-8000-000000000001'), 'the account no longer lists it')

  localAnswer = 'no'
  await assert.rejects(confirm({ kind: 'command.each', title: '执行远程命令' }), /拒绝.*本机/)

  localAnswer = undefined; decision = 'allowed'
  assert.deepEqual(await confirm({ kind: 'agent.new', title: '新 Agent' }), { allowed: true, by: 'MacBook' })
  decision = 'denied'
  await assert.rejects(confirm({ kind: 'agent.new', title: '新 Agent' }), /拒绝.*MacBook/)
  decision = 'pending'
  await assert.rejects(confirm({ kind: 'agent.new', title: '新 Agent' }), /没有在两分钟内确认/)

  // No approval key here and no Server: refused at once.
  const nowhere = createConfirm({ server: () => undefined, token: async () => 'x', fetch, signer: () => null })
  await assert.rejects(nowhere({ kind: 'command.each', title: 'x' }), error => error.code === 'NOT_CONFIRMED')
})
