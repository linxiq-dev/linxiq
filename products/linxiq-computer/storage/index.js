import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { desktopMirror } from './mirror.js'
import { privateFolder } from '../plugins/residents.js'
import { storageEngine } from './sync.js'
import { storageHttp } from './http.js'
import { directServices,servicePeerHost } from './service-peer.js'
import { startProvider } from './native.js'

export function sharedStorage({home,server,token,enabled,files,controller,device,check,open,openFolder,history,service,system=false}) {
  let session,opening,lifetime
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
  const lookup=async host=>{
    const result=await api('service',{host})
    if (result.resident) throw Error('历史插件使用原有身份验证')
    return result
  }
  const direct=directServices({connect,lookup,device,enabled})
  const trusted=new Map()
  async function authorize(peer,ability) {
    if (!enabled() || !['LAN','P2P'].includes(peer.mode) || peer.organization || peer.assist || peer.signal.aborted ||
        !check(peer,ability)) throw Error('未获准的设备')
    let verified=trusted.get(peer.connectionId)
    if (!verified || verified.until<=Date.now() || verified.device!==peer.deviceId) {
      const {user}=await api('peer',{id:peer.deviceId})
      verified={user,device:peer.deviceId,until:Date.now()+15000}
      trusted.set(peer.connectionId,verified)
      peer.signal.addEventListener('abort',()=>trusted.delete(peer.connectionId),{once:true})
    }
    return verified.user
  }
  const handleService=servicePeerHost({lookup,device,open:service,authorize:peer=>authorize(peer,'services')})
  async function subscribe(engine,signal) {
    while(!signal.aborted) {
      try {
        const stream=await request('events',undefined,signal)
        for await(const chunk of stream) if (chunk.length) engine.wake()
      } catch { await delay(3000,undefined,{signal}).catch(()=>{}) }
    }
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
    const engine=await storageEngine({home:folder,connect,initial,api:localApi,signal,system})
    try {
      signal.throwIfAborted()
      let desktop, provider
      const http=await storageHttp({engine,api:localApi,openFolder,history,desktop:()=>desktop,provider:()=>provider?.status(),enabled:()=>enabled()&&!signal.aborted})
      const file=join(folder,'local.json')
      try {
        signal.throwIfAborted()
        writeFileAtomic(file,JSON.stringify({base:http.base,token:http.token}),0o600)
        if(system) desktop=desktopMirror({scope,engine,base:http.base,token:http.token,signal})
        provider=startProvider({folder,scope,http,engine,signal,system})
        session={engine,http,provider}
        void subscribe(engine,signal)
        engine.wake()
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
    trusted.clear()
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
  return {
    start:()=>ready().catch(()=>{}),close,stop:()=>{clearInterval(monitor);return close()},
    show:async()=>open((await ready()).http.open()),direct:direct.open,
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
      'service.direct':async(data,peer)=>{
        if(!enabled() || !check(peer,'services')) throw Error('服务已暂停')
        return handleService(data,peer)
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
