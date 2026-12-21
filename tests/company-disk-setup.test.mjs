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

test('本机 R2 向导按账号和桶名选择，限定公司前缀，不回传管理令牌', async () => {
  const {selectCloud}=await import('../products/linxiq-computer/company/storage-cloud.js')
  const companyId='67f51235-a97d-4cbb-a117-187c4f4eb283'
  const labels=[],rules={lock:[],lifecycle:[]}
  const reply=result=>Response.json({success:true,result})
  const ask=async(kind,title,names)=>{
    assert.ok(!title.includes(token))
    if(kind==='secret')return token
    if(kind==='pick'){ labels.push(...names);return '1' }
    if(kind==='confirm')return 'yes'
    assert.fail(kind)
  }
  const run=async enabled=>selectCloud({companyId,company:'测试公司',quotaGiB:1,visibility:'members'},ask,async(url,options)=>{
    assert.equal(options.headers.authorization,'Bearer '+token)
    assert.equal(options.redirect,'error')
    assert.ok(url.startsWith('https://api.cloudflare.com/client/v4/'))
    const path=new URL(url).pathname
    if(path.endsWith('tokens/verify'))return reply({id:'a'.repeat(32),status:'active'})
    if(path.endsWith('accounts'))return reply([{name:'测试账号',id:account}])
    if(path.endsWith('buckets'))return enabled?reply({buckets:[{name:bucket}]}):Response.json({success:false,errors:[{code:10042}]},{status:403})
    if(path.endsWith(bucket))return reply({name:bucket})
    const kind=path.split('/').at(-1)
    if(options.method==='PUT')rules[kind]=JSON.parse(options.body).rules
    return reply({rules:rules[kind]})
  })
  assert.deepEqual(await run(false),{failure:'inactive'})
  const result=await run(true)
  assert.equal(result.cloud.bucket,bucket)
  assert.equal(result.cloud.prefix,'linxiq-'+companyId+'/')
  assert.ok(!JSON.stringify(result).includes(token))
  assert.equal(labels[0],bucket)
  assert.equal(rules.lock[0].prefix,result.cloud.prefix+'交付/')
  assert.deepEqual(rules.lifecycle.map(x=>x.conditions.prefix),[result.cloud.prefix+'临时/',result.cloud.prefix])
})
