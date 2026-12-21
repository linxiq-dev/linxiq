import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { desktopSpawn } from '../../../core/sdk/desktop/spawn.js'

// Optional OS projection of the same manifest. Never put placeholders under the directory scanner.
export function startProvider({scope,http,engine,signal}) {
  const mac=process.platform==='darwin'
  const file=mac?join(import.meta.dirname,'../MacOS/linxiq-storage'):join(import.meta.dirname,'linxiq-storage.exe')
  if ((!mac && process.platform!=='win32') || !existsSync(file)) return
  let child, retry, known=new Map()
  const line=value=>child?.stdin?.write(value+'\n')
  function sync() {
    const {items,device,settings}=engine.status()
    if(mac) line('sync')
    for(const e of items) {
      if(!mac && known.get(e.path)!==e.rev) {
        const uri=e.path.split('/').map(encodeURIComponent).join('/')
        line([e.deletedAt?'remove':'file',e.path,e.rev,e.size,e.updatedAt,uri].join('\t'))
      }
      if(!e.deletedAt && !e.pin.includes(device) && !settings.projects.includes(e.path.split('/')[0]) &&
          e.size>settings.lightBytes && Date.now()-e.updatedAt>7*86400000 && !e.replicas.includes(device))
        line('evict\t'+e.path)
      known.set(e.path,e.rev)
    }
    if(!mac) {
      const live=new Set(items.map(e=>e.path))
      for(const key of known.keys()) if(!live.has(key)) {line('remove\t'+key);known.delete(key)}
    }
  }
  function launch() {
    if(signal.aborted) return
    try {
      child=desktopSpawn(file,[scope],{stdio:['pipe','ignore','ignore'],windowsHide:true})
      child.stdin.on('error',()=>{})
      child.on('error',()=>{})
      child.once('close',()=>{child=undefined;if(!signal.aborted)retry=setTimeout(launch,60000).unref()})
      line(mac?JSON.stringify({base:http.base,token:http.token}):new URL(http.base).port+'\t'+http.token)
      known.clear()
      sync()
    } catch {retry=setTimeout(launch,60000).unref()}
  }
  launch()
  const timer=setInterval(sync,3600000).unref()
  engine.events.on('manifest',sync)
  signal.addEventListener('abort',()=>{
    clearInterval(timer);clearTimeout(retry);engine.events.off('manifest',sync)
    child?.stdin?.end()
  },{once:true})
}
