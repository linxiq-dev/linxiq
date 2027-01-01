import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolRequests, RESULT_LIMIT } from '../products/linxiq-computer/computer/requests.js'
import { createConnectors } from '../products/linxiq-computer/connectors.js'

function fixture() {
  let time = 0, effects = 0
  const req = new ToolRequests({ now: () => time })
  req.definitions.set('command', {execute: async args => ({text: JSON.stringify({args, effects: ++effects})})})
  req.definitions.set('other', {execute: async () => ({text: String(++effects)})})
  const packet = (id, args = {command:'synthetic'}) => ({requestId: id, tool:'command', arguments:args})
  return {req, packet, advance: n => {time += n}, effects: () => effects}
}

test('receiver joins concurrent same-ID and rejects a changed tool or args while preserving original result', async () => {
  const {req, packet, effects} = fixture()
  const first = packet('receipt-01', {command:'one', x:{b:2,a:1}})
  const [a,b]=await Promise.all([req.run(first), req.run(packet('receipt-01',{x:{a:1,b:2},command:'one'}))])
  assert.deepEqual(a,b)
  assert.equal(effects(),1)
  await assert.rejects(req.run(packet('receipt-01',{command:'changed'})),{code:'REQUEST_ID_CONFLICT'})
  await assert.rejects(req.run({...first,tool:'other'}),{code:'REQUEST_ID_CONFLICT'})
  assert.deepEqual(await req.run({...first,retryOnly:true}),a)
  assert.equal(effects(),1)
})

test('receiver never executes a retry-only request if it has no retained result, even on a fresh ledger', async () => {
  const {req,packet,effects}=fixture()
  await assert.rejects(req.run({...packet('receipt-02'),retryOnly:true}),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(effects(),0)
  // A legitimate initial submission still executes.
  await req.run(packet('receipt-03'))
  assert.equal(effects(),1)
})

test('capacity eviction and result TTL leave safety tombstones for old clients, retry-only remains closed after tombstone TTL', async () => {
  const {req,packet,advance,effects}=fixture()
  const first=packet('receipt-old')
  await req.run(first)
  for(let i=1;i<RESULT_LIMIT;i++) await req.run(packet('receipt-'+String(i).padStart(3,'0')))
  advance(31_000)
  await req.run(packet('receipt-new')) // evicts the oldest result
  assert.equal(req.results.has(first.requestId),false)
  const count=effects()
  await assert.rejects(req.run(first),{code:'REQUEST_RESULT_EXPIRED'})
  await assert.rejects(req.run({...first,retryOnly:true}),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(effects(),count)
  advance(121_000)
  const newer=packet('receipt-new')
  await assert.rejects(req.run(newer),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(effects(),count)
  advance(31*60_000)
  await assert.rejects(req.run({...first,retryOnly:true}),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(effects(),count)
})

test('command cancelled before definition never executes and reports not-started distinctly', async () => {
  const {req,packet,effects}=fixture()
  const ctl=new AbortController();ctl.abort(new Error('synthetic cancellation'))
  const call=packet('receipt-cancel')
  await assert.rejects(req.run(call,ctl.signal),e=>e.code==='COMMAND_NOT_STARTED'&&e.requestNotStarted===true)
  await assert.rejects(req.run({...call,retryOnly:true}),e=>e.code==='COMMAND_NOT_STARTED'&&e.requestNotStarted===true)
  assert.equal(effects(),0)
})

test('connector entry point scopes ordinary caller IDs, joins reconnect and refuses changed parameters', async t => {
  const root=await mkdtemp(join(tmpdir(),'linxiq-ledger-fixture-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const x=join(root,'one.txt'), y=join(root,'two.txt')
  await writeFile(x,'synthetic-one'); await writeFile(y,'synthetic-two')
  const {call}=createConnectors({files:true})
  const args={action:'read',path:x}
  const id='synthetic-call-id'
  const a=await call('computer','files',args,{requestId:id,caller:{deviceId:'verified-agent-one'}})
  const b=await call('computer','files',{action:'read',path:y},{requestId:id,caller:{deviceId:'verified-agent-two'}})
  assert.match(a.text,/synthetic-one/)
  assert.match(b.text,/synthetic-two/)
  const same=await call('computer','files',args,{requestId:id,caller:{deviceId:'verified-agent-one'},retryOnly:true})
  assert.equal(same.text,a.text)
  await assert.rejects(call('computer','files',{action:'read',path:y},{requestId:id,caller:{deviceId:'verified-agent-one'}}),{code:'REQUEST_ID_CONFLICT'})
  await assert.rejects(call('computer','files',args,{requestId:id,caller:{deviceId:'verified-agent-three'},retryOnly:true}),{code:'REQUEST_RESULT_EXPIRED'})
})

test('history admission fails closed at bounded capacity without evicting live receipts', async () => {
  let time=0, performed=0
  const req=new ToolRequests({ now:()=>time, historyLimit:2 })
  req.definitions.set('command',{execute:async()=>({text:String(++performed)})})
  const action=id=>({requestId:id,tool:'command'})
  await req.run(action('history-1')); await req.run(action('history-2'))
  time=121_000
  await assert.rejects(req.run(action('history-3')),{code:'REQUEST_LEDGER_FULL'})
  await assert.rejects(req.run(action('history-1')),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(performed,2)
  time+=31*60_000
  await req.run(action('history-3'))
  await assert.rejects(req.run({...action('history-1'),retryOnly:true}),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(performed,3)
})

test('recovery cannot execute connector branches that bypass the result ledger', async () => {
  let actual=0
  const {call}=createConnectors({
    canvas:{call:async()=>{actual++; return {text:'synthetic'}},note:async()=>{actual++;return {text:'synthetic'}}}
  })
  const options={requestId:'synthetic-canvas',caller:{deviceId:'fixture-controller'},retryOnly:true}
  await assert.rejects(call('computer','canvas',{text:'synthetic'},options),{code:'REQUEST_RESULT_EXPIRED'})
  assert.equal(actual,0)
  await call('computer','canvas',{text:'synthetic'},{...options,retryOnly:false})
  assert.equal(actual,1)
})


test('ledger emits only wire correlation, fixed category and outcome, not parameters or identities', async () => {
  const events=[]
  const req=new ToolRequests({audit:fields=>events.push(fields)})
  req.definitions.set('command',{execute:async()=>({text:'private-synthetic-result'})})
  const call={requestId:'private-receipt-id',requestTag:'0123456789abcdef',tool:'command',arguments:{command:'private-synthetic-command'}}
  await req.run(call)
  await req.run({...call,retryOnly:true})
  await assert.rejects(req.run({...call,arguments:{command:'private-changed'}}),{code:'REQUEST_ID_CONFLICT'})
  await assert.rejects(req.run({...call,requestId:'missing-receipt-id',retryOnly:true}),{code:'REQUEST_RESULT_EXPIRED'})
  assert.deepEqual(events.map(e=>e.decision),['miss','hit','conflict','retry-miss'])
  assert.ok(events.every(e=>e.requestTag===call.requestTag&&e.tool==='command'&&Object.keys(e).length===3))
  assert.ok(!JSON.stringify(events).includes('private'))
})
