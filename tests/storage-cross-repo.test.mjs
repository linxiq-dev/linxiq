import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,rm,writeFile,readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes,randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { sharedStorage } from '../products/linxiq-computer/storage/index.js'

const remoteRoot=process.env.LINXIQ_REMOTE_TEST_ROOT,museRoot=process.env.LINXIQ_MUSE_TEST_ROOT
const load=(root,path)=>import(pathToFileURL(join(root,path)).href)
test('隔离 Remote、两台客户端和独立 Muse，共用同一索引并只桥接被请求的文件',
  {skip:!remoteRoot||!museRoot,timeout:30000},async t=>{
  const {createRemoteServer}=await load(remoteRoot,'products/remote-server/dist/server.js')
  const {mailbox,registerDeviceWithMail}=await load(remoteRoot,'tests/email-proof.fixture.mjs')
  const {storageClient}=await load(museRoot,'storage.mjs')
  const home=await mkdtemp(join(tmpdir(),'storage-cross-'))
  const email='owner@example.test',password='cross-repo-test', {mails,mailer}=mailbox()
  const key=randomBytes(32).toString('hex')
  const config=join(home,'config.json')
  await writeFile(config,JSON.stringify({bridge:{endpoint:'https://bucket.example.test',bucket:'test',quotaBytes:10485760,
    accessKeyId:'fixture',secretAccessKey:key}}),{mode:0o600})
  const previous=process.env.LINXIQ_STORAGE_CONFIG
  process.env.LINXIQ_STORAGE_CONFIG=config
  const remote=createRemoteServer({account:email,password,dataFile:join(home,'state.json'),publicUrl:'http://127.0.0.1',mailer})
  remote.server.listen(0,'127.0.0.1')
  await once(remote.server,'listening')
  const base='http://127.0.0.1:'+remote.server.address().port
  const real=globalThis.fetch,cloud=new Map(),devices=[]
  let uploads=0
  t.after(async()=>{
    for(const client of devices)await client.stop()
    globalThis.fetch=real
    if(previous===undefined)delete process.env.LINXIQ_STORAGE_CONFIG
    else process.env.LINXIQ_STORAGE_CONFIG=previous
    await remote.close()
    await rm(home,{recursive:true,force:true})
  })
  // Only the external S3 service is simulated. Copy and verification use the real server code.
  globalThis.fetch=async(url,options={})=>{
    const target=new URL(url)
    if(target.hostname!=='bucket.example.test')return real(url,options)
    assert.ok(target.searchParams.has('X-Amz-Signature'))
    assert.ok(!target.href.includes(key))
    assert.ok(!options.headers?.authorization)
    if(options.method==='PUT'){
      const source=options.headers['x-amz-copy-source']
      const bytes=source?cloud.get(source):Buffer.from(await new Response(options.body).arrayBuffer())
      if(!source) uploads++
      cloud.set(target.pathname,bytes)
      return new Response('<CopyObjectResult/>')
    }
    if(options.method==='DELETE'){cloud.delete(target.pathname);return new Response('')}
    return cloud.has(target.pathname)?new Response(cloud.get(target.pathname)):new Response('',{status:404})
  }
  const session=(await (await fetch(base+'/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({email,password})})).json()).token
  async function create(name){
    const device={deviceId:randomUUID(),role:'host',name,platform:'darwin',clientVersion:'0.10.21',identityKey:randomBytes(32).toString('base64url')}
    const cred=await registerDeviceWithMail({base,session,device,source:'linxiq',mails})
    const client=sharedStorage({home:join(home,name),server:()=>base,device:()=>device.deviceId,enabled:()=>true,
      token:async()=>cred.accessToken,files:()=>true,controller:async()=>{throw Error('no direct link')}})
    devices.push(client)
    const started=await client.start()
    assert.ok(started)
    const {engine,http}=started
    await engine.configure({lightBytes:0})
    return {engine,http,client}
  }
  const a=await create('Mac'), b=await create('PC')
  const write=(path,text)=>a.client.tool.own({args:{action:'write',path,baseRev:0,text},options:{caller:{files:true}}})
  await assert.rejects(a.client.tool.own({args:{action:'tree'},options:{caller:{files:false}}}))
  await write('novel/draft/a','first')
  await write('private/secret','private')
  await b.engine.sync()
  assert.equal(uploads,0)
  const pulled=await b.engine.get('novel/draft/a')
  assert.equal(pulled.source,'P4')
  assert.equal(await readFile(pulled.file,'utf8'),'first')
  assert.equal(uploads,1)
  const token=new URL(a.http.open()).hash.slice(1)
  const response=await fetch(a.http.base+'/storage/grant',{method:'POST',headers:{authorization:'Bearer '+token},
    body:JSON.stringify({name:'Muse',workspaceId:'novel',allowedPrefixes:['novel/draft'],maxBytes:1000,write:true,expiresAt:Date.now()+60000})})
  assert.equal(response.status,200)
  const {token:grant}=await response.json()
  const muse=storageClient({server:'https://remote.example.test',grant,request:(url,opts)=>
    fetch(String(url).replace('https://remote.example.test',base),opts)})
  assert.deepEqual((await muse.tree()).items.map(e=>e.path),['novel/draft/a'])
  const dest=join(home,'download')
  await muse.get('novel/draft/a',dest)
  assert.equal(await readFile(dest,'utf8'),'first')
  assert.equal(uploads,1)
  await writeFile(join(home,'answer'),'second')
  const receipt=await muse.put('novel/draft/answer',join(home,'answer'))
  assert.equal(receipt.path,'novel/draft/answer')
  for(let i=0;i<50&&!a.engine.status().items.some(e=>e.path===receipt.path);i++)await delay(50)
  const answer=await a.engine.get(receipt.path)
  assert.equal(answer.source,'P3')
  assert.equal(await readFile(answer.file,'utf8'),'second')
  assert.equal(uploads,2)
})
