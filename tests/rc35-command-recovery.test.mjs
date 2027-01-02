import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { registerHooks } from 'node:module'
import { ToolRequests } from '../products/linxiq-computer/computer/requests.js'
import { mcpServer } from '../products/linxiq-computer/mcp.js'
import { executeCommand } from '../products/linxiq-computer/computer/operations.js'
import { sayingWhy, callDevice } from '../products/linxiq-computer/link-lost.js'

registerHooks({ resolve: (name, context, next) => name === '@local/linxiq-runtime'
  ? { url: `data:text/javascript,${encodeURIComponent('export class ClientModeRuntime {}; export class ClientServerApi {}; export class IdentityStore {}; export class ServerCredentialStore {}; export const loadNodeRtcFactory = 0; export const serverStorageDirectory = () => ""; export { isPathIndependentConnectionRefusal } from ' + JSON.stringify(new URL('../core/runtime/dist/client-runtime-contract.js', import.meta.url).href))}`, shortCircuit: true }
  : next(name, context) })
const { LinkController } = await import('../core/sdk/remote-controller/index.js')
const marker = 'RC35_FIXTURE_OK'
const cmd = process.platform === 'win32' ? `Write-Output ${marker}` : `printf ${marker}`
const delayed = process.platform === 'win32' ? `Start-Sleep -Milliseconds 400; ${cmd}` : `sleep 0.4; ${cmd}`

function fixture() {
  let starts=0, activate
  const active=new Promise(r=>{activate=r})
  const requests=new ToolRequests()
  requests.definitions.set('device_exec', {execute: async (args,{signal})=>{
    starts++
    const running=executeCommand(args,{signal})
    activate()
    return {text:JSON.stringify(await running)}
  }})
  const handler=mcpServer({name:'fixture',version:'1',connector:'computer',tools:()=>[],
    call:(tool,args,options)=>requests.run({requestId:options.requestId,tool:'device_exec',arguments:args},options.signal)})
  return {handler,active,runs:()=>starts}
}
const message=(requestId,command=cmd,extra={},id=1)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'command',arguments:{command,...extra},
  _meta:{'linxiq.com/requestId':requestId}}})
function decoded(reply) {
  assert.equal(reply.error,undefined)
  return JSON.parse(reply.result.content[0].text)
}
test('connection break during command yields explicit interrupted MCP failure cached under same id',async()=>{
  const f=fixture(), ctl=new AbortController()
  const m=message('fixture-break-72',delayed)
  const first=f.handler(m,{signal:sayingWhy(ctl.signal)})
  await f.active; await delay(20); ctl.abort(new Error('fixture connection closed'))
  const reply=await first, result=decoded(reply)
  assert.equal(result.reason,'connection-broke')
  assert.equal(result.stdout.includes(marker),false)
  assert.equal(reply.result.isError,true)
  assert.equal(result.commandOutcome.executionState,'may-have-run')
  assert.equal(result.commandOutcome.retryPolicy,'inspect-before-retry')
  const recovered=await f.handler({...m,id:2})
  assert.equal(recovered.result.isError,true)
  assert.deepEqual(decoded(recovered),result)
  assert.equal(f.runs(),1)
})
test('ordinary successful and nonzero exit retain compatible structured output', async()=>{
  const f=fixture()
  const success=await f.handler(message('fixture-ok-1'))
  const p=decoded(success)
  assert.notEqual(success.result.isError,true); assert.equal(p.exitCode,0);assert.match(p.stdout,new RegExp(marker))
  assert.equal(p.commandOutcome.status,'exited-zero')
  const failed=await f.handler(message('fixture-exit-2','exit 7'))
  const n=decoded(failed)
  assert.notEqual(failed.result.isError,true); assert.equal(n.exitCode,7)
  assert.equal(n.commandOutcome.status,'exited-nonzero')
  assert.equal(n.commandOutcome.executionState,'completed')
})
test('timeout and explicit cancellation are business failures and cannot be misread as completed',async()=>{
  const f=fixture()
  const timed=await f.handler(message('fixture-timeout',delayed,{timeoutMs:20}))
  assert.equal(timed.result.isError,true);assert.equal(decoded(timed).reason,'timeout')
  const ctl=new AbortController(), p=f.handler(message('fixture-cancel',delayed),{signal:ctl.signal})
  await delay(25);ctl.abort(new Error('fixture cancelled'))
  const stopped=await p
  assert.equal(stopped.result.isError,true);assert.equal(decoded(stopped).reason,'cancelled')
})

test('command aborted before process spawn is explicitly not started; malformed or unknown exit is never success', async()=>{
  const ctl=new AbortController(); ctl.abort()
  await assert.rejects(executeCommand({command:cmd},{signal:ctl.signal}),error=>error.code==='COMMAND_NOT_STARTED' && error.requestNotStarted===true)
  const server=execute=>mcpServer({name:'fixture',version:'1',connector:'computer',tools:()=>[],call:execute})
  const pre=await server(()=>{throw Object.assign(new Error('not started'),{code:'COMMAND_NOT_STARTED',requestNotStarted:true})})(message('fixture-not-started'))
  assert.equal(pre.result.isError,true);assert.equal(decoded(pre).commandOutcome.executionState,'not-started')
  const unknown=await server(()=>({text:JSON.stringify({exitCode:null,signal:null,reason:null,stdout:''})}))(message('fixture-unknown-exit'))
  assert.equal(unknown.result.isError,true);assert.equal(decoded(unknown).commandOutcome.code,'COMMAND_RESULT_UNKNOWN')
  const malformed=await server(()=>({text:'unstructured output'}))(message('fixture-malformed'))
  assert.equal(malformed.result.isError,true);assert.equal(decoded(malformed).commandOutcome.executionState,'may-have-run')
})
test('retryOnly parses strict boolean, requires ID, and propagates without inventing a new initial request',async()=>{
  const observed=[]
  const handler=mcpServer({name:'fixture',version:'1',connector:'computer',tools:()=>[],
    call:async(name,args,options)=>{observed.push(options);throw Object.assign(new Error('earlier result no longer available'),{code:'REQUEST_RESULT_EXPIRED'})}})
  const initial=message('fixture-retry-meta')
  initial.params._meta['linxiq.com/retryOnly']=true
  const reply=await handler(initial)
  assert.equal(reply.result.isError,true);assert.equal(decoded(reply).commandOutcome.code,'REQUEST_RESULT_EXPIRED')
  assert.equal(decoded(reply).commandOutcome.executionState,'may-have-run');assert.equal(observed[0].retryOnly,true)
  delete initial.params._meta['linxiq.com/requestId']
  assert.equal((await handler(initial)).result.isError,true)
  initial.params._meta['linxiq.com/retryOnly']='true'
  assert.equal((await handler(initial)).error.code,-32602)
  assert.equal(observed.length,1)
})
test('a completed child is not killed or reclassified while already-produced output drains', async()=>{
  const { EventEmitter }=await import('node:events')
  const { useDesktopLauncher }=await import('../core/sdk/desktop/spawn.js')
  const ctl=new AbortController(), child=new EventEmitter()
  child.stdout=new EventEmitter(); child.stderr=new EventEmitter(); child.exitCode=null;child.signalCode=null;child.pid=123
  let killed=0;child.kill=()=>{killed++}
  const undo=useDesktopLauncher({spawn:()=>child})
  try {
    const pending=executeCommand({command:cmd},{signal:ctl.signal})
    child.stdout.emit('data',Buffer.from(marker))
    child.exitCode=0; child.emit('exit',0,null)
    ctl.abort()
    child.emit('close',0,null)
    const result=await pending
    assert.equal(result.reason,null)
    assert.equal(result.exitCode,0);assert.equal(result.stdout,marker)
    assert.equal(killed,0)
  } finally {undo()}
})

test('notification cancellation is scoped to its actual peer session despite duplicate JSON-RPC IDs',async()=>{
  const inflight = new Map()
  const server=mcpServer({name:'fixture',version:'1',connector:'computer',tools:()=>[],call:(_tool,args,{signal,caller})=>
    new Promise(resolve=>{
      inflight.set(caller.connectionId,{signal,finish:()=>resolve({text:JSON.stringify({exitCode:0,reason:null,signal:null,stdout:args.command})})})
      signal.addEventListener('abort',()=>resolve({text:JSON.stringify({exitCode:null,reason:'cancelled',signal:null,stdout:''})}),{once:true})
    })})
  const peerA={connectionId:'A'},peerB={connectionId:'B'}
  const a=server(message('fixture-peer-a'),{caller:peerA})
  const b=server(message('fixture-peer-b'),{caller:peerB})
  assert.equal(inflight.size,2)
  await server({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1}},{caller:peerA})
  const stopped=await a
  assert.equal(stopped.result.isError,true)
  assert.equal(decoded(stopped).reason,'cancelled')
  assert.equal(inflight.get('B').signal.aborted,false)
  inflight.get('B').finish()
  assert.equal(decoded(await b).exitCode,0)
})
test('oversize escaped command output preserves known exit status and explicitly forbids result-loss replay',async()=>{
  const handler=mcpServer({name:'fixture',version:'1',connector:'computer',tools:()=>[],
    call:()=>({text:JSON.stringify({exitCode:null,reason:'connection-broke',signal:null,stdout:'\0'.repeat(700_000),stderr:''})})})
  const reply=await handler(message('fixture-output-limit'))
  const result=decoded(reply)
  assert.equal(reply.result.isError,true)
  assert.equal(result.commandOutcome.executionState,'may-have-run')
  assert.equal(result.outputOmitted,true)
  assert.equal(result.reason,'connection-broke')
  assert.equal(result.exitCode,null)
})

test('shared local pipe connection loss records whether dispatch may have occurred', async()=>{
  // main is an executable entry point; isolate only the real function against a
  // mock local socket to test connect/close transitions without starting a daemon.
  const {readFileSync}=await import('node:fs')
  const {runInNewContext}=await import('node:vm')
  const {EventEmitter}=await import('node:events')
  const source=readFileSync(new URL('../products/linxiq-computer/main.mjs',import.meta.url),'utf8')
  const match=source.match(/function pipeCall\(method, params, signal, at = baseHome\) \{[\s\S]*?\n\}/)
  assert.ok(match)
  const scenario=async(afterConnect,kind)=>{
    const socket=new EventEmitter()
    let writes=0;socket.write=()=>{writes++};socket.destroy=()=>{}
    const fn=runInNewContext(`(${match[0]})`,{baseHome:'fixture',connectSocket:()=>socket,announcedPipe:()=>'',eachLine:()=>{}})
    const pending=fn('agentLink',{},undefined)
    if(afterConnect)socket.emit('connect')
    if(kind==='close')socket.emit('close')
    else socket.emit('error',Object.assign(new Error('fixture socket ended'),{code:kind}))
    await assert.rejects(pending,e=>e.code==='LINXIQ_HERE_GONE' && e.sent===afterConnect)
    assert.equal(writes,afterConnect?1:0)
  }
  for(const kind of ['ENOENT','ECONNREFUSED','EPIPE','ECONNRESET','close']){
    await scenario(false,kind);await scenario(true,kind)
  }
})
