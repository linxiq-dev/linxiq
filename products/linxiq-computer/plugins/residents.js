/**
 * Resident plugins: programs linxiq keeps running as its own, not as the person's (docs/design/plugin-runner.md). On a
 * Windows service install they start with the service, with nobody signed in to Windows, as the service's account;
 * elsewhere with linxiq, as whoever it runs as. Only packages signed with linxiq's own release keys.
 *
 *   <home>/residents/<account>/    what plugins/<account> is for the person's plugins (host.js): packages, policy.json,
 *                                  data. The folder belongs to linxiq's own account: nobody else can read it
 *
 * They follow the account this computer is signed in to: they run while it is, whether or not the server can be reached,
 * the computer is paused or the person has taken over the desktop. What Agents may ask of them goes through bridge.js
 * like any plugin's; `session` puts them beside the person's plugins there, so that the plugin center, the command line
 * and an Agent see one list.
 */
import { execFile, spawn } from 'node:child_process'
import { createPublicKey, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { RELEASE_KEYS } from '../release-keys.js'
import { TOOLS_CHANGED } from './bridge.js'
import { createDistribution } from './catalog.js'
import { pluginOwnerError } from './hints.js'
import { createPluginHost } from './host.js'
import { digest } from './policy.js'

const STAMP = 'resident:'
/** How long after a failed start the next one is tried. */
const RETRY_MS = 30_000
/** Where the person's plugins are not there to answer, or the package is not one of theirs. */
const NOT_THERE = ['PLUGIN_RESIDENT', 'PLUGIN_UNTRUSTED_SIGNER', 'PLUGIN_PAUSED', 'NO_SESSION']
const BY_ID = ['enable', 'disable', 'remove', 'rollback', 'resources', 'bind', 'logs', 'settingsGet', 'settingsSet']

/**
 * linxiq's folder for them, which only its own account can read: made so before anything is written into it. With
 * `person` (their Windows account) it is that person's: theirs to write, and the administrators' to see.
 */
export async function privateFolder(folder, { service = false, person, icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), run = promisify(execFile) } = {}) {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const at = lstatSync(folder)
  if (!at.isDirectory()) throw new Error('The folder of the resident plugins is not a folder')
  if (process.platform !== 'win32') {
    if (at.uid !== process.getuid()) throw new Error('The folder of the resident plugins belongs to somebody else')
    chmodSync(folder, 0o700)
  }
  // The service's home is readable by everybody signed in here (installer.nsi): only SYSTEM (S-1-5-18) from here down.
  // Run as the person, it is in their own profile.
  if (service) await run(icacls, [folder, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', ...(person ? ['*S-1-5-32-544:(OI)(CI)F', `${person}:(OI)(CI)M`] : [])], { timeout: 15_000, windowsHide: true })
}

/**
 * @param {{ home: string, service?: boolean, identity: () => Promise<[string, string, string] | null> | [string, string, string] | null,
 *   methods?: Record<string, (params: object, context: { pluginId: string, signal: AbortSignal }) => unknown>,
 *   onNotify?: (event: object) => void, log?: (line: string) => void }} options
 *   identity: the server, account and device ID to run for (the plugins' own, bridge.js), or null for none
 *   methods: what these programs may ask of linxiq (linxiq/<name> requests)
 */
export function createResidents({ home, service = false, identity, methods = {}, onNotify, log = () => {}, keys = RELEASE_KEYS, runner = {}, every = 5_000,
  create = createPluginHost, prepare = folder => privateFolder(folder, { service }), distribution: from = {}, now = Date.now }) {
  const root = join(home, 'residents')
  const trusted = Object.fromEntries(keys.map(({ id, spki }) => [id, createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' }).export({ type: 'spki', format: 'pem' })]))
  const distribution = createDistribution({ ...from, trusted })
  /** The host that runs, and for which account (the hash bridge.js sends too). */
  let instance, instanceId, scope, deviceId, lifecycle, closed = false, retryAt = 0
  let serving = 0, updating = false
  const migrating = new Set()
  // The paired desktop release carries an optional company migration. Only update
  // an enabled, release-signed resident once, with the account's original data.
  async function updateCompany(version, idle) {
    if (!instance || serving || updating || closed || !idle()) return
    const host = instance, key = scope
    const who = await identity()
    if (!who || digest(who) !== key || !who[0]?.startsWith('https://') || host !== instance) return
    const record = join(folderOf(key), 'updated-company-' + version)
    if (migrating.has(record) || existsSync(record)) return
    const at = { directory: root, server: who[0] }
    const current = async () => {
      const identityNow = await identity()
      return !closed && idle() && !serving && host === instance && key === scope && !!identityNow && digest(identityNow) === key
    }
    const before = (await host.status()).plugins.find(p => p.id === 'company' && p.enabled && p.resident)
    if (!before || before.version === version || !host.running('company') || !await current()) return
    const offer = (await distribution.list(host, at)).items.find(p => p.id === 'company' && p.version === version && p.update)
    if (!offer || !await current()) return
    migrating.add(record)
    try {
      await distribution.install(host, { ...at, resident: true, id: 'company', updateOnly: {
        from: before.version, to: version, current: async () => {
          if (updating || !await current()) return false
          updating = true
          return true
        },
      } })
      const after = (await host.status()).plugins.find(p => p.id === 'company')
      if (!after?.enabled || after.version !== version || !host.running('company')) {
        if (after?.canRollback && after.version === version) await host.admin('rollback', { id: 'company' })
        throw new Error('公司插件未就绪，请在插件中心核对运行状态')
      }
      const { writeFileSync } = await import('node:fs')
      writeFileSync(record, version, { mode: 0o600, flag: 'wx' })
      log('company plugin updated to ' + version)
    } catch (error) {
      if (!updating) migrating.delete(record)
      throw error
    } finally { updating = false }
  }
  let work = Promise.resolve()
  const serial = fn => { const result = work.then(fn); work = result.catch(() => {}); return result }
  const folderOf = key => join(root, key.slice(0, 20))

  async function stop() {
    const old = instance
    instance = scope = lifecycle = undefined
    await old?.close()
  }
  async function open(key) {
    await prepare(root)
    const lifetime = lifecycle = Object.freeze({})
    const guarded = Object.fromEntries(Object.entries(methods).map(([name, run]) => [name, async (params, context) => {
      const who = await identity()
      if (!who || closed || lifecycle !== lifetime || digest(who) !== key || context.signal.aborted) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      return run(params, { ...context, accountScope: key })
    }]))
    const host = create({ directory: folderOf(key), builtinKeys: trusted, deviceId: () => deviceId,
      onResourceNotification: onNotify, onToolsChanged: () => onNotify?.({ method: TOOLS_CHANGED }),
      resident: { runner: { ...runner, spawn, methods: guarded } } })
    try { await host.start() } catch (error) { lifecycle = undefined; await host.close().catch(() => {}); throw error }
    // Retire the legacy resident AI company plugin automatically on upgrade.
    if (host.has('company')) {
      await host.admin('remove', { id: 'company' }).catch(() => host.admin('disable', { id: 'company' }).catch(() => {}))
      log('resident plugins: retired legacy company plugin')
    }
    instance = host
    instanceId = randomUUID()
    scope = key
  }
  /** Runs what is installed for the account signed in now, and nothing for another. */
  const sync = () => serial(async () => {
    const who = closed ? null : await identity()
    const key = who ? digest(who) : undefined
    if (instance && scope !== key) await stop()
    if (!key) return
    deviceId = who[2]
    if (instance || now() < retryAt || !existsSync(join(folderOf(key), 'policy.json'))) return
    try { await open(key); log('resident plugins: started') }
    catch (error) { retryAt = now() + RETRY_MS; log(`resident plugins: not started (${error?.code ?? error?.message})`) }
  })
  const timer = setInterval(() => void sync().catch(error => log(`resident plugins: ${error?.message}`)), every)
  timer.unref()

  /** For the first installation there is no host yet. */
  const ready = key => serial(async () => {
    const who = closed ? null : await identity()
    if (!who || digest(who) !== key) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
    // Another account signed in since the last look.
    if (instance && scope !== key) await stop()
    if (!instance) { deviceId = who[2]; await open(key) }
    return instance
  })
  async function install(req) {
    if (req.params?.id === 'company') throw new Error('旧版 AI 公司插件已下线，请使用共享存储与共享服务')
    const host = await ready(req.scope)
    return req.action === 'installCatalog'
      ? distribution.install(host, { directory: root, server: req.server, id: req.params?.id, resident: true })
      : host.admin('install', req.params)
  }
  /** One list of both. The person's is missing while nobody is signed in to Windows. */
  async function status(req, here, person) {
    const [theirs, ours] = await Promise.allSettled([person(req), here?.status()])
    const any = ours.value?.plugins.length > 0
    if (theirs.status === 'rejected') { if (any && NOT_THERE.includes(theirs.reason?.code)) return ours.value; throw theirs.reason }
    if (!any) return theirs.value
    return { ...theirs.value, plugins: [...theirs.value.plugins, ...ours.value.plugins], writers: [...theirs.value.writers, ...ours.value.writers], rules: [...(theirs.value.rules ?? []), ...(ours.value.rules ?? [])],
      accessRevision: JSON.stringify([theirs.value.accessRevision, ours.value.accessRevision]), bindings: { ...theirs.value.bindings, ...ours.value.bindings } }
  }
  async function catalog(req, here, person) {
    const theirs = await person(req).catch(error => { if (NOT_THERE.includes(error?.code)) return undefined; throw error })
    if (theirs && !here) return theirs
    const ours = await distribution.list(here ?? { status: async () => ({ plugins: [] }), matchesCatalog: () => false }, { directory: root, server: req.server })
    const filterCompany = list => ({ ...list, items: (list.items ?? []).filter(item => item.id !== 'company') })
    if (!theirs) return filterCompany(ours)
    const own = new Map(ours.items.filter(item => here.has(item.id) && item.id !== 'company').map(item => [item.id, item]))
    return filterCompany({ ...theirs, items: theirs.items.map(item => own.get(item.id) ?? item) })
  }
  async function admin(req, here, person) {
    const { action, params = {} } = req
    if (action === 'status') return status(req, here, person)
    if (action === 'catalog') return catalog(req, here, person)
    if (here?.has(['revoke', 'route', 'unroute'].includes(action) ? params.pluginId : BY_ID.includes(action) ? params.id : undefined)) return here.admin(action, params)
    if (!['install', 'installCatalog'].includes(action)) return person(req)
    // Which kind a package is says its manifest, which the person's side reads first.
    try { return await person(req) } catch (error) {
      if (!NOT_THERE.includes(error?.code)) throw error
      try { return await install(req) }
      catch (own) { throw ['PLUGIN_NOT_RESIDENT', 'PLUGIN_UNTRUSTED_SIGNER'].includes(own?.code) ? error : own }
    }
  }

  return {
    sync, updateCompany,
    has: key => instance?.has(key) === true,
    scope: () => scope,
    running: key => instance?.running(key) === true,
    async serviceRequest(key, expected, params, { signal } = {}) {
      const host = instance, before = instanceId
      if (!host || expected !== scope || !host.has(key)) throw pluginOwnerError('PLUGIN_ENABLE_FIRST')
      if (updating) throw pluginOwnerError('PLUGIN_PAUSED')
      let answer
      serving++
      try { answer = await host.ask(key, 'serviceRequest', params, { signal, timeoutMs: 35_000 }) }
      finally { serving-- }
      if (host !== instance || before !== instanceId || expected !== scope || signal?.aborted) throw pluginOwnerError('PLUGIN_SCOPE_CHANGED')
      return answer
    },
    any: () => !!instance,
    /** linxiq's own request to one of these programs (linxiq/<name>), and its notifications. */
    ask: async (key, name, params, options) => {
      if (!instance) throw pluginOwnerError('PLUGIN_ENABLE_FIRST')
      return instance.ask(key, name, params, options)
    },
    tell: (key, name, params) => instance?.tell(key, name, params) === true,
    /** A request of bridge.js, answered here for these plugins and by `person` (the person's side) for all others. */
    async session(req, person) {
      const here = scope && scope === req.scope ? instance : undefined
      switch (req.kind) {
        case 'describe': {
          const ours = here?.description(req.peer) ?? []
          return [...await person(req).catch(error => { if (ours.length) return []; throw error }), ...ours]
        }
        case 'rpc': {
          if (!here?.has(req.connector.slice('plugin:'.length))) return person(req)
          const stamp = here.policyStamp()
          let wrote = false
          const message = await here.rpc(req.peer, req.connector, req.message, { approval: req.approval, connectionId: req.connectionId ?? '', onWrite: () => { wrote = true } })
          return message?.ask ? { ask: message.ask } : { pluginPolicyStamp: STAMP + stamp, message, ...(wrote && { wrote }) }
        }
        case 'stillAuthorized':
          return String(req.stamp).startsWith(STAMP) ? STAMP + here?.policyStamp() === req.stamp : person(req)
        case 'admitWriter': return here?.has(req.pluginId) ? here.admitWriter(req) : person(req)
        case 'peerClosed':
        case 'revokePeer':
          await (req.kind === 'peerClosed' ? here?.peerClosed(req.peer, req.connectionId ?? '') : here?.revokePeerSubscriptions(req.peer))
          return person(req)
        case 'unsubscribe':
          if (!here?.has(req.connector.slice('plugin:'.length))) return person(req)
          await here.unsubscribe(req.peer, req.connectionId ?? '', req.connector, req.uri)
          return { ok: true }
        case 'adoptSubscriptions': return req.host === 'resident' ? here?.adoptSubscriptions(req.items) : person(req)
        case 'pulse': {
          const theirs = await person(req).catch(error => { if (here) return false; throw error })
          if (!here) return theirs
          here.tellNotices()
          return { ...theirs, resident: instanceId }
        }
        case 'admin': return admin(req, here, person)
        default: return person(req)
      }
    },
    /** Each program is told to end and has a few seconds for it. */
    close() { closed = true; clearInterval(timer); return serial(stop) },
  }
}
