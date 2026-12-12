import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash, generateKeyPairSync} from 'node:crypto'
import {createDistribution,validateCatalog} from '../products/linxiq-computer/plugins/catalog.js'
import {createPluginStore,signPlugin,packPlugin} from '../products/linxiq-computer/plugins/runner.js'
import {userPluginSession,pluginBridge} from '../products/linxiq-computer/plugins/bridge.js'

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'linxiq-catalog-'))
  t.after(()=>rmSync(directory,{recursive:true,force:true,maxRetries:3}))
  const source=join(directory,'source')
  mkdirSync(source)
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const platform=process.platform+'-'+process.arch
  const manifest={manifestVersion:2,id:'sample',title:'Test',entry:'entry.mjs',version:'2.0.0',platforms:[platform],
    runtime:'node',resources:true,tools:[{name:'sample_read',scope:'history.read',effect:'read'}],events:['message.received']}
  writeFileSync(join(source,'plugin.json'),JSON.stringify(manifest))
  writeFileSync(join(source,'entry.mjs'),[
    "import {createInterface} from 'node:readline'",
    "import {readFileSync} from 'node:fs'",
    "import {join} from 'node:path'",
    "const marker=file=>{try{return JSON.parse(readFileSync(file,'utf8')).fixtureMarker??'none'}catch{return 'none'}}",
    "createInterface({input:process.stdin}).on('line',line=>{",
    " const {id,method}=JSON.parse(line); if (id===undefined) return",
    " const result=method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'demo',version:'1'}}",
    " :method==='plugins/resources'?{accounts:[{id:'acct',status:'online',resources:[{id:'r',label:'Chat',kind:'chat'}],",
    "   label:'data '+marker(join(process.env.LINXIQ_PLUGIN_HOME,'fixture-data.json'))+' / config '+marker(process.env.LINXIQ_PLUGIN_CONFIG)}]}",
    " :method==='plugins/bind'?{ok:true}:{tools:[{name:'sample_read',inputSchema:{type:'object'}}]}",
    " process.stdout.write(JSON.stringify({id,jsonrpc:'2.0',result})+'\\n')",
    "})",
  ].join('\n'))
  const privatePem=privateKey.export({type:'pkcs8',format:'pem'})
  signPlugin(source,'test',privatePem)
  const file='sample.lxp'
  packPlugin(source,join(directory,file))
  const bytes=readFileSync(join(directory,file))
  const entry={id:'sample',title:'Test',description:'Single click',version:'2.0.0',
    keyId:'test',publicKey:publicKey.export({type:'spki',format:'pem'}),file,platform,
    sha256:createHash('sha256').update(bytes).digest('hex')}
  return {directory,entry,bytes,source,privatePem}
}
function owner(home,distribution) {
  const bridge=pluginBridge({session:userPluginSession({home,distribution}),identity:()=>['local','user','device'],
    isEnabled:()=>true,allowed:()=>true,freshAllows:async()=>true,confirm:()=>assert.fail()})
  return { invoke:(action,params={})=>bridge.owner({action,params}),close:()=>bridge.close() }
}
test('new device can install a bundled package, enable and bind without policy files or commands in the plugin',async t=>{
  const {directory,entry}=fixture(t)
  const {invoke,close}=owner(directory,createDistribution({folder:directory,entries:[entry],request:()=>assert.fail()}))
  try {
    const list=await invoke('catalog')
    assert.equal(list.items[0].available,true)
    assert.equal(list.items[0].installed,false)
    assert.ok(!JSON.stringify(list).includes('PUBLIC KEY'))
    await assert.rejects(invoke('installCatalog',{id:'unknown'}))
    await invoke('installCatalog',{id:'sample'})
    assert.equal((await invoke('catalog')).items[0].installed,true)
    assert.equal((await invoke('status')).plugins[0].enabled,false)
    await invoke('enable',{id:'sample'})
    assert.equal((await invoke('status')).plugins[0].state,'ready')
    const discovered=await invoke('resources',{id:'sample'})
    assert.equal(discovered.accounts[0].resources[0].id,'r')
    const resources=[{accountId:'acct',resourceId:'r',receiveEvents:false}]
    await invoke('bind',{id:'sample',resources})
    assert.deepEqual((await invoke('resources',{id:'sample'})).bindings,resources)
    await invoke('remove',{id:'sample'})
    assert.equal((await invoke('catalog')).items[0].installed,false)
  } finally { await close() }
})
test('the catalog rejects changed contents and dangerous paths, and checks the exact plugin and version',async t=>{
  const {directory,entry}=fixture(t)
  for (const bad of [{file:'../asset.lxp'},{url:'http://example.invalid'},{url:'https://example.invalid/?token=x'},{publicKey:'private'},{id:'../../path'}]) {
    assert.throws(()=>validateCatalog([{...entry,...bad}]))
  }
  for(const bad of [{sha256:'0'.repeat(64)},{version:'3.0.0'},{id:'different'}]) {
    const {invoke,close}=owner(directory,createDistribution({folder:directory,entries:[{...entry,...bad}]}))
    try {
      await assert.rejects(invoke('installCatalog',{id:bad.id??entry.id}))
      assert.equal((await invoke('status')).plugins.length,0)
    } finally {await close()}
  }
})
test('a remote package is retrieved only after a local selection, and requires both pins',async t=>{
  const {directory,entry,bytes}=fixture(t)
  let called=0
  const distribution=createDistribution({folder:join(directory,'not-installed'),entries:[{...entry,url:'https://example.invalid/package.lxp'}],
    request:async (url,init)=>{assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');called++;return new Response(bytes)}})
  const {invoke,close}=owner(directory,distribution)
  try{
    assert.equal((await invoke('catalog')).items[0].available,true)
    assert.equal(called,0)
    await invoke('installCatalog',{id:entry.id})
    assert.equal(called,1)
  }finally{await close()}
})

function resign({directory,entry,source}, keyId) {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const file='replacement.lxp'
  const output=join(directory,file)
  signPlugin(source,keyId,privateKey.export({type:'pkcs8',format:'pem'}))
  packPlugin(source,output)
  return {...entry,file,keyId,publicKey:publicKey.export({type:'spki',format:'pem'}),
    sha256:createHash('sha256').update(readFileSync(output)).digest('hex')}
}

function accountDirectory(directory) {
  const scope=createHash('sha256').update(JSON.stringify(['local','user','device'])).digest('hex')
  return join(directory,'plugins',scope)
}

function createLegacyPaths(directory,id) {
  const home=join(directory,'data',id), configDir=join(directory,'config')
  mkdirSync(home,{recursive:true})
  mkdirSync(configDir,{recursive:true})
  const history=join(home,'fixture-data.json'), config=join(configDir,id+'.json')
  writeFileSync(history,'{"fixtureMarker":"legacy history"}')
  writeFileSync(config,'{"fixtureMarker":"legacy default"}')
  return {history,config}
}

test('a replaced built-in signing key allows settings to open and a deliberate same-version update',async t=>{
  const old=fixture(t)
  const {directory,entry,source}=old
  const makeOwner=(item)=>owner(directory,createDistribution({folder:directory,entries:[item],request:()=>assert.fail('unexpected network request')}))
  const prior=makeOwner(entry)
  const binding={accountId:'acct',resourceId:'r',receiveEvents:true}
  const peerId='fixture-controller'
  try {
    await prior.invoke('installCatalog',{id:entry.id})
    await prior.invoke('enable',{id:entry.id})
    await prior.invoke('bind',{id:entry.id,resources:[binding]})
    await prior.invoke('grant',{pluginId:entry.id,peerId,accountId:'acct',chatId:'r',scopes:['history.read']})
    await prior.invoke('route',{id:'fixture-route',pluginId:entry.id,name:'message.received',accountId:'acct',chatId:'r',
      targetId:`peer:${peerId}`,includeText:false})
    assert.equal((await prior.invoke('catalog')).items[0].installed,true)
  } finally { await prior.close() }

  // Mimic the revision path used before signatures were included in revision IDs.
  const data=accountDirectory(directory)
  const policyPath=join(data,'policy.json'), oldConfig=join(directory,'old-config.json')
  const policy=JSON.parse(readFileSync(policyPath,'utf8'))
  writeFileSync(oldConfig,'{"fixtureMarker":"explicit legacy config"}')
  writeFileSync(policyPath,JSON.stringify({...policy,configs:{[entry.id]:oldConfig}}))
  const legacyPaths=createLegacyPaths(data,entry.id)
  const storeDir=join(data,'installed')
  const statePath=join(storeDir,'state',`${entry.id}.json`)
  const {legacyPublisher: _legacy, ...state}=JSON.parse(readFileSync(statePath,'utf8'))
  const signature=JSON.parse(readFileSync(join(source,'plugin.signature.json'),'utf8'))
  const legacyDigest=createHash('sha256').update(JSON.stringify({formatVersion:1,keyId:signature.keyId,files:signature.files})).digest('hex')
  const packages=join(storeDir,'packages',entry.id)
  renameSync(join(packages,state.current),join(packages,legacyDigest))
  writeFileSync(statePath,JSON.stringify({...state,current:legacyDigest}))
  const legacyStore=createPluginStore({directory:storeDir,trustedKeys:{[entry.keyId]:entry.publicKey}})
  assert.equal(legacyStore.matchesArchive(entry.id,entry.sha256),true)
  assert.equal(legacyStore.resolve(entry.id).manifest.version,entry.version)
  assert.equal(legacyStore.resolve(entry.id).usesLegacyPaths,true)

  const replacement=resign(old,entry.keyId)
  assert.notEqual(replacement.sha256,entry.sha256)
  const upgraded=makeOwner(replacement)
  try {
    const status=await upgraded.invoke('status')
    assert.equal(status.running,true)
    assert.ok(status.plugins.every(plugin=>plugin.enabled===false))
    assert.deepEqual(status.grants,[])
    assert.deepEqual(status.rules,[])
    assert.equal((await upgraded.invoke('catalog')).items[0].available,true)
    assert.equal((await upgraded.invoke('catalog')).items[0].installed,false)
    await assert.rejects(upgraded.invoke('install',{sourceDir:join(directory,entry.file)}),/signature/i)
    await upgraded.invoke('installCatalog',{id:entry.id})
    const newState=JSON.parse(readFileSync(statePath,'utf8'))
    assert.notEqual(newState.current,legacyDigest)
    assert.equal(newState.previous,null)
    assert.deepEqual(JSON.parse(readFileSync(policyPath,'utf8')).configs,{})
    assert.equal(readFileSync(oldConfig,'utf8'),'{"fixtureMarker":"explicit legacy config"}')
    assert.equal((await upgraded.invoke('catalog')).items[0].installed,true)
    assert.equal((await upgraded.invoke('status')).plugins[0].enabled,false)
    await upgraded.invoke('enable',{id:entry.id})
    const found=await upgraded.invoke('resources',{id:entry.id})
    assert.deepEqual(found.bindings,[])
    assert.equal(found.accounts[0].label,'data none / config none')
    assert.equal(readFileSync(legacyPaths.history,'utf8'),'{"fixtureMarker":"legacy history"}')
    assert.equal(readFileSync(legacyPaths.config,'utf8'),'{"fixtureMarker":"legacy default"}')
    const {publisher,usesLegacyPaths}=createPluginStore({directory:storeDir,trustedKeys:{[replacement.keyId]:replacement.publicKey}}).resolve(entry.id)
    assert.equal(usesLegacyPaths,false)
    const profile=join(data,'publishers',publisher,entry.id)
    writeFileSync(join(profile,'data','fixture-data.json'),'{"fixtureMarker":"isolated history"}')
    writeFileSync(join(profile,'config.json'),'{"fixtureMarker":"isolated default"}')
    assert.equal((await upgraded.invoke('resources',{id:entry.id})).accounts[0].label,'data isolated history / config isolated default')
  } finally { await upgraded.close() }
})

test('a verified legacy publisher keeps its data and default config across update, rollback and reinstall',async t=>{
  const {directory,entry,source,privatePem}=fixture(t)
  const makeOwner=item=>owner(directory,createDistribution({folder:directory,entries:[item],request:()=>assert.fail('unexpected network request')}))
  const original=makeOwner(entry)
  try { await original.invoke('installCatalog',{id:entry.id}) } finally { await original.close() }

  const data=accountDirectory(directory), storeDir=join(data,'installed')
  const statePath=join(storeDir,'state',`${entry.id}.json`)
  const {legacyPublisher: _legacy,...oldState}=JSON.parse(readFileSync(statePath,'utf8'))
  writeFileSync(statePath,JSON.stringify(oldState))
  const legacyPaths=createLegacyPaths(data,entry.id)
  const store=createPluginStore({directory:storeDir,trustedKeys:{[entry.keyId]:entry.publicKey}})
  const {publisher}=store.resolve(entry.id)
  const previous=makeOwner(entry)
  const label='data legacy history / config legacy default'
  try {
    await previous.invoke('enable',{id:entry.id})
    assert.equal((await previous.invoke('resources',{id:entry.id})).accounts[0].label,label)
    assert.equal(JSON.parse(readFileSync(statePath,'utf8')).legacyPublisher,publisher)
  } finally { await previous.close() }

  const version='2.0.1', file='same-publisher-update.lxp'
  const manifestPath=join(source,'plugin.json')
  writeFileSync(manifestPath,JSON.stringify({...JSON.parse(readFileSync(manifestPath,'utf8')),version}))
  signPlugin(source,entry.keyId,privatePem)
  packPlugin(source,join(directory,file))
  const sha256=createHash('sha256').update(readFileSync(join(directory,file))).digest('hex')
  const updated=makeOwner({...entry,version,file,sha256})
  try {
    await updated.invoke('installCatalog',{id:entry.id})
    assert.equal(store.resolve(entry.id).publisher,publisher)
    assert.equal(store.resolve(entry.id).usesLegacyPaths,true)
    await updated.invoke('enable',{id:entry.id})
    assert.equal((await updated.invoke('resources',{id:entry.id})).accounts[0].label,label)
    await updated.invoke('rollback',{id:entry.id})
    await updated.invoke('enable',{id:entry.id})
    assert.equal((await updated.invoke('resources',{id:entry.id})).accounts[0].label,label)
    await updated.invoke('remove',{id:entry.id})
    assert.deepEqual(store.list(),[])
    assert.equal(store.resolve(entry.id),null)
    assert.equal(JSON.parse(readFileSync(statePath,'utf8')).legacyPublisher,publisher)
    await updated.invoke('installCatalog',{id:entry.id})
    await updated.invoke('enable',{id:entry.id})
    assert.equal((await updated.invoke('resources',{id:entry.id})).accounts[0].label,label)
    assert.equal(readFileSync(legacyPaths.history,'utf8'),'{"fixtureMarker":"legacy history"}')
    assert.equal(readFileSync(legacyPaths.config,'utf8'),'{"fixtureMarker":"legacy default"}')
  } finally { await updated.close() }
})

test('the catalog compares verified archive bytes even when both versions have trusted publishers',async t=>{
  const old=fixture(t)
  const {directory,entry}=old
  const replacement=resign(old,'renamed-release-key')
  const storeDir=join(directory,'side-store')
  const store=createPluginStore({directory:storeDir,
    trustedKeys:{[entry.keyId]:entry.publicKey,[replacement.keyId]:replacement.publicKey}})
  const previous=join(directory,entry.file), next=join(directory,replacement.file)
  store.install(previous)
  const current=store.inspect(previous,{receipt:true})
  assert.equal(store.samePublisher(entry.id,previous,current.digest),true)
  assert.equal(store.samePublisher(entry.id,next,current.digest),false)
  assert.throws(()=>store.install(next,{expectedId:entry.id,expectedDigest:current.digest}),{code:'PLUGIN_SOURCE_CHANGED'})
  const catalog=createDistribution({folder:directory,entries:[replacement]})
  const host={status:async()=>({plugins:store.list()}),matchesCatalog:(...args)=>store.matchesArchive(...args)}
  assert.equal((await catalog.list(host)).items[0].installed,false)
  store.install(next)
  assert.equal(store.canRollback(entry.id),false)
  assert.equal((await catalog.list(host)).items[0].installed,true)
  const stateFile=join(storeDir,'state',`${entry.id}.json`)
  const latest=JSON.parse(readFileSync(stateFile,'utf8'))
  writeFileSync(stateFile,JSON.stringify({...latest,previous:current.digest}))
  assert.equal(store.canRollback(entry.id),false)
  assert.throws(()=>store.rollback(entry.id),/switch publishers/)
})
