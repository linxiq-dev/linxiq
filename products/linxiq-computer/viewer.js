/**
 * Another computer of the account on this screen: the native window (linxiq-view, products/
 * linxiq/view) shows its desktop and sends this person's keyboard and mouse. Every linxiq
 * runtime is both: it answers the screen methods for its own desktop (screen-host.js) and opens
 * other computers' screens from here, over the same end-to-end link and deviceTools/screen* methods.
 *
 *   window      linxiq-view screen; JSON lines on its stdin / stdout (see view/src/main.rs)
 *   video       the window's GStreamer webrtcbin offers, the remote dsh-screen answers (screenRtcOpen);
 *               media flows directly between the two computers (LAN, P2P or the link's TURN relay)
 *   input       a WebRTC data channel "input" opened here (werift) and answered by the remote runtime
 *               (screenInputOpen); the window's input lines are sent on it as they come
 *   files       a second data channel "files" on the input connection: files dropped onto the window go to the
 *               remote desktop, files copied there are downloaded here (view-files.js), while in control
 *   control     the person takes the remote screen when the window opens (screenHolder take) and can
 *               hand it back from the toolbar; the remote runtime's arbitration decides (Agent writes
 *               stop while a person holds it), and the window follows its state
 *   menus       the window's 屏幕 and 画质 choices open the video again on that display and preset (the offer
 *               carries them; screenRtcOpen); its 电脑 menu locks, restarts… the remote computer (screenPower)
 *
 * The window is found at LINXIQ_VIEW_BIN, next to the runtime's program (linxiq.mjs), or in
 * the development build (products/linxiq-computer/view/target). It runs with the GStreamer of the
 * dsh-screen bundle in this home when one is installed (hardware decoders: VideoToolbox, D3D11).
 */
import { clipJoiner, clipPieces } from './clip-chunks.js'
import { eachLine } from './lines.js'
import { createFileTransfer } from './view-files.js'
import { desktopSession, desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { meant } from '../../core/sdk/remote-controller/names.js'
import { existsSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { bundleEnvironment, gstreamerEnvironment, screenEngineBinary } from './computer/screen-engine.js'
import { gatheredDescription } from './computer/ice.js'
import { inputInterfaceAddress } from './ice-addresses.js'

const EXE = process.platform === 'win32' ? 'linxiq-view.exe' : 'linxiq-view'
const RPC_MS = 30_000
// The account's device list is fetched at most every 15 s (LinkController). Opening a computer still listed online in
// a list up to this old connects at once and fetches the list again alongside, rather than first (about 200 ms).
const LISTED_ONLINE_MS = 5 * 60_000
// A window started ahead (linxiq-view screen --standby): GStreamer, the offer's plugins and the hardware decoder loaded,
// the window made but hidden. Opening a computer takes it, so the offer goes out a few ms after the link rather than
// once a new process has started (about 150 ms). One is kept for this long after the last sign someone may open a
// computer (the device list read, a remote window closed); it holds about 150 MB while it waits.
// LINXIQ_VIEW_STANDBY=0 starts every window when it is opened.
/** The standby window is kept while the device window was open in the last ten minutes (or a computer opened). */
const STANDBY_MS = 10 * 60_000
// Links opened as the device list is read, to the computers most likely opened next: this account's own ones online, the
// most recently viewed first. Opening one then skips the link (some 200–300 ms on a LAN, more over the Internet): the
// Host shows nothing for a link alone, and links are kept once open anyway. A computer is linked ahead at most once a
// minute (one whose links fail or are closed is not tried over and over).
// LINXIQ_VIEW_LINK_AHEAD=0 opens a link only when a computer is opened.
const LINK_AHEAD = 3
const LINK_AHEAD_RETRY_MS = 60_000
// A kept link can be dead (the Host restarted, the network changed) and an open on it waits 1.8 s before linking again:
// those of the likely computers are checked as the list is read (the tray reads it every 2 s), at most this often.
const LINK_CHECK_MS = 5_000
const LINK_CHECK_TIMEOUT_MS = 1_500
const LINK_DEAD = new Set(['RPC_TIMEOUT', 'TRANSPORT_CLOSED', 'CLIENT_CLOSED'])
/** How often a computer in the device list is asked to have its screen ready (readyAhead). */
const READY_AHEAD_MS = 60_000
/** A view tells the computer it is there this often; the computer ends a stream not heard from in three (screen-engine.js). */
const KEEPALIVE_MS = 3_000
/** How long the video's candidates other than the control link's direct address wait (remoteCandidate). */
const PREFER_MS = 300
// Video path recovery: native ICE failure/disconnected does not mean the socket closed at once; on a relay-capable
// path switch first (TURN relay candidates only), then probe back to direct in the background. TURN over UDP or TCP
// 3478 must be reachable for preferRelay to restore the picture (a TURN-less network falls back to a non-preferRelay retry).
export const VIDEO_PATH_TIMING = { iceDisconnectedMs: 350, iceFailedMs: 0, directProbeMs: 5_000, directProbeHits: 2, retryMs: 1_200 }

/**
 * Whether a remote video candidate waits a moment (remoteCandidate): one at another address than `preferred` (the
 * control link's direct path), not a relay one; and the end of the candidates while others wait, so it goes after them.
 */
export function holdsCandidate(text, preferred, holding) {
  if (text === '') return holding
  const address = text.split(' ')[4]
  return !!address && address !== preferred && !/ typ relay\b/.test(text)
}
// The video's ICE servers: the server's STUN and TURN credentials made out to this computer, valid an hour (their
// username names the expiry, `<unix seconds>:<device>`). Fetched on an open, they are used at once by later opens while
// half an hour of them is left (a relayed picture refreshes its allocation with them), STUN servers alone however old,
// credentials that name no expiry for 10 minutes; fetched again alongside after 2 (the request held each offer about
// 60 ms).
const VIDEO_ICE_LEFT_MS = 30 * 60_000
const VIDEO_ICE_REUSE_MS = 10 * 60_000
const VIDEO_ICE_REFRESH_MS = 2 * 60_000
const videoIce = new WeakMap() // runtime → { at, until, servers }

export function videoIceReusableUntil(servers, at = Date.now()) {
  const credentials = servers.filter(server => typeof server?.username === 'string' || typeof server?.credential === 'string')
  if (!credentials.length) return Infinity
  const expiries = credentials.map(server => /^(\d{9,11})(?::|$)/.exec(server.username ?? '')?.[1])
  if (expiries.some(expiry => expiry === undefined)) return at + VIDEO_ICE_REUSE_MS
  return Math.min(...expiries.map(Number)) * 1000 - VIDEO_ICE_LEFT_MS
}

const running = child => child.exitCode === null && child.signalCode === null

/**
 * A keepalive's stream counts (flow, timed by the computer: flowAt): the last counts kept, and the rates since the ones
 * before when these are new (a keepalive may bring the same counts again) and at least a second after them.
 */
export function hostRateSample(last, flow, flowAt) {
  if (!flow || !Number.isFinite(flow.captured) || !Number.isFinite(flow.encoded) || !Number.isFinite(flowAt) || last?.at === flowAt) return { last }
  const next = { at: flowAt, flow }
  if (!last || flowAt - last.at < 1_000 || flow.captured < last.flow.captured) return { last: next }
  return { last: next, host: hostRatesBetween(last, next) }
}

/** The capture, encoder-input and encode rates (per second) between two of a stream's counts timed by its computer. */
export function hostRatesBetween(before, after) {
  const seconds = (after.at - before.at) / 1000
  const per = key => Math.round(((after.flow[key] ?? 0) - (before.flow[key] ?? 0)) / seconds * 10) / 10
  return { capturedFps: per('captured'), encodedFps: per('encoded'), toEncoderFps: per('toEncoder'), bitrateSets: (after.flow.bitrateSets ?? 0) - (before.flow.bitrateSets ?? 0) }
}

/** The kinds of candidates a description carries (host, srflx, relay), for the timing log. */
function candidateTypes(sdp) {
  const types = new Set()
  for (const [, type] of String(sdp).matchAll(/^a=candidate:.* typ (\w+)/gm)) types.add(type)
  return [...types].join(',')
}

function videoIceServers(runtime, remote) {
  const fetch = () => runtime.linkIceServers(remote).then(servers => {
    if (servers.length) videoIce.set(runtime, { at: Date.now(), until: videoIceReusableUntil(servers), servers })
    return servers
  })
  const cached = videoIce.get(runtime)
  if (!cached || Date.now() > cached.until) return fetch()
  if (Date.now() - cached.at > VIDEO_ICE_REFRESH_MS) fetch().catch(() => {})
  return Promise.resolve(cached.servers)
}

export function viewBinary(env = process.env) {
  if (env.LINXIQ_VIEW_BIN && existsSync(env.LINXIQ_VIEW_BIN)) return env.LINXIQ_VIEW_BIN
  const program = process.argv[1] ? dirname(process.argv[1]) : process.cwd()
  let here = program
  try { here = dirname(fileURLToPath(import.meta.url)) } catch { /* bundled */ }
  const candidates = [join(program, EXE), join(here, EXE),
    join(here, 'view', 'target', 'release', EXE), join(here, 'view', 'target', 'debug', EXE),
    join(program, '..', '..', 'products', 'linxiq-computer', 'view', 'target', 'release', EXE)]
  if (process.platform === 'darwin') {
    candidates.unshift(join(program, '..', 'Helpers', 'linxiq-view.app', 'Contents', 'MacOS', EXE))
  }
  return candidates.find(file => existsSync(file))
}

/**
 * GStreamer for the window: the dsh-screen bundle of this home when installed, else the system's. A service install
 * starts the window as the person, who cannot write the bundle's folder: GStreamer keeps its plugin registry in their
 * own folder (otherwise it scans every plugin each time a window opens, about two seconds).
 */
export function viewEnvironment() {
  const screen = screenEngineBinary()
  const bundle = screen ? bundleEnvironment(dirname(screen)) : {}
  const local = desktopSession()?.localAppData
  const registry = local && Object.keys(bundle).length ? { GST_REGISTRY_1_0: join(local, 'linxiq', `gst-registry-view-${process.platform}-${process.arch}.bin`) } : {}
  return { ...process.env, ...(Object.keys(bundle).length ? bundle : gstreamerEnvironment()), ...registry }
}

/**
 * The remote computers this one can open, and the open windows.
 * @param {{ controller: () => Promise<import('../../core/sdk/remote-controller/index.js').LinkController>, name: string, self?: () => string | undefined, log?: (line: string) => void }} options
 */
export function createDesktopViewer({ controller, name, self = () => undefined, log = () => {}, recent = () => undefined, onPresented = () => {}, localAddresses = () => [] }) {
  const sessions = new Map() // device ID → session
  const removing = new Set()
  let standby // { child, timer, exited }
  let closingAll = false

  function prepareWindow() {
    if (closingAll || process.env.LINXIQ_VIEW_STANDBY === '0') return
    if (standby && running(standby.child)) { standby.timer.refresh(); return }
    const binary = viewBinary()
    if (!binary) return
    let child
    try { child = desktopSpawn(binary, ['screen', '--standby'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false }) }
    catch { return }
    child.stdin.on('error', () => {})
    child.on('error', () => {})
    const entry = { child, timer: setTimeout(() => dropWindow(entry), STANDBY_MS), exited: () => { if (standby === entry) { clearTimeout(entry.timer); standby = undefined } } }
    entry.timer.unref?.()
    child.once('exit', entry.exited)
    dropWindow(standby)
    standby = entry
  }

  function dropWindow(entry = standby) {
    if (!entry) return
    clearTimeout(entry.timer)
    if (standby === entry) standby = undefined
    try { entry.child.stdin.end() } catch {}
  }

  /** The standby window, if it is still running: the caller owns it from here. */
  function takeWindow() {
    const entry = standby
    standby = undefined
    if (!entry) return
    clearTimeout(entry.timer)
    entry.child.off('exit', entry.exited)
    return running(entry.child) ? entry.child : undefined
  }

  // Windows refuses a rename onto a file another write still holds (the remote identity store's
  // atomic writes right after the controller starts): such a call is tried once more.
  const retry = async run => { try { return await run() } catch (error) { if (error?.code !== 'EPERM') throw error; await new Promise(resolve => setTimeout(resolve, 300)); return run() } }

  function eligible(device) {
    const own = self()
    // Computers with a linxiq runtime only: not DSH Hosts (they report a Harness version), browser
    // extensions or phones and TVs.
    return (!own || (device.deviceId !== own && device.endpointId !== own)) &&
      !device.harnessVersion && ['win32', 'darwin', 'linux'].includes(device.platform)
  }

  /** Whether a computer has a screen to look at: no Linux computer has one for linxiq (dsh-screen runs on Windows and macOS). */
  const hasDesktop = device => device.platform !== 'linux'

  const aheadAt = new Map() // device ID → when it was last linked ahead
  const readyAt = new Map() // device ID → when it was last asked to have its screen ready
  const checked = new Map() // device ID → when its kept link was last checked
  let iceAhead // the runtime whose video ICE servers are being fetched ahead
  function linkAhead(link, devices, { ready = false } = {}) {
    if (process.env.LINXIQ_VIEW_LINK_AHEAD === '0' || typeof link.connect !== 'function' || !link.connections) return
    const seen = device => (recent(device.physicalDeviceId ?? device.deviceId) ?? recent(device.deviceId))?.at ?? 0
    // Not someone else's computer (shared or assisted): a link kept ahead would keep an assistance from ending when idle.
    const likely = devices.filter(device => device.online === true && !device.organizationShare && !device.assistGrant && !device.needsUpgrade && !sessions.has(device.deviceId))
      .sort((a, b) => seen(b) - seen(a)).slice(0, LINK_AHEAD)
    for (const { deviceId } of likely) {
      const kept = link.connections.get(deviceId)
      if (kept) checkLink(link, deviceId, kept)
      else connectAhead(link, deviceId)
      // Someone is looking at the device list: each likely computer has its screen ready for ten minutes (its standby
      // stream, screen-engine.js), asked at most once a minute. Computers nobody lists keep no standby.
      if (ready && hasDesktop(likely.find(device => device.deviceId === deviceId))) readyAhead(deviceId, link.connections.get(deviceId))
    }
  }

  /** On the link kept (or being opened) ahead, never one more. */
  function readyAhead(deviceId, kept) {
    if (!kept || process.env.LINXIQ_VIEW_STANDBY === '0' || Date.now() - (readyAt.get(deviceId) ?? -Infinity) < READY_AHEAD_MS) return
    readyAt.set(deviceId, Date.now())
    void kept.then(remote => remote.client.rpc('deviceTools/screenRtcFeatures', { request: {} }, undefined, { timeoutMs: 5_000 })).catch(() => {})
  }

  function connectAhead(link, deviceId) {
    if (Date.now() - (aheadAt.get(deviceId) ?? -Infinity) < LINK_AHEAD_RETRY_MS) return
    aheadAt.set(deviceId, Date.now())
    checked.set(deviceId, Date.now())
    void link.connect(deviceId).then(remote => {
      // The video's ICE servers too (this computer's, for any computer it opens): fetched once, then reused.
      if (link.runtime?.linkIceServers && !videoIce.has(link.runtime) && iceAhead !== link.runtime) {
        iceAhead = link.runtime
        videoIceServers(link.runtime, remote).catch(() => {}).finally(() => { iceAhead = undefined })
      }
    }, () => {})
  }

  function checkLink(link, deviceId, kept) {
    if (Date.now() - (checked.get(deviceId) ?? -Infinity) < LINK_CHECK_MS) return
    checked.set(deviceId, Date.now())
    // Any answer shows it alive: no Host has this method, and one answers METHOD_NOT_FOUND at once, without work or log.
    void kept.then(remote => remote.client.rpc('link.alive', {}, undefined, { timeoutMs: LINK_CHECK_TIMEOUT_MS })).catch(error => {
      if (!LINK_DEAD.has(error?.code) || sessions.has(deviceId) || link.connections.get(deviceId) !== kept) return
      link.drop(deviceId, kept)
      connectAhead(link, deviceId)
    })
  }

  /**
   * `background`: the tray's reads every 2 s (its menu's recent computer), not someone looking at the device list: they
   * keep no standby window, and the computers listed are not asked to have their screen ready.
   */
  async function peers({ background = false } = {}) {
    // The device list is read in the device window: a computer may be opened from it.
    if (!background) prepareWindow()
    const link = await controller()
    const devices = await retry(() => link.listed())
    linkAhead(link, devices.filter(eligible), { ready: !background })
    return devices.filter(eligible)
      .map(device => ({ deviceId: device.deviceId, name: device.name, platform: device.platform, online: device.online === true, desktop: hasDesktop(device),
        organizationShare: device.organizationShare, needsUpgrade: device.needsUpgrade, physicalDeviceId: device.physicalDeviceId,
        ...(device.assistGrant ? { assist: { grantId: device.assistGrant.grantId, permissions: device.assistGrant.permissions, endsAt: device.assistGrant.endsAt } } : {}),
        recent: recent(device.physicalDeviceId ?? device.deviceId) ?? recent(device.deviceId),
        canRemove: device.online !== true && !device.organizationShare && !device.assistGrant && !sessions.has(device.deviceId),
        ...(sessions.has(device.deviceId) ? { open: true } : {}) }))
  }

  async function removeOffline(deviceId) {
    if (typeof deviceId !== 'string' || !deviceId) throw new Error('缺少设备标识')
    if (removing.has(deviceId)) throw new Error('设备正在移除')
    removing.add(deviceId)
    try {
      const link = await controller()
      const device = (await retry(() => link.api.listDevices())).find(peer => peer.deviceId === deviceId)
      if (!device) return
      if (!eligible(device) || device.organizationShare || device.assistGrant) throw new Error('只能移除自己账号下的其他电脑')
      if (device.online === true || sessions.has(deviceId) || (await link.api.presenceFor(deviceId)).online !== false) {
        link.cache = undefined
        throw new Error('设备已在线或已有会话，请刷新设备列表')
      }
      try { await link.runtime.removeDevice(deviceId) }
      catch (error) {
        // The write is not replayable. A missing record on reconciliation means it already took effect.
        const fresh = await link.api.listDevices().catch(() => undefined)
        if (!fresh || fresh.some(peer => peer.deviceId === deviceId)) throw error
      }
      link.cache = undefined
      if (link.connections.has(deviceId)) link.drop(deviceId)
    } finally { removing.delete(deviceId) }
  }

  /** The one computer named so in the last list fetched, online then and not long ago (LISTED_ONLINE_MS). */
  function listedOnline(link, nameOrId) {
    const cache = link.cache
    const age = cache ? Date.now() - cache.at : Infinity
    if (!Array.isArray(cache?.devices) || age > LISTED_ONLINE_MS) return
    const found = meant(cache.devices.filter(eligible), nameOrId)
    if (found.length !== 1 || found[0].online !== true) return
    if (age > 15_000) void link.listed().catch(() => {})
    return found[0]
  }

  /** `control: false` opens without taking the remote screen (仅查看); the toolbar can take it later. */
  async function open(nameOrId, { control = true, focusOnly = false, assistance } = {}) {
    if (focusOnly) {
      const existing = sessions.get(nameOrId)
      if (!existing || existing.closed) throw new Error('此会话已关闭，请重新连接')
      existing.send({ type: 'focus' })
      return { deviceId: nameOrId, name: existing.device.name, already: true }
    }
    const started = performance.now()
    const link = await controller()
    const device = listedOnline(link, nameOrId) ?? await retry(() => link.resolve(nameOrId))
    if (removing.has(device.deviceId)) throw new Error('设备正在移除')
    const existing = sessions.get(device.deviceId)
    if (existing && !existing.closed) {
      if (assistance) existing.offerHelp(assistance)
      existing.send({ type: 'focus' })
      return { deviceId: device.deviceId, name: device.name, already: true }
    }
    // Its place is a terminal (terminal/window.js), not a window that has nothing to show.
    if (!hasDesktop(device)) throw Object.assign(new Error(`${device.name} 没有桌面，看不了画面，请打开它的终端`), { code: 'NO_DESKTOP', deviceId: device.deviceId })
    if (!device.online) throw new Error(device.needsUpgrade ? `${device.name} 需要更新 linxiq 后才能通过组织连接` : device.assistGrant ? `${device.name} 不在线，或者这次协助已经结束` : `${device.name} 不在线`)
    const session = new Session({ link, device, name, log, started, localAddresses, control: control && process.env.LINXIQ_VIEW_ONLY !== '1', takeWindow,
      onPresented: mode => onPresented(device.physicalDeviceId ?? device.deviceId, mode),
      onClose: () => {
        if (sessions.get(device.deviceId) === session) sessions.delete(device.deviceId)
        // It may be opened again soon.
        prepareWindow()
      } })
    sessions.set(device.deviceId, session)
    if (assistance) session.offerHelp(assistance)
    try { await session.start() } catch (error) { session.close(error.message); throw error }
    return { deviceId: device.deviceId, name: device.name, session }
  }

  /** What the terminal window needs of the account's computers (terminal/window.js). */
  const terminals = {
    async find(nameOrId) {
      const link = await controller()
      const { deviceId, name, online } = listedOnline(link, nameOrId) ?? await retry(() => link.resolve(nameOrId))
      return { deviceId, name, online: online === true }
    },
    connect: async deviceId => (await controller()).connect(deviceId),
  }

  return {
    terminals,
    peers, open, removeOffline,
    async invalidatePeers() { (await controller()).cache = undefined },
    list: () => [...sessions.values()].map(session => ({ deviceId: session.device.deviceId, name: session.device.name, control: session.control, stats: session.stats })),
    session: deviceId => sessions.get(deviceId),
    /** The 仅查看 window an Agent opened (link_preview) goes. One in which the person took control is theirs: kept. */
    end(deviceId) {
      const session = sessions.get(deviceId)
      if (session?.control) return { kept: true }
      session?.close('the preview is over')
      return { closed: Boolean(session) }
    },
    closeAll() {
      closingAll = true
      try { for (const session of sessions.values()) session.close('closed') } finally { closingAll = false }
      dropWindow()
    },
    prepareWindow,
  }
}

class Session {
  constructor({ link, device, name, log, started, control, onClose, onPresented, localAddresses = () => [], takeWindow = () => undefined }) {
    Object.assign(this, { link, device, name, log, onClose, onPresented, started, localAddresses, takeWindow })
    this.generation = 0
    this.stages = {}
    this.generationStart = started
    this.autoControl = control
    this.owner = `view:${randomUUID()}`
    this.control = false
    this.stats = undefined
    this.closed = false
    this.timers = []
    this.videoPreferRelay = false
    this.videoViaRelay = false
    this.iceDegraded = false
    this.directVideoHits = 0
  }

  get videoOwner() { return `${this.owner}:${this.generation}` }

  offerHelp(invitation) {
    if (invitation.phase === 'cancelled') {
      if (this.invitation?.phase !== 'preparing' || this.invitation.deliveryId !== invitation.deliveryId) return
      this.invitation = null
    } else {
      if (invitation.phase === 'preparing' && this.lastHolderStatus?.handoff?.id && this.lastHolderStatus.handoff.id === this.invitation?.id) return
      this.autoControl = false
      this.invitation = invitation
    }
    if (this.lastHolderStatus) this.state(this.lastHolderStatus)
  }

  offerVerification(id) {
    this.verificationId = id
    this.verificationDeadline = Date.now() + 605_000
    clearTimeout(this.verificationTimer)
    void this.refreshVerification(id)
  }

  async refreshVerification(id) {
    if (this.closed || id !== this.verificationId) return
    if (Date.now() >= this.verificationDeadline) {
      this.verificationId = undefined
      this.send({ type: 'verification', request: null })
      return
    }
    try {
      const { request } = await this.remote.client.rpc('link.browserVerification', { action: 'status', id }, undefined, { timeoutMs: 4000 })
      if (this.closed || id !== this.verificationId) return
      this.send({ type: 'verification', request })
      if (!request) { this.verificationId = undefined; return }
    } catch (error) {
      if (error.code === 'PERMISSION_DENIED' && this.verificationId === id) {
        this.verificationId = undefined
        this.send({ type: 'verification', request: null })
        return
      }
    }
    if (this.closed || id !== this.verificationId) return
    this.verificationTimer = setTimeout(() => void this.refreshVerification(id), 1000)
    this.verificationTimer.unref?.()
  }

  rpc(method, request, timeoutMs = RPC_MS) {
    return this.remote.client.rpc(`deviceTools/${method}`, { request }, undefined, { timeoutMs })
  }

  send(message) { if (!this.closed) this.child?.stdin.write(JSON.stringify(message) + '\n') }

  mark(stage, details = {}, now = performance.now()) {
    if (this.closed || Object.hasOwn(this.stages, stage)) return
    const elapsedMs = Math.round(now - this.started)
    this.stages[stage] = elapsedMs
    this.log('view-timing ' + JSON.stringify({ session: this.owner, device: this.device.name, generation: this.generation,
      stage, elapsedMs, generationMs: Math.round(now - this.generationStart), ...details }))
  }

  inputReady() {
    if (!this.videoOpen || !this.control || this.channel?.readyState !== 'open' || this.closed) return
    if (!Object.hasOwn(this.stages, 'inputReady')) {
      this.mark('inputReady')
      this.send({ type: 'input-ready', generation: this.generation })
    }
  }

  async start() {
    const binary = viewBinary()
    if (!binary) throw new Error('没有找到画面窗口程序 linxiq-view')
    const started = this.started
    this.mark('resolved')
    const at = label => this.log(`view ${this.device.name}: ${label} at ${Math.round(performance.now() - started)} ms`)
    // The window first: it shows 正在连接… while the link and the remote stream are set up. A standby one is shown at once.
    this.child = this.takeWindow() ?? desktopSpawn(binary, ['screen'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false })
    this.child.stdin.on('error', () => {})
    this.child.stderr.on('data', bytes => this.log(`view ${this.device.name} stderr: ${bytes.toString('utf8').trim().slice(0, 500)}`))
    this.child.once('exit', code => this.close(`window closed (${code})`))
    this.child.once('error', error => this.close(error.message))
    eachLine(this.child.stdout, line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      void this.message(message).catch(error => { this.log(`view ${this.device.name}: ${error.message}`); this.send({ type: 'error', message: error.message }) })
    })
    this.send({ type: 'title', title: this.device.assistGrant ? `协助 · ${this.device.name}` : this.device.name })
    // A kept connection can be dead (the other runtime restarted, the network changed): the first
    // request has a short timeout, and on a timeout or closed transport the link is opened again.
    let opened, ice, features
    for (let attempt = 0; ; attempt++) {
      const cached = this.link.connections.has(this.device.deviceId)
      const connecting = this.link.connect(this.device.deviceId)
      this.remote = await connecting
      at(attempt ? 'link (again)' : 'link')
      const linkAt = performance.now()
      if (this.closed) return
      const mode = this.remote.client.getStats().mode
      const timeout = attempt ? RPC_MS : cached && mode === 'LAN' ? 1800 : 8000
      ice = videoIceServers(this.link.runtime, this.remote).catch(() => [])
      try {
        const opening = this.rpc('screenOpen', { source: 'desktop', from: this.name }, timeout)
        // Asked right after the view (the screen host answers it without one): a round trip less before the offer. Not
        // before it: the host warms its next stream as it answers, and the view would wait for that (some 8 ms).
        features = this.rpc('screenRtcFeatures', {}).catch(() => ({}))
        opened = await opening
        this.mark('link', { cached, attempt, mode, ...(cached ? {} : { connection: this.remote.timings }) }, linkAt)
        break
      } catch (error) {
        if (attempt || !/timed out|TIMEOUT|closed|CLOSED|disconnect|REPLACED/i.test(`${error?.code} ${error?.message}`)) throw error
        this.log(`view ${this.device.name}: ${error?.code ?? ''} ${error?.message}; reconnecting`)
        this.link.drop(this.device.deviceId, connecting)
      }
    }
    this.viewId = opened.id
    if (this.closed) { await this.rpc('screenClose', { viewId: this.viewId }).catch(() => {}); return }
    // The address the control link reaches this computer at, when it is direct (LAN, P2P): its video candidates first.
    void Promise.resolve(this.remote.transport?.connectionDetails?.()).then(details => {
      const path = details?.webRtc, mode = this.remote.client.getStats().mode
      const address = typeof path?.remoteAddress === 'string' ? path.remoteAddress.replace(/^\[|\]$/g, '').replace(/:\d+$/, '') : ''
      if ((mode === 'LAN' || mode === 'P2P') && path?.remoteCandidateType !== 'relay' && address) this.preferAddress = address
    }).catch(() => {})
    this.canControl = opened.canControl !== false
    this.fileExchange = opened.fileExchange !== false
    this.unsubscribeClose = this.remote.client.onClose(error => this.close(error?.code === 'ORGANIZATION_ACCESS_REVOKED'
      ? '组织授权已撤销' : error?.code === 'ASSIST_ENDED' || this.device.assistGrant ? '远程协助已结束'
      : this.device.organizationShare ? '组织连接已结束' : '控制连接已断开'))
    if (this.remote.client.isClosed) { this.close('控制连接已断开'); return }
    this.power = Array.isArray(opened.power) ? opened.power.filter(action => typeof action === 'string') : []
    at('screenOpen')
    this.mark('screenOpen')
    if (this.invitation) {
      // Deliver the request in viewer chrome immediately; the video/input connection can take seconds.
      this.state(await this.rpc('screenHolder', { viewId: this.viewId, action: 'state' }))
      if (!this.following) { this.following = true; void this.follow() }
    }
    if (!opened.video) {
      if (!this.invitation) throw new Error(`${this.device.name} 没有安装屏幕视频组件（dsh-screen），只能用截图预览`)
      this.send({ type: 'notice', text: '目标电脑的视频组件不可用，仍可在目标电脑本机处理求助。' })
      return
    }
    // Trickle ICE (dsh-screen 0.5.0+): the offer goes out before gathering ends; candidates follow.
    const [iceServers, rtcFeatures, addresses] = await Promise.all([ice, features, ice.then(servers => this.addressesFor(servers))])
    if (this.closed) return
    this.iceServers = iceServers
    this.addresses = addresses
    this.retainInput = rtcFeatures?.retainInput === true
    this.trickle = rtcFeatures?.trickle === true
    // The remote picture has no cursor (dsh-screen 0.12+): the window draws it from what the input channel tells.
    this.pointer = rtcFeatures?.pointer === true
    this.pending = []
    at(`ICE servers (${iceServers.length}) and features`)
    this.mark('iceAndFeatures')
    this.beginVideo()
    this.timers.push(setInterval(() => {
      if (!this.viewKeepalive) this.viewKeepalive = this.rpc('screenKeepalive', { viewId: this.viewId })
        .catch(error => this.ended(error)).finally(() => { this.viewKeepalive = null })
      if (this.videoOpen) void this.videoKeepalive(this.generation)
    }, KEEPALIVE_MS))
  }

  beginVideo() {
    this.send(this.initMessage())
    if (!this.previousOwner && this.canControl && (this.restarting ? this.control : this.autoControl)) this.prepareInput().catch(() => {})
  }

  // The window's video gathers on this computer's physical interfaces only (main.mjs: ice-addresses.js). Otherwise it
  // also pairs every tunnel and IPv6 address with the remote ones and checks them in turn, and where a proxy's TUN
  // interface holds the default route its STUN answers never come back. None: every interface.
  async addressesFor(iceServers) {
    try { return ((await this.localAddresses(iceServers)) ?? []).filter(address => typeof address === 'string').slice(0, 4) } catch { return [] }
  }

  initMessage() {
    const localAddresses = this.addresses ?? []
    // The window's jitter buffer holds every packet this long to reorder and recover losses: 10 ms where the control
    // link found the other computer on the LAN (a retransmission there takes a few ms), else 30 ms.
    let mode
    try { mode = this.remote?.client.getStats().mode } catch { /* not connected */ }
    // On the LAN too a picture's packets come paced over some 10 ms or more (congestion control's leaky bucket, a
    // Retina picture of 60 KB and up): with 10 ms the tail of many came after its deadline, the picture was lost and
    // the window stalled. 25 ms kept a 3024-wide stream at 60 fps (10 ms: 48 with drops to 38).
    const jitterMs = mode === 'LAN' && !this.videoPreferRelay ? 25 : 30
    // That link reached the other computer over UDP on the LAN: the video gathers no ICE-TCP candidates, here or there
    // (screenRtcOpen), where each cost a Windows host an adapter listing before its first candidate went out.
    this.videoUdp = mode === 'LAN' && !this.videoPreferRelay
    return { type: 'init', generation: this.generation, title: this.device.assistGrant ? `协助 · ${this.device.name}` : this.device.name, deviceId: this.device.deviceId, platform: this.device.platform, iceServers: this.iceServers,
      trickle: this.trickle, power: this.power ?? [], canControl: this.canControl, fileExchange: this.fileExchange, jitterMs, ...(localAddresses.length ? { localAddresses } : {}),
      ...(this.pointer ? { pointer: true } : {}),
      ...(this.videoPreferRelay ? { preferRelay: true } : {}),
      ...(this.videoUdp ? { iceTcp: false } : {}) }
  }

  /** Keeps the remote stream; its answer carries the remote candidates gathered since (trickle). */
  async videoKeepalive(generation) {
    if (this.keepalive?.generation === generation) return this.keepalive.promise
    const promise = this.pollVideo(generation)
    this.keepalive = { generation, promise }
    try { return await promise }
    finally { if (this.keepalive?.promise === promise) this.keepalive = null }
  }

  async pollVideo(generation) {
    const now = performance.now()
    const awaitingFrame = this.stages.videoIce !== undefined && this.stages.decoded === undefined
      && now - this.started - this.stages.videoIce >= 350
    const requestKeyframe = awaitingFrame && now - (this.keyframeAt ?? -Infinity) >= 1200
    if (requestKeyframe) { this.keyframeAt = now; this.mark('keyframeRequested') }
    const reply = await this.rpc('screenRtcKeepalive', { viewId: this.viewId, owner: this.videoOwner, requestKeyframe }).catch(error => {
      // The remote streamer stopped (its screen moved to another Windows session, it restarted): open the video again.
      if (this.generation === generation && /推流已停止|session expired|video session ended/i.test(String(error?.message))) void this.restartVideo(error.message)
      return undefined
    })
    if (this.closed || generation !== this.generation) return
    if (reply?.timings?.firstKeyUnit !== undefined) this.mark('hostTimings', { host: reply.timings })
    if (reply?.candidates?.length && this.stages.remoteCandidates === undefined) this.mark('remoteCandidates', { count: reply.candidates.length })
    for (const candidate of reply?.candidates ?? []) {
      if (/ typ relay\b/.test(candidate.candidate)) this.remoteRelay = generation
      if (candidate.candidate === '') this.remoteGathered = generation
      this.remoteCandidate(generation, { candidate: candidate.candidate, sdpMLineIndex: candidate.sdpMLineIndex ?? 0 })
    }
    this.checkRelay(generation, reply?.gathered)
    this.hostRates(reply?.flow, reply?.flowAt)
    return reply
  }

  /**
   * The computer's capture and encode rates (per second) between two of its stream's counts, timed by the computer
   * (flowAt: when its dsh-screen gave them, every 2 s). Timed here instead, by the keepalives every 3 s, one or two counts
   * fell between them and the rates went 40, 80, 40 for a steady 60. A computer that does not time them: no rates.
   */
  hostRates(flow, flowAt) {
    const { last, host } = hostRateSample(this.lastFlow, flow, flowAt)
    this.lastFlow = last
    if (host) this.host = host
  }

  /**
   * A remote candidate to the window. The control link already reaches this computer directly at one address: while the
   * video's ICE is not up, the candidates of that address go at once and the others (not the relay ones) PREFER_MS
   * later, so the first checks go where a path is known to work (and the end of the candidates after them).
   */
  remoteCandidate(generation, candidate) {
    const hold = this.preferAddress && this.stages.videoIce === undefined && holdsCandidate(String(candidate.candidate ?? ''), this.preferAddress, this.heldCandidates?.length > 0) &&
      performance.now() < (this.preferUntil ??= performance.now() + PREFER_MS)
    if (!hold) { this.send({ type: 'candidate', generation, ...candidate }); return }
    ;(this.heldCandidates ??= []).push({ generation, candidate })
    this.heldTimer ??= setTimeout(() => this.releaseCandidates(), PREFER_MS)
  }

  releaseCandidates() {
    clearTimeout(this.heldTimer); this.heldTimer = null
    for (const { generation, candidate } of (this.heldCandidates ?? []).splice(0)) if (generation === this.generation) this.send({ type: 'candidate', generation, ...candidate })
  }

  /**
   * The remote computer gathered no TURN relay candidate although it was given a TURN server (its allocation refused or
   * not answered; dsh-screen 0.12.1+ says so, an older one is seen from its candidates): logged, and when the video is
   * not up 5 s on, it is opened once more, which makes the computer allocate again.
   */
  checkRelay(generation, gathered) {
    if (this.relayChecked === generation) return
    const turn = (this.iceServers ?? []).some(server => [server?.urls].flat().some(url => typeof url === 'string' && /^turns?:/i.test(url)))
    const missing = gathered?.problem === 'relay-missing' || (turn && this.remoteGathered === generation && this.remoteRelay !== generation)
    if (!missing) return
    this.relayChecked = generation
    this.mark('hostRelayMissing', gathered ? { host: { gathered } } : {})
    this.log(`view ${this.device.name}: the remote computer has no TURN relay candidate${gathered ? ` (host ${gathered.host}, srflx ${gathered.srflx})` : ''}`)
    if (this.relayRetried) return
    setTimeout(() => {
      if (this.closed || generation !== this.generation || this.stages.videoIce !== undefined || this.relayRetried) return
      this.relayRetried = true
      void this.restartVideo('no TURN relay on the remote computer', Date.now(), '正在重新建立画面通道…', true)
    }, 5_000).unref?.()
  }

  /**
   * The window offers again and the video and input are set up anew, the window and the view staying open: the
   * screen host is back a few seconds after the screen moved sessions, so this tries every 3 s for two minutes.
   */
  async restartVideo(reason, since = Date.now(), text = '画面中断（对方切换了会话），正在重新连接…', keepInput = false, options = {}) {
    // One at a time: not while the video is being opened (its own failure decides), nor twice.
    if (this.closed || this.opening || this.restarting) return
    if (Date.now() - since > 120_000) { this.send({ type: 'error', message: '远程画面中断，重新连接没有成功' }); this.close('restart gave up'); return }
    const preferRelay = options.preferRelay === true
    this.previousOwner = keepInput && this.retainInput && this.channel?.readyState === 'open' ? this.videoOwner : undefined
    this.restarting = { since, keepInput: keepInput === true, preferRelay, fromDirectProbe: options.fromDirectProbe === true, recovery: options.recovery === true }
    this.iceDegraded = false
    clearTimeout(this.iceRecovery)
    clearTimeout(this.recoverRetry)
    this.stopDirectVideoProbe()
    this.videoPreferRelay = preferRelay
    this.generation++
    this.generationStart = performance.now()
    this.stages = {}
    this.preferUntil = undefined
    this.releaseCandidates()
    this.legacyFrameBase = this.stats?.framesShown ?? 0
    this.stats = undefined
    this.mark('renegotiating')
    this.log(`view ${this.device.name}: video restarts (${String(reason).slice(0, 160)})`)
    this.send({ type: 'state', ...this.holderState, control: this.control, text })
    this.videoOpen = false; this.pending = []
    if (!this.previousOwner) this.discardInput()
    // Read again: the network may have changed.
    this.addresses = await this.addressesFor(this.iceServers)
    if (this.closed) return
    this.beginVideo()
  }

  /** The window's offer answered by the remote dsh-screen, then its input channel and who holds the screen. */
  async openVideo(sdp, generation, { display, quality } = {}) {
    const stale = () => generation !== (this.generation ?? 0) || this.closed
    const preferRelay = this.videoPreferRelay === true
    const opened = await this.rpc('screenRtcOpen', { viewId: this.viewId, offer: { type: 'offer', sdp }, owner: this.videoOwner, previousOwner: this.previousOwner, iceServers: this.iceServers, trickle: this.trickle, inlineCandidates: true, officeProfile: process.env.LINXIQ_OFFICE_PROFILE === '1', keepaliveMs: KEEPALIVE_MS,
      ...(this.videoUdp && !preferRelay ? { iceTcp: false, lan: true } : {}),
      ...(preferRelay ? { preferRelay: true } : {}),
      ...(typeof display === 'string' ? { display } : {}), ...(typeof quality === 'string' ? { quality } : {}) })
    if (stale()) return
    if (this.previousOwner) {
      if (opened.inputReused && this.channel?.readyState === 'open') this.mark('inputRetained')
      else this.discardInput()
      this.previousOwner = undefined
    }
    this.mark('answer', { encoder: opened.encoder, hardware: opened.hardwareEncoder, gpuPipeline: opened.gpuPipeline, host: opened.timings, shared: opened.shared })
    this.videoOpen = true
    this.displays = Array.isArray(opened.displays) ? opened.displays : []
    // For the window's menus and its network panel: the remote displays, the one shown, the preset and the encoder.
    this.send({ type: 'video-info', displays: this.displays, display: opened.display ?? null, quality: opened.quality ?? 'balanced',
      encoder: opened.encoder ?? null, hardwareEncoder: opened.hardwareEncoder === true, shared: opened.shared === true })
    this.send({ type: 'answer', generation, sdp: opened.answer.sdp })
    if (opened.candidates?.length) this.mark('remoteCandidates', { count: opened.candidates.length, withAnswer: true })
    for (const candidate of opened.candidates ?? []) this.remoteCandidate(generation, candidate)
    for (const candidate of this.pending.splice(0)) void this.rpc('screenRtcCandidate', { viewId: this.viewId, owner: this.videoOwner, candidate }).catch(() => {})
    // The remote candidates arrive with keepalives: ask often until the picture is there.
    if (this.trickle) {
      const until = Date.now() + 12000
      // Every 40 ms until the video's ICE connects (each wait there is the picture's), then every 150 ms.
      const poll = async () => { while (!stale() && Date.now() < until && this.stages.presented === undefined && !(this.stats?.generation === undefined && this.stats?.framesShown > (this.legacyFrameBase ?? 0))) { await this.videoKeepalive(generation); await new Promise(resolve => setTimeout(resolve, this.stages.videoIce === undefined ? 40 : 150)) } }
      void poll()
    }
    this.log(`view ${this.device.name}: answer at ${Math.round(performance.now() - this.started)} ms, encoder ${opened.encoder ?? '?'}${opened.hardwareEncoder ? ' (hardware)' : ''}`)
    if (!this.restarting && this.autoControl && this.canControl) await this.take(true)
    else {
      const state = await this.rpc('screenHolder', { viewId: this.viewId, action: 'state' })
      if (stale()) return
      this.state(state)
      if (this.control) { await this.ensureInput(); this.inputReady() }
      // Only watching: the channel still brings the pointer to draw over the picture.
      else if (this.pointer && (opened.input || opened.watch)) void this.ensureInput().catch(error => this.log(`view ${this.device.name}: pointer channel: ${error.message}`))
    }
    if (stale()) return
    this.videoViaRelay = preferRelay
    if (this.videoViaRelay) this.startDirectVideoProbe()
    else this.stopDirectVideoProbe()
    if (this.restarting) this.log(`view ${this.device.name}: video back after ${Date.now() - this.restarting.since} ms`)
    this.restarting = null
    if (!this.following) { this.following = true; void this.follow() }
  }

  /**
   * Video ICE degraded on the current path: renegotiate onto TURN relay candidates first (keeping the window and, where
   * its channel is still open, the input session), then probe back to direct once relay video is up.
   */
  async recoverVideoPath(reason) {
    if (this.closed || this.recoveringNow) return
    if (this.restarting || this.opening) {
      // A renegotiation is already in flight; look again shortly if ICE has not come back by then.
      clearTimeout(this.recoverRetry)
      this.recoverRetry = setTimeout(() => {
        this.recoverRetry = undefined
        if (this.closed || !this.iceDegraded) return
        void this.recoverVideoPath(reason)
      }, 500)
      this.recoverRetry.unref?.()
      return
    }
    this.recoveringNow = true
    this.iceDegraded = false
    try {
      await this.restartVideo(reason, Date.now(), '正在通过中继恢复画面…', true, { preferRelay: true, recovery: true })
    } finally {
      this.recoveringNow = false
    }
  }

  /** Direct path health for video probing: the shared link's live carrier (LAN/P2P means direct traffic is flowing). */
  checkDirectVideoPath() {
    try {
      if (!this.remote || this.remote.client.isClosed) return false
      const mode = this.remote.client.getStats().mode
      return mode === 'LAN' || mode === 'P2P'
    } catch { return false }
  }

  startDirectVideoProbe() {
    if (this.closed || this.directVideoProbe || !this.videoViaRelay) return
    this.directVideoHits = 0
    this.directVideoProbe = setInterval(() => {
      if (this.closed || !this.videoViaRelay || !this.videoOpen || this.opening || this.restarting || this.iceDegraded) return
      const ok = this.checkDirectVideoPath()
      this.directVideoHits = ok ? this.directVideoHits + 1 : 0
      if (this.directVideoHits < VIDEO_PATH_TIMING.directProbeHits) return
      this.directVideoHits = 0
      this.stopDirectVideoProbe()
      // Switch back in the background without preferRelay; if it fails, the offer retry keeps the relay path.
      void this.restartVideo('video direct restored', Date.now(), '正在切回直连画面…', true, { preferRelay: false, fromDirectProbe: true })
    }, VIDEO_PATH_TIMING.directProbeMs)
    this.directVideoProbe.unref?.()
  }

  stopDirectVideoProbe() {
    if (this.directVideoProbe) clearInterval(this.directVideoProbe)
    this.directVideoProbe = undefined
    this.directVideoHits = 0
  }

  ended(error) {
    if (this.closed) return
    this.log(`view ${this.device.name}: ${error?.code ?? ''} ${error?.message}`)
    if (error?.code === 'ORGANIZATION_ACCESS_REVOKED' || /expired|closed|not found|ended|远程画面已结束/i.test(String(error?.message))) { this.send({ type: 'error', message: '远程画面已结束' }); this.close('remote ended') }
  }

  async message(message) {
    if (message.generation !== undefined && message.generation !== this.generation) return
    if (message.type === 'milestone' && ['firstVideoRtp', 'receivedKeyUnit', 'decoded', 'windowFrame', 'presented'].includes(message.stage)) {
      this.mark(message.stage)
      if (message.stage === 'presented' && this.onPresented) {
        this.onPresented(this.autoControl && this.canControl)
        this.onPresented = undefined
      }
    } else if (message.type === 'ice-state') {
      if (message.state === 'connected' || message.state === 'completed') {
        clearTimeout(this.iceRecovery)
        clearTimeout(this.recoverRetry)
        this.iceDegraded = false
        this.mark('videoIce')
        this.releaseCandidates()
        if (!this.videoViaRelay) this.stopDirectVideoProbe()
        else this.startDirectVideoProbe()
      } else if (['disconnected', 'failed'].includes(message.state)) {
        clearTimeout(this.iceRecovery)
        this.iceDegraded = true
        const generation = this.generation
        this.iceRecovery = setTimeout(() => {
          this.iceRecovery = undefined
          if (generation !== this.generation || this.closed || !this.iceDegraded) return
          void this.recoverVideoPath('video ICE ' + message.state)
        }, message.state === 'failed' ? VIDEO_PATH_TIMING.iceFailedMs : VIDEO_PATH_TIMING.iceDisconnectedMs)
        this.iceRecovery.unref?.()
      }
    } else if (message.type === 'offer') {
      this.mark('offer')
      this.log(`view ${this.device.name}: offer at ${Math.round(performance.now() - this.started)} ms (trickle ${this.trickle})`)
      // The offer of the window's latest receiver (a restart starts a new generation; an older one's steps stop).
      const generation = this.generation ?? 0
      this.opening = true
      try { await this.openVideo(message.sdp, generation, { display: message.display, quality: message.quality, ...this.selection }) }
      catch (error) {
        if (generation !== (this.generation ?? 0)) return
        // While restarting, the remote screen may not be back yet, or may have moved again meanwhile: try again.
        if (!this.restarting) throw error
        const restarting = this.restarting
        this.restarting = null
        this.opening = false
        let nextPreferRelay = false
        let options = { preferRelay: false }
        if (restarting.fromDirectProbe) {
          // Switching back to direct failed: stay on relay and keep the relay background probe.
          nextPreferRelay = true
          this.videoViaRelay = true
          options = { preferRelay: true, recovery: true }
        } else if (restarting.recovery || restarting.preferRelay) {
          // Recovery retries: alternate preferRelay and unconstrained ICE (a TURN-unreachable network then still
          // recovers over host/srflx candidates, and a later try still re-tests TURN).
          nextPreferRelay = !restarting.preferRelay
          this.videoViaRelay = nextPreferRelay
          options = { preferRelay: nextPreferRelay, recovery: true }
        }
        this.videoPreferRelay = nextPreferRelay
        const retryDelay = restarting.recovery || restarting.preferRelay || restarting.fromDirectProbe ? VIDEO_PATH_TIMING.retryMs : 3000
        const retryTimer = setTimeout(() => {
          if (this.closed) return
          void this.restartVideo(error.message, restarting.since, undefined, restarting.keepInput, options)
        }, retryDelay)
        retryTimer.unref?.()
      } finally {
        if (generation === this.generation) {
          this.opening = false
          if (this.queuedSelection && !this.restarting && this.videoOpen) {
            this.queuedSelection = false
            void this.restartVideo('updated selection', Date.now(), '正在切换画面…', true)
          }
        }
      }
    } else if (message.type === 'candidate') {
      const candidate = { candidate: message.candidate, sdpMLineIndex: message.sdpMLineIndex ?? 0 }
      if (!this.videoOpen) this.pending.push(candidate)
      else await this.rpc('screenRtcCandidate', { viewId: this.viewId, owner: this.videoOwner, candidate })
    } else if (message.type === 'input') {
      if (this.videoOpen && this.control && this.channel?.readyState === 'open') {
        if (!this.movesTaken) { this.channel.send(message.data); return }
        // Numbered, so the computer passes on a late move only if nothing after it went first (video.js inputSequencer).
        const data = typeof message.data === 'string' && message.data.startsWith('{') ? `{"q":${this.inputSeq = (this.inputSeq ?? 0) + 1},${message.data.slice(1)}` : message.data
        const move = typeof message.data === 'string' && message.data.startsWith('{"t":"m"') && this.moves?.readyState === 'open'
        ;(move ? this.moves : this.channel).send(data)
      }
    } else if (message.type === 'drop') {
      // Files and folders dropped onto the window: to the remote desktop, while this window controls it.
      const paths = Array.isArray(message.paths) ? message.paths.filter(path => typeof path === 'string') : []
      if (!this.fileExchange) this.send({ type: 'transfer', direction: 'up', error: '此组织连接未启用文件传输' })
      else if (!this.control) this.send({ type: 'transfer', direction: 'up', error: '先点“控制”，再把文件拖进来' })
      else if (paths.length) void this.transfer?.upload(paths)
    } else if (message.type === 'files-get') {
      if (this.control && this.fileExchange) void this.transfer?.download(this.offer)
    } else if (message.type === 'clipboard') {
      if (!this.control) return
      // This computer's copy, for the remote computer this window controls. Control is often granted before
      // the input channel is open: the latest copy then waits for it.
      if (!this.fileExchange) return
      const pieces = clipPieces(message)
      if (this.channel?.readyState === 'open') for (const piece of pieces) this.channel.send(piece)
      else this.pendingClipboard = pieces
    } else if (message.type === 'verification-answer') {
      const id = this.verificationId
      if (id !== message.id || typeof message.value !== 'string') return
      try {
        await this.remote.client.rpc('link.browserVerification', { action: 'answer', id, value: message.value }, undefined, { timeoutMs: 30_000 })
        if (this.verificationId === id) {
          this.verificationId = undefined
          this.send({ type: 'verification', request: null })
        }
      } catch {
        if (this.verificationId === id) this.send({ type: 'verification-error', id })
      }
    } else if (message.type === 'control') {
      const active = this.lastHolderStatus?.handoff
      // Legacy toolbar and keyboard messages omit the field. Resolve those from the
      // invitation of this view only. New controls explicitly mark ordinary clicks as null.
      const help = Object.hasOwn(message, 'assistance') ? message.assistance
        : active?.id && active.id === this.invitation?.id && (message.take || active.phase === 'claimed') ? active : null
      if (help && this.claiming?.id === help.id && this.claiming?.revision === help.revision) return
      if (help) { this.claiming = help; if (this.lastHolderStatus) this.state(this.lastHolderStatus) }
      try { await this.take(message.take === true, help) }
      catch (error) { this.send({ type: 'notice', error: true, text: error.message }) }
      finally {
        if (help && this.claiming === help) { this.claiming = null; if (this.lastHolderStatus) this.state(this.lastHolderStatus) }
      }
    } else if (message.type === 'video') {
      // Keep the latest selection if another menu click arrives during negotiation.
      if (typeof message.display === 'string') this.selection = { ...this.selection, display: message.display }
      if (['smooth', 'balanced', 'sharp'].includes(message.quality)) this.selection = { ...this.selection, quality: message.quality }
      if (this.opening || this.restarting) { this.queuedSelection = true; return }
      void this.restartVideo(`the person chose ${message.display ? `display ${message.display}` : `quality ${message.quality}`}`, Date.now(), message.display ? '正在切换显示器…' : '正在切换画质…', true)
    } else if (message.type === 'power') {
      // The remote computer's 锁定 / 注销 / 重启 / 关机 / 睡眠 (the window asked the person first).
      const action = String(message.action ?? '')
      try {
        await this.rpc('screenPower', { viewId: this.viewId, action })
        this.log(`view ${this.device.name}: power ${action}`)
        this.send({ type: 'notice', text: { lock: '已锁定对方电脑', logoff: '对方电脑正在注销', restart: '对方电脑正在重启，开机后可以重新连接', shutdown: '对方电脑正在关机', sleep: '对方电脑已进入睡眠' }[action] ?? '已发送' })
      } catch (error) { this.send({ type: 'notice', error: true, text: String(error?.message ?? error).replace(/^SCREEN_FAILED:\s*/, '') }) }
    } else if (message.type === 'stats') {
      const { type: _type, ...stats } = message
      // What the computer captured and encoded meanwhile (its keepalive answers): a low rate here is that computer.
      if (this.host) stats.host = this.host
      if (this.stages.presented !== undefined) stats.firstPresentedMs = this.stages.presented
      if (this.stages.inputReady !== undefined) stats.inputReadyMs = this.stages.inputReady
      this.stats = stats
      if (process.env.LINXIQ_VIEW_STATS) appendFileSync(process.env.LINXIQ_VIEW_STATS, JSON.stringify({ at: new Date().toISOString(), device: this.device.name, ...stats }) + '\n')
    } else if (message.type === 'error') {
      this.log(`view ${this.device.name}: ${message.message}`)
    }
  }

  /** The input channel: a data channel offered here and answered by the remote runtime. */
  discardInput() {
    clearTimeout(this.inputFallback)
    void this.inputPeer?.close()
    this.inputPeer = null
    this.channel = null
    this.inputOffer = null
    this.inputAnswer = null
    this.transfer = null
    this.pendingClipboard = null
  }

  prepareInput() {
    return this.inputOffer ??= this.gatherInput(this.generation)
  }

  async gatherInput(generation) {
    this.mark('inputStart')
    const { RTCPeerConnection } = await import('werift')
    if (this.closed || generation !== this.generation) return
    const fast = !this.fullInputGather && this.remote.client.getStats().mode === 'LAN'
    // Off the LAN on the interface the video gathers on, not on the wildcard address, whose STUN and TURN requests a
    // proxy's TUN interface took (no server reflexive candidate: the whole 3 s gathering waited); failing that, as before.
    const bound = inputInterfaceAddress(this.addresses, fast)
    if (bound) {
      try { return await this.offerInput(RTCPeerConnection, fast, bound) } catch (error) { if (this.closed) throw error }
      this.log(`view ${this.device.name}: the input connection could not use ${bound}; on every address`)
    }
    return this.offerInput(RTCPeerConnection, fast)
  }

  async offerInput(RTCPeerConnection, fast, bound) {
    const pc = this.inputPeer = new RTCPeerConnection({ iceServers: this.iceServers, iceUseIpv4: true, iceUseIpv6: false,
      ...(fast ? { iceStunGatherTimeout: this.iceServers.length ? 1 : 0.25 } : {}),
      ...(bound ? { iceInterfaceAddresses: { udp4: bound } } : {}) })
    this.channel = pc.createDataChannel('input', { ordered: true })
    // Pointer moves on a channel of their own, unordered and not sent again (a lost one is behind the next anyway, and
    // waiting for it held every move after it): used once the computer says it takes them (moves in its answer).
    this.moves = pc.createDataChannel('moves', { ordered: false, maxRetransmits: 0 })
    this.movesTaken = false
    // Back from the remote computer: its cursor's shape, which the window's own pointer takes over the picture,
    // and what is copied there while this window controls it (to this computer's clipboard).
    const clipboardIn = clipJoiner(({ kind, data }) => this.send({ type: 'clipboard', kind, data }))
    this.channel.stateChanged.subscribe(state => {
      if (state !== 'open' || this.inputPeer !== pc) return
      clearTimeout(this.inputFallback)
      this.inputRetried = false
      this.mark('inputOpen'); this.inputReady()
      if (!this.control || !this.pendingClipboard) return
      for (const piece of this.pendingClipboard) this.channel.send(piece)
      this.pendingClipboard = null
    })
    this.channel.onMessage.subscribe(data => {
      if (this.inputPeer !== pc) return
      let message; try { message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')) } catch { return }
      // Where the remote pointer is (a fraction of the picture), and its shape with its picture the first time.
      if (message?.t === 'p' && Number.isFinite(message.x) && Number.isFinite(message.y)) this.send({ type: 'pointer', x: message.x, y: message.y, visible: message.v === 1 })
      else if (message?.t === 'cursor' && typeof message.shape === 'string') this.send({ type: 'cursor', shape: message.shape.slice(0, 32),
        ...(typeof message.id === 'string' ? { id: message.id.slice(0, 32), w: message.w, h: message.h, hx: message.hx, hy: message.hy } : {}),
        ...(typeof message.rgba === 'string' ? { rgba: message.rgba } : {}) })
      else if (this.control && this.fileExchange && message?.t === 'clip') clipboardIn(message)
      // Files copied there: offered in the window, downloaded on the files channel when the person asks.
      else if (this.fileExchange && message?.t === 'files' && Array.isArray(message.files)) { this.offer = message; this.send({ type: 'files-offer', offer: message.offer, files: message.files.slice(0, 500) }) }
    })
    if (this.fileExchange) this.transfer = createFileTransfer({ channel: pc.createDataChannel('files', { ordered: true }), toWindow: message => this.send(message), log: line => this.log(`view ${this.device.name}: ${line}`) })
    try {
      await pc.setLocalDescription(await pc.createOffer())
      // werift binding an address it cannot use makes no candidate rather than failing.
      if (bound && !/ typ host/.test(pc.localDescription?.sdp ?? '')) throw new Error(`no socket on ${bound}`)
    } catch (error) { void pc.close(); throw error }
    if (this.closed || this.inputPeer !== pc) return
    // Off the LAN the offer carries the STUN and TURN candidates too (sent once, no trickle): a computer reached only
    // through the relay connects to them, never to this one's private addresses. A second try waits longer.
    // The first try goes once a server reflexive candidate is in (the relay's has a moment more); the second, after it
    // did not connect, waits for every kind its servers give.
    const quick = !this.inputRetried
    const description = fast ? pc.localDescription : await gatheredDescription(pc, { iceServers: this.iceServers, timeoutMs: this.inputRetried ? 8000 : 3000, quick })
    if (this.closed || this.inputPeer !== pc) return
    this.mark('inputGathered', fast ? {} : { candidates: candidateTypes(description.sdp), ...(bound ? { bound: true } : {}) })
    return { pc, fast, quick: !fast && quick, offer: { type: 'offer', sdp: description.sdp } }
  }

  ensureInput() {
    if (this.channel?.readyState === 'closed' || this.inputPeer?.connectionState === 'failed') this.discardInput()
    if (!this.inputAnswer) {
      const attempt = this.connectInput()
      this.inputAnswer = attempt
      attempt.catch(() => { if (this.inputAnswer === attempt) this.discardInput() })
    }
    return this.inputAnswer
  }

  async connectInput() {
    const prepared = await this.prepareInput()
    if (!prepared || this.closed || this.inputPeer !== prepared.pc) return
    const { pc, fast, quick, offer } = prepared
    // gather quick: the computer answers once its server reflexive candidate is in too (older ones wait as before).
    const { answer, moves } = await this.rpc('screenInputOpen', { viewId: this.viewId, owner: this.videoOwner, offer, iceServers: this.iceServers, fastLan: fast, ...(quick ? { gather: 'quick' } : {}) })
    if (this.closed || this.inputPeer !== pc) return
    this.movesTaken = moves === true
    this.mark('inputAnswer')
    await pc.setRemoteDescription(answer)
    if (!fast) this.mark('inputRemote', { candidates: candidateTypes(answer.sdp) })
    if (this.inputPeer === pc && this.channel?.readyState !== 'open') {
      // LAN: a routed control link can still have a different usable path for input (a full gathering). Elsewhere:
      // once more (the relay may have answered late), then the window says so instead of 正在启用控制 for ever.
      this.inputFallback = setTimeout(() => {
        if (this.closed || !(this.control || this.autoControl) || this.inputPeer !== pc || this.channel?.readyState === 'open') return
        if (!fast && this.inputRetried) {
          this.mark('inputFailed')
          this.send({ type: 'notice', error: true, text: '控制通道没有连通，画面仍可查看；请关闭窗口后重新打开。' })
          return
        }
        this.discardInput()
        if (fast) this.fullInputGather = true
        else this.inputRetried = true
        void this.ensureInput().catch(error => this.send({ type: 'notice', error: true, text: error.message }))
      }, fast ? 4000 : quick ? 5000 : 12_000)
    }
  }

  async take(take, assistance) {
    if (take && !this.canControl) { this.send({ type: 'notice', text: '此组织共享仅允许查看' }); return }
    const active = this.lastHolderStatus?.handoff
    if (assistance && (assistance.id !== this.invitation?.id || active?.id !== assistance.id || active.revision !== assistance.revision)) throw new Error('求助已更新，请查看当前状态')
    if (!assistance && (take && (active?.phase || this.invitation?.phase === 'preparing') ||
        !take && this.control && active?.phase === 'claimed')) throw new Error('求助已更新，请查看当前状态')
    const ticket = this.invitation?.ticket
    this.autoControl = take && !assistance
    const intent = this.intent = (this.intent ?? 0) + 1
    const generation = this.generation
    if (take) {
      if (!this.videoOpen) return
      await this.ensureInput()
      if (assistance) {
        const deadline = Date.now() + 8000
        while (!this.closed && this.generation === generation && this.intent === intent && this.channel?.readyState !== 'open' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 80))
        }
        if (this.channel?.readyState !== 'open') throw new Error('输入通道尚未就绪，请重试接手')
      }
      if (this.closed || this.generation !== generation || this.intent !== intent) return
    }
    const result = await this.rpc('screenHolder', { viewId: this.viewId, action: take ? 'take' : 'release', from: this.name,
      ...(assistance ? { assistance: { id: assistance.id, revision: assistance.revision, ticket } } : {}) })
    if (!this.closed && intent === this.intent) this.state(result)
  }

  state(status) {
    if (Number.isSafeInteger(status.version) && status.version < this.lastHolderStatus?.version) return
    this.lastHolderStatus = status
    const control = status?.holder === 'human' && status?.human?.viewer === this.viewId
    this.control = control
    if (control) { this.mark('holder'); this.inputReady() }
    // Who holds the screen, for the window's 控制 menu: a person (this window or another), the Agent and its step, or nobody.
    this.holderState = { holder: control ? 'me' : status?.holder === 'human' ? 'person' : status?.agent?.active ? 'agent' : 'none',
      ...(status?.holder === 'human' && !control ? { who: String(status.human?.from ?? '其他人').slice(0, 60) } : {}),
      ...(status?.agent?.step ? { agentStep: String(status.agent.step).slice(0, 120) } : {}) }
    const text = control ? '' : status?.holder === 'human' ? `${status.human?.from ?? '其他人'} 正在控制` : status?.agent?.active ? `AI 正在操作${status.agent.step ? `：${String(status.agent.step).slice(0, 60)}` : ''}，点“接管”可以打断` : '仅查看'
    const help = this.invitation?.phase === 'preparing' ? { phase: 'preparing', reason: this.invitation.reason }
      : this.invitation?.id && status?.handoff?.id === this.invitation.id ? status.handoff : null
    const localBusy = status.human?.viewer === 'owner:local'
    this.send({ type: 'state', control, text, ...this.holderState, takeoverBlocked: localBusy || Boolean(status.handoff?.phase && !help), assistance: help ? { ...help,
      claiming: Boolean(this.claiming && this.claiming.id === help.id && this.claiming.revision === help.revision),
      localBusy,
      canClaim: Boolean(this.videoOpen) && this.canControl && help.phase === 'pending' && (!status.human || status.human.viewer === this.viewId) } : null })
  }

  /** Follow who holds the remote screen (someone there may take it back). */
  async follow() {
    let version
    while (!this.closed) {
      try {
        const status = await this.rpc('screenHolder', { viewId: this.viewId, action: 'state', ...(Number.isSafeInteger(version) ? { version, waitMs: 20_000 } : {}) }, 35_000)
        version = status.version
        this.state(status)
      } catch (error) {
        if (this.closed) return
        this.ended(error)
        await new Promise(resolve => setTimeout(resolve, 2000))
      }
    }
  }

  close(reason) {
    clearTimeout(this.verificationTimer)
    if (this.closed) return
    this.closed = true
    this.unsubscribeClose?.()
    this.log(`view ${this.device.name}: closed (${reason})`)
    for (const timer of this.timers) clearInterval(timer)
    try { this.child?.stdin.end() } catch {}
    clearTimeout(this.iceRecovery)
    clearTimeout(this.recoverRetry)
    this.stopDirectVideoProbe()
    this.discardInput()
    if (this.viewId && this.remote) {
      // The host clears the holder and closes the media together. A stalled encoder must not hide
      // the disconnect from the local desktop HUD until later RPCs finish.
      void this.rpc('screenClose', { viewId: this.viewId }).catch(() => {})
    }
    this.onClose()
    for (const waiter of this.waiters ?? []) waiter(reason)
  }

  /** Resolves with the reason when the window and the view are closed. */
  done() { return this.closed ? Promise.resolve('closed') : new Promise(resolve => (this.waiters ??= []).push(resolve)) }
}
