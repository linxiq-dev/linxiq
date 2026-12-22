import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,readFile,writeFile,rm,symlink,mkdir,realpath,readdir,rename,utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { storageEngine,keyOf } from '../products/linxiq-computer/storage/sync.js'
import { storageHttp } from '../products/linxiq-computer/storage/http.js'
import { desktopMirror } from '../products/linxiq-computer/storage/mirror.js'
import { directServices,servicePeerHost } from '../products/linxiq-computer/storage/service-peer.js'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { abilityOf } from '../products/linxiq-computer/agent-scopes.js'
import { useDesktopLauncher } from '../core/sdk/desktop/spawn.js'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
async function fixture(t,peers={},options={}) {
  const home=await mkdtemp(join(tmpdir(),'storage-')),stop=new AbortController()
  const items=new Map()
  const tree=()=>({device:'me',workspace:'account',seq:items.size,items:[...items.values()],reset:true,tier:'bridge',wanted:[]})
  const api=async(op,data)=>{
    if(op==='tree')return tree()
    if(op==='put') {
      const row={...data,rev:items.size+1,pin:[],replicas:['me']}
      items.set(data.path,row)
      return row
    }
    if(op==='edit') {
      const row=items.get(data.path)
      if(data.action==='release') throw Error('不能释放唯一副本')
      if(data.action==='delete') row.deletedAt=Date.now()
      if(data.action==='cache') row.replicas.push('me')
      return row
    }
    throw Error('unexpected '+op)
  }
  const engine=await storageEngine({home,api,connect:async id=>({client:peers[id]}),initial:tree(),signal:stop.signal,system:options.system})
  const http=await storageHttp({engine,api,desktop:options.desktop})
  t.after(async()=>{stop.abort();http.close();await engine.close();await rm(home,{recursive:true,force:true})})
  const send=(path,opts={})=>fetch(http.base+'/storage/'+path,{...opts,headers:{authorization:'Bearer '+http.token,...opts.headers}})
  return {engine,items,http,send,home}
}
test('本机 HTTP 认证、版本、Range、SSE、目录双向同步和链接防护',{timeout:10000},async t=>{
  const {engine,http,send,items,home}=await fixture(t)
  assert.equal((await fetch(http.base+'/storage/tree')).status,401)
  assert.equal((await send('tree',{headers:{origin:'https://other.test'}})).status,403)
  assert.equal((await send('file/book/a',{method:'PUT',body:'abc'})).status,428)
  const reader=(await send('events')).body.getReader()
  await reader.read()
  const result=await send('file/book/a',{method:'PUT',body:'abc',headers:{'x-base-rev':'0'}})
  assert.equal(result.status,200)
  assert.match(Buffer.from((await reader.read()).value).toString(),/book\/a/)
  await reader.cancel()
  const partial=await send('file/book/a',{headers:{range:'bytes=1-2'}})
  assert.equal(partial.status,206)
  assert.equal(await partial.text(),'bc')
  await engine.sync()
  const target=join(engine.status().settings.root,'book','a')
  assert.equal(await readFile(target,'utf8'),'abc')
  await rm(engine.objects.filename(sha('abc')))
  assert.equal((await engine.get('book/a')).source,'P0')
  await writeFile(target,'updated')
  await engine.sync()
  assert.equal(items.get('book/a').sha256,sha('updated'))
  await rm(target)
  await engine.sync()
  assert.ok(items.get('book/a').deletedAt)
  await symlink(home,join(engine.status().settings.root,'link'),process.platform==='win32'?'junction':'dir')
  await send('file/link/escape',{method:'PUT',body:'abc',headers:{'x-base-rev':'0'}})
  await engine.sync()
  await assert.rejects(readFile(join(home,'escape')))
  assert.throws(()=>keyOf('x/../y'))
  assert.equal(abilityOf('link.mcp',{connector:'computer',message:{method:'tools/call',params:{name:'storage'}}}),'files')
})
test('优先局域网，拒绝中继，校验失败回退 P2P，后续命中缓存',async t=>{
  const expected=Buffer.from('verified')
  const attempts=[]
  const peer=mode=>({getStats:()=>({mode}),rpc:async method=>{
    if(method==='storage.manifest.sync')return {available:true}
    attempts.push(mode)
    return {data:(mode==='LAN'?Buffer.from('bad'):expected).toString('base64')}
  }})
  const {engine,items}=await fixture(t,{lan:peer('LAN'),p2p:peer('P2P'),relay:peer('Relay')})
  await engine.configure({lightBytes:0})
  items.set('book/a',{path:'book/a',rev:1,size:expected.length,sha256:sha(expected),pin:[],replicas:['relay','p2p','lan']})
  await engine.sync()
  assert.equal((await engine.get('book/a')).source,'P2')
  assert.deepEqual(attempts,['LAN','P2P'])
  assert.equal((await engine.get('book/a')).source,'P0')
})
test('同账号直连通过真实网关传送 HTTP、SSE、WebSocket，拒绝中继及撤权',{timeout:15000},async t=>{
  const app=createServer((req,res)=>{
    if(req.url==='/events'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: hi\n\n');return}
    res.end('ok '+req.url)
  })
  app.on('upgrade',(req,socket)=>{
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.on('error',()=>{});socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n')
    socket.write(Buffer.from([129,2,111,107]))
    socket.on('data',()=>socket.end())
  })
  app.listen(0,'127.0.0.1')
  await once(app,'listening')
  const service={id:'s1',user:'owner',host:'app.example.test',device:'other',version:2,active:true,target:new URL('http://127.0.0.1:'+app.address().port)}
  const gateway=createGateway({edgeKey:()=>null,route:()=>service})
  const lifetime=new AbortController()
  const peer={mode:'LAN',deviceId:'here',connectionId:'1',signal:lifetime.signal}
  const lookup=async()=>service
  const handle=servicePeerHost({authorize:async()=>service.user,lookup,open:gateway.peer,device:()=>service.device})
  const client={getStats:()=>({mode:peer.mode}),rpc:(_,data)=>handle(data,peer)}
  const proxy=directServices({connect:async()=>({client}),lookup,enabled:()=>true,device:()=>peer.deviceId})
  t.after(()=>{lifetime.abort();proxy.close();gateway.close();app.closeAllConnections();app.close()})
  const address=await proxy.open('https://app.example.test/hello?a=1')
  assert.match(address,/127.0.0.1:\d+\/s\/s1\//)
  assert.equal(await (await fetch(address)).text(),'ok /hello?a=1')
  const events=await fetch(new URL('/events',address))
  assert.match(Buffer.from((await events.body.getReader().read()).value).toString(),/data: hi/)
  const ws=new WebSocket(address.replace('http:','ws:'))
  const [message]=await once(ws,'message')
  assert.equal(message.data,'ok')
  ws.close()
  service.active=false
  gateway.revoke('s1')
  assert.equal((await fetch(address)).status,502)
  peer.mode='Relay'
  assert.equal(await proxy.open('https://app.example.test/'),undefined)
})

test('独立桌面进程使用用户目录双向同步，接收目录绑定，不接收云端凭据',{timeout:12000},async t=>{
  const {createInterface}=await import('node:readline')
  const {http,home,send,engine}=await fixture(t)
  const profile=await realpath(await mkdtemp(join(tmpdir(),'storage-profile-')))
  const child=spawn(process.execPath,['products/linxiq-computer/storage/desktop.mjs'],{env:{...process.env,LOCALAPPDATA:profile},stdio:['pipe','pipe','inherit']})
  const output=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  t.after(async()=>{child.stdin.end();if(child.exitCode===null)await once(child,'exit');await rm(profile,{recursive:true,force:true})})
  const tell=data=>child.stdin.write(JSON.stringify(data)+'\n')
  tell({scope:'1'.repeat(64),base:http.base,token:http.token})
  const root=join(profile,'legacy')
  tell({id:1,settings:{root}})
  const reply=JSON.parse((await output.next()).value)
  assert.equal(reply.root,root)
  assert.ok(!reply.root.startsWith(home))
  await send('file/novel/test',{method:'PUT',body:'from API',headers:{'x-base-rev':'0'}})
  tell({id:2})
  const file=join(root,'novel','test')
  for(let i=0;i<100&&!await readFile(file).catch(()=>null);i++)await delay(30)
  assert.equal(await readFile(file,'utf8'),'from API')
  await writeFile(file,'from desktop')
  tell({id:3})
  for(let i=0;i<100&&engine.entry('novel/test').sha256!==sha('from desktop');i++)await delay(30)
  assert.equal(await (await send('file/novel/test')).text(),'from desktop')
})

test('服务模式在已配置的大盘上隔离对象池，镜像可上传、拉取、淘汰并恢复默认路径',{timeout:20000},async t=>{
  let desktop, child
  const {http,home,send,engine,items}=await fixture(t,{},{system:true,desktop:()=>desktop})
  const profile=await realpath(await mkdtemp(join(tmpdir(),'storage-pool-')))
  const stop=new AbortController()
  t.after(async()=>{
    stop.abort()
    if(child?.exitCode===null) await once(child,'exit')
    await rm(profile,{recursive:true,force:true})
  })
  const pool=join(profile,'big disk'), root=join(profile,'editable')
  const scope='2'.repeat(64)
  const mirrorHome=join(profile,'linxiq','storage',scope)
  const mirrored=join(pool,'.linxiq-mirror',sha(mirrorHome))
  const until=async predicate=>{
    for(let i=0;i<120;i++) {
      if(await predicate()) return
      await delay(30)
    }
    assert.fail('桌面镜像未完成同步')
  }
  const sendText=(name,text)=>send('file/project/'+name,{method:'PUT',body:text,headers:{'x-base-rev':'0'}})
  const config=async (data,status=200)=>{
    const session=new URL(http.open()).hash.slice(1)
    const response=await send('configure',{method:'POST',body:JSON.stringify(data),headers:{authorization:'Bearer '+session}})
    assert.equal(response.status,status)
  }

  // Simulate an upgrade with pre-existing service objects stored directly under the chosen directory.
  await engine.configure({storeDir:pool,mode:'cache',lightBytes:1024*1024})
  assert.equal((await sendText('remote','service bytes')).status,200)
  const remoteHash=sha('service bytes')
  assert.equal(await readFile(join(pool,remoteHash),'utf8'),'service bytes')
  const undo=useDesktopLauncher({spawn(file,args,options){
    child=spawn(file,['products/linxiq-computer/storage/desktop.mjs'],{
      ...options,env:{...process.env,LOCALAPPDATA:profile},stdio:['pipe','pipe','inherit'],
    })
    return child
  }})
  try {desktop=desktopMirror({scope,engine,base:http.base,token:http.token,signal:stop.signal})}
  finally {undo()}
  await config({root,mode:'cache',dirSync:true})
  const remote=join(root,'project','remote')
  await until(async()=>await readFile(remote,'utf8').catch(()=>null)==='service bytes')
  assert.equal(await readFile(join(mirrored,remoteHash),'utf8'),'service bytes')

  const local=join(root,'project','local')
  await writeFile(local,'desktop bytes')
  await desktop.configure({})
  const localHash=sha('desktop bytes')
  await until(()=>items.get('project/local')?.sha256===localHash)
  assert.equal(await readFile(join(mirrored,localHash),'utf8'),'desktop bytes')
  assert.equal(await readFile(join(pool,localHash),'utf8'),'desktop bytes')
  assert.deepEqual(await readdir(join(mirrorHome,'objects')),[])

  const stale=new Date(Date.now()-120000)
  const age=async file=>utimes(file,stale,stale)
  await age(join(pool,remoteHash))
  await age(join(mirrored,remoteHash))
  await config({cacheBytes:0})
  await until(async()=>!(await readdir(mirrored)).includes(remoteHash))
  // The service's replica cannot be released in this fixture, but the mirror can trim its own copy.
  assert.equal(await readFile(join(pool,remoteHash),'utf8'),'service bytes')
  const orphan='f'.repeat(64)
  const orphanInService=join(pool,orphan), orphanInMirror=join(mirrored,orphan)
  await writeFile(orphanInService,'stale service cache')
  await writeFile(orphanInMirror,'new mirror cache')
  await age(orphanInService)
  await engine.sync()
  await assert.rejects(readFile(orphanInService),{code:'ENOENT'})
  assert.equal(await readFile(orphanInMirror,'utf8'),'new mirror cache')

  const blockedPool=join(profile,'blocked pool')
  await mkdir(blockedPool)
  await writeFile(join(blockedPool,'.linxiq-mirror'),'not a directory')
  await config({storeDir:blockedPool},400)
  assert.equal(engine.status().settings.storeDir,pool)

  await config({storeDir:'',cacheBytes:1024*1024})
  await writeFile(local,'default paths')
  await desktop.configure({})
  const defaultHash=sha('default paths')
  await until(()=>items.get('project/local')?.sha256===defaultHash)
  assert.equal(await readFile(join(await realpath(home),'objects',defaultHash),'utf8'),'default paths')
  assert.equal(await readFile(join(mirrorHome,'objects',defaultHash),'utf8'),'default paths')
})

test('小文件上传期间移走，旧路径不回弹，新路径正常同步', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-moved-during-put-'))
  const stop = new AbortController(), items = new Map()
  let rev = 0, move
  const tree = () => ({ device: 'me', workspace: 'account', seq: rev, items: [...items.values()], reset: true,
    tier: 'bridge', wanted: [], tombstoneRecreation: true })
  const api = async (op, data) => {
    if (op === 'tree') return tree()
    if (op === 'put') {
      const prior = items.get(data.path)
      assert.equal(data.baseRev, prior?.rev ?? 0)
      if (move && data.path === 'book/draft.txt') {
        const doMove = move
        move = undefined
        await doMove()
      }
      const row = { ...data, rev: ++rev, updatedBy: 'me', replicas: ['me'], pin: [] }
      items.set(data.path, row)
      return row
    }
    if (op === 'edit' && data.action === 'delete') {
      const row = items.get(data.path)
      assert.equal(data.baseRev, row.rev)
      row.deletedAt = Date.now()
      row.rev = ++rev
      return row
    }
    throw new Error('unexpected ' + op)
  }
  const engine = await storageEngine({ home: dir, api, initial: tree(), signal: stop.signal })
  t.after(async () => { stop.abort(); await engine.close(); await rm(dir, { recursive: true, force: true }) })
  const root = engine.status().settings.root
  const source = join(root, 'book', 'draft.txt'), destination = join(root, 'book', 'new.txt')
  await mkdir(join(root, 'book'))
  await writeFile(source, 'v1')
  await engine.sync()
  await writeFile(source, 'v2')
  move = () => rename(source, destination)
  await engine.sync()
  await assert.rejects(readFile(source), { code: 'ENOENT' })
  await engine.sync()
  assert.ok(items.get('book/draft.txt').deletedAt)
  assert.equal(items.get('book/new.txt').sha256, sha('v2'))
  await writeFile(source, 'v3')
  await engine.sync()
  assert.equal(items.get('book/draft.txt').deletedAt, undefined)
  assert.equal(items.get('book/draft.txt').sha256, sha('v3'))
})
