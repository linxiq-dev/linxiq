import { DatabaseSync } from 'node:sqlite'
import { createReadStream, constants, watch } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { digestFile, objectStore } from './objects.js'

const inspect = async file => lstat(file,{bigint:true}).catch(e=>{ if (e.code!=='ENOENT') throw e })
const stamp = st => [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':')
const within = (root,dir) => {
  const path=relative(root,dir)
  return !isAbsolute(path) && path!=='..' && !path.startsWith('..'+sep)
}
export const STORAGE_MODES = ['on-demand','cache','projects','backup']
export const isHeadlessEnv = () => process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
export function keyOf(key) {
  key=key.replace(/^storage:\/\/\//,'').normalize('NFC')
  if (!key.includes('/') || /[\\:*?"<>|\p{Cc}]/u.test(key) || Buffer.byteLength(key)>1024 ||
      key.split('/').some(s=>!s || s.startsWith('.linxiq-') || s==='.DS_Store' || /[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) || Buffer.byteLength(s)>240))
    throw Error('请选择项目内的文件')
  return key
}
export async function storageEngine({home,api,connect,initial,signal,system=false,headless=isHeadlessEnv(),mirror,notify=()=>{}}) {
  await mkdir(home,{recursive:true,mode:0o700})
  home=await realpath(home)
  const defaultObjectDir=join(home,'objects'), device=initial.device
  await mkdir(defaultObjectDir,{recursive:true,mode:0o700})
  const db=new DatabaseSync(join(home,'manifest.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS entries(path TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE IF NOT EXISTS local(path TEXT PRIMARY KEY,stamp TEXT,sha TEXT,rev INTEGER);
    CREATE INDEX IF NOT EXISTS local_content ON local(sha);
    CREATE TABLE IF NOT EXISTS prefs(id TEXT PRIMARY KEY,data TEXT);`)
  const events=new EventEmitter().setMaxListeners(0)
  const changed=async ms=>{ await once(events,'change',{signal:AbortSignal.any([signal,AbortSignal.timeout(ms)])}).catch(()=>{}); signal.throwIfAborted() }
  const saved=JSON.parse(db.prepare("SELECT data FROM prefs WHERE id='settings'").get()?.data??'{}')
  const defaults=headless
    ? {root:join(home,'共享存储'),mode:'on-demand',dirSync:false,storeDir:'',lightBytes:0,cacheBytes:512*1024**2,projects:[]}
    : {root:join(home,'共享存储'),mode:'cache',dirSync:!system,storeDir:'',lightBytes:1024**2,cacheBytes:2*1024**3,projects:[]}
  let settings={...defaults,...saved}
  if (!STORAGE_MODES.includes(settings.mode)) settings.mode=defaults.mode
  if (typeof settings.dirSync!=='boolean') settings.dirSync=defaults.dirSync
  if (typeof settings.storeDir!=='string') settings.storeDir=''
  // Keep existing service replicas at the top level. The desktop owns a separate
  // namespace per local profile and account inside the chosen directory.
  const mirrorKey=mirror && createHash('sha256').update(home).digest('hex')
  const externalPool=dir=>mirrorKey?join(dir,'.linxiq-mirror',mirrorKey):dir
  const objectDir=()=>settings.storeDir?externalPool(settings.storeDir):defaultObjectDir
  const useDir=()=>!system && settings.dirSync!==false
  let watcher, timer, interval, closed=false, state, serial=Promise.resolve(), error='', pending=false
  let stats={usedBytes:0,objectCount:0}, lastSyncedAt, offline=false
  const rows=new Map()
  const current=()=>[...rows.values()]
  const objects=objectStore({directory:objectDir,api,connect,signal,current,changed,mirror,workspace,
    routing:()=>({region:state.region,cloud:state.plans?.some(plan=>plan.id===state.tier)})})
  const record=db.prepare('INSERT OR REPLACE INTO local VALUES(?,?,?,?)')
  const forget=db.prepare('DELETE FROM local WHERE path=?')
  function merge(delta) {
    if (delta.device!==device || delta.workspace!==initial.workspace) throw Error('账号已变化')
    db.exec('BEGIN')
    try {
      if (delta.reset) { db.exec('DELETE FROM entries'); rows.clear() }
      const put=db.prepare('INSERT OR REPLACE INTO entries VALUES(?,?)')
      for (const e of delta.items) {
        keyOf(e.path)
        rows.set(e.path,e)
        put.run(e.path,JSON.stringify(e))
      }
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    const {items,...rest}=delta
    state=rest
    lastSyncedAt=Date.now()
    offline=false
    if (delta.reset || items.length) events.emit('manifest',{seq:delta.seq,changes:items.map(e=>({path:e.path,rev:e.rev,deletedAt:e.deletedAt,conflictOf:e.conflictOf}))})
  }
  merge(initial)
  const persist=()=>db.prepare("INSERT OR REPLACE INTO prefs VALUES('settings',?)").run(JSON.stringify(settings))
  async function rootCheck() {
    const root=settings.root
    const info=await inspect(root)
    if (!info?.isDirectory() || await realpath(root)!==root || settings.identity!==info.dev+':'+info.ino) throw Error('共享目录已移动或磁盘离线，已暂停同步')
  }
  async function bind(root) {
    if (root!==join(home,'共享存储') && (root===home || root.startsWith(home+sep))) throw Error('请选择独立的共享目录')
    if (!isAbsolute(root) || resolve(root)!==root) throw Error('请选择本机绝对路径')
    // Only adopt an empty, explicitly selected directory. A missing bound volume is never recreated.
    await mkdir(root,{recursive:true,mode:0o700})
    if ((await readdir(root)).length || await realpath(root)!==root) throw Error('请选择没有链接的空目录')
    const info=await inspect(root)
    db.exec('DELETE FROM local')
    settings={...settings,root,identity:info.dev+':'+info.ino}
    persist()
    watchRoot()
  }
  function watchRoot() {
    watcher?.close()
    try { watcher=watch(settings.root,{recursive:true},()=>schedule(450)); watcher.on('error',()=>watcher.close()) } catch { /* periodic rescan */ }
  }
  async function destination(key) {
    await rootCheck()
    const parts=keyOf(key).split('/'), name=parts.pop()
    let parent=settings.root
    for (const part of parts) {
      parent=join(parent,part)
      if (!await inspect(parent)) await mkdir(parent,{mode:0o700})
      if (!(await inspect(parent))?.isDirectory() || (await realpath(parent)).normalize('NFC')!==parent.normalize('NFC')) throw Error('目录包含链接或名称冲突')
    }
    return join(parent,name)
  }
  async function ensurePoolDir(dir) {
    await mkdir(dir,{recursive:true,mode:0o700})
    const info=await inspect(dir)
    if (!info?.isDirectory() || await realpath(dir)!==dir) throw Error('对象池目录包含链接或不可写')
  }
  async function prepareStoreDir(dir) {
    if (!dir) return
    if (!isAbsolute(dir) || resolve(dir)!==dir) throw Error('请选择本机绝对路径')
    await ensurePoolDir(dir)
    const pool=externalPool(dir)
    if (mirrorKey) {
      await ensurePoolDir(dirname(pool))
      await ensurePoolDir(pool)
    }
    // The selected folder may already exist with ACLs that allow reads only.
    const probe=join(pool,'.part-'+randomUUID())
    await writeFile(probe,'',{flag:'wx',mode:0o600})
    await rm(probe)
  }
  // A verified editable copy is still a P0 source after a cache eviction.
  async function workspace(e) {
    if (!useDir()) return
    const before=db.prepare('SELECT * FROM local WHERE sha=? LIMIT 1').get(e.sha256)
    if(!before) return
    const file=await destination(before.path)
    const info=await inspect(file)
    if(!info?.isFile() || info.nlink!==1n || stamp(info)!==before.stamp) return
    return createReadStream(file,{flags:constants.O_RDONLY|(constants.O_NOFOLLOW??0)})
  }
  const pinned=e=>e.pin.includes(device)||settings.mode==='backup'||(settings.mode!=='on-demand'&&settings.projects.includes(e.path.split('/')[0]))
  function recreateRevision(path, expected) {
    const old = rows.get(path)
    return expected === 0 && state.tombstoneRecreation === true && old?.deletedAt ? old.rev : expected
  }
  async function publish(key,stream,baseRev) {
    const path=keyOf(key)
    if(!Number.isSafeInteger(baseRev) || baseRev<0) throw Error('请指定写入的基础版本')
    const {file,size,sha256}=await objects.ingest(stream)
    if (baseRev === 0) await refresh()
    return api('put',{path,size,sha256,baseRev:recreateRevision(path,baseRev)},file)
  }
  async function localChanges() {
    await rootCheck()
    const previous=new Map(db.prepare('SELECT * FROM local').all().map(r=>[r.path,r]))
    const seen=new Set(),blocked=[]
    async function walk(dir,prefix) {
      if (!(await inspect(dir))?.isDirectory() || (await realpath(dir)).normalize('NFC')!==dir.normalize('NFC'))
        throw Error('目录已变化')
      for (const item of await readdir(dir,{withFileTypes:true})) {
        signal.throwIfAborted()
        if (item.name.startsWith('.linxiq-') || item.name==='.DS_Store') continue
        const file=join(dir,item.name), key=(prefix+item.name).normalize('NFC')
        if (item.isSymbolicLink()) { blocked.push(key+'/');seen.add(key);continue }
        if (item.isDirectory()) { await walk(file,key+'/'); continue }
        if (!prefix || !item.isFile()) continue
        seen.add(key)
        const before=previous.get(key), st=await inspect(file)
        if (!st?.isFile() || st.nlink!==1n || before?.stamp===stamp(st)) continue
        try { keyOf(key) } catch { error='有文件名不支持跨平台同步';continue }
        const data=await objects.ingest(createReadStream(file,{flags:constants.O_RDONLY|(constants.O_NOFOLLOW??0)}))
        const after=await inspect(file)
        if (!after || stamp(after)!==stamp(st)) continue
        const e=rows.get(key)
        let rev=before?.rev??recreateRevision(key,0)
        if (e && !e.deletedAt && e.sha256===data.sha256) rev=e.rev
        else if (before?.sha!==data.sha256) {
          const written=await api('put',{path:key,baseRev:rev,size:data.size,sha256:data.sha256},data.file)
          rev=written.rev
          const latest = await inspect(file)
          if (!latest || stamp(latest) !== stamp(st)) schedule()
          if (written.conflictOf) {
            // Keep the changed bytes under their new name before restoring the winning revision.
            const conflict=await destination(written.path)
            await copyFile(data.file,conflict,constants.COPYFILE_EXCL)
            record.run(written.path,stamp(await inspect(conflict)),data.sha256,rev)
            rev=before?.rev??0
          }
        }
        record.run(key,stamp(st),data.sha256,rev)
      }
    }
    await walk(settings.root,'')
    await rootCheck()
    for (const [key,before] of previous) if (!seen.has(key) && !blocked.some(prefix=>key.startsWith(prefix))) {
      const e=rows.get(key)
      if (e && !e.deletedAt && e.rev===before.rev) {
        try { await api('edit',{path:key,action:'delete',baseRev:before.rev}) }
        catch (err) { if (err.code!=='STORAGE_CHANGED') throw err }
      }
      forget.run(key)
    }
  }
  async function materialize(e,force=false) {
    const before=db.prepare('SELECT * FROM local WHERE path=?').get(e.path)
    const autoLight=settings.mode!=='on-demand' && e.size<=settings.lightBytes
    const hydrate=!e.deletedAt && (force || before && before.sha===e.sha256 && e.updatedBy===device || pinned(e) || autoLight)
    if (!before && !hydrate) return
    if (before && !e.deletedAt && before.sha===e.sha256 && hydrate) {
      if (before.rev!==e.rev) record.run(e.path,before.stamp,before.sha,e.rev)
      return
    }
    const file=await destination(e.path)
    const content=hydrate?await objects.get(e,device):null
    if (file!==await destination(e.path)) throw Error('路径已变化')
    const st=await inspect(file)
    // A row in local means we previously observed a real workspace file.
    // Its absence is a local edit; the next scan reconciles it with the
    // published revision. Hydrating now would undo the user's deletion.
    if (before && !st && !e.deletedAt) { schedule(); return }
    if (st && (!before || before.stamp!==stamp(st))) return
    const tmp=join(settings.root,'.linxiq-new-'+randomUUID())
    const backup=join(settings.root,'.linxiq-save-'+randomUUID())
    // Fully prepare the new bytes before changing the visible tree. A crash after
    // moving aside a file must never turn into a new user deletion on restart.
    if (content) await copyFile(content.file,tmp,constants.COPYFILE_EXCL)
    try {
      if (st) {
        await rename(file,backup)
        if (await digestFile(backup)!==before.sha) {
          await copyFile(backup,file,constants.COPYFILE_EXCL)
          throw Error('文件正在编辑，稍后重试')
        }
      }
      if (content) {
        try { await link(tmp,file) }
        catch (problem) {
          if (!['EPERM','EXDEV','ENOTSUP'].includes(problem.code)) throw problem
          await copyFile(tmp,file,constants.COPYFILE_EXCL)
        }
        await rm(tmp)
        record.run(e.path,stamp(await inspect(file)),e.sha256,e.rev)
      }
      if (!content) forget.run(e.path)
      if (st) await rm(backup)
    } finally { if(content) await rm(tmp,{force:true}) }
  }
  async function scanObjects() {
    const dir=objectDir()
    await mkdir(dir,{recursive:true,mode:0o700})
    const files=[]
    let total=0
    for (const name of await readdir(dir)) if (/^[a-f0-9]{64}$/.test(name)) {
      const st=await inspect(join(dir,name))
      if (st) { files.push({name,time:Number(st.mtimeMs),size:Number(st.size)}); total+=Number(st.size) }
    }
    stats={usedBytes:total,objectCount:files.length}
    return {dir,files,total}
  }
  async function trim() {
    let {dir,files,total}=await scanObjects()
    const byHash=new Map()
    for (const entry of current()) {
      if (!byHash.has(entry.sha256)) byHash.set(entry.sha256,[])
      byHash.get(entry.sha256).push(entry)
    }
    let count=files.length
    for (const f of files.sort((a,b)=>a.time-b.time)) {
      const linked=byHash.get(f.name)??[]
      if (linked.length && (total<=settings.cacheBytes || linked.some(pinned))) continue
      if (Date.now()-f.time<60000) continue
      if (!mirror && linked.some(e=>e.replicas.includes(device))) {
        const e=linked[0]
        try { await api('edit',{action:'release',path:e.path,baseRev:e.rev}) } catch { continue }
      }
      await rm(join(dir,f.name),{force:true})
      total-=f.size
      count--
    }
    stats={usedBytes:Math.max(0,total),objectCount:Math.max(0,count)}
  }
  async function prefetchReplicas() {
    if (mirror || !['projects','backup'].includes(settings.mode) || settings.cacheBytes<=0) return
    let {total}=await scanObjects()
    const fetched=new Set()
    for (const e of current()) {
      signal.throwIfAborted()
      if (e.deletedAt || !pinned(e) || e.replicas.includes(device) || fetched.has(e.sha256)) continue
      if (total+e.size>settings.cacheBytes) continue
      fetched.add(e.sha256)
      try {
        await objects.get(e,device)
        total+=e.size
      } catch { error='部分供盘副本等待同步，请检查源设备在线状态' }
    }
  }
  const queue=fn=>{
    const task=serial.then(()=>{ signal.throwIfAborted(); if (closed) throw Error('已停止'); return fn() })
    serial=task.catch(()=>{})
    return task
  }
  const refresh=async()=>{
    try { merge(await api('tree',{since:state.seq})) }
    catch (problem) { offline=true; throw problem }
  }
  const sync=()=>queue(async()=>{
    error=''
    await refresh()
    if (useDir()) { await localChanges(); await refresh() }
    const sent=new Set(), wanted=new Set(state.wanted)
    // Answer pending bridge requests before waiting for a different device's cold files.
    for (const e of current().sort((a,b)=>Number(wanted.has(b.sha256))-Number(wanted.has(a.sha256)))) {
      signal.throwIfAborted()
      if (!mirror && e.replicas.includes(device) && !e.replicas.includes('cloud:'+state.tier) && !sent.has(e.sha256) &&
          (wanted.has(e.sha256) || state.tier!=='bridge' && !e.deletedAt)) {
        sent.add(e.sha256)
        try { await objects.push(e) } catch { error='部分文件等待云端同步' }
      }
    }
    if (useDir()) for (const e of current()) {
      signal.throwIfAborted()
      try { await materialize(e) } catch { error='部分文件等待同步，请检查副本电脑与目录权限' }
    } else {
      await prefetchReplicas()
    }
    await trim()
    notify()
  })
  function schedule(ms=80) {
    if (closed || pending) return
    pending=true
    timer=setTimeout(()=>{ pending=false; void sync().catch(()=>{error='同步已暂停，请检查共享目录、网络和权限'}) },ms)
    timer.unref?.()
  }
  if (useDir()) {
    if (!settings.identity) await bind(settings.root)
    else watchRoot()
  }
  await scanObjects().catch(()=>{})
  interval=setInterval(()=>schedule(),30000).unref()
  const status=()=>({...state,offline,lastSyncedAt,settings:{...settings,defaultRoot:settings.root===join(home,'共享存储'),defaultStoreDir:!settings.storeDir},stats:{...stats},headless,platform:process.platform,error,items:current()})
  function entry(key) {
    const e=rows.get(keyOf(key))
    if (!e || e.deletedAt) throw Error('文件不在共享目录中')
    return e
  }
  return {sync,events,status,objects,entry,device,
    wake(){events.emit('change'); schedule()},
    get:async key=>{const e=entry(key); return {...await objects.get(e,device),entry:e}},
    put:(key,stream,baseRev)=>queue(async()=>{const e=await publish(key,stream,baseRev);await refresh();schedule();return e}),
    edit:data=>queue(async()=>{const e=await api('edit',data);await refresh();schedule();return e}),
    async configure(data) {
      return queue(async()=>{
        const storeDir=typeof data.storeDir==='string'?data.storeDir.trim():settings.storeDir
        const root=data.root || settings.root
        if (storeDir && (data.root || storeDir!==settings.storeDir) && (within(root,storeDir) || within(storeDir,root))) {
          throw Error('对象池目录不能与同步目录重叠')
        }
        if (storeDir!==settings.storeDir) await prepareStoreDir(storeDir)
        if (typeof data.mode==='string') {
          if (!STORAGE_MODES.includes(data.mode)) throw Error('不支持的存储模式')
          settings.mode=data.mode
          if (data.mode==='on-demand') {
            if (data.lightBytes===undefined) settings.lightBytes=0
            if (data.projects===undefined) settings.projects=[]
          }
        }
        if (typeof data.dirSync==='boolean' && !system) {
          settings.dirSync=data.dirSync
          if (!data.dirSync) watcher?.close()
        }
        if (data.root && data.root!==settings.root) {
          if (system) throw Error('请在个人会话中更换目录')
          if (headless && data.dirSync===undefined) settings.dirSync=true
          await bind(data.root)
        } else if (useDir() && !settings.identity) {
          await bind(settings.root)
        } else if (useDir()) {
          watchRoot()
        }
        for (const key of ['cacheBytes','lightBytes']) if (Number.isSafeInteger(data[key]) && data[key]>=0) settings[key]=data[key]
        if (Array.isArray(data.projects) && data.projects.every(x=>typeof x==='string'&&!x.includes('/'))) settings.projects=[...new Set(data.projects.filter(Boolean))]
        if (data.tier && data.tier!==state.tier) await api('plan',{tier:data.tier})
        settings.storeDir=storeDir
        persist(); schedule()
        return {ok:true}
      })
    },
    async close(){closed=true;clearTimeout(timer);clearInterval(interval);watcher?.close();await serial;db.close()}
  }
}
