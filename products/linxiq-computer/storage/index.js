import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { desktopMirror } from './mirror.js'
import { privateFolder } from '../private-folder.js'
import { storageEngine } from './sync.js'
import { storageHttp } from './http.js'
import { directServices, servicePeerHost } from './service-peer.js'
import { createServiceDirectory, serviceDirectDenied } from './service-directory.js'
import { createDirectFileHost } from '../file-copy.js'
import { startProvider } from './native.js'

export function sharedStorage({home,server,token,enabled,online=()=>true,files,controller,device,check,open,openFolder,service,iceServers=()=>[],system=false,serviceRpcError=(code,message)=>Object.assign(new Error(message),{code})}) {
  let session,opening,lifetime
  const listeners=new Set()
  const emitUpdate=()=>{ for (const fn of listeners) try { fn() } catch {} }
  const connect=async id=>(await controller()).connect(id)
  async function request(op,data,signal) {
    if(!enabled()) throw Error('请先登录个人账号并恢复设备接入')
    const endpoint=new URL('/api/v1/storage/'+op,server())
    const auth=await token()
    if (!enabled() || endpoint.origin!==new URL(server()).origin) throw Error('登录已变化')
    const response=await fetch(endpoint,{redirect:'error',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},
      ...(op==='events'?{}:{method:'POST',body:JSON.stringify(data)}),signal:AbortSignal.any([signal,AbortSignal.timeout(op==='commit'?360000:op==='events'?75000:30000)])})
    if (response.ok && op==='events') return response.body
    const result=await response.json().catch(()=>null)
    if (!response.ok || !result) throw Object.assign(Error('共享存储请求未完成'),{code:result?.error?.code,status:response.status})
    return result
  }
  const api=(op,data)=>request(op,data,lifetime?.signal??AbortSignal.timeout(30000))
  const directory=createServiceDirectory({server,token,enabled,device,check})
  const direct=directServices({connect,lookup:directory.lookup,eligible:directory.eligible,device,enabled,iceServers})
  const handleService=servicePeerHost({lookup:directory.lookup,device,open:service,iceServers,authorize:directory.authorize,validatePeer:directory.validatePeer})
  const handleDirectFile=createDirectFileHost({ allowed: peer => enabled() && files() && !peer.assist && !peer.organization && check(peer, 'files') })
  async function subscribe(engine,signal) {
    while(!signal.aborted) {
      try {
        const stream=await request('events',undefined,signal)
        for await(const chunk of stream) if (chunk.length) engine.wake()
      } catch { await delay(3000,undefined,{signal}).catch(()=>{}) }
    }
  }
  function snapshot(currentSession) {
    const status=currentSession.engine.status()
    const mergedSettings=currentSession.desktop ? {...status.settings,...currentSession.desktop.status()} : status.settings
    return {...status,settings:mergedSettings,provider:currentSession.provider?.status(),canOpen:!!openFolder}
  }
  async function reportNode(currentSession) {
    if (!currentSession) return
    const snap=snapshot(currentSession)
    const s=snap.settings
    const payload={
      mode:s.mode ?? 'cache',
      headless:Boolean(snap.headless),
      platform:snap.platform || process.platform,
      root:typeof s.root==='string'?s.root.slice(0,1024):'',
      defaultRoot:s.defaultRoot!==false,
      storeDir:typeof s.storeDir==='string'?s.storeDir.slice(0,1024):'',
      usedBytes:Math.max(0,Math.trunc(snap.stats?.usedBytes ?? 0)),
      cacheBytes:Math.max(0,Math.trunc(s.cacheBytes ?? 0)),
      lightBytes:Math.max(0,Math.trunc(s.lightBytes ?? 0)),
      projects:Array.isArray(s.projects)?s.projects.filter(p=>typeof p==='string'&&p&&!p.includes('/')).slice(0,128):[],
      ...(snap.provider?{provider:String(snap.provider).slice(0,32)}:{}),
      ...(snap.error?{error:String(snap.error).slice(0,240)}:{}),
      fileCount:snap.items.filter(e=>!e.deletedAt).length,
    }
    await currentSession.api('node',payload).catch(()=>{})
  }
  async function start() {
    const stop=lifetime=new AbortController(), {signal}=stop
    const localApi=(op,data)=>request(op,data,signal)
    const initial=await localApi('tree',{})
    if (initial.device!==device() || !/^[a-f0-9]{64}$/.test(initial.workspace)) throw Error('设备身份已变化')
    const scope=createHash('sha256').update(new URL(server()).origin+':'+initial.workspace).digest('hex')
    const folder=join(home,'storage',scope)
    await privateFolder(join(home,'storage'),{service:system})
    await privateFolder(folder,{service:system})
    let currentSession
    const engine=await storageEngine({home:folder,connect,initial,api:localApi,signal,system,notify:()=>{
      void reportNode(currentSession)
      emitUpdate()
    }})
    try {
      signal.throwIfAborted()
      let desktop, provider
      const http=await storageHttp({engine,api:localApi,openFolder,desktop:()=>desktop,provider:()=>provider?.status(),enabled:()=>enabled()&&!signal.aborted})
      const file=join(folder,'local.json')
      try {
        signal.throwIfAborted()
        writeFileAtomic(file,JSON.stringify({base:http.base,token:http.token}),0o600)
        if(system) desktop=desktopMirror({scope,engine,base:http.base,token:http.token,signal})
        provider=startProvider({folder,scope,http,engine,signal,system})
        const heartbeat=setInterval(()=>void reportNode(currentSession),60000).unref()
        signal.addEventListener('abort',()=>clearInterval(heartbeat),{once:true})
        engine.events.on('manifest',emitUpdate)
        signal.addEventListener('abort',()=>engine.events.off('manifest',emitUpdate),{once:true})
        currentSession=session={engine,http,provider,desktop,api:localApi}
        void subscribe(engine,signal)
        void reportNode(currentSession)
        engine.wake()
        emitUpdate()
        return session
      } catch(e) {http.close();throw e}
    } catch(e) {await engine.close();throw e}
  }
  function ready() {
    if(!enabled()) throw Error('共享存储已暂停或未登录')
    if(session) return Promise.resolve(session)
    return opening??=start().finally(()=>{opening=undefined})
  }
  async function close() {
    lifetime?.abort()
    direct.close()
    handleService.close?.()
    handleDirectFile.close?.()
    directory.clear()
    await opening?.catch(()=>{})
    const old=session
    session=undefined
    old?.http.close()
    await old?.engine.close()
  }
  const monitor=setInterval(()=>{
    if(enabled()) void ready().catch(()=>{})
    else if(session) void close()
  },10000).unref()
  async function applyLocalConfigure(data) {
    const currentSession=await ready()
    const next={...data}
    if (currentSession.desktop) {
      await currentSession.desktop.configure(next)
      delete next.root
      delete next.dirSync
    }
    await currentSession.engine.configure(next)
    await currentSession.engine.sync()
    await reportNode(currentSession)
    emitUpdate()
    return snapshot(currentSession)
  }
  return {
    start:()=>ready().catch(()=>{}),close,stop:()=>{clearInterval(monitor);return close()},
    show:async()=>open((await ready()).http.open()),direct:direct.open,directHandle:direct,
    subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn) },
    tree:async({sync=false}={})=>{
      const currentSession=await ready()
      if (sync) await currentSession.engine.sync()
      const result=snapshot(currentSession)
      return online() ? result : {...result,offline:true}
    },
    sync:async()=>{
      const currentSession=await ready()
      await currentSession.engine.sync()
      await reportNode(currentSession)
      emitUpdate()
      return snapshot(currentSession)
    },
    configure:applyLocalConfigure,
    async configureNode(targetDevice,data) {
      if (!targetDevice || targetDevice===device()) return applyLocalConfigure(data)
      const policy={}
      if (typeof data?.mode==='string') policy.mode=data.mode
      if (Number.isSafeInteger(data?.cacheBytes) && data.cacheBytes>=0) policy.cacheBytes=data.cacheBytes
      if (Number.isSafeInteger(data?.lightBytes) && data.lightBytes>=0) policy.lightBytes=data.lightBytes
      if (Array.isArray(data?.projects)) policy.projects=data.projects
      const {client}=await connect(targetDevice)
      await client.rpc('storage.node.configure',policy,lifetime?.signal,{timeoutMs:20000})
      const currentSession=await ready()
      await currentSession.engine.sync()
      emitUpdate()
      return snapshot(currentSession)
    },
    async openFolder() {
      if (!openFolder) throw Error('本机不支持打开目录')
      const currentSession=await ready()
      const root=snapshot(currentSession).settings.root
      if (!root) throw Error('尚未就绪，请稍后重试')
      await openFolder(root)
      return {ok:true,root}
    },
    edit:async data=>{
      const currentSession=await ready()
      const payload={action:data?.action,path:data?.path,baseRev:data?.baseRev,...(data?.to!==undefined?{to:data.to}:{})}
      const result=await currentSession.engine.edit(payload)
      emitUpdate()
      return result
    },
    grants:async()=>(await ready()).api('grants',{}),
    grant:async data=>{
      const payload={workspaceId:data?.workspaceId,allowedPrefixes:data?.allowedPrefixes,write:data?.write===true,maxBytes:data?.maxBytes,expiresAt:data?.expiresAt,name:data?.name}
      return (await ready()).api('grant',payload)
    },
    revoke:async id=>(await ready()).api('revoke',{id}),
    async putFile(localPath,remotePath,baseRev) {
      const currentSession=await ready()
      const resolved=resolve(String(localPath ?? ''))
      const info=await stat(resolved)
      if (!info.isFile()) throw Error('请选择普通文件')
      let rev=baseRev
      if (rev===undefined) {
        const clean=String(remotePath ?? '').replace(/^storage:\/\/\//,'')
        const existing=currentSession.engine.status().items.find(e=>e.path===clean && !e.deletedAt)
        rev=existing ? existing.rev : 0
      }
      const item=await currentSession.engine.put(remotePath,createReadStream(resolved),rev)
      emitUpdate()
      return item
    },
    async getFile(remotePath,localOut) {
      const currentSession=await ready()
      const {file,entry,source}=await currentSession.engine.get(remotePath)
      if (localOut) {
        const dest=resolve(String(localOut))
        await mkdir(join(dest,'..'),{recursive:true})
        await pipeline(createReadStream(file),createWriteStream(dest))
        return {path:entry.path,rev:entry.rev,size:entry.size,sha256:entry.sha256,source,savedTo:dest}
      }
      return {path:entry.path,rev:entry.rev,size:entry.size,sha256:entry.sha256,source,file}
    },
    methods:{
      'storage.manifest.sync':async({sha256},peer)=>{
        await authorize(peer,'files')
        const {engine}=await ready()
        const {items,seq,region}=engine.status()
        return {seq,region,available:items.some(e=>e.sha256===sha256) && !!await engine.objects.cached(sha256)}
      },
      'storage.block.get':async(data,peer)=>{
        await authorize(peer,'files')
        return (await ready()).engine.objects.block(data)
      },
      'storage.node.configure':async(data,peer)=>{
        await authorize(peer,'files',{directOnly:false})
        const currentSession=await ready()
        // Remote callers may only tune storage policy, never bind arbitrary local filesystem paths.
        const patch={}
        if (typeof data?.mode==='string') patch.mode=data.mode
        if (Number.isSafeInteger(data?.cacheBytes) && data.cacheBytes>=0) patch.cacheBytes=data.cacheBytes
        if (Number.isSafeInteger(data?.lightBytes) && data.lightBytes>=0) patch.lightBytes=data.lightBytes
        if (Array.isArray(data?.projects)) patch.projects=data.projects
        if (currentSession.desktop) await currentSession.desktop.configure(patch).catch(()=>{})
        await currentSession.engine.configure(patch)
        await currentSession.engine.sync().catch(()=>{})
        await reportNode(currentSession)
        emitUpdate()
        return {ok:true,settings:snapshot(currentSession).settings}
      },
      'service.direct':async(data,peer)=>{
        try {
          if(!enabled() || !check(peer,'services')) throw serviceDirectDenied()
          return await handleService(data,peer)
        } catch (error) {
          // Runtime SafeError recognizes RpcError, not arbitrary Error.code.
          // Forward only known semantic codes and fixed messages (no credentials or host data).
          const code = error?.code
          if(code==='SERVICE_DIRECT_DENIED'||code==='SERVICE_DIRECT_DIRECTORY_UNAVAILABLE'||code==='SERVICE_DIRECT_UNAVAILABLE')
            throw serviceRpcError(code,code==='SERVICE_DIRECT_DENIED'?'服务直连未获授权或不再可用':code==='SERVICE_DIRECT_UNAVAILABLE'?'服务直连路径暂不可用':'暂时无法核实服务直连授权')
          throw error
        }
      },
      'file.direct.tcp':async(data,peer)=>{
        if(!enabled() || !files() || !check(peer,'files')) throw Error('Remote file access (files) is turned off on this computer')
        return handleDirectFile(data,peer)
      },
    },
    tool:{name:'storage',description:'共享存储。tree 列出项目文件和版本。read 读取小文件。write 必须提供 baseRev，新文件填 0，冲突会保留两份。delete、restore、move、copy、pin、unpin 使用当前版本。路径为 项目/文件 或 storage:///项目/文件。',
      inputSchema:{type:'object',properties:{action:{enum:['tree','read','write','delete','restore','move','copy','pin','unpin']},offset:{type:'integer',minimum:0},path:{type:'string'},to:{type:'string'},baseRev:{type:'integer',minimum:0},text:{type:'string',maxLength:262144}},required:['action'],additionalProperties:false},
      async own({args,options}) {
        if(!files() || options.caller?.files!==true) throw Error('请本人允许此设备与 Agent 读写文件')
        const {engine}=await ready(), {action,baseRev}=args
        const path=args.path?.replace(/^storage:\/\/\//,'')
        let result
        if(action==='tree') {
          const offset=Number.isSafeInteger(args.offset) && args.offset>=0 ? args.offset : 0
          const all=engine.status().items.filter(e=>!path || e.path.startsWith(path+'/') || e.path===path)
          const items=all.slice(offset,offset+128).map(({path,size,rev,deletedAt,conflictOf,sha256})=>({path,size,rev,deletedAt,conflictOf,sha256}))
          result={items,...(offset+items.length<all.length?{nextOffset:offset+items.length}:{})}
        }
        else if(action==='read'){
          if(engine.entry(path).size>1024**2) throw Error('请通过本机服务分段读取大文件')
          const {file,entry}=await engine.get(path)
          result={path,rev:entry.rev,text:await readFile(file,'utf8')}
        } else if(action==='write' && typeof args.text==='string') result=await engine.put(path,Readable.from([Buffer.from(args.text)]),baseRev)
        else if(['delete','restore','move','copy','pin','unpin'].includes(action)) result=await engine.edit({path,baseRev,action,to:args.to?.replace(/^storage:\/\/\//,'')})
        else throw Error('不支持该操作')
        return {text:JSON.stringify(result)}
      }},
  }
}
