import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rename, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

export const BLOCK = 128 * 1024
export const digestFile = async file => {
  const sum = createHash('sha256')
  for await (const chunk of createReadStream(file)) sum.update(chunk)
  return sum.digest('hex')
}
export function objectStore({ directory, api, connect, signal, current, changed, routing, mirror, workspace }) {
  const pending = new Map(), pushes = new Map()
  const dirOf = typeof directory === 'function' ? directory : () => directory
  const filename = sha => {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw Error('文件摘要无效')
    return join(dirOf(),sha)
  }
  async function cached(sha) {
    const file = filename(sha)
    try {
      if (await digestFile(file) !== sha) return
      const now = new Date()
      await utimes(file,now,now)
      return file
    } catch { return undefined }
  }
  async function ingest(stream, expected) {
    const dir=dirOf()
    await mkdir(dir,{recursive:true,mode:0o700})
    const tmp=join(dir,'.part-'+randomUUID()), sum=createHash('sha256')
    let size=0
    try {
      await pipeline(stream, async function* (source) {
        for await (const piece of source) {
          size+=piece.length
          if (size>(expected?.size ?? 5*1024**3)) throw Error('文件超过大小限制')
          sum.update(piece)
          yield piece
        }
      },createWriteStream(tmp,{flags:'wx',mode:0o600}),{signal})
      const sha256=sum.digest('hex')
      if (expected && (sha256!==expected.sha256 || size!==expected.size)) throw Error('文件完整性校验失败')
      const file=filename(sha256)
      if (!await cached(sha256)) await rename(tmp,file)
      return {file,sha256,size}
    } finally { await rm(tmp,{force:true}) }
  }
  async function block({sha256,offset}) {
    if (!Number.isSafeInteger(offset) || offset<0 || !current().some(e=>e.sha256===sha256)) throw Error('文件不可用')
    const handle=await open(filename(sha256),'r')
    try {
      const {buffer,bytesRead}=await handle.read(Buffer.alloc(BLOCK),0,BLOCK,offset)
      return {data:buffer.subarray(0,bytesRead).toString('base64')}
    } finally { await handle.close() }
  }
  async function* chunks(client,e) {
    // A bounded 1 MiB window keeps direct links busy without buffering a whole video.
    for (let start=0;start<e.size;start+=BLOCK*8) {
      const parts=[]
      for (let offset=start;offset<Math.min(start+BLOCK*8,e.size);offset+=BLOCK) {
        if (!['LAN','P2P'].includes(client.getStats().mode)) throw Error('直连已中断')
        parts.push(client.rpc('storage.block.get',{sha256:e.sha256,offset},signal,{timeoutMs:15000}).then(({data})=>{
          const bytes=Buffer.from(data,'base64')
          if (bytes.length!==Math.min(BLOCK,e.size-offset)) throw Error('文件分块无效')
          return bytes
        }))
      }
      yield* await Promise.all(parts)
    }
  }
  async function resolve(e,device) {
    const local=await cached(e.sha256)
    if (local) return {file:local,source:'P0'}
    try {
      const stream=await workspace(e)
      if(stream) return {...await ingest(stream,e),source:'P0'}
    } catch { signal.throwIfAborted() }
    if (mirror) return {...await ingest(await mirror(e),e),source:'desktop'}
    // Resolve actual negotiated paths first. A TURN/Relay session is never treated as direct.
    const candidates=await Promise.all(e.replicas.filter(id=>id!==device && !id.startsWith('cloud:')).map(async id=>{
      try {
        const {client}=await connect(id)
        const mode=client.getStats().mode
        if (mode==='LAN' || mode==='P2P') {
          const info=await client.rpc('storage.manifest.sync',{sha256:e.sha256},signal,{timeoutMs:5000})
          const {region,cloud}=routing()
          if (mode==='P2P' && cloud && region && info.region && region!==info.region) return
          if (info.available) return {client,source:mode==='LAN'?'P1':'P2'}
        }
      } catch { /* stale replica */ }
    }))
    for (const item of candidates.filter(Boolean).sort((a,b)=>a.source.localeCompare(b.source))) {
      try { return {...await ingest(chunks(item.client,e),e),source:item.source} }
      catch { signal.throwIfAborted() }
    }
    let source='P3'
    for (let n=0;n<100;n++) {
      const ticket=await api('download',{path:e.path})
      if (ticket.pending) {
        source='P4'
        await changed(3000)
        continue
      }
      if (ticket.sha256!==e.sha256) throw Error('文件版本已变化，请刷新')
      const response=await fetch(ticket.url,{signal,redirect:'error'})
      if (!response.ok) throw Error('云端文件暂时不可用')
      return {...await ingest(response.body,e),source}
    }
    throw Error('副本电脑暂时离线，请在上线后重试')
  }
  async function get(e,device) {
    if (!pending.has(e.sha256)) pending.set(e.sha256,resolve(e,device).finally(()=>pending.delete(e.sha256)))
    const result=await pending.get(e.sha256)
    if (!mirror && !e.replicas.includes(device)) await api('edit',{action:'cache',path:e.path,baseRev:e.rev}).catch(()=>{})
    return result
  }
  function push(e) {
    if (pushes.has(e.sha256)) return pushes.get(e.sha256)
    const work=(async()=>{
      const file=await cached(e.sha256)
      if (!file) throw Error('本机副本不可用')
      const {path,size,sha256,rev:baseRev}=e
      const ticket=await api('bridge',{path,size,sha256,baseRev})
      if (ticket.done || ticket.pending) return
      const response=await fetch(ticket.url,{method:'PUT',headers:ticket.headers,body:size?createReadStream(file):Buffer.alloc(0),duplex:'half',redirect:'error',signal})
      await response.body?.cancel()
      if (!response.ok) throw Error('云端上传失败')
      await api('commit',{id:ticket.id})
    })().finally(()=>pushes.delete(e.sha256))
    pushes.set(e.sha256,work)
    return work
  }
  return {get,block,ingest,push,cached,filename}
}
