// A private loopback surface of the signed-in desktop. Read URLs handed to an Agent
// see only its own task group. Interactive URLs are opened for the person by the desktop.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export class TaskBoard {
  constructor({page,localState,localAction,localPaint,remote,view,launch,file,scope,motion}){
    Object.assign(this,{page,localState,localAction,localPaint,remote,view,launch,file,scope,motion})
    this.refs=new Map();this.links=new Map()
    if(file)try{
      const saved=JSON.parse(readFileSync(file,'utf8'));if(saved.scope===scope)for(const ref of saved.refs)if(ref.until>Date.now())this.refs.set(ref.instance,ref)
    }catch(error){if(error.code!=='ENOENT')throw error}
  }
  save(){if(this.file)writeFileAtomic(this.file,JSON.stringify({scope:this.scope,refs:[...this.refs.values()]}))}
  async url(scope){
    if(!this.starting){
      this.server=createServer((req,res)=>this.handle(req,res).catch(e=>{if(!res.headersSent)res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:e.message}))}))
      this.starting=new Promise((resolve,reject)=>{
        this.server.once('error',reject);this.server.listen(0,'127.0.0.1',()=>{this.server.unref();this.origin='http://127.0.0.1:'+this.server.address().port;resolve()})
      }).catch(e=>{this.starting=null;throw e})
    }
    await this.starting
    // Scope keys are local (device/issuer and MCP session), never Agent-provided URL paths.
    for(const [token,current] of this.links)if(current===scope)return this.origin+'/'+token+'/'
    const token=randomUUID();this.links.set(token,scope);return this.origin+'/'+token+'/'
  }
  async offer(device,ref,group){
    if(!/^[\da-f-]{36}$/i.test(ref.instance)||!/^[\da-f-]{36}$/i.test(ref.ticket))throw Error('无效的任务邀请')
    for(const [id,row] of this.refs)if(row.until<Date.now())this.refs.delete(id)
    if(this.refs.size>=128&&!this.refs.has(ref.instance))throw Error('主控任务列表已满')
    const first=![...this.refs.values()].some(row=>row.group===group)
    this.refs.set(ref.instance,{device,instance:ref.instance,ticket:ref.ticket,group,until:Date.now()+86400000});this.save()
    if(first)await this.open()
    return {url:await this.url(group)}
  }
  async open(instance,node){
    const url=await this.url('owner')
    await this.launch(url+(instance?'#'+encodeURIComponent(instance)+(node?'~'+encodeURIComponent(node):''):''))
    return {opened:true}
  }
  async state(scope){
    const local=scope==='owner'?await this.localState():[]
    const rows=[...this.refs.values()].filter(r=>r.until>Date.now()&&(scope==='owner'||scope===r.group))
    const groups=Map.groupBy(rows,r=>r.device)
    const results=await Promise.all([...groups].map(async([device,refs])=>{
      try{
        const reply=await this.remote(device,{mode:'snapshot',items:refs.map(({instance,ticket})=>({instance,ticket}))})
        const seen=new Set(reply.cards.map(c=>c.instance))
        for(const ref of refs)if(!seen.has(ref.instance)&&this.refs.get(ref.instance)===ref){this.refs.delete(ref.instance);this.save()}
        return {device,cards:reply.cards,help:reply.help}
      }catch{return {device,cards:[],offline:true}}
    }))
    const mirrored=new Set(results.flatMap(d=>d.cards.map(c=>c.instance)))
    // motion: the owner's 提示动效, as on the HUD (hud/motion.css): off, nothing decorative loops.
    return {interactive:scope==='owner',local:local.filter(c=>!mirrored.has(c.instance)),devices:results,motion:this.motion?.()===true}
  }
  async handle(req,res){
    res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY')
    const [,token,route,...extra]=(req.url??'').split('?')[0].split('/')
    const scope=this.links.get(token)
    if(!scope||!this.origin||req.headers.host!==new URL(this.origin).host||extra.length){res.writeHead(404);res.end();return}
    if(!route&&req.method==='GET'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end(await this.page());return}
    res.setHeader('Content-Type','application/json')
    if(req.method==='GET'&&route==='state'){res.end(JSON.stringify(await this.state(scope)));return}
    if(scope!=='owner'||req.method!=='POST'||req.headers.origin!==this.origin||!['action','view','paint'].includes(route)){res.writeHead(403);res.end('{}');return}
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > 8192) throw Error('操作过大')
      chunks.push(chunk)
    }
    const params=JSON.parse(Buffer.concat(chunks).toString('utf8')),ref=this.refs.get(params.instance)
    if(route==='paint'){res.end(JSON.stringify({accepted:this.localPaint(params.instance,params.token)}));return}
    if(route==='view'){if(!ref)throw Error('设备已离线');await this.view(ref.device);res.end('{"opened":true}');return}
    const result=ref?await this.remote(ref.device,{mode:'action',instance:ref.instance,ticket:ref.ticket,event:params.event}):await this.localAction(params.instance,params.event)
    res.end(JSON.stringify(result))
  }
  clear(){this.refs.clear();this.links.clear();this.save()}
  close(){this.links.clear();this.server?.closeAllConnections?.();this.server?.close();this.starting=null}
}
