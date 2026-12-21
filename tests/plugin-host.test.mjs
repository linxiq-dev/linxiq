import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { signPlugin } from '../products/linxiq-computer/plugins/runner.js'
import { createPluginHost } from '../products/linxiq-computer/plugins/host.js'
import { checkPluginPolicy } from '../products/linxiq-computer/plugins/policy.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { createDestinations } from '../products/linxiq-computer/plugins/destinations.js'
import { listenForPluginEvents } from '../products/linxiq-computer/plugins/listen.js'
import { tempFolder } from './temp-folder.mjs'

const peer = {deviceId:'agent'}
const addr = {account_id:'acct',chat_id:'one'}
const rule = { id:'r', pluginId:'demo',name:'message.received',accountId:'acct',chatId:'one',targetId:'peer:agent',includeText:true }
const tools = [
  {name:'demo_query',scope:'query',effect:'read'},
  {name:'demo_send_message',scope:'send',effect:'write'},
]
const message = (method,params={}) => ({jsonrpc:'2.0',id:randomUUID(),method,params})
const request = (action, args = {}) => message('tools/call',{ name:'demo_'+action,arguments:{...addr,...args},_meta:{'linxiq.com/approved':true,'linxiq.com/caller':'spoof'} })
const decode = msg => JSON.parse(msg.result.content[0].text)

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

function setup() {
  const root = tempFolder('linxiq-signed-')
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
    "process.stderr.write('hello from the plugin\\n')",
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
  return {root,file,sourceDir,pkg,key,trust}
}
async function install(admin, fixture) {
  await admin('configure',{file:fixture.file})
  await admin('install',{sourceDir:fixture.sourceDir})
  await admin('route',rule)
  await admin('enable',{id:'demo'})
}
/** A bridge over the real session, whose person answers with `answer(step)`. */
function connected(t, f, answer = () => ({ by: 'web' })) {
  const asked = [], state = { account: 'owner', permitted: true, online: true }
  const bridge = pluginBridge({ session: userPluginSession({ home: f.root }), identity: () => ['test', state.account, 'host'], allowed: () => true,
    freshAllows: async () => state.permitted, isEnabled: () => state.online,
    confirm: async step => { asked.push(step.ask); return answer(step) } })
  t.after(() => bridge.close())
  return { bridge, asked, state, local: (action, params) => bridge.owner({ action, params }),
    call: (action, args, from = 'agent') => bridge.rpc({ deviceId: from }, 'plugin:demo', request(action, args)) }
}
const refuse = message => { throw Object.assign(new Error(message), { code: 'NOT_CONFIRMED' }) }

test('reading needs no question, and an agent asks once before it writes, also for calls made together', async t => {
  const f = setup(), release = Promise.withResolvers()
  const { bridge, asked, local, call } = connected(t, f, () => release.promise)
  await install(local, f)
  assert.deepEqual((await bridge.describe(peer))[0].tools, tools.map(tool => tool.name))
  const read = await call('query')
  assert.equal(decode(read).approved, false)
  assert.equal(decode(read).peer, 'agent')
  assert.equal(read.result.content[0]._meta, undefined)
  assert.equal(asked.length, 0)

  const together = [call('send_message', { text: 'one' }), call('send_message', { text: 'two' })]
  while (!asked.length) await delay(5)
  await delay(20)
  release.resolve({ by: 'web' })
  const [one, two] = await Promise.all(together)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].once, true)
  assert.equal(asked[0].tool, 'demo_send_message')
  assert.deepEqual([decode(one).text, decode(two).text, decode(one).approved], ['one', 'two', true])
  assert.equal(decode(await call('send_message', { text: 'three' })).text, 'three')
  assert.equal(asked.length, 1)
  // Another agent is asked about on its own.
  assert.equal(decode(await call('send_message', {}, 'other')).peer, 'other')
  assert.equal(asked.length, 2)
  assert.deepEqual((await local('status')).writers.map(({ peerId, scopes, by }) => ({ peerId, scopes, by })),
    [{ peerId: 'agent', scopes: ['send'], by: 'web' }, { peerId: 'other', scopes: ['send'], by: 'web' }])

  // Kept over a restart, and asked again once revoked.
  await bridge.disconnect()
  assert.equal(decode(await call('send_message', { text: 'four' })).text, 'four')
  assert.equal(asked.length, 2)
  await local('revoke', { pluginId: 'demo', peerId: 'agent' })
  await assert.rejects(local('revoke', { pluginId: 'demo', peerId: 'agent' }))
  assert.equal(decode(await call('send_message', { text: 'five' })).text, 'five')
  assert.equal(asked.length, 3)
})

test('a write the person did not allow never reaches the plugin, and nothing is kept of it', async t => {
  const f = setup()
  const { asked, local, call } = connected(t, f, () => refuse('本人拒绝了这一步（web）'))
  await install(local, f)
  for (let i = 1; i <= 2; i++) {
    const reply = await call('send_message', { text: 'no' })
    assert.equal(reply.result.isError, true)
    assert.match(reply.result.content[0].text, /本人拒绝/)
    assert.equal(asked.length, i)
  }
  assert.deepEqual((await local('status')).writers, [])
})

test('an answer that comes after the account, the permission or the call itself is gone runs nothing', async t => {
  for (const leave of [state => { state.account = 'different' }, state => { state.permitted = false }]) {
    const f = setup(), answer = Promise.withResolvers()
    const { asked, state, local, call } = connected(t, f, () => answer.promise)
    await install(local, f)
    const waiting = assert.rejects(call('send_message', { text: 'late' }), { code: 'PERMISSION_DENIED' })
    while (!asked.length) await delay(5)
    leave(state)
    answer.resolve({ by: 'web' })
    await waiting
    // The account signed in since gets nothing of it.
    if (state.account === 'different') assert.deepEqual((await local('status')).writers, [])
  }
  const f = setup(), stopped = Promise.withResolvers(), gone = new AbortController()
  const { bridge, asked, local } = connected(t, f, ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { stopped.resolve(); reject(Object.assign(new Error('gone'), { code: 'NOT_CONFIRMED' })) })
  }))
  await install(local, f)
  const call = assert.rejects(bridge.rpc({ ...peer, signal: gone.signal }, 'plugin:demo', request('send_message')), { code: 'PERMISSION_DENIED' })
  while (!asked.length) await delay(5)
  gone.abort()
  await call
  await stopped.promise
  assert.deepEqual((await local('status')).writers, [])
})

test('a newer version of the same publisher keeps what the person decided and asks only about a write it adds', async t => {
  const f = setup()
  const { asked, local, call } = connected(t, f)
  await install(local, f)
  await call('send_message')
  assert.equal(asked.length, 1)
  const publish = (version, more = []) => {
    writeFileSync(join(f.sourceDir, 'plugin.json'), JSON.stringify({ ...f.pkg, version, tools: [...tools, ...more] }))
    signPlugin(f.sourceDir, 'test', f.key)
    return local('install', { sourceDir: f.sourceDir })
  }
  assert.equal((await publish('1.1.0', [{ name: 'demo_erase', scope: 'erase', effect: 'write' }])).kept, true)
  const state = await local('status')
  assert.equal(state.plugins[0].version, '1.1.0')
  assert.equal(state.plugins[0].enabled, true)
  assert.equal(state.rules.length, 1)
  assert.equal(state.writers.length, 1)
  await call('send_message')
  assert.equal(asked.length, 1)
  await call('erase')
  assert.equal(asked.length, 2)
  assert.equal((await local('rollback', { id: 'demo' })).kept, true)
  assert.equal((await local('status')).plugins[0].enabled, true)

  // The same plugin ID from another publisher starts from nothing.
  const other = generateKeyPairSync('ed25519')
  signPlugin(f.sourceDir, 'other', other.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  await local('trust', { keyId: 'other', publicKey: other.publicKey.export({ type: 'spki', format: 'pem' }) })
  assert.equal((await local('install', { sourceDir: f.sourceDir })).kept, undefined)
  const fresh = await local('status')
  assert.equal(fresh.plugins[0].enabled, false)
  assert.deepEqual([fresh.rules, fresh.writers], [[], []])
})

test('a plugin\'s event for an AI company: brought there with what it is, again until it is taken, and shown among what can begin work', async t => {
  const f = setup(), company = '0a1b2c3d-0000-4000-8000-000000000001', taken = []
  let away = true
  const create = given => createPluginHost({ ...given, makeDestinations: plan => createDestinations({ ...plan, routerOptions: { peerLeaseMs: 50 } }) })
  const bridge = pluginBridge({ session: userPluginSession({ home: f.root, create }), identity: () => ['test', 'owner', 'host'], allowed: () => true, freshAllows: async () => true, isEnabled: () => true,
    companies: { list: async () => [{ id: company, name: '示例公司' }], async take(given) { taken.push(given); if (away) { away = false; throw new Error('not now') } } } })
  t.after(() => bridge.close())
  const local = (action, params) => bridge.owner({ action, params })
  await local('configure', { file: f.file }); await local('install', { sourceDir: f.sourceDir }); await local('enable', { id: 'demo' })
  assert.deepEqual(await bridge.companyOffers(company), { events: [], others: ['demo'] })
  await local('route', { ...rule, targetId: `company:${company}` })
  for (let i = 0; i < 500 && taken.length < 2; i++) await delay(20)
  assert.equal(taken.length, 2, 'asked again after it could not be brought'); assert.equal(taken[0].deliveryId, taken[1].deliveryId)
  assert.deepEqual([taken[1].company, taken[1].title, taken[1].event.name, taken[1].event.text], [company, 'demo', 'message.received', 'from fixture'])
  const { events: [offer], others } = await bridge.companyOffers(company)
  assert.deepEqual([offer.plugin, offer.name, offer.of, offer.text, others], ['demo', 'message.received', taken[1].of, true, []])
  // A conversation in whichever account: no event carries the mark of that, so none is asked for.
  await local('route', { ...rule, id: 'any', accountId: '*', targetId: `company:${company}` }); assert.deepEqual((await bridge.companyOffers(company)).events.map(one => one.of), [offer.of, undefined])
  for (let i = 0; i < 100 && (await local('status')).diagnostics.events.delivered !== 1; i++) await delay(20)
  const { pending, delivered } = (await local('status')).diagnostics.events; assert.deepEqual([pending, delivered], [0, 1])
})

test('what a plugin writes to stderr and how it ended is in its log on this computer', async t => {
  const f = setup(), host = createPluginHost({ directory: join(f.root, 'private') })
  t.after(() => host.close())
  await host.start()
  await install(host.admin, f)
  let log
  for (let i = 0; i < 100 && !/hello from the plugin/.test(log?.text ?? ''); i++) { await delay(20); log = await host.admin('logs', { id: 'demo' }) }
  assert.match(log.text, /\[灵栖\] 启动 v1\.0\.0[\s\S]*hello from the plugin/)
  assert.match(log.text, /已就绪/)
  assert.equal(readFileSync(log.file, 'utf8').trim(), log.text)
  await host.admin('disable', { id: 'demo' })
  for (let i = 0; i < 100 && !/已停止/.test(log.text); i++) { await delay(20); log = await host.admin('logs', { id: 'demo' }) }
  assert.match(log.text, /已停止/)
  await assert.rejects(host.admin('logs', { id: 'missing' }))
  await assert.rejects(host.admin('logs', { id: '../demo' }))
})

test('a plugin that is a program of its own runs on this system', { skip: process.platform === 'win32' }, async t => {
  const f = setup(), host = createPluginHost({ directory: join(f.root, 'private') })
  t.after(() => host.close())
  const source = readFileSync(join(f.sourceDir, 'main.mjs'), 'utf8')
  rmSync(join(f.sourceDir, 'main.mjs'))
  // A script with an interpreter line stands in for a compiled program: the system starts either the same way.
  mkdirSync(join(f.sourceDir, 'bin'))
  writeFileSync(join(f.sourceDir, 'bin', 'demo'), `#!${process.execPath}\n` + source.replace("new URL('plugin.json',import.meta.url)", "'../plugin.json'"))
  chmodSync(join(f.sourceDir, 'bin', 'demo'), 0o600)
  writeFileSync(join(f.sourceDir, 'plugin.json'), JSON.stringify({ ...f.pkg, manifestVersion: 2, runtime: 'native', entry: 'bin/demo', platforms: [`${process.platform}-${process.arch}`] }))
  signPlugin(f.sourceDir, 'test', f.key)
  await host.start()
  await host.admin('configure', { file: f.file })
  await host.admin('install', { sourceDir: f.sourceDir })
  await host.admin('enable', { id: 'demo' })
  assert.equal((await host.status()).plugins[0].state, 'ready', (await host.admin('logs', { id: 'demo' })).text)
  assert.equal(decode(await host.rpc('agent', 'plugin:demo', request('query'))).peer, 'agent')
})

test('host to a separate listener to a designated Workspace Agent via the real router, no external traffic', async t => {
  const f=setup()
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
test('invalid and duplicate routes are refused, and the grants of an earlier version are dropped', () => {
  for(const value of [{rules:[rule,rule]},{writers:[{pluginId:'demo',peerId:'agent',scopes:[],at:'2026-12-14T00:00:00Z'}]},{rules:[{...rule,includeText:'yes'}]},
    {rules:[{...rule,targetId:'missing'}]},{enabled:['events']},{trustedKeys:[]},{configs:{demo:'relative'}},{unknown:1}]) {
    assert.throws(()=>checkPluginPolicy(value))
  }
  const old = checkPluginPolicy({ enabled: ['demo'], grants: [{ pluginId: 'demo', peerId: 'agent', accountId: 'acct', chatId: 'one', scopes: ['send'] }],
    bindings: { demo: [{ accountId: 'acct', resourceId: 'one', receiveEvents: false }, { accountId: 'acct', resourceId: 'two', receiveEvents: false, kind: 'owner_composer' }] } })
  assert.equal(old.grants, undefined)
  assert.deepEqual(old.writers, [])
  assert.deepEqual(old.bindings.demo.map(binding => binding.resourceId), ['one'])
})

test('plugin:events returns idle and ack=false cleanly before any plugins are configured', async () => {
  const root = tempFolder('lx-plugin-empty-')
  let enabled = true
  const bridge = pluginBridge({
    session: userPluginSession({ home: root }),
    identity: () => ['test', 'owner', 'host'],
    allowed: () => true,
    freshAllows: async () => true,
    confirm: async () => { throw Error('no prompt') },
    isEnabled: () => enabled,
  })
  try {
    const polled = await bridge.rpc(peer, 'plugin:events', message('events/next', { waitMs: 0 }))
    assert.deepEqual(polled.result, { idle: true })
    const acked = await bridge.rpc(peer, 'plugin:events', message('events/ack', { deliveryId: '00000000-0000-4000-8000-000000000001' }))
    assert.deepEqual(acked.result, { accepted: false })
    await assert.rejects(bridge.rpc({ ...peer, organization: {} }, 'plugin:events', message('events/next', { waitMs: 0 })))
    await assert.rejects(bridge.rpc({ ...peer, assist: {} }, 'plugin:events', message('events/next', { waitMs: 0 })))
    enabled = false
    await assert.rejects(bridge.rpc(peer, 'plugin:events', message('events/next', { waitMs: 0 })))
  } finally {
    await bridge.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the owner can add narrowly typed targets without allowing arbitrary commands in the browser',async t=>{
  const f=setup(),host=createPluginHost({directory:join(f.root,'local')})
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
  const f = setup()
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

test('事件等待按连接取消，早到的取消也不会领取消息，断开后释放等待', async t => {
  const f = setup()
  const host = createPluginHost({ directory:join(f.root,'active') })
  await host.start()
  t.after(()=>host.close())
  await install((action,params)=>host.admin(action,params), f)
  const rpc = (connectionId, request) => host.rpc('agent','plugin:events',request,{connectionId})
  const first = message('events/wait',{plugin:'demo',timeoutMs:3000})
  await rpc('one',message('events/cancel',{requestId:first.id}))
  assert.equal((await rpc('one',first)).result.cancelled,true)
  const request = message('events/wait',{plugin:'demo',timeoutMs:3000})
  const pending = rpc('one',request)
  assert.equal((await rpc('two',message('events/cancel',{requestId:request.id}))).result.cancelled,false)
  assert.equal((await rpc('one',message('events/cancel',{requestId:request.id}))).result.cancelled,true)
  assert.equal((await pending).result.cancelled,true)
  const abandoned = rpc('one',message('events/wait',{plugin:'demo',timeoutMs:3000}))
  await host.peerClosed('agent','one')
  assert.equal((await abandoned).result.cancelled,true)
  const next=await rpc('two',message('events/wait',{plugin:'demo',timeoutMs:3000}))
  assert.equal(next.result.event.text,'from fixture')
  assert.equal((await rpc('two',message('events/ack',{deliveryId:next.result.deliveryId}))).result.accepted,true)
})
