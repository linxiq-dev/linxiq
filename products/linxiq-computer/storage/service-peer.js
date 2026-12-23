import { randomUUID } from 'node:crypto'
import { createServer, request } from 'node:http'
import { Duplex } from 'node:stream'

const LIMIT=64*1024
const direct=mode=>mode==='LAN'||mode==='P2P'
function denied(){throw Error('服务连接不再可用')}
const wait=socket=>new Promise(resolve=>{
  const done=()=>{clearTimeout(timer);for(const event of ['readable','end','close']) socket.off(event,done);resolve()}
  const timer=setTimeout(done,15000)
  for(const event of ['readable','end','close']) socket.once(event,done)
})

// Each peer stream is bound to one verified connection and one published service.
// Only pull the next response block when the local browser has consumed the last.
export function servicePeerHost({authorize,lookup,open,device}) {
  const sessions=new Map()
  return async function handle(data,peer) {
    if (!direct(peer.mode) || peer.assist || peer.organization || peer.signal.aborted) denied()
    if (data.op==='open' || data.op==='probe') {
      if (sessions.size>=128) denied()
      const user=await authorize(peer), service=await lookup(data.host)
      if (service.user!==user || service.device!==device() || service.id!==data.service || peer.signal.aborted) denied()
      if (data.op==='probe') return {ready:true}
      const socket=open(service,peer.deviceId), id=randomUUID()
      const entry={socket,connection:peer.connectionId,last:Date.now()}
      const close=()=>{clearInterval(timer);socket.destroy();sessions.delete(id);peer.signal.removeEventListener('abort',close)}
      const timer=setInterval(()=>{if(Date.now()-entry.last>60000)close()},15000).unref()
      socket.on('error',close)
      peer.signal.addEventListener('abort',close,{once:true})
      sessions.set(id,{entry,close})
      return {id}
    }
    const session=sessions.get(data.id)
    if (!session || session.entry.connection!==peer.connectionId) denied()
    const {entry,close}=session,{socket}=entry
    entry.last=Date.now()
    if (data.op==='close') {close();return {}}
    if (data.op==='write') {
      const chunk=Buffer.from(data.data,'base64')
      if (chunk.length>LIMIT || socket.destroyed) denied()
      await new Promise((resolve,reject)=>socket.write(chunk,err=>err?reject(err):resolve()))
      return {}
    }
    if (data.op!=='read' || entry.reading) denied()
    entry.reading=true
    try {
      if (!socket.readableLength && !socket.destroyed && !socket.readableEnded) await wait(socket)
      const bytes=socket.read(Math.min(LIMIT,socket.readableLength))
      if (bytes) return {data:bytes.toString('base64')}
      if (socket.destroyed || socket.readableEnded) {close();return {end:true}}
      return {}
    } finally { entry.reading=false }
  }
}

async function tunnel(client,service) {
  const rpc=data=>{
    if (!direct(client.getStats().mode)) denied()
    return client.rpc('service.direct',data,undefined,{timeoutMs:30000})
  }
  const {id}=await rpc({op:'open',service:service.id,host:service.host})
  let reading=false
  const socket=new Duplex({
    read(){
      if (reading) return
      reading=true
      const pump=async()=>{
        while(!socket.destroyed) {
          const reply=await rpc({op:'read',id})
          if (reply.end) {socket.push(null);break}
          if (reply.data && !socket.push(Buffer.from(reply.data,'base64'))) break
        }
        reading=false
      }
      pump().catch(()=>socket.destroy(Error('服务连接已中断')))
    },
    write(bytes,_encoding,done) {
      const send=async()=>{
        for(let i=0;i<bytes.length;i+=LIMIT) await rpc({id,op:'write',data:bytes.subarray(i,i+LIMIT).toString('base64')})
      }
      send().then(()=>done(),done)
    },
    destroy(err,done) { Promise.resolve().then(()=>rpc({id,op:'close'})).catch(()=>{});done(err) },
  })
  socket.on('error',()=>{})
  socket.setTimeout=()=>socket
  return socket
}

export function directServices({connect,lookup,enabled,device}) {
  const entries=new Map()
  async function open(url) {
    const target=new URL(url)
    if (!enabled() || target.protocol!=='https:') return
    const service=await lookup(target.host.toLowerCase())
    if (!service.device || service.device===device()) return
    const {client}=await connect(service.device)
    if (!direct(client.getStats().mode)) return
    const prefix='/s/'+encodeURIComponent(service.id)
    let entry=entries.get(service.id)
    if (!entry) {
      const probe=await client.rpc('service.direct',{op:'probe',service:service.id,host:service.host},undefined,{timeoutMs:6000})
      if (!probe?.ready) return
      // A separate origin per service also supports absolute asset and WebSocket paths.
      const sockets=new Set()
      const forward=async(req,res,head)=>{
        const upgrade=!!head
        const fail=()=>{ if (upgrade || res.headersSent) res.destroy();else {res.writeHead(502);res.end()} }
        try {
          if (!enabled() || req.headers.host!==new URL(entry.base).host ||
              req.headers.origin && req.headers.origin!==entry.base ||
              ['cross-site','same-site'].includes(req.headers['sec-fetch-site']) ||
              !req.url.startsWith('/') || req.url.startsWith('//') ||
              req.url.startsWith('/s/') && !req.url.startsWith(prefix+'/')) return fail()
          const path=req.url.startsWith(prefix+'/')?req.url.slice(prefix.length):req.url
          const {client}=await connect(service.device)
          const stream=await tunnel(client,service)
          if (res.destroyed || !enabled()) {stream.destroy();return fail()}
          const headers={...req.headers,host:service.host,connection:upgrade?'Upgrade':'close'}
          for(const k of Object.keys(headers)) if (/^(linxiq-|cf-|proxy-|x-forwarded-|forwarded$|transfer-encoding$|keep-alive$)/i.test(k)) delete headers[k]
          if (headers.origin) headers.origin='https://'+service.host
          if (headers.referer) headers.referer='https://'+service.host+path
          const upstream=request({method:req.method,path,headers,createConnection:()=>stream},answer=>{
            if (upgrade) {answer.destroy();return fail()}
            const reply={...answer.headers}
            delete reply.connection
            const location=reply.location
            if (location?.startsWith('https://'+service.host+'/')) reply.location=location.slice(('https://'+service.host).length)
            res.writeHead(answer.statusCode??502,reply);res.flushHeaders();answer.pipe(res)
          })
          upstream.on('upgrade',(answer,other,first)=>{
            if(!upgrade) return other.destroy()
            const lines=['HTTP/1.1 101 Switching Protocols']
            for(let i=0;i<answer.rawHeaders.length;i+=2) lines.push(answer.rawHeaders[i]+': '+answer.rawHeaders[i+1])
            res.write(lines.join('\r\n')+'\r\n\r\n')
            if(first.length) res.write(first)
            if(head.length) other.write(head)
            other.on('close',()=>res.destroy())
            res.pipe(other);other.pipe(res)
          })
          upstream.on('error',fail)
          res.on('close',()=>{stream.destroy();upstream.destroy()})
          res.on('error',()=>stream.destroy())
          req.pipe(upstream)
        } catch {fail()}
      }
      const server=createServer((req,res)=>forward(req,res))
      server.on('upgrade',forward)
      server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s))})
      await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
      entry={base:'http://127.0.0.1:'+server.address().port,close(){server.close();for(const s of sockets)s.destroy()}}
      entries.set(service.id,entry)
    }
    return entry.base+prefix+target.pathname+target.search+target.hash
  }
  return {open,close(){for(const e of entries.values())e.close();entries.clear()}}
}
