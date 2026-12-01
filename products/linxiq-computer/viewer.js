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
import { createFileTransfer } from './view-files.js'
import { desktopSession, desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { existsSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import readline from 'node:readline'
import { bundleEnvironment, gstreamerEnvironment, screenEngineBinary } from './computer/screen-engine.js'

const EXE = process.platform === 'win32' ? 'linxiq-view.exe' : 'linxiq-view'
const RPC_MS = 30_000
const KEEPALIVE_MS = 10_000

export function viewBinary(env = process.env) {
  if (env.LINXIQ_VIEW_BIN && existsSync(env.LINXIQ_VIEW_BIN)) return env.LINXIQ_VIEW_BIN
  const program = process.argv[1] ? dirname(process.argv[1]) : process.cwd()
  let here = program
  try { here = dirname(fileURLToPath(import.meta.url)) } catch { /* bundled */ }
  const candidates = [join(program, EXE), join(here, EXE),
    join(here, 'view', 'target', 'release', EXE), join(here, 'view', 'target', 'debug', EXE),
    join(program, '..', '..', 'products', 'linxiq-computer', 'view', 'target', 'release', EXE)]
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
export function createDesktopViewer({ controller, name, self = () => undefined, log = () => {} }) {
  const sessions = new Map() // device ID → session

  // Windows refuses a rename onto a file another write still holds (the remote identity store's
  // atomic writes right after the controller starts): such a call is tried once more.
  const retry = async run => { try { return await run() } catch (error) { if (error?.code !== 'EPERM') throw error; await new Promise(resolve => setTimeout(resolve, 300)); return run() } }

  async function peers() {
    const link = await controller()
    const devices = await retry(() => link.listed())
    const own = self()
    // Computers with a linxiq runtime only: not DSH Hosts (they report a Harness version), browser
    // extensions or phones and TVs.
    return devices.filter(device => device.deviceId !== own && !device.harnessVersion && ['win32', 'darwin', 'linux'].includes(device.platform))
      .map(device => ({ deviceId: device.deviceId, name: device.name, platform: device.platform, online: device.online === true,
        organizationShare: device.organizationShare, needsUpgrade: device.needsUpgrade, ...(sessions.has(device.deviceId) ? { open: true } : {}) }))
  }

  /** `control: false` opens without taking the remote screen (仅查看); the toolbar can take it later. */
  async function open(nameOrId, { control = true } = {}) {
    const link = await controller()
    const device = await retry(() => link.resolve(nameOrId))
    if (!device.online) throw new Error(device.needsUpgrade ? `${device.name} 需要更新 linxiq 后才能通过组织连接` : `${device.name} 不在线`)
    const existing = sessions.get(device.deviceId)
    if (existing && !existing.closed) return { deviceId: device.deviceId, name: device.name, already: true }
    const session = new Session({ link, device, name, log, control: control && process.env.LINXIQ_VIEW_ONLY !== '1', onClose: () => { if (sessions.get(device.deviceId) === session) sessions.delete(device.deviceId) } })
    sessions.set(device.deviceId, session)
    try { await session.start() } catch (error) { session.close(error.message); throw error }
    return { deviceId: device.deviceId, name: device.name, session }
  }

  return {
    peers, open,
    list: () => [...sessions.values()].map(session => ({ deviceId: session.device.deviceId, name: session.device.name, control: session.control, stats: session.stats })),
    session: deviceId => sessions.get(deviceId),
    closeAll() { for (const session of sessions.values()) session.close('closed') },
  }
}

class Session {
  constructor({ link, device, name, log, control, onClose }) {
    Object.assign(this, { link, device, name, log, onClose })
    this.autoControl = control
    this.owner = `view:${randomUUID()}`
    this.control = false
    this.stats = undefined
    this.closed = false
    this.timers = []
  }

  rpc(method, request, timeoutMs = RPC_MS) {
    return this.remote.client.rpc(`deviceTools/${method}`, { request }, undefined, { timeoutMs })
  }

  send(message) { if (!this.closed) this.child?.stdin.write(JSON.stringify(message) + '\n') }

  async start() {
    const binary = viewBinary()
    if (!binary) throw new Error('没有找到画面窗口程序 linxiq-view')
    const started = this.started = Date.now()
    const at = label => this.log(`view ${this.device.name}: ${label} at ${Date.now() - started} ms`)
    // The window first: it shows 正在连接… while the link and the remote stream are set up.
    this.child = desktopSpawn(binary, ['screen'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false })
    this.child.stdin.on('error', () => {})
    this.child.stderr.on('data', bytes => this.log(`view ${this.device.name} stderr: ${bytes.toString('utf8').trim().slice(0, 500)}`))
    this.child.once('exit', code => this.close(`window closed (${code})`))
    this.child.once('error', error => this.close(error.message))
    readline.createInterface({ input: this.child.stdout }).on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      void this.message(message).catch(error => { this.log(`view ${this.device.name}: ${error.message}`); this.send({ type: 'error', message: error.message }) })
    })
    this.send({ type: 'title', title: this.device.name })
    // A kept connection can be dead (the other runtime restarted, the network changed): the first
    // request has a short timeout, and on a timeout or closed transport the link is opened again.
    let opened
    for (let attempt = 0; ; attempt++) {
      this.remote = await this.link.connect(this.device.deviceId)
      at(attempt ? 'link (again)' : 'link')
      try { opened = await this.rpc('screenOpen', { source: 'desktop', from: this.name }, attempt ? RPC_MS : 8000); break }
      catch (error) {
        if (attempt || !/timed out|TIMEOUT|closed|CLOSED|disconnect|REPLACED/i.test(`${error?.code} ${error?.message}`)) throw error
        this.log(`view ${this.device.name}: ${error?.code ?? ''} ${error?.message}; reconnecting`)
        this.link.drop(this.device.deviceId)
      }
    }
    this.viewId = opened.id
    this.canControl = opened.canControl !== false
    this.fileExchange = opened.fileExchange !== false
    if (this.device.organizationShare) this.unsubscribeClose = this.remote.client.onClose(error => this.close(error?.code === 'ORGANIZATION_ACCESS_REVOKED' ? '组织授权已撤销' : '组织连接已结束'))
    this.power = Array.isArray(opened.power) ? opened.power.filter(action => typeof action === 'string') : []
    at('screenOpen')
    if (!opened.video) throw new Error(`${this.device.name} 没有安装屏幕视频组件（dsh-screen），只能用截图预览`)
    // Trickle ICE (dsh-screen 0.5.0+): the offer goes out before gathering ends; candidates follow.
    const [iceServers, features] = await Promise.all([
      this.link.runtime.linkIceServers(this.remote).catch(() => []),
      this.rpc('screenRtcFeatures', { viewId: this.viewId }).catch(() => ({})),
    ])
    this.iceServers = iceServers
    this.trickle = features?.trickle === true
    this.pending = []
    at(`ICE servers (${iceServers.length}) and features`)
    this.send(this.initMessage())
    this.timers.push(setInterval(() => {
      void this.rpc('screenKeepalive', { viewId: this.viewId }).catch(error => this.ended(error))
      if (this.videoOpen) void this.videoKeepalive()
    }, KEEPALIVE_MS))
  }

  initMessage() {
    return { type: 'init', title: this.device.name, deviceId: this.device.deviceId, platform: this.device.platform, iceServers: this.iceServers,
      trickle: this.trickle, power: this.power ?? [], canControl: this.canControl, fileExchange: this.fileExchange }
  }

  /** Keeps the remote stream; its answer carries the remote candidates gathered since (trickle). */
  async videoKeepalive() {
    const reply = await this.rpc('screenRtcKeepalive', { viewId: this.viewId, owner: this.owner }).catch(error => {
      // The remote streamer stopped (its screen moved to another Windows session, it restarted): open the video again.
      if (/推流已停止|session expired|video session ended/i.test(String(error?.message))) void this.restartVideo(error.message)
      return undefined
    })
    for (const candidate of reply?.candidates ?? []) this.send({ type: 'candidate', candidate: candidate.candidate, sdpMLineIndex: candidate.sdpMLineIndex ?? 0 })
    return reply
  }

  /**
   * The window offers again and the video and input are set up anew, the window and the view staying open: the
   * screen host is back a few seconds after the screen moved sessions, so this tries every 3 s for two minutes.
   */
  async restartVideo(reason, since = Date.now(), text = '画面中断（对方切换了会话），正在重新连接…') {
    // One at a time: not while the video is being opened (its own failure decides), nor twice.
    if (this.closed || this.opening || this.restarting) return
    if (Date.now() - since > 120_000) { this.send({ type: 'error', message: '远程画面中断，重新连接没有成功' }); this.close('restart gave up'); return }
    this.restarting = { since }
    this.generation = (this.generation ?? 0) + 1
    this.log(`view ${this.device.name}: video restarts (${String(reason).slice(0, 160)})`)
    this.send({ type: 'state', ...this.holderState, control: this.control, text })
    this.videoOpen = false; this.pending = []
    void this.inputPeer?.close(); this.inputPeer = null; this.channel = null
    this.send(this.initMessage())
  }

  /** The window's offer answered by the remote dsh-screen, then its input channel and who holds the screen. */
  async openVideo(sdp, generation, { display, quality } = {}) {
    const stale = () => generation !== (this.generation ?? 0) || this.closed
    const opened = await this.rpc('screenRtcOpen', { viewId: this.viewId, offer: { type: 'offer', sdp }, owner: this.owner, iceServers: this.iceServers, trickle: this.trickle,
      ...(typeof display === 'string' ? { display } : {}), ...(typeof quality === 'string' ? { quality } : {}) })
    if (stale()) return
    this.videoOpen = true
    // For the window's menus and its network panel: the remote displays, the one shown, the preset and the encoder.
    this.send({ type: 'video-info', displays: Array.isArray(opened.displays) ? opened.displays : [], display: opened.display ?? null, quality: opened.quality ?? 'balanced',
      encoder: opened.encoder ?? null, hardwareEncoder: opened.hardwareEncoder === true, shared: opened.shared === true })
    for (const candidate of this.pending.splice(0)) void this.rpc('screenRtcCandidate', { viewId: this.viewId, owner: this.owner, candidate }).catch(() => {})
    // The remote candidates arrive with keepalives: ask often until the picture is there.
    if (this.trickle) {
      const until = Date.now() + 8000
      const poll = async () => { while (!this.closed && Date.now() < until && !this.stats?.framesShown) { await this.videoKeepalive(); await new Promise(resolve => setTimeout(resolve, 150)) } }
      void poll()
    }
    this.log(`view ${this.device.name}: answer at ${Date.now() - this.started} ms, encoder ${opened.encoder ?? '?'}${opened.hardwareEncoder ? ' (hardware)' : ''}`)
    this.send({ type: 'answer', sdp: opened.answer.sdp })
    if (this.canControl) await this.openInput()
    if (stale()) return
    // 仅查看 (or LINXIQ_VIEW_ONLY=1): the remote screen is not taken.
    if (!this.autoControl || !this.canControl) this.state(await this.rpc('screenHolder', { viewId: this.viewId, action: 'state' }))
    else await this.take(true)
    if (this.restarting) this.log(`view ${this.device.name}: video back after ${Date.now() - this.restarting.since} ms`)
    this.restarting = null
    if (!this.following) { this.following = true; void this.follow() }
  }

  ended(error) {
    this.log(`view ${this.device.name}: ${error?.code ?? ''} ${error?.message}`)
    if (/expired|closed|not found|ended/i.test(String(error?.message))) { this.send({ type: 'error', message: '远程画面已结束' }); this.close('remote ended') }
  }

  async message(message) {
    if (message.type === 'offer') {
      this.log(`view ${this.device.name}: offer at ${Date.now() - this.started} ms (trickle ${this.trickle})`)
      // The offer of the window's latest receiver (a restart starts a new generation; an older one's steps stop).
      const generation = this.generation ?? 0
      this.opening = true
      try { await this.openVideo(message.sdp, generation, { display: typeof message.display === 'string' ? message.display : undefined, quality: typeof message.quality === 'string' ? message.quality : undefined }) }
      catch (error) {
        if (generation !== (this.generation ?? 0)) return
        // While restarting, the remote screen may not be back yet, or may have moved again meanwhile: try again.
        if (!this.restarting) throw error
        const since = this.restarting.since
        this.restarting = null
        this.opening = false
        setTimeout(() => void this.restartVideo(error.message, since), 3000)
      } finally { if (generation === (this.generation ?? 0)) this.opening = false }
    } else if (message.type === 'candidate') {
      const candidate = { candidate: message.candidate, sdpMLineIndex: message.sdpMLineIndex ?? 0 }
      if (!this.videoOpen) this.pending.push(candidate)
      else await this.rpc('screenRtcCandidate', { viewId: this.viewId, owner: this.owner, candidate })
    } else if (message.type === 'input') {
      if (this.channel?.readyState === 'open') this.channel.send(message.data)
    } else if (message.type === 'drop') {
      // Files and folders dropped onto the window: to the remote desktop, while this window controls it.
      const paths = Array.isArray(message.paths) ? message.paths.filter(path => typeof path === 'string') : []
      if (!this.fileExchange) this.send({ type: 'transfer', direction: 'up', error: '此组织连接未启用文件传输' })
      else if (!this.control) this.send({ type: 'transfer', direction: 'up', error: '先点“控制”，再把文件拖进来' })
      else if (paths.length) void this.transfer?.upload(paths)
    } else if (message.type === 'files-get') {
      if (this.control && this.fileExchange) void this.transfer?.download(this.offer)
    } else if (message.type === 'clipboard') {
      // This computer's copy, for the remote computer this window controls. Control is often granted before
      // the input channel is open: the latest copy then waits for it.
      if (!this.fileExchange) return
      const pieces = clipPieces(message)
      if (this.channel?.readyState === 'open') for (const piece of pieces) this.channel.send(piece)
      else this.pendingClipboard = pieces
    } else if (message.type === 'control') {
      await this.take(message.take === true)
    } else if (message.type === 'video') {
      // Another display or quality preset (the window's menus): the window offers again with it.
      void this.restartVideo(`the person chose ${message.display ? `display ${message.display}` : `quality ${message.quality}`}`, Date.now(), message.display ? '正在切换显示器…' : '正在切换画质…')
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
      this.stats = stats
      if (process.env.LINXIQ_VIEW_STATS) appendFileSync(process.env.LINXIQ_VIEW_STATS, JSON.stringify({ at: new Date().toISOString(), device: this.device.name, ...stats }) + '\n')
    } else if (message.type === 'error') {
      this.log(`view ${this.device.name}: ${message.message}`)
    }
  }

  /** The input channel: a data channel offered here and answered by the remote runtime. */
  async openInput() {
    const { RTCPeerConnection } = await import('werift')
    const pc = this.inputPeer = new RTCPeerConnection({ iceServers: this.iceServers, iceUseIpv4: true, iceUseIpv6: false })
    this.channel = pc.createDataChannel('input', { ordered: true })
    // Back from the remote computer: its cursor's shape, which the window's own pointer takes over the picture,
    // and what is copied there while this window controls it (to this computer's clipboard).
    const clipboardIn = clipJoiner(({ kind, data }) => this.send({ type: 'clipboard', kind, data }))
    this.channel.stateChanged.subscribe(state => {
      if (state !== 'open' || !this.pendingClipboard) return
      for (const piece of this.pendingClipboard) this.channel.send(piece)
      this.pendingClipboard = null
    })
    this.channel.onMessage.subscribe(data => {
      let message; try { message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')) } catch { return }
      if (message?.t === 'cursor' && typeof message.shape === 'string') this.send({ type: 'cursor', shape: message.shape.slice(0, 32) })
      else if (this.fileExchange && message?.t === 'clip') clipboardIn(message)
      // Files copied there: offered in the window, downloaded on the files channel when the person asks.
      else if (this.fileExchange && message?.t === 'files' && Array.isArray(message.files)) { this.offer = message; this.send({ type: 'files-offer', offer: message.offer, files: message.files.slice(0, 500) }) }
    })
    if (this.fileExchange) this.transfer = createFileTransfer({ channel: pc.createDataChannel('files', { ordered: true }), toWindow: message => this.send(message), log: line => this.log(`view ${this.device.name}: ${line}`) })
    await pc.setLocalDescription(await pc.createOffer())
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000)
        pc.iceGatheringStateChange.subscribe(state => { if (state === 'complete') { clearTimeout(timer); resolve() } })
      })
    }
    const { answer } = await this.rpc('screenInputOpen', { viewId: this.viewId, owner: this.owner, offer: { type: 'offer', sdp: pc.localDescription.sdp }, iceServers: this.iceServers })
    await pc.setRemoteDescription(answer)
  }

  async take(take) {
    if (take && !this.canControl) { this.send({ type: 'notice', text: '此组织共享仅允许查看' }); return }
    const result = await this.rpc('screenHolder', { viewId: this.viewId, action: take ? 'take' : 'release', from: this.name })
    this.state(result)
  }

  state(status) {
    const control = status?.holder === 'human' && status?.human?.viewer === this.viewId
    this.control = control
    // Who holds the screen, for the window's 控制 menu: a person (this window or another), the Agent and its step, or nobody.
    this.holderState = { holder: control ? 'me' : status?.holder === 'human' ? 'person' : status?.agent?.active ? 'agent' : 'none',
      ...(status?.holder === 'human' && !control ? { who: String(status.human?.from ?? '其他人').slice(0, 60) } : {}),
      ...(status?.agent?.step ? { agentStep: String(status.agent.step).slice(0, 120) } : {}), ...(status?.human?.paused ? { paused: true } : {}) }
    const text = control ? '' : status?.holder === 'human' ? `${status.human?.from ?? '其他人'} 正在控制` : status?.agent?.active ? `AI 正在操作${status.agent.step ? `：${String(status.agent.step).slice(0, 60)}` : ''}，点“接管”可以打断` : '仅查看'
    this.send({ type: 'state', control, text, ...this.holderState })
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
    if (this.closed) return
    this.closed = true
    this.unsubscribeClose?.()
    this.log(`view ${this.device.name}: closed (${reason})`)
    for (const timer of this.timers) clearInterval(timer)
    try { this.child?.stdin.end() } catch {}
    void this.inputPeer?.close()
    if (this.viewId && this.remote) {
      void this.rpc('screenHolder', { viewId: this.viewId, action: 'release' }).catch(() => {})
        .then(() => this.rpc('screenRtcClose', { viewId: this.viewId, owner: this.owner }).catch(() => {}))
        .then(() => this.rpc('screenClose', { viewId: this.viewId }).catch(() => {}))
    }
    this.onClose()
    for (const waiter of this.waiters ?? []) waiter(reason)
  }

  /** Resolves with the reason when the window and the view are closed. */
  done() { return this.closed ? Promise.resolve('closed') : new Promise(resolve => (this.waiters ??= []).push(resolve)) }
}
