import assert from 'node:assert/strict'
import test from 'node:test'
import { createActivityUpload, createCallCounter } from '../products/linxiq-computer/activity-upload.js'

test('操作记录上报：只带记录要的字段，分批发；服务器没有这个接口就一小时后再试；被拒的丢掉，连不上的留着', async t => {
  const sent = []
  let answer = 200
  const fetch = async (url, init) => {
    if (answer === 'down') throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    sent.push({ url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) })
    return new Response('{}', { status: answer })
  }
  const upload = createActivityUpload({ server: () => 'https://remote.example', token: async () => 'device-token', fetch, every: 3_600_000 })
  t.after(() => upload.close())
  upload.add({ at: '2026-12-11T10:00:00.000Z', peer: 'agent-1', peerName: 'MacBook-codex', connector: 'computer', tool: 'command', action: null, ok: true, ms: 12.6, arguments: { secret: 'x' } })
  upload.add({ at: new Date().toISOString(), event: 'paused-by-owner', switches: { exec: true } })
  upload.add({ at: Date.now(), nothing: true })
  upload.add({ at: Date.now(), event: 'agent-work', did: 'step', title: 'cat secret', ref: 'ACME-12' }) // stays on this computer
  await upload.flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, 'https://remote.example/api/v1/device/activity')
  assert.equal(sent[0].auth, 'Bearer device-token')
  assert.deepEqual(sent[0].body.items[0], { at: Date.parse('2026-12-11T10:00:00.000Z'), peer: 'agent-1', peerName: 'MacBook-codex', connector: 'computer', tool: 'command', ok: true, ms: 13 })
  assert.equal(sent[0].body.items.length, 2, 'a line with nothing to record is skipped')
  assert.ok(!JSON.stringify(sent).includes('secret'))
  assert.equal(upload.pending(), 0)

  answer = 'down'; upload.add({ at: Date.now(), event: 'a' }); await upload.flush()
  assert.equal(upload.pending(), 1, 'kept for the next batch')
  answer = 403; await upload.flush()
  assert.equal(upload.pending(), 0, 'refused for good: dropped')
  answer = 404; upload.add({ at: Date.now(), event: 'b' }); await upload.flush(); const before = sent.length
  await upload.flush()
  assert.equal(sent.length, before, 'a Server without the endpoint is not asked again soon')
})

test('服务调用按服务、调用者、分钟合并成一条', () => {
  const lines = []
  const counter = createCallCounter(item => lines.push(item), { every: 3_600_000 })
  counter.count('知识库', { k: 'connector', g: 'grant-1', u: 'u1' })
  counter.count('知识库', { k: 'connector', g: 'grant-1', u: 'u1' })
  counter.count('知识库', { u: 'u1' })
  // A computer calling for one of the account's Agents (the assertion's a): its own line, the Agent named.
  counter.count('知识库', { k: 'device', g: 'device:pc', a: 'device:agent-1' })
  counter.count('知识库', { k: 'device', g: 'device:pc' })
  counter.close()
  assert.deepEqual(lines.map(line => [line.service, line.caller, line.count]), [['知识库', { kind: 'connector', id: 'grant-1' }, 2], ['知识库', { kind: 'browser', id: 'u1' }, 1],
    ['知识库', { kind: 'device', id: 'device:pc', actor: 'device:agent-1' }, 1], ['知识库', { kind: 'device', id: 'device:pc' }, 1]])
})
