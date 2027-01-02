import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createConnectors } from '../products/linxiq-computer/connectors.js'
import { mcpServer, TOOL_RETRY_ONLY_CAPABILITY } from '../products/linxiq-computer/mcp.js'
import { callDevice, sayingWhy } from '../products/linxiq-computer/link-lost.js'

registerHooks({ resolve: (name, context, next) => name === '@local/linxiq-runtime'
  ? { url: `data:text/javascript,${encodeURIComponent('export class ClientModeRuntime {}; export class ClientServerApi {}; export class IdentityStore {}; export class ServerCredentialStore {}; export const loadNodeRtcFactory = 0; export const serverStorageDirectory = () => ""; export { isPathIndependentConnectionRefusal } from ' + JSON.stringify(new URL('../core/runtime/dist/client-runtime-contract.js', import.meta.url).href))}`, shortCircuit: true }
  : next(name, context) })
const { LinkController } = await import('../core/sdk/remote-controller/index.js')
const marker = 'RC35_RECEIPT_OK'
function commandFor(file, wait) {
  if (process.platform === 'win32') {
    return `Add-Content -NoNewline -LiteralPath '${file.replaceAll("'", "''")}' -Value x; ${wait?'Start-Sleep -Milliseconds 500; ':''}Write-Output ${marker}`
  }
  return `printf x >> '${file.replaceAll("'", "'\\''")}'; ${wait?'sleep 0.5; ':''}printf ${marker}`
}
const disconnected = () => Object.assign(new Error('fixture peer closed'),{code:'TRANSPORT_CLOSED'})
async function temporary(t, scenario) {
  const dir=await mkdtemp(join(tmpdir(),'linxiq-command-retry-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'fixture-counter.txt')
  let generation=0, connections=0, first=true, server
  const sends=[]
  function newReceiver() {
    generation++
    const connectors=createConnectors({exec:true,files:false,desktop:false})
    server=mcpServer({name:'fixture',version:'1',connector:'computer',tools:()=>[],
      call:(name,args,options)=>connectors.call('computer',name,args,options)})
  }
  newReceiver()
  const connect=async()=>{
    const n=++connections
    if (n>1 && scenario==='restarted' && generation===1) newReceiver()
    const peer=new AbortController(), handlers=[]
    const client={
      isClosed:false, getStats:()=>({mode:'LAN'}), onClose:fn=>handlers.push(fn),
      close:async()=>{if(!client.isClosed){client.isClosed=true;peer.abort();handlers.forEach(fn=>fn())}},
      rpc:async(method,payload)=>{
        if(method==='link.events')return {boot:`fixture-boot-${generation}`,keeps:scenario==='old-peer'?[]:[TOOL_RETRY_ONLY_CAPABILITY]}
        if(client.isClosed)throw disconnected()
        const message=payload.message
        sends.push({id:message.params?._meta?.['linxiq.com/requestId'], retryOnly:message.params?._meta?.['linxiq.com/retryOnly']===true})
        if(first){
          first=false
          // The RPC was attempted, but no recipient got it. A retry-only lookup
          // must not turn this ambiguous absence into fresh command execution.
          if(scenario==='not-dispatched'){await client.close();throw disconnected()}
          const handling=server(message,{signal:sayingWhy(peer.signal),caller:{deviceId:'fixture-controller',connectionId:`session-${n}`}})
          if(scenario==='during'){
            // Wait for the harmless fixture-only append, then model ordinary link close.
            let written=false
            for(let i=0;i<100;i++){
              try{written=(await readFile(file,'utf8'))==='x'}catch{}
              if(written)break
              await delay(10)
            }
            assert.equal(written,true)
            await client.close()
            await handling
            throw disconnected()
          }
          await handling
          await client.close()
          throw disconnected()
        }
        return {message:await server(message,{signal:sayingWhy(peer.signal),caller:{deviceId:'fixture-controller',connectionId:`session-${n}`}})}
      }
    }
    return {client}
  }
  const link=Object.assign(Object.create(LinkController.prototype),{
    connections:new Map(),upgrades:new Map(),listed:async()=>[],runtime:{connection:{connect}},logger:undefined
  })
  return {sends,file,call:()=>callDevice(link,'fixture-host','computer','command',{command:commandFor(file,scenario==='during')})}
}
for(const scenario of ['during','completed','not-dispatched','restarted','old-peer']){
  test(`command receipt across ordinary closure: ${scenario}`,async t=>{
    const f=await temporary(t,scenario)
    if(['restarted','old-peer'].includes(scenario)){
      await assert.rejects(f.call(),e=>e.code==='MAY_HAVE_RUN')
      assert.equal(f.sends.length,1,'unverified boot or capability must not dispatch a second request')
      assert.equal(await readFile(f.file,'utf8'),'x')
      return
    }
    const reply=await f.call(), result=JSON.parse(reply.content[0].text)
    assert.equal(f.sends.length,2)
    assert.equal(f.sends[0].id,f.sends[1].id)
    assert.equal(f.sends[0].retryOnly,false)
    assert.equal(f.sends[1].retryOnly,true)
    if(scenario==='not-dispatched'){
      assert.equal(reply.isError,true)
      assert.equal(result.commandOutcome.code,'REQUEST_RESULT_EXPIRED')
      assert.equal(result.commandOutcome.executionState,'may-have-run')
      await assert.rejects(readFile(f.file,'utf8'),e=>e.code==='ENOENT')
    }else{
      assert.equal(await readFile(f.file,'utf8'),'x','fixture-only effect occurred precisely once')
      if(scenario==='during'){
        assert.equal(reply.isError,true)
        assert.equal(result.commandOutcome.code,'CONNECTION_BROKE')
        assert.equal(result.stdout.includes(marker),false)
      }else{
        assert.notEqual(reply.isError,true)
        assert.equal(result.commandOutcome.status,'exited-zero')
        assert.equal(result.stdout.includes(marker),true)
      }
    }
  })
}
