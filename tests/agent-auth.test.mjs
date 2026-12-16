import assert from 'node:assert/strict'
import test from 'node:test'
import { authLost, healing, onHold } from '../products/linxiq-computer/agent-auth.js'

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

test('Agent 登录：被本人停用的不重新登录，原样说清；删除过的由本人决定，没同意就说没同意', async () => {
  const held = Object.assign(new Error('This device is suspended in the linxiq account.'), { code: 'DEVICE_REVOKED', signIn: 'SIGN_IN_SUSPENDED' })
  assert.equal(onHold(held), true); assert.equal(onHold(failing('DEVICE_REVOKED')), false)
  const { call, calls } = heal([held, 'devices'])
  await assert.rejects(call(), error => error === held)
  assert.deepEqual(calls, { signIn: 0, dropped: 0 })
  const ended = () => Object.assign(new Error('This linxiq sign-in was ended.'), { code: 'ACCOUNT_AUTH_REQUIRED', signIn: 'SIGN_IN_ENDED' })
  const wrap = healing({ open: async () => ({}), drop: async () => {}, signInAgain: async () => { throw new Error('本人没有同意') }, help: 'Ask the person.' })
  await assert.rejects(wrap(async () => { throw ended() })(), error => error.signIn === 'SIGN_IN_ENDED' && error.code === 'ACCOUNT_AUTH_REQUIRED' && /was ended.*本人没有同意.*Ask the person/s.test(error.message))
  // The words of an error are for people; what it is says its code.
  assert.equal(authLost(new Error('AUTH_INVALID')), false)
})
