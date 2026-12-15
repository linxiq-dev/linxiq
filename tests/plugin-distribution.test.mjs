import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash, generateKeyPairSync} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {createDistribution,readOnlineCatalog,validateCatalog} from '../products/linxiq-computer/plugins/catalog.js'
import {testReleaseKey} from './release-test-key.mjs'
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
  /** The next version of the plugin, by the same publisher. */
  function release(version) {
    writeFileSync(join(source,'plugin.json'),JSON.stringify({...manifest,version}))
    signPlugin(source,'test',privatePem)
    const name=`sample-${version}.lxp`
    packPlugin(source,join(directory,name))
    const data=readFileSync(join(directory,name))
    return {bytes:data,entry:{...entry,version,file:name,sha256:createHash('sha256').update(data).digest('hex')}}
  }
  return {directory,entry,bytes,source,privatePem,release}
}
function owner(home,distribution,options={}) {
  const bridge=pluginBridge({session:userPluginSession({home,distribution}),identity:()=>['local','user','device'],
    isEnabled:()=>true,allowed:()=>true,freshAllows:async()=>true,confirm:()=>assert.fail(),...options})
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
  const shortDir=join(directory,'plugins',scope.slice(0,20))
  const legacyDir=join(directory,'plugins',scope)
  return existsSync(legacyDir) && !existsSync(shortDir) ? legacyDir : shortDir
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
  const currentDir=existsSync(join(packages,state.current.slice(0,20))) ? join(packages,state.current.slice(0,20)) : join(packages,state.current)
  renameSync(currentDir,join(packages,legacyDigest))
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
    assert.deepEqual(status.writers,[])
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
    const profile=join(data,'publishers',publisher.slice(0,20),entry.id)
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

/** A server's signed list of plugins, as scripts/plugin-catalog.mjs and sign-release.mjs publish it. */
function published(plugins, issuedAt, key = testReleaseKey('catalog-test')) {
  return { key, text: JSON.stringify(key.signManifest({ kind: 'linxiq-plugins', issuedAt, plugins })) }
}

test('a newer version published on the server is installed with one click and keeps what the person decided', async t => {
  const f = fixture(t), { directory, entry, bytes } = f
  const server = 'https://plugins.example.test', requests = []
  let online = published([entry], '2026-12-14T00:00:00Z'), files = { [entry.file]: bytes }, down = false, at = Date.now()
  const { key } = online
  const distribution = createDistribution({ folder: join(directory, 'none'), entries: [], releaseKeys: key.keys, now: () => at, request: async url => {
    const { origin, pathname } = new URL(url)
    requests.push(pathname)
    assert.equal(origin, server)
    if (down) throw new Error('offline')
    const name = pathname.replace('/api/v1/resources/linxiq-plugins/current/', '')
    return name === 'catalog.json' ? new Response(online.text) : files[name] ? new Response(files[name]) : new Response('', { status: 404 })
  } })
  const { invoke, close } = owner(directory, distribution, { server: () => server })
  const reread = () => { at += 10 * 60_000; return invoke('catalog') }
  try {
    assert.deepEqual((await invoke('catalog')).items.map(({ id, available, installed, update }) => ({ id, available, installed, update })), [{ id: 'sample', available: true, installed: false, update: undefined }])
    assert.deepEqual(requests, ['/api/v1/resources/linxiq-plugins/current/catalog.json'])
    await invoke('installCatalog', { id: 'sample' })
    await invoke('enable', { id: 'sample' })
    await invoke('bind', { id: 'sample', resources: [{ accountId: 'acct', resourceId: 'r', receiveEvents: false }] })
    assert.equal((await invoke('catalog')).items[0].installed, true)

    const next = f.release('2.1.0')
    files = { [next.entry.file]: next.bytes }
    online = published([next.entry, { ...next.entry, platform: 'linux-arm64' === next.entry.platform ? 'linux-x64' : 'linux-arm64' }], '2026-12-15T00:00:00Z', key)
    const [offer] = (await reread()).items
    assert.deepEqual([offer.version, offer.update, offer.installed, offer.available], ['2.1.0', true, false, true])
    assert.equal((await invoke('installCatalog', { id: 'sample' })).kept, true)
    const status = await invoke('status')
    assert.deepEqual([status.plugins[0].version, status.plugins[0].enabled, status.plugins[0].state], ['2.1.0', true, 'ready'])

    // An older list, or one nobody signed, changes nothing; and the last good one serves while the server is away.
    const last = online
    for (const bad of [published([entry], '2026-12-14T12:00:00Z', key).text, published([entry], '2026-12-16T00:00:00Z', testReleaseKey('someone-else')).text, '{}']) {
      online = { text: bad }
      assert.equal((await reread()).items[0].version, '2.1.0')
    }
    online = last
    down = true
    const offline = await reread()
    assert.equal(offline.items[0].installed, true)
    assert.match(offline.notice, /没能读取在线插件目录/)
  } finally { await close() }
})

test('a list signed for something else is not a plugin list', () => {
  const key = testReleaseKey('catalog-test')
  const release = JSON.stringify(key.signManifest({ version: '1.0.0', installer: 'a.exe', sha256: '0'.repeat(64) }))
  assert.throws(() => readOnlineCatalog(release, key.keys), /格式不对/)
  assert.deepEqual(readOnlineCatalog(published([], '2026-12-14T00:00:00Z', key).text, key.keys).plugins, [])
})

test('the publishing tool lists a package for each system, replaces the older one, and its signed list is what a client reads', t => {
  const f = fixture(t), catalog = join(f.directory, 'catalog.json'), key = testReleaseKey('catalog-test')
  const publicKey = join(f.directory, 'publisher.pem')
  writeFileSync(publicKey, f.entry.publicKey)
  const tool = (...args) => spawnSync(process.execPath, ['scripts/plugin-catalog.mjs', ...args], { encoding: 'utf8' })
  assert.match(tool('add', catalog, join(f.directory, f.entry.file), publicKey).stderr, /--description/)
  assert.equal(tool('add', catalog, join(f.directory, f.entry.file), publicKey, '--description', 'Single click').status, 0)
  const { entry } = f.release('2.1.0')
  assert.equal(tool('add', catalog, join(f.directory, entry.file), publicKey).status, 0)
  const document = JSON.parse(readFileSync(catalog, 'utf8'))
  assert.deepEqual(document.plugins.map(({ id, version, description, sha256 }) => ({ id, version, description, sha256 })),
    [{ id: 'sample', version: '2.1.0', description: 'Single click', sha256: entry.sha256 }])
  assert.equal(readOnlineCatalog(JSON.stringify(key.signManifest(document)), key.keys).plugins[0].version, '2.1.0')
  assert.match(tool('check', catalog).stdout, /BAD .*签名/)
  // Another publisher's key does not pass for this package's.
  writeFileSync(publicKey, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }))
  assert.notEqual(tool('add', catalog, join(f.directory, entry.file), publicKey).status, 0)
  assert.equal(tool('remove', catalog, 'sample').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(catalog, 'utf8')).plugins, [])
})
