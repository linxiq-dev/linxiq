import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createServer } from 'node:http'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { createServicesTool } from '../products/linxiq-computer/services-tool.js'
import { createLinkServicesCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { directServices } from '../products/linxiq-computer/storage/service-peer.js'

const items = [{ id:'qa', slug:'qa', name:'demo', host:'qa.example.test', status:'active', version:1, deviceId:'remote' }]
const timeout = { code: 'SERVICE_CALL_TIMEOUT' }

function world(t, { delays = {}, direct, localServices, body, log, token, fetch } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'svc-deadline-'))
  let posts = 0, directories = 0
  const access = createServiceAccess({
    home, server: () => 'https://test.invalid', account: () => 'test-user', localServices, log,
    token: token ?? (async () => { if (delays.token) await sleep(delays.token); return 'fake-token' }),
    direct: direct ?? { connectStream: async () => { if (delays.route) await sleep(delays.route); return null } },
    fetch: async (url, init) => {
      if (new URL(url).hostname === 'test.invalid') {
        directories++
        if (delays.directory) await sleep(delays.directory, null, { signal: init.signal })
        return Response.json({ items })
      }
      posts++
      if (delays.dispatch) await sleep(delays.dispatch, null, { signal: init.signal })
      return fetch ? fetch(url, init) : body ? new Response(body(), { headers: {'content-type':'application/octet-stream'} }) : Response.json({ ok:true })
    }
  })
  const tool = createServicesTool({ services: () => ({}), access: () => access })
  const core = createLinkServicesCoreTool({ servicesV1: () => { throw Error('duplicate registry') }, serviceAccess: () => access, isLocalDevice: () => true })
  t.after(() => { access.close(); rmSync(home, { recursive:true, force:true }) })
  const args = {action:'call', slug:'qa', method:'POST', body:'fixture', timeoutMs:1000}
  return { home, access, call: (extra={}, signal) => tool({ args:{...args,...extra}, options:{ signal } }), core:(extra={},signal) => core.call({...args,...extra},{signal}), posts: () => posts, directories: () => directories }
}

test('full deadline includes directory and routing individually and cumulatively', async t => {
  for (const delays of [{directory:1600},{route:1600},{token:1200},{directory:600,route:600},{directory:600,dispatch:600}]) {
    const w = world(t,{delays})
    const before = performance.now()
    await assert.rejects(w.core(),timeout)
    assert.ok(performance.now()-before<1250)
    assert.equal(w.posts(), delays.dispatch ? 1 : 0)
    assert.equal(w.directories(), delays.token ? 0 : 1)
  }
})

test('caller cancellation drops late dedicated stream with no POST or fallback', async t => {
  const late = new PassThrough()
  const w=world(t,{direct:{connectStream:async()=>{await sleep(120);return{stream:late, transport:'fixture'}}}})
  const ac=new AbortController()
  const call=w.call({},ac.signal)
  await sleep(40)
  ac.abort(new Error('caller cancelled'))
  await assert.rejects(call,/caller cancelled/)
  await sleep(180)
  assert.equal(late.destroyed,true)
  assert.equal(w.posts(),0)
})

test('cancelled route stops further negotiation after shared connect finishes, while a separate waiter continues', async t => {
  let resolveConnect
  const connection = new Promise(resolve => { resolveConnect=resolve })
  let offers=0
  const direct=directServices({ enabled:()=>true,device:()=> 'local', lookup:async()=>items[0],connect:()=>connection,
    tcpEndpoint:{createOffer:async()=>null,close(){}}, useNativeWorker:false })
  t.after(()=>direct.close())
  const ac=new AbortController()
  const trace1=[]
  const one=direct.connectStream(items[0], {signal:ac.signal,trace:s=>trace1.push(s)})
  const two=direct.connectStream(items[0],{trace:()=>{}})
  await sleep(20)
  ac.abort(new Error('cancel route'))
  await assert.rejects(one,/cancel route/)
  resolveConnect({client:{rpc:async()=>{offers++; return null},getStats:()=>({mode:'RELAY'})}})
  await two.catch(()=>null)
  assert.equal(trace1.includes('lan_negotiating'),false)
  assert.ok(offers>0)
})

test('slow streamed body timeout closes stream, preserves existing saveToPath, and never retries POST', async t => {
  let cancelled=false
  let timer
  const w=world(t,{body:()=>new ReadableStream({
    start(c){c.enqueue(new Uint8Array(80_000));timer=setInterval(()=>c.enqueue(new Uint8Array(10)),100)},
    cancel(){cancelled=true;clearInterval(timer)}
  })})
  t.after(()=>clearInterval(timer))
  const target=join(w.home,'existing.bin')
  writeFileSync(target,'keep me')
  await assert.rejects(w.call({saveToPath:target}),timeout)
  await sleep(100)
  assert.equal(readFileSync(target,'utf8'),'keep me')
  assert.deepEqual(readdirSync(w.home),['existing.bin'])
  assert.equal(cancelled,true)
  assert.equal(w.posts(),1)
})

test('same-machine authenticated local gateway route, concurrent payload integrity, no public replay', async t => {
  let requests=0
  const server=createServer((req,res)=>{
    requests++
    req.resume()
    req.on('end',()=>{res.writeHead(200,{'content-type':'application/octet-stream'});res.end(Buffer.alloc(2*1024*1024,0x75))})
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const port=server.address().port
  const traces=[]
  let active=true
  const gw=createGateway({edgeKey:()=>undefined,route:id=>id==='qa'?{
    ...items[0], active, userIds:['test-user'], target:new URL('http://127.0.0.1:'+port)
  }:undefined})
  t.after(()=>gw.close())
  const w=world(t,{log:line=>traces.push(line),localServices:()=>({resolveLocal:()=>({...items[0],active}),
    peer:(info)=>{assert.equal(info.user,'test-user');return gw.peer(info,'local')}})})
  const results=await Promise.all(Array.from({length:12},()=>w.core({timeoutMs:5000})))
  for(const result of results){
    const parsed=JSON.parse(result.content[0].text)
    assert.equal(parsed.totalBytes,2*1024*1024)
    assert.equal(readFileSync(parsed.savedPath).length,2*1024*1024)
    assert.equal(readFileSync(parsed.savedPath).every(x=>x===0x75),true)
  }
  assert.equal(requests,12)
  assert.equal(w.posts(),0)
  assert.ok(traces.some(x=>x.includes('"transport":"local"')))
  active=false
  // Local route no longer available. The authoritative public route decides the next response;
  // no call reaches the previously paused local gateway.
  await w.core()
  assert.equal(requests,12)
  assert.equal(w.posts(),1)
})
