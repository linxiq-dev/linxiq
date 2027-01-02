import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

const device = { name: 'QA peer', deviceId: 'synthetic-peer', online: true, platform: 'win32' }
function fixture(t, overrides={}) {
  const input = new PassThrough(), output = new PassThrough(), notes=[]
  const waiting=new Map()
  createInterface({input:output}).on('line',line=>{
    const reply=JSON.parse(line); waiting.get(reply.id)?.(reply.result)
  })
  let next=0, dispatches=0, requestId, resolveTag
  const controller={
    devices:async()=>[],
    resolve:async(name,options)=>{resolveTag=options?.requestTag; if(overrides.resolve) return overrides.resolve(name, options); return device},
    call:async(...args)=>{dispatches++;requestId=args[4]?.requestId; if(overrides.call) return overrides.call(...args);return {content:[{type:'text',text:'synthetic-marker'}]}}
  }
  const served=serveLocalMcp({controller,version:'test',input,output,authorizeDevice:overrides.authorizeDevice,diagnostic:note=>notes.push(note)})
  t.after(()=>{input.end();return served})
  const request=(method,params)=>new Promise(resolve=>{const id=++next;waiting.set(id,resolve);input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')})
  const initialize=()=>request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})
  const call=()=>request('tools/call',{name:'link_files',arguments:{device:device.name,action:'read',path:'synthetic-private-marker'}})
  return {initialize,call,notes,get dispatches(){return dispatches},get requestId(){return requestId},get resolveTag(){return resolveTag}}
}
test('directory failure preserves diagnostic code, known predispatch, and original message',async t=>{
  const f=fixture(t,{resolve:async()=>{throw Object.assign(new Error('Synthetic directory failed'),{code:'INVALID_MESSAGE'})}})
  await f.initialize()
  const r=await f.call()
  assert.equal(r.isError,true)
  assert.equal(r.content[0].text,'Synthetic directory failed')
  assert.equal(r.structuredContent.code,'INVALID_MESSAGE')
  assert.equal(r.structuredContent.phase,'directory-resolve')
  assert.equal(r.structuredContent.sent,false)
  assert.match(r.structuredContent.requestTag,/^[a-f0-9]{16}$/)
  assert.equal(f.resolveTag,r.structuredContent.requestTag)
  assert.equal(f.dispatches,0)
  assert.ok(f.notes.some(n=>n.phase==='directory-resolve'&&n.outcome==='failed'&&n.requestTag===f.resolveTag))
  assert.doesNotMatch(JSON.stringify(f.notes),/synthetic-private-marker|synthetic-peer|QA peer|Synthetic directory failed/)
})
test('known authorization denial is not mapped into success or network error',async t=>{
  const f=fixture(t,{authorizeDevice:async()=>{throw Object.assign(new Error('denied'),{code:'PERMISSION_DENIED'})}})
  await f.initialize()
  const r=await f.call()
  assert.equal(r.isError,true)
  assert.equal(r.structuredContent.code,'PERMISSION_DENIED')
  assert.equal(r.structuredContent.phase,'authorize')
  assert.equal(r.structuredContent.sent,false)
  assert.equal(f.dispatches,0)
})
test('failure after dispatch preserves unknown execution, does not invent sent:false or reissue',async t=>{
  const f=fixture(t,{call:async()=>{throw Object.assign(new Error('synthetic link lost'),{code:'MAY_HAVE_RUN',sent:false})}})
  await f.initialize()
  const r=await f.call()
  assert.equal(r.isError,true)
  assert.equal(r.structuredContent.code,'MAY_HAVE_RUN')
  assert.equal(r.structuredContent.phase,'invoke')
  assert.equal(Object.hasOwn(r.structuredContent,'sent'),false)
  assert.equal(f.dispatches,1)
  const {createHash}=await import('node:crypto')
  assert.equal(createHash('sha256').update(f.requestId).digest('hex').slice(0,16),r.structuredContent.requestTag)
})
test('unrecognized code has an explicit unknown category and never leaks arbitrary token',async t=>{
  const f=fixture(t,{resolve:async()=>{throw Object.assign(new Error('unknown diagnostic'),{code:'SECRET_SYNTHETIC_VALUE'})}})
  await f.initialize()
  const r=await f.call()
  assert.equal(r.structuredContent.code,'UNKNOWN_ERROR_CODE')
  assert.equal(r.structuredContent.sent,false)
  assert.doesNotMatch(JSON.stringify([r.structuredContent,f.notes]),/SECRET_SYNTHETIC_VALUE/)
})

test('actual gateway HTTP→device session→local MCP keeps structured pre-dispatch diagnostics',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {createLocalMcpGateway}=await import('../products/linxiq-computer/mcp-gateway.js')
  const {createMcpDeviceTools}=await import('../products/linxiq-computer/mcp-device-tools.js')
  const {request}=await import('node:http')
  let calls=0
  const dir=mkdtempSync(join(tmpdir(),'linxiq-diagnostic-test-'))
  const sessionTools=createMcpDeviceTools({version:'test',controller:{
    devices:async()=>[],
    resolve:async()=>{throw Object.assign(new Error('Synthetic directory unavailable'),{code:'CONNECTION_FAILED'})},
    call:async()=>{calls++;return {content:[]}}
  }})
  const gateway=await createLocalMcpGateway({dataDir:join(dir,'data'),driveDir:join(dir,'drive'),sessionTools})
  t.after(async()=>{await gateway.close();rmSync(dir,{recursive:true,force:true})})
  const reply=await new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:gateway.port,path:'/mcp',method:'POST',headers:{'content-type':'application/json'}},res=>{
      const parts=[];res.on('data',part=>parts.push(part));res.on('end',()=>resolve(JSON.parse(Buffer.concat(parts).toString())))
    })
    req.on('error',reject);req.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'link_files',arguments:{device:device.name,action:'read',path:'synthetic-file'}}}))
  })
  assert.equal(reply.result.isError,true)
  assert.equal(reply.result.structuredContent.code,'CONNECTION_FAILED')
  assert.equal(reply.result.structuredContent.sent,false)
  assert.equal(reply.result.structuredContent.phase,'directory-resolve')
  assert.equal(calls,0)
})

test('daemon top-level status forwards current and historical error independently',async()=>{
  const {OwnerControl}=await import('../products/linxiq-computer/control.js')
  let host={online:true,connectedClients:[],accountRequired:false,error:'INVALID_MESSAGE',errorAt:100,errorScope:'control-message',
    lastError:'INVALID_MESSAGE',lastErrorAt:100,lastErrorScope:'control-message'}
  const ctrl=new OwnerControl({home:'/nonexistent/linxiq-synthetic-test',version:'test',settings:{},runtime:()=>({hostStatus:()=>host})})
  const first=ctrl.status()
  assert.equal(first.error,'INVALID_MESSAGE')
  assert.equal(first.errorAt,100)
  host={...host,error:undefined,errorAt:undefined,errorScope:undefined,lastErrorRecoveredAt:200}
  const second=JSON.parse(JSON.stringify(ctrl.status()))
  assert.equal(second.error,undefined)
  assert.equal(second.lastError,'INVALID_MESSAGE')
  assert.equal(second.lastErrorAt,100)
  assert.equal(second.lastErrorRecoveredAt,200)
})
