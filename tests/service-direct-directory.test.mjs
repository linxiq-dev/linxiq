import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServiceDirectory } from '../products/linxiq-computer/storage/service-directory.js'
import { sharedStorage } from '../products/linxiq-computer/storage/index.js'
import { createDirectTcpEndpoint } from '../products/linxiq-computer/direct-tcp.js'
import { directServices, servicePeerHost } from '../products/linxiq-computer/storage/service-peer.js'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { rtcWorkerBinary } from '../products/linxiq-computer/native-rtc-worker.js'

const host = {id:'host-test',deviceId:'host-test',role:'host',status:'active',userId:'owner-test'}
const client = {id:'client-test',deviceId:'client-test',role:'client',status:'active',userId:'owner-test'}
const svc = {id:'svc-test',host:'svc.test.invalid',deviceId:host.id,userId:host.userId,version:1,status:'active'}
const denied = {code:'SERVICE_DIRECT_DENIED'}

async function world(t) {
  let devices=[host,client], services=[svc], allowed=true, directoryStatus=200, gate
  const hits=[], home=mkdtempSync(join(tmpdir(),'linxiq-direct-auth-'))
  const api=createServer(async (req,res)=>{
    const u=new URL(req.url,'http://localhost')
    hits.push({path:u.pathname+u.search,method:req.method})
    assert.equal(req.headers.authorization,'Bearer synthetic-qa')
    if(gate) await gate
    if(directoryStatus!==200){res.writeHead(directoryStatus);res.end();return}
    if(u.pathname==='/api/v1/devices'){
      // Match current 1.0 DeviceDto/listForUser behavior.
      const items=u.searchParams.get('includeCompanion')==='1'?devices:devices.filter(d=>d.role==='host')
      res.setHeader('content-type','application/json');res.end(JSON.stringify({items}));return
    }
    if(u.pathname==='/api/v1/services'){res.setHeader('content-type','application/json');res.end(JSON.stringify({items:services}));return}
    res.writeHead(404);res.end()
  })
  await new Promise(r=>api.listen(0,'127.0.0.1',r))
  const base='http://127.0.0.1:'+api.address().port
  let server=base,device=host.id
  const options={home,server:()=>server,token:async()=> 'synthetic-qa',enabled:()=>true,device:()=>device,check:()=>allowed}
  const directory=createServiceDirectory(options)
  const ac=new AbortController(), peer={deviceId:client.id,connectionId:'conn-test',signal:ac.signal,mode:'LAN'}
  t.after(()=>{ac.abort();directory.clear();api.closeAllConnections();api.close();rmSync(home,{recursive:true,force:true})})
  return {home,base,options,directory,ac,peer,hits,
    devices:v=>{devices=v}, services:v=>{services=v}, allow:v=>{allowed=v}, status:v=>{directoryStatus=v}, wait:v=>{gate=v}, changeDevice:v=>{device=v}}
}

test('production sharedStorage service.direct entry confirms current canonical companion, no retired API', async t=>{
 const w=await world(t)
 // RpcError factory stands in for the SDK type passed by main.mjs.
 class HostRpcError extends Error {constructor(code,message){super(message);this.code=code}}
 const storage=sharedStorage({...w.options,files:()=>true,controller:()=>({}),service:()=>{throw Error('probe must not open upstream')},
   serviceRpcError:(code,message)=>new HostRpcError(code,message)})
 t.after(()=>storage.stop())
 const probe=peer=>storage.methods['service.direct']({op:'probe',service:svc.id,host:svc.host},peer)
 assert.equal((await probe(w.peer)).ready,true)
 assert.ok(w.hits.some(h=>h.path==='/api/v1/devices?includeCompanion=1'))
 for (const row of [
  {...client,status:'revoked'}, {...client,status:'suspended_by_plan'}, {...client,role:'host'},
  {...client,userId:'other-owner'}, {...client,id:'other',deviceId:client.id}
 ]) {
   w.devices([host,row])
   await assert.rejects(probe({...w.peer,userId:host.userId,accountUserId:host.userId}),e=>e instanceof HostRpcError&&e.code===denied.code)
 }
 w.devices([host,client,client])
 await assert.rejects(probe(w.peer),denied)
 w.devices([{...host,status:'revoked'},client])
 await assert.rejects(probe(w.peer),denied)
 w.devices([host,client]);w.status(403)
 await assert.rejects(probe(w.peer),denied)
 w.status(503)
 await assert.rejects(probe(w.peer),{code:'SERVICE_DIRECT_DIRECTORY_UNAVAILABLE'})
 w.status(200); w.allow(false)
 await assert.rejects(probe(w.peer),denied)
 w.allow(true)
 assert.equal((await probe(w.peer)).ready,true)
 assert.ok(w.hits.every(h=>h.method==='GET'&&!h.path.includes('/storage/')))
})

test('service lookup refreshes on new host miss; does not use cache across device generation or legacy endpoint', async t=>{
 const w=await world(t)
 assert.equal((await w.directory.lookup(svc.host)).id,svc.id)
 const next={...svc,id:'svc-next',host:'next.test.invalid'}
 w.services([svc,next])
 assert.equal((await w.directory.lookup(next.host)).id,next.id)
 assert.equal(w.hits.filter(h=>h.path==='/api/v1/services').length,2)
 w.status(503)
 await assert.rejects(w.directory.lookup(svc.host,{fresh:true}),{code:'SERVICE_DIRECT_DIRECTORY_UNAVAILABLE'})
 w.changeDevice('new-host')
 await assert.rejects(w.directory.lookup(svc.host),{code:'SERVICE_DIRECT_DIRECTORY_UNAVAILABLE'})
 assert.ok(w.hits.every(h=>!h.path.includes('/storage/')))
})

test('directory rejects revoked identity and aborted or assisted peer without stale cache', async t=>{
 const w=await world(t)
 assert.equal(await w.directory.authorize(w.peer),'owner-test')
 w.devices([host,{...client,status:'revoked'}])
 await assert.rejects(w.directory.authorize(w.peer),denied)
 w.devices([host,client])
 w.ac.abort()
 await assert.rejects(w.directory.authorize(w.peer),denied)
 const before=w.hits.length
 await assert.rejects(w.directory.authorize({...w.peer,signal:new AbortController().signal,assist:{}}),denied)
 assert.equal(w.hits.length,before)
})

async function transportFixture(t, mode, { delayed = false, legacy = false, cancelPending = false, revokePending = false } = {}) {
 const w=await world(t)
 const payload=Buffer.alloc(2*1024*1024,0x5b)
 const hash=createHash('sha256').update(payload).digest('hex')
 let calls=0, posts=0, fallback=0, active=true, version=1
 const app=createServer((req,res)=>{
   calls++
   if(req.method==='POST')posts++
   req.resume();req.once('end',()=>{res.writeHead(200,{'content-type':'application/octet-stream'});res.end(payload)})
 })
 await new Promise(r=>app.listen(0,'127.0.0.1',r))
 const gateway=createGateway({edgeKey:()=>undefined,route:id=>id===svc.id?{
  ...svc,version,active,userIds:[host.userId],target:new URL('http://127.0.0.1:'+app.address().port)
 }:undefined})
 const endpoint=()=>createDirectTcpEndpoint({addresses:()=>mode==='lan'?['127.0.0.1']:[],allowLoopback:true})
 const hostPeer=servicePeerHost({lookup:w.directory.lookup,authorize:w.directory.authorize,validatePeer:w.directory.validatePeer,open:gateway.peer,device:()=>host.id,tcpEndpoint:endpoint(),allowLoopback:true,useNativeWorker:mode!=='lan'})
 const signals=[]; let offerID
 let entered, release, candidateReturned
 const pendingEntered = new Promise(r=>{entered=r}), pendingRelease = new Promise(r=>{release=r})
 const returned = new Promise(r=>{candidateReturned=r})
 const link=directServices({lookup:w.directory.lookup,device:()=>client.id,enabled:()=>true,tcpEndpoint:endpoint(),allowLoopback:true,useNativeWorker:mode!=='lan',
  connect:async()=>({client:{getStats:()=>({mode:mode==='lan'?'LAN':'Relay'}),rpc:async(method,data)=>{
   assert.equal(method,'service.direct')
   const wire=JSON.parse(JSON.stringify(data))
   if(legacy)delete wire.trickleReply
   if((cancelPending||revokePending)&&wire.op==='direct_p2p_cand'){entered();await pendingRelease}
   const reply=JSON.parse(JSON.stringify(await hostPeer(wire,{...w.peer,mode:mode==='lan'?'LAN':'Relay'})))
   if(wire.op==='direct_p2p_offer')offerID=reply.id
   signals.push({op:wire.op,sent:wire.candidates?.length,received:reply.candidates?.length,pull:wire.pull,capability:reply.trickleReply})
   if(delayed&&wire.op==='direct_p2p_offer')await sleep(700)
   if(cancelPending&&wire.op==='direct_p2p_cand')candidateReturned()
   return reply
  }}})})
 const traces=[]
 const access=createServiceAccess({home:w.home,server:()=>w.base,account:()=>host.userId,token:async()=> 'synthetic-qa',direct:link,
  log:line=>traces.push(line),
  fetch:async(url,init)=>{if(new URL(url).hostname==='127.0.0.1')return fetch(url,init);fallback++;return Response.json({fallback:true})}})
 t.after(()=>{access.close();link.close();hostPeer.close();gateway.close();app.closeAllConnections();app.close()})
 if(cancelPending||revokePending){
   const ac=new AbortController()
   const pending=access.call({target:svc.id,method:'POST',body:'cancel before dispatch',signal:ac.signal,timeoutMs:10000})
   const rejected=assert.rejects(pending,revokePending?denied:undefined)
   const timerAbort=new AbortController()
   try{
     await Promise.race([pendingEntered, sleep(5000,undefined,{signal:timerAbort.signal}).then(()=>{throw Error('candidate request not reached')})]);timerAbort.abort()
     if(revokePending){
       // Server revocation before the transport's connection signal has fired: a late
       // candidate pull must be denied and not fall back or dispatch the business POST.
       assert.equal(w.peer.signal.aborted,false)
       w.devices([host,{...client,status:'revoked'}])
       release()
       await rejected
     }else{
       ac.abort(new Error('cancelled caller'))
       await rejected
       link.close() // retire the entire caller generation while candidate reply is still outstanding
       release()
       await returned
     }
     await sleep(300)
     assert.equal(calls,0);assert.equal(posts,0);assert.equal(fallback,0)
     assert.equal(signals.filter(x=>x.op==='direct_p2p_cand').length,revokePending?0:1,'denied/retired candidate pump must not continue')
   }finally{timerAbort.abort();ac.abort();release(); await rejected.catch(()=>{})}
   return
 }
 const samples=[]
 for(let i=0;i<9;i++){
   const start=performance.now(),method=i?'GET':'POST'
   const result=await access.call({target:svc.id,method,...(!i?{body:'fixture'}:{}),timeoutMs:10000})
   samples.push(Math.round(performance.now()-start))
   assert.equal(result.status,200)
   assert.equal(result.totalBytes,payload.length)
   assert.equal(result.sha256,hash)
   assert.equal(createHash('sha256').update(readFileSync(result.savedPath)).digest('hex'),hash)
 }
 assert.equal(posts,1);assert.equal(calls,9);assert.equal(fallback,0)
 if(delayed){
   const offer=signals.find(x=>x.op==='direct_p2p_offer')
   assert.equal(offer.sent,0);assert.equal(offer.received,0);assert.equal(offer.capability,1)
   assert.ok(signals.some(x=>x.op==='direct_p2p_cand'&&x.sent>0&&x.received>0&&x.pull===true))
   assert.ok(signals.filter(x=>x.op==='direct_p2p_cand').length<=21)
 }
 if(legacy){assert.ok(!signals.some(x=>x.pull===true),'legacy peer must not receive pull RPC');assert.equal(signals.find(x=>x.op==='direct_p2p_offer').capability,undefined)}
 if(offerID){
   const cand={op:'direct_p2p_cand',id:offerID,pull:true,candidates:[]}
   assert.deepEqual(await hostPeer(cand,{...w.peer,connectionId:'other-session'}),{})
   assert.deepEqual(await hostPeer(cand,{...w.peer,deviceId:'other-device'}),{})
   if(!legacy){
     w.devices([host,{...client,status:'revoked'}])
     await assert.rejects(hostPeer(cand,w.peer),denied)
     w.devices([host,client])
   }
 }
 assert.equal(traces.filter(line=>line.includes('"event":"route_ready"')&&line.includes('"transport":"'+(mode==='lan'?'lan-tcp':'p2p-rtc')+'"')).length,9)
 console.log('service route fixture',JSON.stringify({mode,n:samples.length,bytes:payload.length,samples}))
 // Same established route: actual directory metadata pauses the service
 // while the local gateway deliberately remains stale/active.
 w.services([{...svc,status:'paused'}])
 await assert.rejects(access.call({target:svc.id,method:'POST',body:'paused',timeoutMs:2500}))
 assert.equal(posts,1);assert.equal(calls,9);assert.equal(fallback,0)
 w.services([svc])
 // Even a reused encrypted session must recheck current companion membership.
 w.devices([host,{...client,status:'revoked'}])
 await assert.rejects(access.call({target:svc.id,method:'POST',body:'revoked',timeoutMs:2500}))
 assert.equal(posts,1);assert.equal(calls,9);assert.equal(fallback,0)
 // Actual live peer abort closes the mux.
 w.ac.abort()
 if(offerID)await assert.rejects(hostPeer({op:'direct_p2p_cand',id:offerID,pull:true,candidates:[]},w.peer),denied)
 assert.ok(w.hits.every(h=>h.method==='GET'&&!h.path.includes('/storage/')))
}

test('actual loopback encrypted LAN stream uses corrected directory, warm revoke refuses new stream and no repeat', async t=>transportFixture(t,'lan'))
test('actual native P2P RTC stream uses corrected directory with hash parity, warm revoke refuses new stream', {skip:!rtcWorkerBinary()}, async t=>transportFixture(t,'p2p'))
test('native service P2P capability negotiation remains compatible with a legacy peer', {skip:!rtcWorkerBinary()}, async t=>transportFixture(t,'p2p',{legacy:true}))

// The executable forwarding fixture uses a POSIX shebang; Windows still runs the native
// transport and legacy-capability cases above. The wrapper never sends any new network traffic.
const delayedSkip = process.platform==='win32' ? 'POSIX native worker tracing fixture' : !rtcWorkerBinary()
function delayNative(t) {
 const real=rtcWorkerBinary()
 const save=Object.fromEntries(['LINXIQ_RTC_WORKER_BIN','QA_REAL_RTC_WORKER','QA_LATE_ICE'].map(k=>[k,process.env[k]]))
 process.env.LINXIQ_RTC_WORKER_BIN=fileURLToPath(new URL('./fixtures/service-rtc-delay-worker.mjs',import.meta.url))
 process.env.QA_REAL_RTC_WORKER=real;process.env.QA_LATE_ICE='1'
 t.after(()=>{for(const [k,v] of Object.entries(save)){if(v===undefined)delete process.env[k];else process.env[k]=v}})
}
test('late ICE candidates in both directions reach native P2P through serialized candidate exchange before the existing deadline', {skip:delayedSkip}, async t=>{
 delayNative(t);await transportFixture(t,'p2p',{delayed:true})
})
test('cancellation and generation retirement during late candidate exchange never dispatch a pending business POST', {skip:delayedSkip}, async t=>{
 delayNative(t);await transportFixture(t,'p2p',{delayed:true,cancelPending:true})
})
test('late candidate exchange rechecks revoked registry identity before disclosure or business dispatch', {skip:delayedSkip}, async t=>{
 delayNative(t);await transportFixture(t,'p2p',{delayed:true,revokePending:true})
})

test('parallel authorization waits share request, cancelled waiter does not cancel other; recheck policy after response', async t=>{
 const w=await world(t)
 let release
 const gate=new Promise(r=>{release=r})
 w.wait(gate)
 const first=w.directory.authorize(w.peer)
 const second=w.directory.authorize({...w.peer,connectionId:'second',signal:new AbortController().signal})
 for(let i=0;i<30&&w.hits.length===0;i++)await sleep(2)
 assert.equal(w.hits.length,1)
 w.ac.abort()
 await assert.rejects(first,denied)
 release()
 assert.equal(await second,'owner-test')
 let unlock
 w.wait(new Promise(r=>{unlock=r}))
 const third=w.directory.authorize({...w.peer,connectionId:'third',signal:new AbortController().signal})
 for(let i=0;i<30&&w.hits.length===1;i++)await sleep(2)
 w.allow(false);unlock()
 await assert.rejects(third,denied)
 assert.equal(w.hits.length,2)
})

test('explicit direct denial never dispatches public POST, ineligible different owner and unavailable route retain HTTPS authorization', async t=>{
 const w=await world(t)
 let mode='team', posts=0, connects=0, directRpcs=0
 const direct=directServices({lookup:w.directory.lookup,eligible:w.directory.eligible,device:()=>host.id,enabled:()=>true,useNativeWorker:false,
  connect:async()=>{
    connects++
    if(mode==='deny')return {client:{getStats:()=>({mode:'LAN'}),rpc:async()=>{directRpcs++;throw Object.assign(new Error('denied'),denied)}}}
    return null
  }})
 t.after(()=>direct.close())
 const make=()=>createServiceAccess({home:w.home,server:()=>w.base,account:()=>host.userId,token:async()=> 'synthetic-qa',direct,
   fetch:async(url,init)=>{
     if(new URL(url).hostname==='127.0.0.1')return fetch(url,init)
     posts++;return Response.json({ok:true})
   }})
 const call=async () => {
   const access=make()
   try{return await access.call({target:svc.id,method:'POST',body:'fixture'})}finally{access.close()}
 }
 w.services([{...svc,userId:'shared-owner',deviceId:'different-host'}])
 assert.equal((await call()).status,200)
 assert.equal(posts,1);assert.equal(connects,0)
 mode='unavailable';w.services([{...svc,deviceId:'different-host'}])
 assert.equal((await call()).status,200)
 assert.equal(posts,2);assert.equal(connects,1)
 mode='deny'
 await assert.rejects(call(),denied)
 assert.equal(posts,2);assert.equal(directRpcs,1)
 // no negative-cache bypass on later call after explicit denial
 await assert.rejects(call(),denied)
 assert.equal(posts,2);assert.equal(directRpcs,2)
})
