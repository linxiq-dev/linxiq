import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { eachLine } from '../products/linxiq-computer/lines.js'
import { signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const root = process.env.LINXIQ_REMOTE_TEST_ROOT
const skip = !root || process.platform === 'win32'
const plugin = trigger => `
import { watch, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = packet => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\\n')
const file = ${JSON.stringify(trigger)}
watch(file, () => {
  const text = readFileSync(file,'utf8')
  if(text)send({id:'event-'+text,method:'plugins/emit',params:{eventId:text,name:'message.received',
    accountId:'test',chatId:'room',senderId:'fixture',text,timestamp:new Date().toISOString()}})
})
createInterface({input:process.stdin}).on('line', line=>{
  const {id,method}=JSON.parse(line)
  if(!method || id===undefined)return
  send({id,result:method==='initialize'?{protocolVersion:'2025-06-18',serverInfo:{name:'demo',version:'1'},capabilities:{tools:{}}}
    :method==='tools/list'?{tools:[{name:'demo_read',description:'read',inputSchema:{type:'object'}}]}:{content:[]}})
})`

for (const shared of [true, false]) test('两台真实客户端：'+(shared?'守护进程':'独立 MCP')+' 复用原连接等待，唤醒后前台继续使用', {skip, timeout:120000}, async t => {
  process.env.LINXIQ_CHECKOUT = process.cwd()
  const {world} = await import(pathToFileURL(join(root,'tests/company-client-fixture.mjs')).href)
  const w = await world(t,{vault:false})
  const source = w.computer('Source'), reader = w.computer('Reader')
  await source.pair()
  await reader.pair()
  await reader.pairAgent('codex')
  const owner = w.server.store.accountByEmail(w.email)
  const agent = w.server.store.list(owner.userId).find(d=>d.connectionSource==='linxiq-agent' && d.descriptor.role==='client')
  assert.ok(agent,'paired controller')
  const trigger=join(w.dir,'trigger'), pack=join(w.dir,'plugin')
  mkdirSync(pack)
  writeFileSync(trigger,'')
  writeFileSync(join(pack,'main.mjs'),plugin(trigger))
  writeFileSync(join(pack,'plugin.json'),JSON.stringify({manifestVersion:1,id:'demo',version:'1.0.0',entry:'main.mjs',
    tools:[{name:'demo_read',scope:'read',effect:'read'}],events:['message.received']}))
  const keys=generateKeyPairSync('ed25519')
  signPlugin(pack,'fixture',keys.privateKey.export({type:'pkcs8',format:'pem'}))
  const config=join(w.dir,'config.json'),route=join(w.dir,'route.json')
  writeFileSync(config,JSON.stringify({trustedKeys:{fixture:keys.publicKey.export({type:'spki',format:'pem'})}}))
  writeFileSync(route,JSON.stringify({id:'one',pluginId:'demo',name:'message.received',accountId:'test',chatId:'room',
    targetId:'peer:'+agent.descriptor.deviceId,includeText:true}))
  for(const args of [['configure',config],['install',pack],['route',route],['enable','demo']]){
    const result=await source.run('plugin',...args)
    assert.equal(result.code,0,result.text)
  }

  const runtime=join(w.dir,'app','linxiq.mjs')
  const child=spawn(process.execPath,[runtime,'mcp','--as','codex'],{cwd:reader.home,env:{...reader.env,LINXIQ_SHARED_LINKS:shared?'1':'0'},stdio:['pipe','pipe','ignore']})
  t.after(()=>child.kill())
  const pending=new Map()
  eachLine(child.stdout,line=>{ const reply=JSON.parse(line); pending.get(reply.id)?.(reply) })
  let n=0
  const request=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++n
    const timer=setTimeout(()=>reject(Error('foreground MCP timed out: '+method)),20000)
    pending.set(id,reply=>{clearTimeout(timer);pending.delete(id);resolve(reply)})
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  })
  await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'codex',version:'1'}})
  const devices=async()=>{
    const reply=await request('tools/call',{name:'link_devices',arguments:{}})
    assert.match(JSON.stringify(reply.result),/Source/)
  }
  await devices()
  const args=['plugin','wait','--device','Source','--plugin','demo','--once','--as','codex','--timeout-ms']
  // Exercise the old events/next 25 second boundary on the shared path.
  const waiting=reader.run(...args,'45000')
  await delay(shared?26000:500)
  await devices()
  const began=Date.now()
  writeFileSync(trigger,'authorized-event')
  const result=await waiting
  assert.equal(result.code,0,result.text)
  assert.equal(JSON.parse(result.text).event.text,'authorized-event')
  assert.ok(Date.now()-began<5000)
  t.diagnostic('event to CLI exit: '+(Date.now()-began)+' ms')
  await devices()
  const empty=await reader.run(...args,'200')
  assert.equal(empty.code,0,empty.text)
  assert.equal(JSON.parse(empty.text).reason,'timeout')
  assert.equal(child.exitCode,null)
})
