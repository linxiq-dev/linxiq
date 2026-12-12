/**
 * Immutable release metadata, supplied at build time. A catalog entry pins both the
 * artifact and its publisher. Local installation never needs a bearer, login to a
 * source repository, or a developer toolchain. No catalog is fetched on startup.
 */
import { createHash, createPublicKey } from 'node:crypto'
import { dirname, join, basename } from 'node:path'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { LXP_MAX_BYTES } from './lxp.js'
import { createPluginStore } from './runner.js'

const required = (ok, message = '插件目录内容无效') => { if (!ok) throw new Error(message) }
const label = (s,n) => typeof s === 'string' && s.length > 0 && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s)
export function validateCatalog(input) {
  required(Array.isArray(input) && input.length <= 64)
  const keys = new Map(), ids = new Set()
  return input.map(item => {
    const {id,title,version,description,file,sha256,publicKey,keyId,platform,url} = item
    required(label(id,64) && /^[a-z][a-z0-9-]*$/.test(id) && !ids.has(id))
    required(label(title,128) && label(description,256) && label(version,96) && label(keyId,120) && /^[A-Za-z0-9_-]+$/.test(keyId))
    required(typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256))
    required(label(platform,64) && /^(?:win32|darwin|linux)-(?:x64|arm64)$/.test(platform))
    required(label(file,160) && /^[A-Za-z0-9][A-Za-z0-9_.-]*\.lxp$/.test(file) && basename(file)===file)
    if (url !== undefined) {
      const endpoint = new URL(url)
      required(endpoint.protocol==='https:' && !endpoint.username && !endpoint.password && !endpoint.hash && !endpoint.search)
    }
    required(typeof publicKey === 'string' && publicKey.startsWith('-----BEGIN PUBLIC KEY-----') && publicKey.length < 1024)
    const key=createPublicKey(publicKey)
    required(key.asymmetricKeyType === 'ed25519')
    const pem=key.export({type:'spki',format:'pem'})
    required(!keys.has(keyId) || keys.get(keyId) === pem)
    keys.set(keyId,pem)
    ids.add(id)
    return {id,title,description,version,keyId,publicKey:pem,platform,file,sha256,...(url && {url})}
  })
}

async function download(url, request) {
  const reply=await request(url, {redirect:'error', credentials:'omit', signal:AbortSignal.timeout(60_000)})
  if (!reply.ok || Number(reply.headers.get('content-length'))>LXP_MAX_BYTES || !reply.body) {
    await reply.body?.cancel()
    throw Error('插件下载失败')
  }
  const parts=[]
  let total=0
  for await (const data of reply.body) {
    total+=data.length
    required(total<=LXP_MAX_BYTES, '插件超过大小限制')
    parts.push(data)
  }
  return Buffer.concat(parts)
}

export function createDistribution({
  entries = typeof __LINXIQ_PLUGIN_CATALOG__ !== 'undefined' ? __LINXIQ_PLUGIN_CATALOG__ : [],
  folder = join(dirname(process.argv[1] ?? ''),'bundled-plugins'),
  platform = process.platform+'-'+process.arch, request = globalThis.fetch,
}={}) {
  const catalog=validateCatalog(entries)
  const builtinKeys=Object.fromEntries(catalog.map(p=>[p.keyId,p.publicKey]))
  function accessible(item) {
    if (item.platform!==platform) return '当前系统不支持此版本'
    return existsSync(join(folder,item.file)) || item.url ? '' : '未找到随客户端提供的插件包'
  }
  async function list(host) {
    const {plugins} = await host.status()
    return {items:catalog.map(item=>{
      const {id,title,version,description} = item
      const reason=accessible(item)
      const installed=plugins.some(p=>p.id===id && p.version===version && p.manifestVersion===2) && host.matchesCatalog(id,item.sha256) === true
      return {id,title,version,description,available:!reason,installed,...(reason && {reason})}
    })}
  }
  async function install(host, directory, pluginId) {
    const item=catalog.find(p=>p.id===pluginId)
    required(item && !accessible(item), '插件包不可用')
    const source=join(folder,item.file)
    let bytes
    if (existsSync(source)) {
      const info=lstatSync(source)
      required(info.isFile() && info.size>0 && info.size<=LXP_MAX_BYTES,'插件文件类型或大小无效')
      bytes=readFileSync(source)
    } else {
      required(item.url)
      bytes=await download(item.url,request)
    }
    required(createHash('sha256').update(bytes).digest('hex')===item.sha256,'插件包与客户端登记的版本不符')
    mkdirSync(directory,{recursive:true,mode:0o700})
    const staging=mkdtempSync(join(directory,'.install-'))
    try {
      const sourceDir=join(staging,'plugin.lxp')
      writeFileSync(sourceDir,bytes,{flag:'wx',mode:0o600})
      const verifier=createPluginStore({directory:join(staging,'check'),trustedKeys:{[item.keyId]:item.publicKey}})
      const manifest=verifier.inspect(sourceDir)
      required(manifest.id===item.id && manifest.version===item.version && manifest.manifestVersion===2)
      const result=await host.admin('install',{sourceDir})
      return {...result,installed:true}
    } finally {
      // The directory is unique, created above and contains no user input files.
      rmSync(staging,{recursive:true,force:true})
    }
  }
  return {builtinKeys,list,install}
}
