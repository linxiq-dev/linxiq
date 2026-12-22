import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { page,pageScript } from './page.js'

export async function storageHttp({engine,api,history,openFolder,desktop=()=>undefined,provider=()=>undefined,enabled=()=>true}) {
  const credential=()=>randomBytes(32).toString('base64url')
  const token=credential(), sessions=new Map()
  const server=createServer(async(req,res)=>{
    const end=(status,value)=>{ res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value)) }
    const host='127.0.0.1:'+server.address()?.port
    res.setHeader('cache-control','no-store')
    res.setHeader('x-content-type-options','nosniff')
    res.setHeader('content-security-policy',"default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
    try {
      if (!enabled() || req.headers.host!==host || req.headers.origin && req.headers.origin!=='http://'+host) return end(403,{})
      const url=req.url, method=req.method
      if (method==='GET' && (url==='/' || url==='/page.js')) {
        res.setHeader('content-type',url==='/'?'text/html;charset=utf-8':'text/javascript;charset=utf-8')
        return res.end(url==='/'?page:pageScript)
      }
      const bearer=req.headers.authorization
      const admin=(sessions.get(bearer)??0)>Date.now()
      if (!admin && bearer!=='Bearer '+token) return end(401,{})
      if (method==='GET' && url==='/storage/events') {
        res.writeHead(200,{'content-type':'text/event-stream'})
        const send=event=>res.write('data: '+JSON.stringify(event)+'\n\n')
        send({seq:engine.status().seq})
        engine.events.on('manifest',send)
        const timer=setInterval(()=>{
          if (!enabled() || admin && sessions.get(bearer)<=Date.now()) res.end()
          else res.write(': ping\n\n')
        },15000)
        res.on('close',()=>{clearInterval(timer);engine.events.off('manifest',send)})
        return
      }
      if (admin && method==='POST' && url==='/storage/folder' && openFolder) {
        const root=(desktop()?.status()??engine.status().settings).root
        if(!root) return end(409,{})
        await openFolder(root)
        return end(200,{ok:true})
      }
      if (admin && method==='POST' && url==='/storage/history' && history) {
        await history()
        return end(200,{ok:true})
      }
      if (method==='GET' && url==='/storage/tree') {
        const status=engine.status()
        if(desktop()) Object.assign(status.settings,desktop().status())
        return end(200,{...status,provider:provider(),canOpen:!!openFolder,hasHistory:!!history})
      }
      if (url.startsWith('/storage/file/')) {
        const path=decodeURIComponent(url.slice('/storage/file/'.length))
        if (method==='PUT' || method==='DELETE') {
          const baseRev=Number(req.headers['x-base-rev']??req.headers['if-match']?.replace(/^"(\d+)"$/,'$1'))
          if (!Number.isSafeInteger(baseRev) || baseRev<0) return end(428,{})
          const item=method==='PUT'?await engine.put(path,req,baseRev):await engine.edit({action:'delete',path,baseRev})
          return end(200,item)
        }
        if (method==='GET' || method==='HEAD') {
          const {file,entry,source}=await engine.get(path)
          const {size,rev}=entry
          if (req.headers['if-match'] && req.headers['if-match'].replaceAll('"','')!==String(rev)) return end(412,{})
          const range=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
          const start=range?Number(range[1]):0, finish=range?.[2]?Math.min(Number(range[2]),size-1):size-1
          if (req.headers.range && (!range || start>finish)) return end(416,{})
          res.writeHead(range?206:200,{'content-type':'application/octet-stream','content-disposition':'attachment','accept-ranges':'bytes',
            'content-length':finish-start+1,etag:'"'+rev+'"','x-storage-source':source,'x-storage-sha256':entry.sha256,
            ...(range?{'content-range':'bytes '+start+'-'+finish+'/'+size}:{})})
          if (!size || method==='HEAD') return res.end()
          return await pipeline(createReadStream(file,{start,end:finish}),res)
        }
      }
      if (method==='POST' && (url==='/storage/edit' || admin && ['/storage/configure','/storage/grant','/storage/grants','/storage/revoke'].includes(url))) {
        const chunks=[]
        let bytes=0
        for await (const part of req) {
          if ((bytes+=part.length)>16384) return end(413,{})
          chunks.push(part)
        }
        const data=JSON.parse(Buffer.concat(chunks).toString())
        if (url==='/storage/edit') {
          if (!['move','copy','pin','unpin','delete','restore'].includes(data.action)) return end(403,{})
          return end(200,await engine.edit(data))
        }
        if (url==='/storage/configure') {
          if (desktop()) {await desktop().configure(data);delete data.root}
          await engine.configure(data)
          await engine.sync()
          return end(200,{ok:true})
        }
        return end(200,await api(url.slice(9),data))
      }
      end(404,{})
    } catch (error) { if (res.headersSent) res.destroy();else end(error.status??400,{error:'操作未完成'}) }
  })
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const base='http://127.0.0.1:'+server.address().port
  return {base,token,open(){
    const key=credential()
    for (const [id,expiry] of sessions) if (expiry<=Date.now()) sessions.delete(id)
    sessions.set('Bearer '+key,Date.now()+3600000)
    return base+'/#'+key
  },close(){server.close();server.closeAllConnections();sessions.clear()}}
}
