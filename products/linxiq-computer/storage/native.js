import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { desktopSpawn } from '../../../core/sdk/desktop/spawn.js'

// Optional OS projection of the same manifest. Never put placeholders under the directory scanner.
export function startProvider({scope,http,engine,signal}) {
  const mac=process.platform==='darwin'
  const contents=join(import.meta.dirname,'../Helpers/linxiq-storage.app/Contents')
  const file=mac?join(contents,'MacOS/linxiq-storage'):join(import.meta.dirname,'linxiq-storage.exe')
  if ((!mac && process.platform!=='win32') || !existsSync(file)) return
  let child, retry, known=new Map(), state='starting'
  const setState=value=>{
    if(!mac || state===value || signal.aborted) return
    state=value
    engine.events.emit('manifest',{seq:engine.status().seq,provider:state})
  }
  const line=value=>child?.stdin?.write(value+'\n')
  // A new outer .app can be visible in PlugInKit before File Provider
  // knows its host. Only repair after the host has registered itself and
  // failed to connect, never on a disabled domain or after a helper exit.
  // After replacement LaunchServices may remove the initial registration
  // while it scans the containing app. Even a successful -a is not proof of
  // readiness. Ask the host again after discovery, with a bounded late retry.
  const registrationDelays=[1500,9000,5000,70000]
  let registration, attempts=0
  function providerStatus(value) {
    if(signal.aborted) return
    if(value==='register') {
      if(registration) return
      if(attempts>=registrationDelays.length) { setState('unavailable'); return }
      const delay=registrationDelays[attempts++]
      setState('starting')
      registration=setTimeout(()=>{
        if(signal.aborted || !child) return
        const extension=join(contents,'PlugIns/LinxiqStorage.appex')
        execFile('/usr/bin/pluginkit',['-a',extension],{signal,timeout:5000},()=>{
          if(signal.aborted || !child || state!=='starting') return
          registration=setTimeout(()=>{
            registration=undefined
            if(!signal.aborted && child) line('sync')
          },1200).unref()
        })
      },delay).unref()
    } else if(['ready','disabled','unavailable'].includes(value)) {
      clearTimeout(registration)
      registration=undefined
      setState(value)
    }
  }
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
      child=desktopSpawn(file,[scope],{stdio:['pipe',mac?'pipe':'ignore','ignore'],windowsHide:true})
      if (mac) {
        let output=''
        child.stdout.setEncoding('utf8').on('data',chunk=>{
          output+=chunk
          const lines=output.split('\n')
          output=lines.pop().slice(-32)
          for(const s of lines) providerStatus(s)
        })
      }
      child.stdin.on('error',()=>{})
      child.on('error',()=>{})
      child.once('close',()=>{
        child=undefined
        if(signal.aborted)return
        // A macOS sandbox refusal can happen before main. Do not launch a
        // crashing executable every minute, or stop directory sync with it.
        if(mac) providerStatus('unavailable')
        else retry=setTimeout(launch,60000).unref()
      })
      line(mac?JSON.stringify({base:http.base,token:http.token}):new URL(http.base).port+'\t'+http.token)
      known.clear()
      sync()
    } catch {
      if(mac) setState('unavailable')
      else if(!signal.aborted) retry=setTimeout(launch,60000).unref()
    }
  }
  launch()
  const timer=setInterval(()=>{ if (mac) line('sync'); else sync() },mac?30000:3600000).unref()
  engine.events.on('manifest',sync)
  signal.addEventListener('abort',()=>{
    clearInterval(timer);clearTimeout(retry);clearTimeout(registration);engine.events.off('manifest',sync)
    child?.stdin?.end()
  },{once:true})
  return {status:()=>mac?state:undefined}
}
