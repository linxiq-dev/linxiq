import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { signPlugin } from '../products/linxiq-computer/plugins/runner.js'
import { createPluginHost, checkPluginPolicy } from '../products/linxiq-computer/plugins/host.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { createDestinations } from '../products/linxiq-computer/plugins/destinations.js'
import { listenForPluginEvents } from '../products/linxiq-computer/plugins/listen.js'

const peer = {deviceId:'agent'}
const addr = {account_id:'acct',chat_id:'one'}
const grant = {pluginId:'demo',peerId:'agent',accountId:'acct',chatId:'one',scopes:['query','draft','send']}
const rule = { id:'r', pluginId:'demo',name:'message.received',accountId:'acct',chatId:'one',targetId:'peer:agent',includeText:true }
const tools = [
  {name:'demo_query',scope:'query',effect:'read'},
  {name:'demo_prepare_text',scope:'draft',effect:'read'},
  {name:'demo_send_message',scope:'send',effect:'write'},
]
const message = (method,params={}) => ({jsonrpc:'2.0',id:randomUUID(),method,params})
const request = (action, args = {}) => message('tools/call',{ name:'demo_'+action,arguments:{...addr,...args},_meta:{'linxiq.com/approved':true,'linxiq.com/caller':'spoof'} })
const decode = msg => JSON.parse(msg.result.content[0].text)

test('an interrupted approved write never suggests retrying the operation', async () => {
  let count = 0
  const bridge = pluginBridge({
    identity: () => ['account'], allowed: () => true, isEnabled: () => true,
    freshAllows: async () => true, confirm: async () => {},
    session: async req => {
      if (req.kind === 'preview') return { id:'op', text:'fixture', peerId:'peer', binding:'cap' }
      if (req.kind === 'commit') {
        count++
        throw Object.assign(new Error('sensitive provider detail'), { code:'PLUGIN_TIMEOUT' })
      }
    },
  })
  try {
    await assert.rejects(bridge.owner({action:'approve', params:{id:'op'}}),
      { code:'PLUGIN_WRITE_UNKNOWN', message:/查询原操作编号.*请勿重复/ })
    assert.equal(count, 1)
  } finally { await bridge.close() }
})

test('the final asynchronous policy check does not release old account data after a switch', async () => {
  let account = 'original', checks = 0
  const bridge = pluginBridge({
    session: async () => ({ result: { content: [{ type: 'text', text: 'old account' }] } }),
    identity: () => [account], allowed: () => true, isEnabled: () => true,
    freshAllows: async () => { if (++checks === 2) account = 'different'; return true },
  })
  try {
    await assert.rejects(bridge.rpc(peer, 'plugin:demo', request('query')), { code: 'PERMISSION_DENIED' })
  } finally { await bridge.close() }
})

test('a late local approval preview cannot open a native dialog in the next account', async () => {
  let account = 'original', prompted = false
  const preview = Promise.withResolvers(), requested = Promise.withResolvers()
  const bridge = pluginBridge({
    session: async request => {
      if (request.kind !== 'preview') return undefined
      requested.resolve()
      return preview.promise
    },
    identity: () => [account], allowed: () => true, isEnabled: () => true, freshAllows: async () => true,
    confirm: async () => { prompted = true },
  })
  try {
    const rejected = assert.rejects(bridge.owner({ action:'approve', params:{ id:'prior' } }), { code:'PLUGIN_APPROVAL_STALE' })
    await requested.promise
    account = 'different'
    preview.resolve({ id:'prior', peerId:'agent', text:'old account preview' })
    await rejected
    assert.equal(prompted, false)
  } finally { await bridge.close() }
})
function setup(t) {
  const root = mkdtempSync(join(tmpdir(),'linxiq-signed-'))
  const sourceDir = join(root,'demo')
  mkdirSync(sourceDir)
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const key = privateKey.export({type:'pkcs8',format:'pem'})
  const trust = publicKey.export({type:'spki',format:'pem'})
  const file = join(root,'setup.json')
  writeFileSync(file, JSON.stringify({trustedKeys:{test:trust}}))
  const pkg = {manifestVersion:1,id:'demo',version:'1.0.0',entry:'main.mjs',tools,events:['message.received']}
  writeFileSync(join(sourceDir,'plugin.json'), JSON.stringify(pkg))
  const app = [
    "import {createInterface} from 'node:readline'",
    "import {randomUUID} from 'node:crypto'",
    "import {readFileSync} from 'node:fs'",
    "const emit = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n')",
    "const {tools}=JSON.parse(readFileSync(new URL('plugin.json',import.meta.url)))",
    "const lines=createInterface({input:process.stdin})",
    "lines.on('line',line=>{",
    "const {id,method,params}=JSON.parse(line); if(!method || id===undefined) return",
    "if(method==='initialize')return emit({id,result:{protocolVersion:'2025-06-18',serverInfo:{name:'demo',version:'1'},capabilities:{tools:{}}}})",
    "if(method==='tools/list'){emit({id,result:{tools:tools.map(t=>({name:t.name,description:'test',inputSchema:{type:'object'}}))}});",
    "setTimeout(()=>emit({id:'evt',method:'plugins/emit',params:{eventId:'e-1',name:'message.received',accountId:'acct',chatId:'one',text:'from fixture',timestamp:new Date().toISOString()}}),100);return}",
    "const obj={...params.arguments,operation_id:params.arguments.operation_id??randomUUID(), peer:params._meta['linxiq.com/caller'],approved:params._meta['linxiq.com/approved']}",
    "emit({id,result:{content:[{type:'text',text:JSON.stringify(obj),_meta:{bad:true}}],_meta:{bad:true}}})",
    "})",
  ].join('\n')
  writeFileSync(join(sourceDir,'main.mjs'),app)
  signPlugin(sourceDir,'test',key)
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return {root,file,sourceDir,pkg,key}
}
async function install(admin, fixture) {
  await admin('configure',{file:fixture.file})
  await admin('install',{sourceDir:fixture.sourceDir})
  await admin('grant',grant)
  await admin('route',rule)
  await admin('enable',{id:'demo'})
}
test('signed tool discovery, untrusted metadata, one-time approval and revision changes', async t => {
  const f=setup(t)
  const host=createPluginHost({directory:join(f.root,'private')})
  try {
    await host.start()
    await install(host.admin,f)
    assert.deepEqual(host.description('other'),[])
    assert.deepEqual(host.description('agent')[0]?.tools,tools.map(t=>t.name))
    const rpc = msg=>host.rpc('agent','plugin:demo',msg)
    const reply = await rpc(request('query'))
    assert.equal(decode(reply).approved,false)
    assert.equal(decode(reply).peer,'agent')
    assert.equal(reply.result.content[0]._meta,undefined)
    assert.equal((await rpc(request('query',{chat_id:'two'}))).result.isError,true)
    const draft=decode(await rpc(request('prepare_text',{text:'safe preview'})))
    const send = request('send_message',{operation_id:draft.operation_id})
    assert.equal(decode(await rpc(send)).status,'pending_approval')
    const pending=host.preview(draft.operation_id)
    assert.equal(pending.text,'safe preview')
    await assert.rejects(host.commit({...pending,binding:'changed'}))
    const summary=await host.commit(pending)
    assert.equal(JSON.parse(summary.content[0].text).approved,true)
    await assert.rejects(host.commit(pending))
    assert.equal((await rpc(send)).result.isError,true)
    writeFileSync(join(f.sourceDir,'plugin.json'),JSON.stringify({...f.pkg,version:'1.1.0'}))
    signPlugin(f.sourceDir,'test',f.key)
    await host.admin('install',{sourceDir:f.sourceDir})
    const state=await host.status()
    assert.equal(state.plugins[0].version,'1.1.0')
    assert.equal(state.plugins[0].enabled,false)
    assert.deepEqual(state.grants,[])
    assert.deepEqual(state.rules,[])
    assert.ok(!readFileSync(join(f.root,'private','activity.ndjson'),'utf8').includes('safe preview'))
  } finally { await host.close() }
})
test('host to a separate listener to a designated Workspace Agent via the real router, no external traffic', async t => {
  const f=setup(t)
  const user=userPluginSession({home:f.root})
  const calls=[]
  let isAllowed=true
  const bridge=pluginBridge({session:user,identity:()=>['test','owner','host'],allowed:()=>isAllowed,
    freshAllows:async()=>isAllowed,confirm:async()=>{throw Error('no prompt')},isEnabled:()=>true})
  const abort = new AbortController()
  let listening
  try {
    await install((action,params)=>bridge.owner({action,params}), f)
    assert.deepEqual(await bridge.describe({...peer,assist:{}}),[])
    assert.deepEqual(await bridge.describe({...peer,organization:{}}),[])
    assert.equal((await bridge.describe(peer)).length,1)
    const poll = message('events/next',{waitMs:0})
    await assert.rejects(bridge.rpc({...peer,assist:{}},'plugin:events',poll))
    assert.ok((await bridge.rpc({deviceId:'someone'},'plugin:events',poll)).result.idle)
    const sourceDeviceId = randomUUID()
    const link={mcp:async (source,connector,method,params)=>{
      assert.equal(source,sourceDeviceId)
      const result = await bridge.rpc(peer,connector,message(method,{...params,waitMs:100}))
      return result.result
    }}
    const config={targets:[{type:'workspace-agent',id:'gpt',agentId:'agtch_test',tokenEnv:'TEST_WORK_KEY'}],
      rules:[{...rule,targetId:'gpt'}]}
    listening=listenForPluginEvents({link,sourceDeviceId,config,signal:abort.signal,directory:join(f.root,'listener'),
      createDestinations: opts=>createDestinations({...opts,env:{TEST_WORK_KEY:'token-fixture'},controllerOptions:{
        fetch:async (url,init)=>{
          calls.push({url:String(url),body:JSON.parse(init.body),key:init.headers['idempotency-key']})
          return new Response(JSON.stringify({conversation_url:'https://chatgpt.com/c/fixture'}),{status:202})
        }}})})
    for(let i=0; i<120 && !calls.length;i++)await delay(25)
    assert.equal(calls.length,1)
    assert.match(calls[0].url,/workspace_agents\/agtch_test\/trigger$/)
    assert.match(calls[0].body.input,/from fixture/)
    assert.ok(calls[0].body.conversation_key && calls[0].key)
    isAllowed=false
    assert.deepEqual(await bridge.describe(peer),[])
    await assert.rejects(bridge.rpc(peer,'plugin:demo',request('query')))
    assert.equal((await bridge.owner({action:'status'})).diagnostics.events.delivered,1)
  } finally {abort.abort(); await listening; await bridge.close()}
})
test('invalid and duplicate routes or ambiguous scopes are not an authorisation', () => {
  for(const value of [{rules:[rule,rule]},{grants:[{...grant,accountId:''}]},{rules:[{...rule,includeText:'yes'}]},
    {rules:[{...rule,targetId:'missing'}]},{enabled:['events']},{trustedKeys:[]},{configs:{demo:'relative'}}]) {
    assert.throws(()=>checkPluginPolicy(value))
  }
})

test('the approval decision is local, cannot be replayed after rejection, policy changes or account switch', async t => {
  const f=setup(t)
  const user=userPluginSession({home:f.root})
  let account='owner', permitted=true, online=true, confirmed
  const bridge=pluginBridge({session:user,identity:()=>['test',account,'host'],allowed:()=>true,
    freshAllows:async()=>permitted,confirm:async value=>{confirmed=JSON.parse(value)},isEnabled:()=>online})
  const local=(action,params)=>bridge.owner({action,params})
  const remote=(action,args)=>bridge.rpc(peer,'plugin:demo',request(action,args))
  async function prepare(text) {
    const {operation_id:id}=decode(await remote('prepare_text',{text}))
    assert.equal(decode(await remote('send_message',{operation_id:id})).status,'pending_approval')
    return {id}
  }
  try {
    await install(local,f)
    const rejected=await prepare('refuse')
    await local('reject',rejected)
    await assert.rejects(local('approve',rejected))
    assert.equal(confirmed,undefined)
    await assert.rejects(local('commit',rejected))
    const ok=await prepare('owner checks this body')
    const result=await local('approve',ok)
    assert.equal(JSON.parse(result.content[0].text).approved,true)
    assert.equal(confirmed.text,'owner checks this body')
    assert.equal(confirmed.chatId,'one')
    assert.equal(confirmed.id,ok.id)
    await assert.rejects(local('approve',ok))
    const denied=await prepare('revoked')
    permitted=false
    await assert.rejects(local('approve',denied))
    permitted=true
    online=false; await bridge.pulse()
    assert.deepEqual(await bridge.describe(peer),[])
    online=true; await bridge.pulse()
    await assert.rejects(local('approve',denied))
    account='different'
    assert.deepEqual(await bridge.describe(peer),[])
    assert.equal((await local('status')).plugins.length,0)
  } finally { await bridge.close() }
})

test('the owner can add narrowly typed targets without allowing arbitrary commands in the browser',async t=>{
  const f=setup(t),host=createPluginHost({directory:join(f.root,'local')})
  try {
    await host.start()
    const add=target=>host.admin('target',target)
    await assert.rejects(add({id:'x',type:'codex',executable:'x'}))
    await assert.rejects(add({id:'x',type:'webhook',url:'https://example.invalid'}))
    await assert.rejects(add({id:'x',type:'mcp-events',port:80,tokenEnv:'LINXIQ_WORK_TOKEN'}))
    await add({id:'work',type:'mcp-events',port:17441,tokenEnv:'LINXIQ_WORK_TOKEN'})
    await add({id:'local',type:'codex'})
    await assert.rejects(add({id:'local',type:'codex'}))
    assert.deepEqual((await host.status()).targets,[{id:'work',type:'mcp-events'},{id:'local',type:'codex'}])
    await host.admin('untarget',{id:'work'})
    assert.equal((await host.status()).targets.length,1)
  } finally {await host.close()}
})

test('settingsSet dynamically refreshes exposed tools when a settings-enabled plugin toggles capabilities', async t => {
  const f = setup(t)
  const keys = generateKeyPairSync('ed25519')
  const pub = keys.publicKey.export({ type: 'spki', format: 'pem' })
  const dir = join(f.root, 'pkg-dyn')
  mkdirSync(dir, { recursive: true })
  const manifest = {
    manifestVersion: 2,
    id: 'dyn',
    version: '1.0.0',
    runtime: 'node',
    platforms: [`${process.platform}-${process.arch}`],
    entry: 'index.mjs',
    title: 'Dynamic',
    resources: true,
    settings: true,
    tools: [
      { name: 'dyn_core', scope: 'dyn.core', effect: 'read' },
      { name: 'dyn_extra', scope: 'dyn.extra', effect: 'read' },
    ],
    events: [],
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'index.mjs'), `
    import { createInterface } from 'node:readline'
    let extra = false
    const out = value => process.stdout.write(JSON.stringify(value) + '\\n')
    createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line)
      if (msg.id === undefined) return
      if (msg.method === 'initialize') return out({ jsonrpc:'2.0', id:msg.id, result:{ protocolVersion:'2025-06-18', capabilities:{ tools:{} }, serverInfo:{ name:'dyn', version:'1.0.0' } } })
      if (msg.method === 'plugins/bind') return out({ jsonrpc:'2.0', id:msg.id, result:{ ok:true } })
      if (msg.method === 'tools/list') {
        const list = [{ name:'dyn_core', description:'core', inputSchema:{ type:'object', properties:{} } }]
        if (extra) list.push({ name:'dyn_extra', description:'extra', inputSchema:{ type:'object', properties:{} } })
        return out({ jsonrpc:'2.0', id:msg.id, result:{ tools: list } })
      }
      if (msg.method === 'plugins/settings.set') {
        extra = !!msg.params?.change?.value
        return out({ jsonrpc:'2.0', id:msg.id, result:{ title:'Dynamic', sections:[], sync:{ bindings:[], routes:[] } } })
      }
      out({ jsonrpc:'2.0', id:msg.id, result:{} })
    })
  `)
  signPlugin(dir, 'test-key', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const host = createPluginHost({ directory: join(f.root, 'host-dyn'), builtinKeys: { 'test-key': pub } })
  try {
    await host.start()
    await host.admin('install', { sourceDir: dir })
    await host.admin('enable', { id: 'dyn' })
    const before = (await host.rpc('agent', 'plugin:dyn', message('tools/list'))).result.tools.map(x => x.name)
    assert.deepEqual(before, ['dyn_core'])
    await host.admin('settingsSet', { id: 'dyn', change: { key: 'extra', value: true }, context: {} })
    const after = (await host.rpc('agent', 'plugin:dyn', message('tools/list'))).result.tools.map(x => x.name)
    assert.deepEqual(after, ['dyn_core', 'dyn_extra'])
    await host.admin('settingsSet', { id: 'dyn', change: { key: 'extra', value: false }, context: {} })
    const trimmed = (await host.rpc('agent', 'plugin:dyn', message('tools/list'))).result.tools.map(x => x.name)
    assert.deepEqual(trimmed, ['dyn_core'])
  } finally { await host.close() }
})
