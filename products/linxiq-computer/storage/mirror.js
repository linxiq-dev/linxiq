import { eachLine } from '../lines.js'
import { join } from 'node:path'
import { desktopSpawn } from '../../../core/sdk/desktop/spawn.js'

export function desktopMirror({scope,engine,base,token,signal}) {
  let child, retry, seq=0, visible
  const pending=new Map()
  function send(settings) {
    if(!child) return Promise.reject(Error('请先登录 Windows 桌面'))
    return new Promise((resolve,reject)=>{
      const id=++seq
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('桌面同步未就绪'))},15000)
      pending.set(id,result=>{
        clearTimeout(timer)
        if(result?.error || !result) reject(Error('未能绑定目录'))
        else {visible=result;resolve(result)}
      })
      child.stdin.write(JSON.stringify({id,settings})+'\n')
    })
  }
  function sync(){
    if (!child || pending.size) return
    const {mode,lightBytes,cacheBytes,projects,storeDir}=engine.status().settings
    void send({mode,lightBytes,cacheBytes,projects,storeDir}).catch(()=>{})
  }
  function launch(){
    if(signal.aborted)return
    try{
      const file=join(import.meta.dirname,'linxiq-storage-user.mjs')
      child=desktopSpawn(process.execPath,[file],{stdio:['pipe','pipe','ignore'],windowsHide:true})
      child.stdin.on('error',()=>{})
      child.on('error',()=>{})
      child.once('close',()=>{
        child=undefined;visible=undefined
        for(const callback of pending.values())callback()
        pending.clear()
        if(!signal.aborted)retry=setTimeout(launch,15000).unref()
      })
      eachLine(child.stdout,line=>{
        try{const result=JSON.parse(line);pending.get(result.id)?.(result);pending.delete(result.id)}catch{}
      })
      child.stdin.write(JSON.stringify({scope,base,token})+'\n')
      sync()
    }catch{retry=setTimeout(launch,15000).unref()}
  }
  launch()
  const tick=setInterval(sync,30000).unref()
  engine.events.on('manifest',sync)
  signal.addEventListener('abort',()=>{
    clearInterval(tick);clearTimeout(retry);engine.events.off('manifest',sync);child?.stdin?.end()
  },{once:true})
  return {
    status(){return visible?{root:visible.root,defaultRoot:visible.defaultRoot,dirSync:visible.dirSync!==false}:{root:'',defaultRoot:true,dirSync:false}},
    configure:({root,mode,lightBytes,cacheBytes,projects,dirSync,storeDir})=>send({root,mode,lightBytes,cacheBytes,projects,dirSync,storeDir}),
  }
}
