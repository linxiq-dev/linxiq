import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { setupDisk } from '../products/linxiq-computer/company/disk-setup.js'

const account = '0123456789abcdef0123456789abcdef', bucket = 'example-bucket', token = 'dummy-secret'
function api() {
  const prior = { id: 'existing', enabled: true, prefix: '已有/', condition: { type: 'Forever' } }
  const state = { lock: [prior], lifecycle: [] }, events = [], printed = []
  const fake = { prior, state, events, printed }
  fake.run = () => setupDisk({ account, bucket, input: Readable.from([token, '\n']), print: line => { printed.push(line); events.push('print') },
    async request(url, options) {
      assert.equal(options.headers.authorization, 'Bearer ' + token)
      const kind = url.split('/').at(-1), { method } = options
      events.push(method + ' ' + kind)
      if (fake.fail) throw new Error('oops ' + token)
      if (kind === bucket && fake.create) return Response.json({ success: false, errors: [{ code: 10006 }] }, { status: 404 })
      if (kind === 'buckets') { fake.created = JSON.parse(options.body); return Response.json({ success: true, result: fake.created }) }
      if (method === 'PUT' && !fake.ignore) state[kind] = JSON.parse(options.body).rules
      return Response.json({ success: true, result: kind === bucket ? { name: bucket } : { rules: state[kind] } })
    } })
  return fake
}

test('本机假接口先列规则再追加，交付锁 30 天，临时和未完成分块各 7 天，重复运行不再写', async () => {
  const f = api()
  f.create = true
  await f.run()
  assert.deepEqual(f.created, { name: bucket, locationHint: 'wnam' })
  assert.deepEqual(f.state.lock[0], f.prior)
  assert.deepEqual(f.state.lock[1], { id: 'linxiq-delivery-30d', enabled: true, prefix: '交付/', condition: { type: 'Age', maxAgeSeconds: 2592000 } })
  const [temporary, unfinished] = f.state.lifecycle
  assert.equal(temporary.conditions.prefix, '临时/')
  assert.equal(unfinished.conditions.prefix, '')
  for (const item of [temporary.deleteObjectsTransition, unfinished.abortMultipartUploadsTransition]) assert.deepEqual(item.condition, { type: 'Age', maxAge: 604800 })
  assert.ok(f.events.indexOf('print') < f.events.indexOf('PUT lock'))
  assert.ok(f.events.indexOf('GET lifecycle') < f.events.indexOf('PUT lock'))
  assert.ok(f.events.lastIndexOf('GET lock') > f.events.indexOf('PUT lock'))
  f.create = false
  await f.run()
  assert.equal(f.events.filter(event => event.startsWith('PUT')).length, 2)
  assert.ok(!f.printed.join('').includes(token))
})
test('规则同名冲突不写，读回不一致报错，接口错误和已有规则都不会把令牌带到输出', async () => {
  const f = api()
  f.state.lifecycle.push({ id: 'linxiq-temporary-7d', enabled: false, note: token })
  await assert.rejects(f.run(), /同名/)
  assert.ok(!f.events.some(event => event.startsWith('PUT')))
  assert.ok(!f.printed.join('').includes(token))
  const g = api()
  g.ignore = true
  await assert.rejects(g.run(), /读回/)
  g.fail = true
  await assert.rejects(g.run(), error => !error.stack.includes(token) && /失败/.test(error.message))
})

test('命令只收账号和桶名，不允许通过参数传入令牌', async () => {
  const { diskCommand } = await import('../products/linxiq-computer/agent-cli/disk.js')
  const args = ['setup', '--account', account, '--bucket', bucket]
  const calls = []
  assert.equal(await diskCommand(args, plan => calls.push(plan)), null)
  assert.deepEqual(calls, [{ account, bucket }])
  await assert.rejects(diskCommand([...args, '--token', token], () => assert.fail()), error => error.code === 'INVALID' && !error.message.includes(token))
})
