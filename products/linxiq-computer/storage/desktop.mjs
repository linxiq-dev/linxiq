// Windows service installation: the user's editable directory is read and written only
// by a process running as that user, never by the service account.
import { linesOf } from '../lines.js'
import { createReadStream } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { storageEngine } from './sync.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

const lifetime=new AbortController()
const {signal}=lifetime
process.stdin.once('end',()=>lifetime.abort())
const messages=linesOf(process.stdin)
const {scope,base,token}=JSON.parse((await messages.next()).value)
if (!/^[a-f0-9]{64}$/.test(scope) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('Invalid storage session')
const home=join(process.env.LOCALAPPDATA || homedir(),'linxiq','storage',scope)
const url=key=>base+'/storage/file/'+key.split('/').map(encodeURIComponent).join('/')
async function call(address,options={}) {
  const response=await fetch(address,{...options,signal,redirect:'error',headers:{authorization:'Bearer '+token,...options.headers}})
  if(!response.ok) throw Object.assign(Error('Storage request refused'),{code:response.status===409?'STORAGE_CHANGED':undefined})
  return response
}
async function api(op,data) {
  if(op==='tree') {
    const tree=await (await call(base+'/storage/tree')).json()
    return {...tree,reset:true}
  }
  if(op==='put') {
    const file=join(home,'objects',data.sha256)
    return (await call(url(data.path),{method:'PUT',duplex:'half',body:data.size?createReadStream(file):Buffer.alloc(0),
      headers:{'x-base-rev':String(data.baseRev),'content-length':String(data.size)}})).json()
  }
  if(op==='edit' && data.action==='delete') return (await call(url(data.path),{method:'DELETE',headers:{'x-base-rev':String(data.baseRev)}})).json()
  throw Error('Unsupported mirror operation')
}
const engine=await storageEngine({home,api,signal,initial:await api('tree'),mirror:async entry=>
  (await call(url(entry.path),{headers:{'if-match':String(entry.rev)}})).body})
writeFileAtomic(join(home,'local.json'),JSON.stringify({base,token}),0o600)
try {
  for await(const line of messages) {
    const {id,settings}=JSON.parse(line)
    try {
      if (settings) await engine.configure(settings)
      engine.wake()
      const {root,defaultRoot,dirSync}=engine.status().settings
      process.stdout.write(JSON.stringify({id,root,defaultRoot,dirSync})+'\n')
    } catch {process.stdout.write(JSON.stringify({id,error:true})+'\n')}
  }
} finally {await engine.close()}
