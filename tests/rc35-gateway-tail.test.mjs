import assert from 'node:assert/strict'
import test from 'node:test'
import { reach, callDevice } from '../products/linxiq-computer/link-lost.js'
import { whileAlive } from '../products/linxiq-computer/agent-runtime/remote.js'

test('a stale failed connect waiter must not evict the healthy replacement of the same device', async () => {
  const stale=Promise.withResolvers(), replacement=Promise.resolve({client:{id:'healthy'}})
  const wrong=Promise.resolve({client:{id:'needlessly-reopened'}})
  let current=stale.promise, dropCount=0
  const link={
    connect(){return current},
    // LinkController.drop(id, expected): stale promise matches nothing; omission evicts whatever is current.
    drop(_device,expected){
      if(expected && expected!==current)return
      dropCount++; current=wrong
    },
  }
  const waiting=reach(link,'fixture')
  current=replacement
  stale.reject(Object.assign(Error('connection closed'),{code:'CONNECTION_CLOSED'}))
  assert.equal((await waiting).client.id,'healthy')
  assert.equal(dropCount,0)
})

test('finishing a watched request aborts an already in-flight liveness probe, not its shared peer', async () => {
  const answer=Promise.withResolvers(), started=Promise.withResolvers()
  let probeAborted=false
  const result=whileAlive(answer.promise, signal=>{
    started.resolve()
    return new Promise(resolve=>signal?.addEventListener('abort',()=>{probeAborted=true;resolve(false)},{once:true}))
  },5)
  await started.promise
  answer.resolve('response delivered')
  assert.equal(await result,'response delivered')
  assert.equal(probeAborted,true)
})

test('normal connector success traces actual connect, dispatch and response stages without user arguments', async () => {
  const orig=console.error, logs=[]
  console.error=line=>logs.push(String(line))
  try{
    const remote={client:{getStats:()=>({mode:'LAN'}),rpc:async method=>method==='link.events'?{boot:'fixture-hidden-boot'}:{message:{}}}}
    const link={connect:async()=>remote,async call(id){
      const connected=await this.connect(id)
      await connected.client.rpc('link.mcp',{message:{method:'tools/call'}})
      return {content:[{type:'text',text:'ok'}]}
    },drop(){}}
    const result=await callDevice(link,'fixture-hidden-device','computer','command',{command:'fixture-hidden-command'},{requestId:'fixture-hidden-request'})
    assert.equal(result.content[0].text,'ok')
    const traces=logs.filter(s=>s.startsWith('link.call.recovery ')).map(s=>JSON.parse(s.slice(s.indexOf('{'))))
    assert.ok(traces.some(t=>t.phase==='connect'&&t.decision==='ready'))
    assert.ok(traces.some(t=>t.phase==='dispatch'&&t.decision==='start'))
    assert.ok(traces.some(t=>t.phase==='dispatch'&&t.decision==='result'))
    assert.ok(traces.some(t=>t.phase==='rpc'&&t.decision==='start'&&t.transport==='LAN'))
    assert.ok(traces.some(t=>t.phase==='rpc'&&t.decision==='result'))
    assert.ok(traces.every(t=>typeof t.requestTag==='string'))
    assert.ok(logs.every(x=>!x.includes('fixture-hidden')))
  }finally{console.error=orig}
})
