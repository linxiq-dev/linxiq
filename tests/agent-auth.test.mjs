import assert from 'node:assert/strict'
import test from 'node:test'
import { authLost, healing } from '../products/linxiq-computer/agent-auth.js'

const failing = code => Object.assign(new Error(code), { code })

function heal(answers) {
  const calls = { signIn: 0, dropped: 0 }
  let controller = { n: 0 }
  const wrap = healing({
    open: async () => controller,
    drop: async () => { calls.dropped++; controller = { n: controller.n + 1 } },
    signInAgain: async () => { calls.signIn++ },
    help: 'Ask the person.',
  })
  const call = wrap(async current => {
    const answer = answers[current.n]
    if (answer instanceof Error) throw answer
    return answer
  })
  return { call, calls }
}

test('Agent 登录：凭据锁忙不算登录失效，不会去重新登录，原样报给 Agent', async () => {
  assert.equal(authLost(failing('SERVER_CREDENTIALS_BUSY')), false)
  const { call, calls } = heal([failing('SERVER_CREDENTIALS_BUSY')])
  await assert.rejects(call(), { code: 'SERVER_CREDENTIALS_BUSY' })
  assert.deepEqual(calls, { signIn: 0, dropped: 0 })
})

test('Agent 登录：真失效（AUTH_INVALID）照样重新登录一次再试', async () => {
  assert.equal(authLost(failing('AUTH_INVALID')), true)
  const { call, calls } = heal([failing('AUTH_INVALID'), 'devices'])
  assert.equal(await call(), 'devices')
  assert.deepEqual(calls, { signIn: 1, dropped: 1 })
})
