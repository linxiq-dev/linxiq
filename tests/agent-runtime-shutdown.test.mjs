import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentRuntime } from '../products/linxiq-computer/agent-runtime/client.js'

test('explicit Agent runtime shutdown asks the keeper to quit once', async () => {
  const calls = []
  const runtime = createAgentRuntime({
    home: '/tmp/linxiq-agent-shutdown-test',
    keeperFile: 'unused',
    version: '1.0.0',
    ask: async (home, method) => {
      calls.push([home, method])
      return { quitting: true }
    },
  })
  await Promise.all([runtime.shutdown(), runtime.shutdown()])
  assert.deepEqual(calls, [['/tmp/linxiq-agent-shutdown-test', 'quit']])
})

test('Agent runtime shutdown tolerates an already stopped keeper', async () => {
  const logs = []
  const runtime = createAgentRuntime({
    home: '/tmp/linxiq-agent-shutdown-test',
    keeperFile: 'unused',
    version: '1.0.0',
    log: line => logs.push(line),
    ask: async () => { throw Object.assign(new Error('gone'), { code: 'KEEPER_GONE' }) },
  })
  await runtime.shutdown()
  assert.deepEqual(logs, [])
})
