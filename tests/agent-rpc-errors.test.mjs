import assert from 'node:assert/strict'
import test from 'node:test'
import { agentRpc, runOwnedAgent } from '../products/linxiq-computer/agent-runtime/device-policy.js'
import { DeviceHostRouter } from '../core/runtime/dist/device-host.js'
import { RpcError } from '../core/runtime/dist/safe-error.js'

const peer = { deviceId: 'owner', connectionId: 'session' }
const policy = { remote: true, access: 'read', programs: {} }
const programs = [{ id: 'codex', connected: true }]
const owned = (params, handle) => agentRpc(RpcError, () => runOwnedAgent({
  params, peer, policy, programs, by: 'Mac', runtime: { handle },
}))

test('246228a6：设备策略分支的权限与 Codex 会话错误在真实 RPC 路由上保留原文', async () => {
  for (const [original, code] of [
    [Object.assign(Error('本机允许的最高权限为只读'), { code: 'ACCESS_LIMIT' }), 'ACCESS_LIMIT'],
    [Error('Codex session already has an active writer'), 'AGENT_FAILED'],
    [Object.assign(Error('already has an active writer'), { code: 'SESSION_BUSY' }), 'SESSION_BUSY'],
  ]) {
    const host = new DeviceHostRouter({ methods: {
      'link.agents': params => owned(params, async () => { throw original }),
    } }, { connectionId: 'session', peerDeviceId: 'owner' })
    const reply = await host.handle({ type: 'rpc.request', id: 'test', payload: {
      method: 'link.agents', params: { action: 'start', agent: 'codex', access: 'read' },
    } })
    assert.equal(reply.payload.code, code)
    assert.equal(reply.payload.message, original.message)
  }
})

test('已有 RpcError 原样返回，权限不足仍然拒绝，不执行 Agent', async () => {
  const known = new RpcError('PAUSED', '设备已暂停', { reason: 'owner' }, true)
  await assert.rejects(owned({ action: 'start', agent: 'codex' }, () => { throw known }), error => error === known)
  await assert.rejects(owned({ action: 'start', agent: 'codex', access: 'full' }, () => assert.fail()),
    error => error instanceof RpcError && error.code === 'PERMISSION_DENIED' && error.message.includes('超过'))
  assert.deepEqual(await owned({ action: 'start', agent: 'codex' }, () => ({ ok: true })), { ok: true })
})
