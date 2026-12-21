import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runPluginCli } from '../products/linxiq-computer/plugins/cli.js'
import { createEventRouter } from '../products/linxiq-computer/plugins/event-router.js'
import { pluginBridge } from '../products/linxiq-computer/plugins/bridge.js'
import { createAgentLinks } from '../products/linxiq-computer/agent-links.js'
import { servePluginWait, pluginWaitRequest } from '../products/linxiq-computer/plugins/wait.js'

const server = 'https://remote.example.test'
const options = { device: 'HOME-PC', plugin: 'wechat', name: 'message.received', timeoutMs: 3000 }
const args = ['wait','--device','HOME-PC','--plugin','wechat','--event','message.received','--once','--as','codex']
const rule = (id, pluginId, name = 'message.received') => ({ id, pluginId, name, accountId: 'work',
  chatId: 'approved', targetId: 'peer:codex', includeText: false })
const event = (pluginId = 'wechat', name = 'message.received') => ({
  eventId: randomUUID(), pluginId, name, timestamp: new Date().toISOString(),
  accountId: 'work', chatId: 'approved', text: 'private', senderId: 'private',
})

async function fixture(t) {
  const baseHome = await mkdtemp(join(tmpdir(),'lx-wait-'))
  const home = join(baseHome,'agents','codex')
  const rules = [rule('one','wechat'),rule('two','mail'),rule('three','wechat','other')]
  const router = createEventRouter({ directory: join(baseHome,'router'), rules, recheckMs: 2 })
  const calls = []
  let opened = 0
  const client = { async rpc(method, {connector, message}, signal) {
    assert.equal(method,'link.mcp')
    assert.equal(connector,'plugin:events')
    calls.push(message.method)
    const params = message.params
    const result = message.method === 'events/wait' ? await router.wait('codex',{...params,signal})
      : message.method === 'events/ack' ? { accepted: await router.ack('codex',params.deliveryId) } : {}
    return { message:{ result } }
  } }
  const link = {
    status: () => ({ serverUrl: server }), close() {},
    async resolve(name) { assert.ok(['HOME-PC','pc'].includes(name)); return { deviceId:'pc',name:'HOME-PC' } },
    async connect(id) { assert.equal(id,'pc'); return {client} },
  }
  const links = createAgentLinks({ baseHome, readSettings:()=>({controller:{server}}), createLink: async()=>{opened++; return link} })
  const call = (op, args, signal) => links.handle({ agent:'codex',home,op,args },signal)
  const printed = []
  const cli = extra => runPluginCli({ args,home,controllerServer:server,agentName:'codex',
    withController:()=>assert.fail('wait must not start a controller'),
    requestShared:(params,signal)=>call('pluginWait',[params],signal),
    output:line=>printed.push(JSON.parse(line)), ...extra })
  t.after(async()=>{links.close();await router.close();await rm(baseHome,{recursive:true,force:true})})
  return {cli,call,router,link,home,printed,calls,opened:()=>opened}
}

test('96ce89a0：只复用已有主控，等待期间零查询，其他 MCP 调用和不匹配事件均保留', async t => {
  const f = await fixture(t)
  await assert.rejects(f.cli(),{code:'NO_ACTIVE_AGENT'})
  assert.equal(f.opened(),0)
  await f.call('resolve',['pc'])
  await f.router.publish(event('mail'))
  const waiting = f.cli()
  await delay(40)
  await f.router.publish(event('wechat','other'))
  assert.equal((await f.call('resolve',['HOME-PC'])).deviceId,'pc')
  await delay(30)
  assert.deepEqual(f.calls,['events/wait'])
  assert.equal(f.printed.length,0)
  const expected = event()
  await f.router.publish(expected)
  await waiting
  assert.equal(f.printed.length,1)
  assert.equal(f.printed[0].event.eventId,expected.eventId)
  assert.equal(f.printed[0].event.text,undefined)
  assert.equal(f.printed[0].event.senderId,undefined)
  assert.equal(f.opened(),1)
  assert.deepEqual(f.calls,['events/wait','events/ack'])
  assert.equal((await f.router.poll('codex')).event.pluginId,'mail')
  assert.equal((await f.router.poll('codex')).event.name,'other')
  assert.equal((await f.router.status()).delivered,1)
})

test('独立 MCP 进程通过私有等待管道交付，不连接第二个控制器',async t=>{
  const f=await fixture(t)
  const close=await servePluginWait(f.home,f.link)
  try {
    const waiting=f.cli({requestShared:()=>assert.fail('unexpected fallback')})
    await f.router.publish(event())
    await waiting
    assert.equal(f.opened(),0)
    assert.equal(f.printed[0].device,'HOME-PC')
    assert.deepEqual(f.calls,['events/wait','events/ack'])
  } finally {close()}
})

test('超时、取消、输出失败均不签收；非法参数提前拒绝',async t=>{
  const f=await fixture(t)
  await f.call('resolve',['pc'])
  await f.cli({args:[...args,'--timeout-ms','20']})
  assert.equal(f.printed[0].reason,'timeout')
  const stop=new AbortController()
  const waiting=f.cli({signal:stop.signal})
  await delay(10)
  stop.abort()
  await waiting
  assert.deepEqual(f.calls,['events/wait','events/wait','events/cancel'])
  await f.router.publish(event())
  await assert.rejects(f.cli({output:()=>{throw Error('broken pipe')}}),/broken pipe/)
  assert.equal((await f.router.status()).delivered,0)
  assert.ok(!f.calls.includes('events/ack'))
  for(const bad of [['--plugin','mail'],['--timeout-ms','0'],['--timeout-ms','90000000'],['--unknown']])
    await assert.rejects(f.cli({args:[...args,...bad]}),/插件命令参数无效/)
  await assert.rejects(pluginWaitRequest(f.link,{...options,plugin:'unknown'}),/有效路由/)
  assert.deepEqual(await f.router.wait('other',options),{refused:true})
})

test('权限等待中被撤销时，桥接层在返回事件前重新鉴权',async t=>{
  let checks=0
  const bridge=pluginBridge({
    session:async()=>({result:{deliveryId:randomUUID(),event:event()}}),
    identity:()=>['account'],allowed:()=>true,isEnabled:()=>true,freshAllows:async()=>++checks===1,
  })
  t.after(()=>bridge.close())
  await assert.rejects(bridge.rpc({deviceId:'codex'},'plugin:events',
    {jsonrpc:'2.0',id:randomUUID(),method:'events/wait',params:options}),{code:'PERMISSION_DENIED'})
  assert.equal(checks,2)
})
