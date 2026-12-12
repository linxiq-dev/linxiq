import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash, generateKeyPairSync} from 'node:crypto'
import {createDistribution,validateCatalog} from '../products/linxiq-computer/plugins/catalog.js'
import {signPlugin,packPlugin} from '../products/linxiq-computer/plugins/runner.js'
import {userPluginSession,pluginBridge} from '../products/linxiq-computer/plugins/bridge.js'

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'linxiq-catalog-'))
  t.after(()=>rmSync(directory,{recursive:true,force:true,maxRetries:3}))
  const source=join(directory,'source')
  mkdirSync(source)
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const platform=process.platform+'-'+process.arch
  const manifest={manifestVersion:2,id:'sample',title:'Test',entry:'entry.mjs',version:'2.0.0',platforms:[platform],
    runtime:'node',resources:true,tools:[],events:[]}
  writeFileSync(join(source,'plugin.json'),JSON.stringify(manifest))
  writeFileSync(join(source,'entry.mjs'),[
    "import {createInterface} from 'node:readline'",
    "createInterface({input:process.stdin}).on('line',line=>{",
    " const {id,method}=JSON.parse(line); if (id===undefined) return",
    " const result=method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'demo',version:'1'}}",
    " :method==='plugins/resources'?{accounts:[{id:'acct',label:'Me',status:'online',resources:[{id:'r',label:'Chat',kind:'chat'}]}]}",
    " :method==='plugins/bind'?{ok:true}:{tools:[]}",
    " process.stdout.write(JSON.stringify({id,jsonrpc:'2.0',result})+'\\n')",
    "})",
  ].join('\n'))
  signPlugin(source,'test',privateKey.export({type:'pkcs8',format:'pem'}))
  const file='sample.lxp'
  packPlugin(source,join(directory,file))
  const bytes=readFileSync(join(directory,file))
  const entry={id:'sample',title:'Test',description:'Single click',version:'2.0.0',
    keyId:'test',publicKey:publicKey.export({type:'spki',format:'pem'}),file,platform,
    sha256:createHash('sha256').update(bytes).digest('hex')}
  return {directory,entry,bytes}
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
