// Linux end-to-end check with a real Remote server, MCP and daemon. No production account.
// Place the deployed server directory (live-server), tests/email-proof.fixture.mjs
// (mail.mjs), and unpacked linxiq-agent beside one another in a private temporary
// directory. Run node cloud-host-live.mjs from there. COMPARE_82=1 also checks
// a previous/linxiq.mjs installation against the very same lost host credential.
import { pathToFileURL } from 'node:url'
const { createRemoteServer } = await import(pathToFileURL(process.cwd()+'/live-server/dist/server.js'))
const { mailbox, approvalProof } = await import(pathToFileURL(process.cwd()+'/mail.mjs'))
import { spawn, execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rename, cp, rm, stat, readdir } from 'node:fs/promises'
import { randomBytes,createHash } from 'node:crypto'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
const root=await mkdtemp(join(process.cwd(),'run-')),home=join(root,'vm'),state=join(home,'persistent'),dataFile=join(root,'server.json')
await mkdir(state,{recursive:true,mode:0o700})
const {mails,mailer}=mailbox(),password=randomBytes(24).toString('hex'),email='vm-recover@isolated.test'
const server=createRemoteServer({account:email,password,dataFile,publicUrl:'http://127.0.0.1',mailer})
server.server.listen(0,'127.0.0.1');await once(server.server,'listening')
const base='http://127.0.0.1:'+server.server.address().port
const env={PATH:process.env.PATH,HOME:home,LINXIQ_HOME:state,LINXIQ_SERVER:base,LINXIQ_AUTO_UPDATE:'0',LINXIQ_FORCE_RELAY:'1',LANG:'C.UTF-8'}
let cli=resolve('linxiq-agent/linxiq.mjs')
const current=cli
if (process.env.COMPARE_82) cli=resolve('previous/linxiq.mjs')
const spawnCli=(...args)=>spawn(process.execPath,[cli,...args],{cwd:home,env})
const run=async(...args)=>(await promisify(execFile)(process.execPath,[cli,...args],{cwd:home,env,timeout:6000})).stdout
const api=async(path,token,body,method='POST')=>{
 const r=await fetch(base+'/api/v1/'+path,{method,headers:{'content-type':'application/json',...(token&&{authorization:'Bearer '+token})},body:body&&JSON.stringify(body)})
 const json=await r.json();if(!r.ok)throw Error(path+' '+r.status+' '+json?.error?.code);return json
}
const until=async(desc,fn,timeout=26000)=>{
 const end=Date.now()+timeout
 while(Date.now()<end){const v=await fn();if(v)return v;await wait(500)}
 throw Error('timeout: '+desc)
}
const status=()=>run('control','status').then(JSON.parse,()=>null)
const online=()=>until('host online',async()=>{const s=await status();if(s?.online)return s})
const stop=async()=>{await run('control','quit').catch(()=>{});await until('quit',async()=>!await status());await wait(500)}
let connect,mcp,daemon
try{
 const owner=(await api('auth/login',null,{email,password})).token
 connect=spawnCli('connect','--as','muse','--server',base,'--auth','url')
 let text=''
 for(const s of [connect.stdout,connect.stderr])s.on('data',buf=>{text+=buf})
 const code=await until('approval',()=>{if(connect.exitCode!==null)throw Error('connect exited '+connect.exitCode+' '+text.slice(-90).replace(/\d/g,'*'));return text.match(/\b\d{6}\b/)?.[0]})
 const request=await api('account/device-login/decision',owner,{code,allow:true})
 await api('confirmations/email',null,{...approvalProof(mails,request.id),allow:true})
 await until('connected',()=>connect.exitCode!==null)
 assert.equal(connect.exitCode,0)
 console.log('isolated Agent authorized, emails',mails.length)
 mcp=spawnCli('mcp','--as','muse')
 mcp.stderr.on('data',()=>{})
 const answers=new Map()
 let chunks=''
 mcp.stdout.on('data',d=>{chunks+=d;while(chunks.includes('\n')){const i=chunks.indexOf('\n'),line=chunks.slice(0,i);chunks=chunks.slice(i+1);try{const msg=JSON.parse(line);answers.set(msg.id,msg)}catch{}}})
 const send=msg=>mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n')
 send({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',clientInfo:{name:'muse',version:'1'},capabilities:{}}})
 await until('init',()=>answers.get(1))
 send({method:'notifications/initialized'})
 send({id:2,method:'tools/call',params:{name:'link_services',arguments:{action:'list',device:'here'}}})
 const first=await online()
 const s=JSON.parse(await readFile(join(state,'settings.json')))
 assert.equal(s.addedBy,'muse')
 console.log('first Linux host online using link_services, addedBy',s.addedBy)
 const dir=join(state,'remote','servers',createHash('sha256').update(base).digest('hex').slice(0,24),'host')
 const cred=join(dir,'server-credentials.json'), identity=async()=>JSON.parse(await readFile(join(dir,'device.json'))).deviceId
 const id=await identity()
 mcp.stdin.end(); await wait(600);if(mcp.exitCode===null)mcp.kill()
 await stop()
 const snapshot=await readFile(cred)
 const restart=async()=>{
   daemon=spawnCli('daemon')
   daemon.stdout.resume();daemon.stderr.resume()
   const onlineStatus=await online()
   assert.equal(onlineStatus.machineId,first.machineId);assert.equal(await identity(),id)
   console.log('restarted: same host online; authorization messages',mails.length)
 }
 await restart();await stop()
 await writeFile(cred,snapshot,{mode:0o600})
 await restart();await stop()
 await rename(cred,join(root,'before-loss'))
 if(process.env.COMPARE_82){
    daemon=spawnCli('daemon')
    const waiting=await until('old host authorization failure',async()=>{const s=await status();return s?.accountRequired?s:null})
    console.log('earlier package:',waiting.version,waiting.error,'online',waiting.online)
    assert.equal(waiting.online,false)
    await stop()
    cli=current
 }
 const before=JSON.parse(await run('status','--as','muse'))
 console.log('after credential loss',before.signIns)
 assert.equal(before.signIns.host,'missing')
 assert.equal(before.signIns.controller,'stored')
 await restart()
 const after=JSON.parse(await run('status','--as','muse'))
 assert.equal(after.signIns.host,'stored')
 console.log('after repair',after.version,after.signIns)
 assert.equal(mails.length,1)
 await stop()
 await api('account/devices/'+id,owner,undefined,'DELETE')
 await rename(cred,join(root,'after-suspend'))
 daemon=spawnCli('daemon')
 await wait(9000)
 assert.equal((await status())?.online,false)
 assert.equal((await stat(cred).catch(()=>null)),null)
 console.log('suspended host stayed offline, no new credential')
 console.log('PASS')
}catch(e){
 console.error('FAIL',e.code||e.name,String(e.message).split('\n')[0].slice(0,155))
 const log=await readFile(join(state,'logs','runtime.log'),'utf8').catch(()=>'')
 console.error(log.split('\n').filter(l=>/cloud host:|controller role|failed|AUTH_|^Error|Cannot|Error:|unsupported|is not a function/.test(l)).slice(-12).map(l=>l.replace(/[\w-]{23,}/g,'…').slice(0,146)).join('\n'))
 process.exitCode=1
}finally{
 for(const ch of [mcp,connect])if(ch&&ch.exitCode===null)ch.kill()
 await stop().catch(()=>{})
 if(daemon&&daemon.exitCode===null)daemon.kill()
 await server.close()
 await rm(root,{recursive:true,force:true,maxRetries:3})
}
