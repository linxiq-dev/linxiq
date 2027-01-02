import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
const changed = 'notifications/tools/list_changed'
const tool = (name, type = 'string', metadata = {}) => ({ name, description: name, inputSchema: { type: 'object', properties: { term: { type } } }, ...metadata })
const host = (id = 'pc', grant) => ({
  deviceId: id, name: 'QA-PC', platform: 'win32', online: true, ...(grant ? { assistGrant: grant } : {}),
  describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['command'] }, { type: 'plugin:notes', tools: ['notes_find'] }] },
})
async function settle(predicate, label) {
  const deadline = Date.now() + 2500
  while (!predicate() && Date.now() < deadline) await delay(10)
  assert.ok(predicate(), label)
}
function fixture(t) {
  const notices = [], subscriptions = new Map()
  let record = host(), definition = tool('notes_find'), reads = 0, dispatches = 0
  let pauseDescribe = null
  const deviceTools = createMcpDeviceTools({ version:'test', controller:{
    async devices(){ reads++; return [structuredClone(record)] },
    async resolve(){ return structuredClone(record) },
    async describe(){ return pauseDescribe ? await pauseDescribe : structuredClone(record.describe) },
    async tools(_id, route){ return { tools: route === 'computer' ? [tool('command')] : [structuredClone(definition)] } },
    async call(){ dispatches++; return { content:[{type:'text',text:'ok'}] } },
    onResourceNotification(sessionId, listen){ subscriptions.set(sessionId, listen); return () => subscriptions.delete(sessionId) }
  }})
  deviceTools.onNotification((sessionId, msg) => { if(msg.method === changed) notices.push({sessionId,msg}) })
  t.after(() => deviceTools.close())
  return {
    deviceTools, notices, subscriptions, count: sid => notices.filter(n => n.sessionId===sid).length,
    get reads(){return reads}, get dispatches(){return dispatches},
    set record(value){record=value}, set definition(value){definition=value}, set pauseDescribe(value){pauseDescribe=value},
    async list(sid='s'){return deviceTools.listWithMeta(sid, 'qa')},
    async refresh(){await deviceTools.refreshCatalog(); await delay(100)},
    change(sid='s',id='pc'){subscriptions.get(sid)({deviceId:id,method:changed})}
  }
}
test('three identical complete refreshCatalog events do not announce a change, and do not address synthetic warm sessions',async t=>{
  const f=fixture(t)
  await f.list()
  const before=f.reads
  await Promise.all([f.deviceTools.refreshCatalog(),f.deviceTools.refreshCatalog(),f.deviceTools.refreshCatalog()])
  await settle(()=>f.reads>before,'fresh discovery actually ran')
  await delay(200)
  assert.equal(f.count('s'),0)
  assert.deepEqual(f.notices,[])
})
test('same tool names but changed schema, metadata, route identity and grant are observed',async t=>{
  const f=fixture(t)
  await f.list()
  f.definition=tool('notes_find','number')
  await f.refresh()
  assert.equal(f.count('s'),1)
  assert.equal((await f.list()).tools.find(x=>x.name==='link_notes_find').inputSchema.properties.term.type,'number')
  f.definition=tool('notes_find','number',{_meta:{permission:'read-only'}})
  await f.refresh()
  assert.equal(f.count('s'),2)
  f.record=host('new-pc')
  await f.refresh()
  assert.equal(f.count('s'),3)
  f.record=host('new-pc',{grantId:'synthetic-grant',endsAt:Date.now()+60000})
  await f.refresh()
  assert.equal(f.count('s'),4)
  await f.refresh()
  assert.equal(f.count('s'),4)
})
test('per-device event invalidates a plugin immediately, without waiting for notification or authorizing a stale call',async t=>{
  const f=fixture(t)
  await f.list()
  const old=host()
  old.describe.connectors.pop()
  f.record=old
  const held=Promise.withResolvers()
  f.pauseDescribe=held.promise
  f.change()
  const denied=await f.deviceTools.call('s','qa','link_notes_find',{device:'QA-PC',term:'x'})
  assert.equal(denied.isError,true)
  assert.equal(f.dispatches,0)
  assert.equal((await f.list()).tools.some(x=>x.name==='link_notes_find'),false)
  held.resolve(old.describe)
  await settle(()=>f.count('s')>=1,'completed revocation still notified')
  f.record=host()
  f.pauseDescribe=null
  f.change()
  await settle(()=>f.count('s')>=2,'restored permission notified')
  assert.ok((await f.list()).tools.some(x=>x.name==='link_notes_find'))
})
test('independent listed sessions receive verified changes once, closed and cold sessions do not receive them',async t=>{
  const f=fixture(t)
  await f.list('one'); await f.list('two'); await f.list('closed')
  await f.deviceTools.closeSession('closed')
  f.deviceTools.warm('cold','qa')
  f.definition=tool('notes_find','boolean')
  await f.refresh()
  assert.equal(f.count('one'),1)
  assert.equal(f.count('two'),1)
  assert.equal(f.count('closed'),0)
  assert.equal(f.count('cold'),0)
  await f.refresh()
  assert.equal(f.count('one'),1)
  assert.equal(f.count('two'),1)
})

test('a late empty resource connector changes discovery completion without adding tool names', async t => {
  const held=Promise.withResolvers()
  const pc=host()
  pc.describe.connectors=[{type:'computer',tools:['command']}]
  const slow=host('slow');slow.name='QA-SLOW';slow.describe.connectors=[{type:'plugin:notes',tools:[],resources:true}]
  const dt=createMcpDeviceTools({version:'test',controller:{
    async devices(){return [pc,slow]},
    async tools(_id,route){return route==='computer'?{tools:[tool('command')]}:held.promise},
  }})
  t.after(async()=>{held.resolve({tools:[]});await dt.close()})
  const notices=[]
  dt.onNotification((sid,msg)=>{if(msg.method===changed)notices.push(sid)})
  const first=await dt.listWithMeta('s','qa')
  assert.equal(first._meta['linxiq.com/discovery'].complete,false)
  const names=first.tools.map(x=>x.name)
  held.resolve({tools:[]})
  await settle(()=>notices.length===1,'completion notification')
  const complete=await dt.listWithMeta('s','qa')
  assert.deepEqual(complete.tools.map(x=>x.name),names)
  assert.equal(complete._meta,undefined)
  await dt.refreshCatalog()
  await delay(100)
  assert.deepEqual(notices,['s'])
})

test('a second event during a held refresh is revalidated, concurrent close cannot leak a notification',async t=>{
  let current=host(), held=null, calls=0
  const dt=createMcpDeviceTools({version:'test',controller:{
    async devices(){calls++;const captured=structuredClone(current);if(held)await held.promise;return [captured]},
    async tools(_id,route){return {tools:[tool(route==='computer'?'command':'notes_find')]}},
  }})
  t.after(async()=>{held?.resolve();await dt.close()})
  const notes=[]
  dt.onNotification((sid,msg)=>{if(msg.method===changed)notes.push(sid)})
  await dt.list('one','qa')
  await dt.list('closed','qa')
  const before=calls
  held=Promise.withResolvers()
  const first=dt.refreshCatalog()
  await settle(()=>calls>before,'refresh started')
  const gate=held;held=null;current=host('replacement')
  const second=dt.refreshCatalog()
  await dt.closeSession('closed')
  gate.resolve()
  await Promise.all([first,second])
  await settle(()=>notes.includes('one'),'replacement published')
  assert.deepEqual(notes,['one'])
  // Same replacement is stable after the old in-flight result has finished.
  await dt.refreshCatalog()
  await delay(100)
  assert.deepEqual(notes,['one'])
})

test('verified change before first SSE is delivered once, not lost or replayed after a fresh list',async t=>{
  const f=fixture(t)
  const root=await mkdtemp(join(tmpdir(),'lxq-notify-'))
  const gw=await createLocalMcpGateway({dataDir:join(root,'data'),driveDir:join(root,'drive'),sessionTools:f.deviceTools})
  const streams=[]
  t.after(async()=>{for(const req of streams) req.destroy();await gw.close();await rm(root,{recursive:true,force:true})})
  const post=(sid,method)=>new Promise((resolve,reject)=>{
    const req=httpRequest({hostname:'127.0.0.1',port:gw.port,path:'/mcp',method:'POST',headers:{'content-type':'application/json',...(sid?{'mcp-session-id':sid}:{})}},res=>{
      let data='';res.on('data',x=>data+=x);res.on('end',()=>resolve({sid:res.headers['mcp-session-id'],reply:JSON.parse(data)}))
    });req.on('error',reject);req.end(JSON.stringify({jsonrpc:'2.0',id:1,method,params:method==='initialize'?{clientInfo:{name:'qa'}}:{}}))
  })
  const a=(await post(null,'initialize')).sid,b=(await post(null,'initialize')).sid
  await post(a,'tools/list');await post(b,'tools/list')
  f.definition=tool('notes_find','number')
  await f.refresh()
  assert.equal(f.count(a),1);assert.equal(f.count(b),1)
  // B re-lists prior to opening SSE and thus already knows the current state.
  await post(b,'tools/list')
  const open=sid=>new Promise((resolve,reject)=>{
    const messages=[]
    const req=httpRequest({hostname:'127.0.0.1',port:gw.port,path:'/mcp',method:'GET',headers:{accept:'text/event-stream','mcp-session-id':sid}},res=>{
      res.setEncoding('utf8');res.on('data',chunk=>messages.push(chunk));resolve(messages)
    })
    streams.push(req);req.on('error',reject);req.end()
  })
  const ma=await open(a),mb=await open(b)
  await settle(()=>ma.join('').includes(changed),'missed first-SSE event')
  await f.refresh()
  await delay(150)
  assert.equal(ma.join('').split(changed).length-1,1)
  assert.equal(mb.join('').split(changed).length-1,0)
  // A true semantic event between streams must also reach the raw HTTP client.
  streams[0].destroy()
  await delay(100)
  f.definition=tool('notes_find','boolean')
  await f.refresh()
  const reconnect=await open(a)
  await settle(()=>reconnect.join('').includes(changed),'verified change while SSE disconnected')
  await f.refresh()
  await delay(150)
  assert.equal(reconnect.join('').split(changed).length-1,1)
})

test('revocation during unrelated slow discovery removes the route before either delayed describe completes',async t=>{
  let pc=host(), slow=host('slow'), changedHost, staleAnswer
  slow.name='QA-SLOW';slow.describe.connectors=[{type:'computer',tools:['command']}]
  let listener, dispatches=0, refreshing=false
  const pendingSlow=Promise.withResolvers(), pendingDescribe=Promise.withResolvers()
  const dt=createMcpDeviceTools({version:'test',controller:{
    async devices(){changedHost?.resolve();return refreshing?[structuredClone(pc),slow]:[structuredClone(pc)]},
    async resolve(){return pc},
    async describe(){return pendingDescribe.promise},
    async tools(id,route){if(id==='slow'&&refreshing)return pendingSlow.promise;return {tools:[tool(route==='computer'?'command':'notes_find')]}},
    async call(){dispatches++;return {content:[{type:'text',text:'ok'}]}},
    onResourceNotification(sid,fn){if(sid==='s')listener=fn;return ()=>{}},
  }})
  t.after(async()=>{pendingSlow.resolve({tools:[]});pendingDescribe.resolve(pc.describe);await dt.close()})
  assert.ok((await dt.list('s','qa')).some(x=>x.name==='link_notes_find'))
  refreshing=true;changedHost=Promise.withResolvers()
  const active=dt.refreshCatalog()
  await changedHost.promise
  staleAnswer=structuredClone(pc.describe)
  // Revoke synchronously while unrelated refresh is still running.
  pc.describe.connectors.pop()
  listener({deviceId:'pc',method:changed})
  const before=performance.now()
  const listed=await dt.list('s','qa')
  assert.ok(performance.now()-before < 200,'list must not wait for unrelated slow connector')
  assert.ok(!listed.some(x=>x.name==='link_notes_find'))
  const denied=dt.call('s','qa','link_notes_find',{device:'QA-PC',term:'x'})
  await delay(30)
  assert.equal(dispatches,0)
  pendingSlow.resolve({tools:[tool('command')]})
  // Delayed describe (target revoked) completes only after the old snapshot.
  pendingDescribe.resolve(pc.describe)
  assert.equal((await denied).isError,true)
  await active
  await delay(300)
  assert.ok(!(await dt.list('s','qa')).some(x=>x.name==='link_notes_find'))
  assert.equal(dispatches,0)
  assert.ok(staleAnswer.connectors.some(c=>c.type==='plugin:notes'))
})

test('a concurrent older tools/list cannot acknowledge a newer queued notification generation',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lxq-notify-generation-'))
  const entered=[Promise.withResolvers(),Promise.withResolvers()]
  const held=[Promise.withResolvers(),Promise.withResolvers()]
  let notify,n=0
  const gw=await createLocalMcpGateway({dataDir:join(root,'data'),driveDir:join(root,'drive'),sessionTools:{
    onNotification(fn){notify=fn;return ()=>{}},
    async listWithMeta(){const i=n++;entered[i].resolve();return await held[i].promise },
  }})
  let stream
  t.after(async()=>{held.forEach(x=>x.resolve({tools:[]}));stream?.destroy();await gw.close();await rm(root,{recursive:true,force:true})})
  const post=(sid,method,id)=>new Promise((resolve,reject)=>{
    const req=httpRequest({hostname:'127.0.0.1',port:gw.port,path:'/mcp',method:'POST',headers:{'content-type':'application/json',...(sid?{'mcp-session-id':sid}:{})}},res=>{
      let data='';res.on('data',x=>data+=x);res.on('end',()=>resolve({sid:res.headers['mcp-session-id'],reply:JSON.parse(data)}))
    });req.on('error',reject);req.end(JSON.stringify({jsonrpc:'2.0',id,method,params:method==='initialize'?{clientInfo:{name:'qa'}}:{}}))
  })
  const sid=(await post(null,'initialize',1)).sid
  notify(sid,{method:changed})
  const oldA=post(sid,'tools/list',2)
  await entered[0].promise
  const oldB=post(sid,'tools/list',3)
  await entered[1].promise
  held[0].resolve({tools:[tool('link_notes_find')]})
  await oldA             // acknowledges generation one
  notify(sid,{method:changed}) // new generation two
  held[1].resolve({tools:[tool('link_notes_find')]})
  await oldB             // captured generation one, cannot acknowledge two
  const received=[]
  await new Promise((resolve,reject)=>{
    stream=httpRequest({hostname:'127.0.0.1',port:gw.port,path:'/mcp',method:'GET',headers:{accept:'text/event-stream','mcp-session-id':sid}},res=>{
      res.setEncoding('utf8');res.on('data',chunk=>received.push(chunk));resolve()
    });stream.on('error',reject);stream.end()
  })
  await settle(()=>received.join('').includes(changed),'new generation survives older concurrent list')
  assert.equal(received.join('').split(changed).length-1,1)
})

test('rapid revoke and restore: older held describe cannot undo the verified restored generation', async t=>{
  let pc=host(), listener, dispatches=0, describes=0
  const old=Promise.withResolvers(), began=Promise.withResolvers()
  const dt=createMcpDeviceTools({version:'test',controller:{
    async devices(){return [structuredClone(pc)]},
    async resolve(){return pc},
    async describe(){if(++describes===1){began.resolve();return old.promise}return structuredClone(pc.describe)},
    async tools(_id,route){return {tools:[tool(route==='computer'?'command':'notes_find')]}},
    async call(){dispatches++;return {content:[{type:'text',text:'ok'}]}},
    onResourceNotification(sid,fn){if(sid==='s')listener=fn;return ()=>{}},
  }})
  t.after(async()=>{old.resolve(pc.describe);await dt.close()})
  const notes=[]
  dt.onNotification((sid,msg)=>{if(msg.method===changed)notes.push(sid)})
  await dt.list('s','qa')
  pc.describe.connectors.pop()
  const removed=structuredClone(pc.describe)
  listener({deviceId:'pc',method:changed})
  assert.ok(!(await dt.list('s','qa')).some(x=>x.name==='link_notes_find'))
  const denied=await dt.call('s','qa','link_notes_find',{device:'QA-PC',term:'x'})
  assert.equal(denied.isError,true);assert.equal(dispatches,0)
  await began.promise
  pc=host()
  listener({deviceId:'pc',method:changed})
  await settle(()=>notes.length===1,'restored route and completeness published')
  assert.ok((await dt.list('s','qa')).some(x=>x.name==='link_notes_find'))
  old.resolve(removed)
  await delay(100)
  assert.ok((await dt.list('s','qa')).some(x=>x.name==='link_notes_find'))
  assert.deepEqual(notes,['s'])
})
