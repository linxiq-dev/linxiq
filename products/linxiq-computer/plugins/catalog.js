/**
 * The plugins a person can install with one click, from two lists of the same entries:
 *
 *   bundled   in this client since it was built (LINXIQ_PLUGIN_CATALOG), its packages beside the program
 *   online    <server>/api/v1/resources/linxiq-plugins/current/catalog.json, published apart from the client:
 *             { kind: "linxiq-plugins", issuedAt, plugins: [entry…], signature }, signed with a release key
 *             (release-keys.js) like the client's own updates, so a server that was taken over offers nothing
 *
 * An entry pins its package's SHA-256 and its publisher's key. The newer version of a plugin wins. The online list is
 * read when the plugin center opens, never at startup; the last good one is kept for a computer that is offline, and
 * an older one is refused once a newer was seen.
 */
import { createHash, createPublicKey } from 'node:crypto'
import { dirname, join, basename } from 'node:path'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { RELEASE_KEYS, verifyReleaseManifest } from '../release-keys.js'
import { newerVersion } from '../update.js'
import { pluginOwnerError, pluginOwnerHint } from './hints.js'
import { LXP_MAX_BYTES, isRetiredPluginId } from './lxp.js'
import { createPluginStore } from './runner.js'

export const PLUGIN_RESOURCE = 'linxiq-plugins'
const CATALOG_PATH = `/api/v1/resources/${PLUGIN_RESOURCE}/current/`
const CATALOG_BYTES = 512 * 1024
const FRESH_MS = 60_000

const required = (ok, message = '插件目录内容无效') => { if (!ok) throw new Error(message) }
const label = (s,n) => typeof s === 'string' && s.length > 0 && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s)
export function validateCatalog(input) {
  required(Array.isArray(input) && input.length <= 256)
  const keys = new Map(), seen = new Set()
  return input.map(item => {
    const {id,title,version,description,file,sha256,publicKey,keyId,platform,url} = item
    // One version of a plugin for each system.
    required(label(id,64) && /^[a-z][a-z0-9-]*$/.test(id) && !seen.has(`${id} ${platform}`))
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
    seen.add(`${id} ${platform}`)
    return {id,title,description,version,keyId,publicKey:pem,platform,file,sha256,...(url && {url})}
  }).filter(item => !isRetiredPluginId(item.id))
}

/** The online list as it was published, or a reason it is not taken. */
export function readOnlineCatalog(text, keys = RELEASE_KEYS) {
  const document = JSON.parse(text)
  required(document?.kind === 'linxiq-plugins' && Number.isFinite(Date.parse(document.issuedAt)), '在线插件目录的格式不对')
  required(verifyReleaseManifest(document, keys), '在线插件目录没有有效的发布签名')
  return { issuedAt: Date.parse(document.issuedAt), plugins: validateCatalog(document.plugins) }
}

async function read(url, request, limit, timeoutMs) {
  const reply=await request(url, {redirect:'error', credentials:'omit', signal:AbortSignal.timeout(timeoutMs)})
  if (!reply.ok || Number(reply.headers.get('content-length'))>limit || !reply.body) {
    await reply.body?.cancel()
    throw Error(`插件下载失败（HTTP ${reply.status}）`)
  }
  const parts=[]
  let total=0
  for await (const data of reply.body) {
    total+=data.length
    required(total<=limit, '插件超过大小限制')
    parts.push(data)
  }
  return Buffer.concat(parts)
}

const publisherOf = pem => createHash('sha256').update(createPublicKey(pem).export({ type: 'spki', format: 'der' })).digest('hex')

export function createDistribution({
  entries = typeof __LINXIQ_PLUGIN_CATALOG__ !== 'undefined' ? __LINXIQ_PLUGIN_CATALOG__ : [],
  folder = join(dirname(process.argv[1] ?? ''),'bundled-plugins'),
  platform = process.platform+'-'+process.arch, request = globalThis.fetch, releaseKeys = RELEASE_KEYS, now = Date.now, trusted = {},
}={}) {
  const bundled=validateCatalog(entries)
  const builtinKeys={...Object.fromEntries(bundled.map(p=>[p.keyId,p.publicKey])),...trusted}
  let last
  const saved = directory => {
    try { return readOnlineCatalog(readFileSync(join(directory, 'catalog.json'), 'utf8'), releaseKeys) } catch { return undefined }
  }
  /** The online list: read again after a minute; what cannot be read or is older than the one kept leaves that one. */
  async function online({ directory, server }) {
    if (!server) return { plugins: [] }
    if (last?.server === server && last.directory === directory && now() - last.at < FRESH_MS) return last.catalog
    const kept = saved(directory)
    let catalog
    try {
      const text = (await read(new URL(`${CATALOG_PATH}catalog.json`, server), request, CATALOG_BYTES, 10_000)).toString('utf8')
      const fresh = readOnlineCatalog(text, releaseKeys)
      if (kept && fresh.issuedAt < kept.issuedAt) catalog = kept
      else {
        catalog = fresh
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        if (fresh.issuedAt !== kept?.issuedAt) writeFileAtomic(join(directory, 'catalog.json'), text)
      }
    } catch { catalog = { plugins: kept?.plugins ?? [], failed: true } }
    last = { server, directory, at: now(), catalog }
    return catalog
  }
  /** Every plugin once: the newest version for this system, or one for another system when there is none. */
  async function offers(at) {
    const { plugins, failed } = await online(at)
    const best = new Map()
    const rank = item => item.platform === platform ? 1 : 0
    for (const item of [...bundled.map(entry => ({ ...entry })), ...plugins.map(entry => ({ ...entry, online: true }))]) {
      if (isRetiredPluginId(item.id)) continue
      const other = best.get(item.id)
      if (!other || rank(item) > rank(other) || rank(item) === rank(other) && newerVersion(item.version, other.version)) best.set(item.id, item)
    }
    return { items: [...best.values()], failed }
  }
  const packageUrl = (item, server) => item.url ?? (item.online && server ? new URL(CATALOG_PATH + encodeURIComponent(item.file), server).href : undefined)
  function inaccessible(item, server) {
    if (item.platform!==platform) return '当前系统不支持此插件'
    return existsSync(join(folder,item.file)) || packageUrl(item, server) ? '' : '未找到随客户端提供的插件包'
  }
  async function list(host, { directory, server } = {}) {
    const [{plugins}, { items, failed }] = await Promise.all([host.status(), offers({ directory, server })])
    return {items:items.map(item=>{
      const {id,title,version,description} = item
      const reason=inaccessible(item, server)
      const current=plugins.find(p=>p.id===id)
      const installed=current?.version===version && current.manifestVersion===2 && host.matchesCatalog(id,item.sha256) === true
      // A newer version of what is installed, from the same publisher: one click, and what the person decided stays.
      const update=!!current?.version && !reason && newerVersion(version, current.version) && host.publisherOf?.(id) === publisherOf(item.publicKey)
      return {id,title,version,description,available:!reason,installed,...(update && {update}),...(reason && {reason})}
    }),...(failed && {notice:pluginOwnerHint('PLUGIN_CATALOG_UNAVAILABLE')})}
  }
  /** `resident`: installs only what linxiq keeps running itself (residents.js), and otherwise everything but that. */
  async function install(host, { directory, server, id: pluginId, resident = false, updateOnly }) {
    if (isRetiredPluginId(pluginId)) throw pluginOwnerError('PLUGIN_RETIRED')
    const item=(await offers({ directory, server })).items.find(p=>p.id===pluginId)
    required(item && !inaccessible(item, server), '插件包不可用')
    const source=join(folder,item.file)
    let bytes
    if (existsSync(source)) {
      const info=lstatSync(source)
      required(info.isFile() && info.size>0 && info.size<=LXP_MAX_BYTES,'插件文件类型或大小无效')
      bytes=readFileSync(source)
    } else bytes=await read(packageUrl(item, server),request,LXP_MAX_BYTES,10*60_000)
    required(createHash('sha256').update(bytes).digest('hex')===item.sha256,'插件包与目录登记的版本不符')
    mkdirSync(directory,{recursive:true,mode:0o700})
    const staging=mkdtempSync(join(directory,'.install-'))
    try {
      const sourceDir=join(staging,'plugin.lxp')
      writeFileSync(sourceDir,bytes,{flag:'wx',mode:0o600})
      const verifier=createPluginStore({directory:join(staging,'check'),trustedKeys:{[item.keyId]:item.publicKey}})
      const manifest=verifier.inspect(sourceDir)
      required(manifest.id===item.id && manifest.version===item.version && manifest.manifestVersion===2)
      if (!!manifest.resident !== resident) throw pluginOwnerError(resident ? 'PLUGIN_NOT_RESIDENT' : 'PLUGIN_RESIDENT')
      // The publisher stays trusted here, also when the list cannot be read later.
      if (!resident && builtinKeys[item.keyId] !== item.publicKey) await host.admin('trust',{keyId:item.keyId,publicKey:item.publicKey})
      if (updateOnly) {
        // Revalidate the running installation after the network request, before handing
        // over to the host. Never install an unrequested plugin or change publisher.
        const current = (await host.status()).plugins.find(p => p.id === pluginId)
        required(resident && !item.url && current?.enabled && current.version === updateOnly.from &&
          item.version === updateOnly.to && newerVersion(item.version,current.version) &&
          trusted[item.keyId] === item.publicKey && host.publisherOf?.(pluginId) === publisherOf(item.publicKey) &&
          await updateOnly.current(), '已取消自动更新，请在插件中心重新核对。')
      }
      const result=await host.admin('install',{sourceDir})
      return {...result,installed:true}
    } finally {
      // The directory is unique, created above and contains no user input files.
      rmSync(staging,{recursive:true,force:true})
    }
  }
  return {builtinKeys,list,install}
}
