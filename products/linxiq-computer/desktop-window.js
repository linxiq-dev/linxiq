import { open } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { createWebOrigin } from './company/web-origin.js'
import { eachLine } from './lines.js'
import { viewBinary, viewEnvironment } from './viewer.js'

/** Record successful sessions per local identity. IDs for revoked devices cannot produce a menu entry. */
export function createDesktopRecents(home, identity, log) {
  const file = join(home, 'desktop-recents.json')
  let entries
  try { entries = JSON.parse(readFileSync(file, 'utf8')) }
  catch { entries = [] }
  if (!Array.isArray(entries)) entries = []
  return {
    get(device) {
      const owner = identity()
      const entry = owner && entries.find(row => row?.owner === owner && row?.device === device)
      if (Number.isSafeInteger(entry?.at)) return { at: entry.at, control: entry.control === true }
    },
    record(device, control) {
      const owner = identity()
      if (!owner) return
      entries = [{ owner, device, control, at: Date.now() },
        ...entries.filter(entry => entry?.owner !== owner || entry?.device !== device)].slice(0, 50)
      try { writeFileAtomic(file, JSON.stringify(entries) + '\n', 0o600) }
      catch (error) { log(`desktop recents: ${error.message}`) }
    },
  }
}

async function recentActivity(home) {
  const log = await open(join(home, 'audit.jsonl'), 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!log) return []
  try {
    const { size } = await log.stat()
    const start = Math.max(0, size - 64 * 1024)
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await log.read(buffer, 0, buffer.length, start)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
    if (start) lines.shift()
    return lines.filter(Boolean).slice(-30).reverse().flatMap(line => {
      try {
        const { at, peerName, event, tool, ok } = JSON.parse(line)
        return [{ at, peerName, event, tool, ok }]
      } catch { return [] }
    })
  } finally { await log.close() }
}

function httpOrigin(value) {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.origin
  } catch { /* not an absolute web address */ }
}

/** The account's own web console, discovered the same way as for passkeys. The browser gets no local credentials. */
export function createAccessCenter({ account, read, open }) {
  let active
  function scope() {
    const signed = account()
    if (!signed?.account || !httpOrigin(signed.server)) { active = undefined; return }
    if (!active || ['server', 'account', 'connection'].some(key => active.signed[key] !== signed[key])) {
      const origin = createWebOrigin({ account: () => ({ server: signed.server, account: signed.account }), request: async (method, path) => {
        const { serverUrl } = await read(signed, method, path)
        return { serverUrl: httpOrigin(serverUrl) }
      } })
      active = { signed, origin }
    }
    return active
  }
  return async () => {
    const current = scope()
    if (!current) throw new Error('请先在客户端登录灵栖，再打开网页权限中心')
    const url = new URL('/app/access', await current.origin()).href
    if (scope() !== current) throw new Error('客户端的账号连接已变化，请重试')
    open(url)
    return url
  }
}

const accountScope = status => JSON.stringify([status.configured, status.accountRequired, status.account, status.server, status.guest])

/** Hosts the native device and settings window. Only its fixed, local actions are dispatched. */
export function createDesktopWindow({ storage, home, viewer, control, service, lab, openAccessCenter, pages = {}, log = () => {} }) {
  let current
  const tabs = new Set(['devices', 'settings', 'account', 'clients', 'organizations', 'invites', 'assist', 'access', 'general', 'about', 'connections', 'browsers', 'proxies', 'agents', 'plugins', 'conventions', 'flows', 'vault', 'ssh', 'add', 'services', 'workbench', 'storage'])
  const oldAccessTab = tab => tab === 'permissions' || tab === 'security'

  const openAccess = async () => {
    if (!openAccessCenter) throw new Error('网页权限中心不可用')
    await openAccessCenter()
  }
  async function show(tab = 'devices', { page } = {}) {
    if (tab === 'extensions') tab = control.browsers ? 'browsers' : 'access'
    // The tray and older shortcuts open the web directly, without changing the active native page.
    if (oldAccessTab(tab)) { await openAccess(); return { opened: true } }
    if (!tabs.has(tab)) throw new Error('未知的窗口页面')
    if (tab === 'plugins' && !pages.plugins) throw new Error('插件中心不可用')
    if (tab === 'browsers' && !control.browsers) throw new Error('浏览器管理不可用')
    if (current) {
      current.tab = tab
      current.page = page
      if (current.started) current.send({ type: 'focus', tab, page })
      await current.ready
      return { opened: false }
    }

    const binary = viewBinary()
    if (!binary) throw new Error('没有找到窗口程序 linxiq-view')
    const child = desktopSpawn(binary, ['desktop'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false })
    const { promise: ready, resolve, reject } = Promise.withResolvers()
    const send = message => { if (!child.stdin.destroyed && child.exitCode === null) child.stdin.write(JSON.stringify(message) + '\n') }
    const opening = { child, send, ready, tab, page, started: false }
    current = opening
    child.stdin.on('error', () => {})
    child.stderr.on('data', bytes => log(`desktop window: ${String(bytes).trim()}`))
    const timeout = setTimeout(() => {
      reject(new Error('设备窗口启动超时'))
      child.kill()
    }, 15_000)
    let updating = false, devices = [], account, accessScope = 0, listError, lastState, timer, panel, panelName
    /** Invites made for this account (remote assistance), read now and then. */
    let incoming = [], incomingAt = -Infinity
    let panelGeneration = 0, listGeneration = 0
    function push() {
      const status = control.status()
      const scope = accountScope(status)
      if (scope !== account) {
        devices = []
        incoming = []; incomingAt = -Infinity
        listError = undefined
        account = scope
        accessScope++
      }
      const assist = status.assist
      // The device page's 连接协助 card and this computer's code (the password stays on the 远程协助 page).
      const message = {
        type: 'state', devices, listError, loading: updating && !devices.length, accessScope, service, lab, browserAvailable: !!control.browsers,
        proxiesAvailable: typeof pages.proxies === 'function',
        invites: control.invitesAvailable?.() ?? true,
        services: control.servicesAvailable?.() ?? false,
        storageAvailable: typeof pages.storage === 'function',
        plugins: typeof pages.plugins === 'function',
        status: {
          name: status.name, version: status.version, server: status.server, account: status.account, configured: status.configured,
          accountRequired: status.accountRequired, online: status.online, reconnecting: status.reconnecting, paused: status.paused,
          desktop:status.desktop, switches: status.switches, hud: status.hud, pet: status.pet, update: status.update, controllers: status.controllers, blocked: status.blocked,
          // General settings needs the per-Agent block list. Do not send recent drawings or their contents.
          canvas: { refused: (status.canvas?.refused ?? []).map(({ owner, name }) => ({ owner, name })) },
          deviceContinuity: status.deviceContinuity, guest: status.guest === true,
          ...(assist ? { assist: { available: assist.available, code: assist.codeText, enabled: assist.enabled, confirm: assist.confirm,
            sessions: assist.sessions?.length ?? 0, ...(assist.request ? { request: assist.request } : {}) } } : {}),
        },
        assistIncoming: incoming,
      }
      const key = JSON.stringify(message)
      if (key !== lastState) { lastState = key; send(message) }
      return status
    }
    /** While an update is looked for or fetched, the page follows it more closely than the regular refresh does. */
    let following
    function followUpdate() {
      clearInterval(following)
      following = setInterval(() => { if (!['checking', 'downloading', 'preparing'].includes(push().update?.state)) clearInterval(following) }, 400)
    }
    async function refresh() {
      const status = push()
      if (updating || (!status.configured && !status.guest) || status.accountRequired) return
      updating = true
      const scope = account
      const generation = listGeneration
      push()
      try {
        const peers = await viewer.peers()
        if (scope === account && generation === listGeneration) { devices = peers; listError = undefined }
        // Invites for this account: at most every 30 seconds (none for a guest).
        if (status.configured && Date.now() - incomingAt > 30_000 && control.desktop?.assistIncoming) {
          incomingAt = Date.now()
          const items = await control.desktop.assistIncoming().catch(() => incoming)
          if (scope === account) incoming = items
        }
      } catch (error) {
        if (scope === account && generation === listGeneration) listError = '暂时无法刷新设备，请稍后重试'
        log(`desktop devices: ${error.message}`)
      } finally { updating = false; push() }
    }
    function stopped() {
      clearTimeout(timeout)
      clearInterval(timer)
      clearInterval(following)
      panel?.close?.()
      if (current === opening) current = undefined
    }
    child.once('error', error => { stopped(); reject(error) })
    child.once('close', code => { stopped(); reject(new Error(`设备窗口已退出（${code ?? '已关闭'}）`)) })
    eachLine(child.stdout, async line => {
      let request
      try { request = JSON.parse(line) } catch { return }
      if (!request || typeof request !== 'object') return
      if (request.type === 'ready' && !opening.started) {
        opening.started = true
        clearTimeout(timeout)
        resolve()
        send({ type: 'focus', tab: opening.tab, page: opening.page })
        timer = setInterval(() => { void refresh(); void panel?.refresh?.() }, 3500)
        void refresh()
        return
      }
      if (!opening.started || oldAccessTab(request.tab)) return
      if (request.type === 'page') {
        panel?.close?.()
        const generation = ++panelGeneration
        panelName = request.tab
        const provider = Object.hasOwn(pages, panelName) ? pages[panelName]() : undefined
        panel = provider?.open(data => {
          if (current === opening && generation === panelGeneration) send({ type: 'panel', tab: request.tab, data })
        }, { page: ['signup', 'reset'].includes(request.page) ? request.page : undefined })
        return
      }
      if (request.type === 'panel-action' && request.tab === panelName) {
        await panel?.handle(request.data)
        push()
        return
      }
      if (request.type !== 'action') return
      const run = (method, params = {}) => control.handle(method, params, undefined, { desktop: true })
      const sameAccount = scope => {
        if (scope !== accessScope || account !== accountScope(control.status())) throw new Error('客户端的账号连接已变化，请重试')
      }
      try {
        let result
        switch (request.action) {
          case 'storage':
            if (typeof pages.storage === 'function') await show('storage')
            else await storage()
            break
          case 'refresh': await refresh(); break
          case 'view':
            if (typeof request.device !== 'string') throw new Error('无法识别该设备')
            await viewer.open(request.device, { control: request.control === true, focusOnly: request.focusOnly === true })
            break
          case 'terminal': await run('terminal', { deviceId: request.device }); break
          case 'remove-device':
            await viewer.removeOffline(request.device)
            listGeneration++
            devices = devices.filter(peer => peer.deviceId !== request.device)
            break
          case 'replace-device':
            sameAccount(request.accessScope)
            await run('replaceDevice', { deviceId: request.device })
            sameAccount(request.accessScope)
            listGeneration++
            devices = devices.filter(peer => peer.deviceId !== request.device)
            break
          case 'pause':
            if (typeof request.enabled !== 'boolean') throw new Error('缺少接入状态')
            await run('pause', { paused: request.enabled })
            break
          case 'access-center':
            sameAccount(request.accessScope)
            await openAccess()
            break
          case 'switches':
            if (!['exec', 'files', 'lockAfterRemote', 'secureDesktop'].includes(request.key) || typeof request.enabled !== 'boolean') throw new Error('未知的权限状态')
            if (request.key === 'exec' || request.key === 'files') {
              sameAccount(request.accessScope === undefined ? accessScope : request.accessScope)
              // While somebody else controls this desktop remotely, permissions cannot be changed from inside it.
              const desktop = control.status?.()?.desktop
              if (desktop && desktop.ownerHolds !== true && (desktop.agentActive === true || desktop.agentRunning === true || desktop.heldBy)) throw new Error('这台电脑正在被远程控制，暂时不能修改权限')
            }
            await run('switches', { [request.key]: request.enabled })
            break
          case 'hud':
            if (typeof request.motion !== 'boolean') throw new Error('未知的提示设置')
            await run('hud', { motion: request.motion })
            break
          // An Agent the person told to draw no more may draw here again (canvas.js).
          case 'canvas':
            if (typeof request.owner !== 'string') throw new Error('缺少 Agent')
            await run('canvas', { owner: request.owner, refuse: false })
            break
          // 软件更新 (update.js): look for a newer version; fetch and install it, which the page follows by its state.
          case 'update': {
            if (lab || !['look', 'now', 'interrupt'].includes(request.key)) throw new Error('未知的更新操作')
            const asked = run('askUpdate', { look: request.key === 'look', interrupt: request.key === 'interrupt' })
            followUpdate()
            if (request.key === 'look') await asked
            else asked.catch(error => log(`update: ${error.message}`))
            break
          }
          case 'disconnect': await run('disconnect'); break
          case 'assistHere': await run('assistHere', { id: request.requestId, revision: request.revision }); break
          case 'interrupt': case 'handback':
            await run(request.action, Object.hasOwn(request, 'requestId') ? { id: request.requestId, revision: request.revision } : {})
            break
          case 'unblock': await run('unblock'); break
          // Remote assistance: help someone with their code (and password), or an invite for this account; end one.
          case 'assist-connect': {
            const params = typeof request.inviteId === 'string' ? { inviteId: request.inviteId } : { code: String(request.code ?? ''), password: String(request.password ?? '') }
            const { session: _session, ...opened } = await run('assistConnect', { ...params, control: request.control !== false })
            result = { name: opened.name ?? opened.device?.name, endsAt: opened.endsAt }
            incomingAt = -Infinity
            break
          }
          case 'assist-end-remote': await run('assistEndRemote', { grantId: String(request.grantId ?? '') }); break
          case 'assist-decide': await run('assistDecide', { requestId: String(request.requestId ?? ''), allow: request.allow === true }); break
          case 'pet': {
            const action = request.key
            if (lab || !['enabled', 'download', 'remove'].includes(action) ||
              (action === 'enabled' && typeof request.enabled !== 'boolean')) throw new Error('桌宠操作不可用')
            await run('pet', { [action]: action === 'enabled' ? request.enabled : true })
            break
          }
          case 'activity': result = await recentActivity(home); break
          case 'logs': result = join(home, 'logs'); break
          default: throw new Error('未知的窗口操作')
        }
        push()
        send({ type: 'result', id: request.id, action: request.action, result })
        if (['view', 'terminal', 'remove-device', 'replace-device', 'assist-connect', 'assist-end-remote'].includes(request.action)) { if (!['view', 'terminal'].includes(request.action)) await viewer.invalidatePeers().catch(() => {}); void refresh() }
      } catch (error) { send({ type: 'result', id: request.id, action: request.action, error: error.message }) }
    })
    await ready
    return { opened: true }
  }

  return { show, close: () => current?.child.kill() }
}
