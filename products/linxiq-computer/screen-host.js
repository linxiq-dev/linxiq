/**
 * This computer's screen for the account's controllers: live view and takeover, over the same
 * deviceTools/screen* methods another DSH device answers, so a controller's existing preview window
 * (remote screens) works unchanged.
 *
 *   screenOpen · screenFrame · screenKeepalive · screenClose       a view of the desktop, frames on demand
 *   screenRtcFeatures · screenRtcOpen · screenRtcCandidate         live video (dsh-screen: H.264 over WebRTC)
 *   screenRtcKeepalive · screenRtcClose · screenInputOpen          and the viewer's input channel
 *   screenHolder { take | release | state }                        who controls the screen (the runtime's arbitration)
 *   screenControl                                                  one input step from a frame-based view
 *   screenPower { lock | logoff | restart | shutdown | sleep }      the computer, for the view holding the screen
 *
 * Arbitration is the runtime's ScreenControl, shared with the Agent's connector calls: a person who
 * takes the screen stops Agent writes until they hand it back. Live input reaches the desktop only
 * while that person's view holds the screen. Views (and control) end with the connection they were
 * opened on.
 */
import { PreviewManager } from './computer/previews.js'
import { desktopPreview } from './computer/desktop-preview.js'
import { deviceOperation } from './computer/operations.js'
import { attachScreenInput, detachScreenInput, screenEngineBinary } from './computer/screen-engine.js'
import { powerActions, runPower } from './computer/power.js'
import { RpcError } from 'linxiq-remote'
import { peerGrant } from './peer-grant.js'

const DEVICE = 'computer:linxiq'
const SOURCE = /^desktop$/
const counted = input => Object.fromEntries(['clicks', 'keys', 'characters', 'scrolls'].map(key => [key, Number(input?.[key]) || 0]))

/**
 * [onRemoteEnded] is called when the last view closes after someone controlled the screen through one (the owner's
 * "lock when remote control ends"); [onPower] after a remote window's 电脑 menu locked, restarted… this computer.
 */
export function createScreenHost({ screens, name, filesAllowed = () => false, onRemoteEnded = () => {}, onPower = () => {} }) {
  const device = { local: true, name, deviceId: 'linxiq', revision: 1, desktop: {} }
  const previews = new PreviewManager({ resolve(id, source) {
    if (id !== DEVICE || !SOURCE.test(source)) throw new Error('Only the desktop of this computer can be viewed')
    return desktopPreview(device)
  } })
  /** The screen a view shows, as the arbitration names it. */
  const screenOf = viewId => previews.view(viewId).source
  const video = new Map()    // view ID → { id, send, input, allowed, base }
  const retained = new Map() // view ID → input peer with no current stream
  const owners = new Map()   // view ID → owner of its video session
  const opener = new Map()   // view ID → connection ID it was opened on
  const viewer = new Map()   // view ID → device ID of the controller watching
  const sharedFileViews = new Map()
  let controlled = false     // someone took the screen through a view since the views were last all closed
  screens.subscribe(() => { const state = screens.status('local', 'desktop'); if (state.holder === 'human' && opener.has(state.human?.viewer)) controlled = true })
  /** After a view closed: the remote control is over when none is left. */
  const afterClose = () => {
    if (opener.size || !controlled) return
    controlled = false
    try { onRemoteEnded() } catch { /* the lock is best effort */ }
  }

  const send = request => deviceOperation('video', request)

  /** Grant or withdraw live input so only the view holding the screen injects; count what it did. */
  async function syncInput(viewId) {
    const entry = video.get(viewId)
    if (!entry?.input) return
    const state = screens.status('local', 'desktop'), allow = state.holder === 'human' && state.human?.viewer === viewId
    if (entry.allowed === allow) return
    entry.allowed = allow
    const revision = entry.inputRevision = (entry.inputRevision ?? 0) + 1
    let result
    try { result = await entry.send({ action: 'input', id: entry.id, allow, ...(allow && state.human?.from ? { who: String(state.human.from) } : {}) }) }
    catch {
      if (video.get(viewId) === entry && entry.inputRevision === revision) close(viewId, '输入通道未确认控制权变更')
      return
    }
    if (video.get(viewId) !== entry || entry.inputRevision !== revision) return
    const now = counted(result?.input)
    if (allow) entry.base = now
    else if (entry.base) { const base = entry.base; entry.base = undefined; screens.addInput('local', 'desktop', Object.fromEntries(Object.entries(now).map(([key, value]) => [key, Math.max(0, value - base[key])]))) }
  }
  screens.subscribe(() => { for (const viewId of video.keys()) void syncInput(viewId) })

  async function rtcClose(viewId, keepInput = false) {
    owners.delete(viewId)
    retained.get(viewId)?.close()
    retained.delete(viewId)
    const entry = video.get(viewId)
    if (!entry) return { closed: true }
    video.delete(viewId)
    if (keepInput) {
      const binding = detachScreenInput(entry.id)
      if (binding) retained.set(viewId, binding)
    }
    try { return await entry.send({ action: 'close', id: entry.id }) } catch { return { closed: true } }
  }

  function close(viewId, reason) {
    screens.releaseViewer(viewId)
    void rtcClose(viewId)
    opener.delete(viewId); viewer.delete(viewId)
    const result = previews.close(viewId, reason) || { closed: true }
    afterClose()
    return result
  }

  const methods = {
    screenOpen(request, peer) {
      const source = request?.source ?? 'desktop'
      if (!SOURCE.test(source)) throw new Error('Only the desktop of this computer can be viewed')
      const view = previews.open({ device: DEVICE, source })
      opener.set(view.id, peer.connectionId)
      viewer.set(view.id, peer.deviceId)
      const grant = peerGrant(peer), permissions = grant?.permissions
      // An organization share follows the owner's files switch too; an assistance only its own grant.
      const fileExchange = permissions?.files === true && (grant.kind === 'assist' || filesAllowed())
      if (fileExchange) sharedFileViews.set(view.id, grant.kind)
      // Live video for the desktop (dsh-screen).
      return { id: view.id, source, kind: view.kind, name: source === 'desktop' ? name : view.name, intervalMs: view.intervalMs,
        actions: permissions ? [] : view.actions, video: source === 'desktop' && Boolean(screenEngineBinary()), platform: process.platform,
        power: permissions ? [] : powerActions(), ...(permissions ? { canControl: permissions.mode === 'control', fileExchange } : {}) }
    },
    async screenFrame(request) {
      const frame = await previews.frame(request?.viewId)
      return { id: frame.id, mimeType: frame.mimeType, width: frame.width, height: frame.height, time: frame.time, control: frame.control !== false, dataBase64: frame.bytes.toString('base64') }
    },
    screenKeepalive(request) { previews.view(request?.viewId); return { active: true } },
    screenClose(request) { return close(request?.viewId) },

    /** take | release | state (state waits up to waitMs for a change after `version`). */
    async screenHolder(request, peer) {
      const { viewId, action = 'state', from, version, waitMs } = request ?? {}
      const screen = screenOf(viewId)
      if (request?.paused === true) throw new Error('远控支持接管和交还')
      if (action === 'take' && request.assistance) {
        if (peerGrant(peer) || opener.get(viewId) !== peer?.connectionId || !screens.help) throw new Error('这条求助已结束或查看器不匹配')
        return { ...await screens.claim(request.assistance, { viewer: viewId, from }), arbitrated: true, viewer: viewId }
      }
      if (action === 'take') return { ...await screens.take('local', screen, { viewer: viewId, from }), arbitrated: true, viewer: viewId }
      if (action === 'release') {
        const original = screens.state(screens.key('local', screen)).human
        if (screens.help?.viewer === viewId && !request.assistance) throw new Error('请按当前求助交还控制')
        if (request.assistance) {
          if (peerGrant(peer) || opener.get(viewId) !== peer?.connectionId || screens.help?.ticket !== request.assistance.ticket) throw new Error('此查看器未领取该求助')
          screens.checkReturn(request.assistance, viewId)
        }
        // Withdraw live input first, so its counts are part of the handback.
        const entry = video.get(viewId)
        if (entry?.allowed) {
          entry.allowed = false
          entry.inputRevision = (entry.inputRevision ?? 0) + 1
          let result
          try { result = await entry.send({ action: 'input', id: entry.id, allow: false }) }
          catch { close(viewId, '输入通道未确认交还'); throw new Error('输入通道已关闭，请重新确认求助状态') }
          if (entry.base && screens.state(screens.key('local', screen)).human === original && original?.viewer === viewId) {
            const now = counted(result?.input), base = entry.base
            entry.base = undefined
            screens.addInput('local', 'desktop', Object.fromEntries(Object.entries(now).map(([key, value]) => [key, Math.max(0, value - base[key])])))
          }
        }
        if (request.assistance) screens.checkReturn(request.assistance, viewId)
        if (screens.state(screens.key('local', screen)).human !== original) return { ...screens.status('local', screen), arbitrated: true, viewer: viewId }
        return { ...screens.release('local', screen, { viewer: viewId }), arbitrated: true, viewer: viewId }
      }
      if (action !== 'state') throw new Error('Unknown screen control action')
      if (Number.isSafeInteger(version)) await screens.wait(version, Math.min(Number(waitMs) || 0, 25_000))
      previews.view(viewId)
      return { ...screens.status('local', screen), arbitrated: true, viewer: viewId }
    },
    /** One input step from a frame-based view, only while that view holds the screen. */
    screenControl(request) {
      const view = previews.view(request?.viewId)
      return screens.human('local', view.source, view.id, request, () => previews.control(request))
    },

    /** Lock, sign out, restart, shut down or sleep: only the view holding the screen now (a person in control). */
    screenPower(request, peer) {
      const { viewId, action } = request ?? {}
      previews.view(viewId)
      const state = screens.status('local', screenOf(viewId))
      if (state.holder !== 'human' || state.human?.viewer !== viewId) throw new Error('先接管这台电脑，再锁定、重启或关机')
      const result = runPower(String(action), { log: line => console.warn(line) })
      try { onPower({ action: result.action, viewer: peer?.deviceId, from: state.human?.from }) } catch { /* recorded best effort */ }
      return result
    },

    async screenRtcFeatures() {
      const features = await send({ action: 'features', source: 'desktop' }).catch(() => ({}))
      // pointer: the picture has no cursor, the viewer draws it from what the channel tells (dsh-screen 0.12+).
      return { retainInput: true, trickle: features?.trickle === true, pointer: features?.pointer === true }
    },
    async screenRtcOpen(request, peer) {
      const { viewId, offer, owner = `${Date.now()}:${Math.random()}`, iceServers = [], trickle = false, display, quality } = request ?? {}
      if (typeof owner !== 'string' || owner.length > 120) throw new Error('Invalid video owner')
      const permissions = peerGrant(peer)?.permissions
      // The video connection carries just media. The separate, authorized input connection handles data channels.
      if (permissions && typeof offer?.sdp === 'string' && /(?:^|[\r\n])[ \t]*m=application(?:[ \t]|$)/i.test(offer.sdp)) throw new Error('组织共享的画面连接只接受音视频')
      const exchangeFiles = !permissions || sharedFileViews.has(viewId)
      const keepInput = typeof request.previousOwner === 'string' && request.previousOwner === owners.get(viewId)
        && (!permissions || permissions.mode === 'control')
      const closing = rtcClose(viewId, keepInput)
      owners.set(viewId, owner)
      await closing
      if (!previews.views.has(viewId) || owners.get(viewId) !== owner) throw new Error('The view was closed')
      // The remote window's 屏幕 and 画质 menus: which display, and the quality preset (screen-engine.js SCREEN_QUALITY).
      try {
        const opened = await send({ action: 'open', offer, iceServers, trickle: trickle === true, inlineCandidates: request.inlineCandidates === true, officeProfile: request.officeProfile === true, source: 'desktop', environment: {},
          // How often this viewer says it is there (viewers since 0.10.22-rc.33): its stream ends after three missed.
          ...(Number.isFinite(request.keepaliveMs) ? { keepaliveMs: request.keepaliveMs } : {}),
          ...(request.iceTcp === false && request.preferRelay !== true ? { iceTcp: false } : {}),
          // On the LAN (viewers before lan said so with iceTcp: false alone): the stream starts at its ceiling.
          ...(request.preferRelay !== true && (request.lan === true || request.iceTcp === false) ? { lan: true } : {}),
          // Relay-first video recovery (viewer ICE degraded): gather only TURN relay candidates on this side too.
          ...(request.preferRelay === true ? { preferRelay: true } : {}),
          ...(permissions ? { organization: true, exchangeFiles } : {}), ...(typeof display === 'string' ? { display: display.slice(0, 64) } : {}), ...(typeof quality === 'string' ? { quality: quality.slice(0, 16) } : {}) })
        if (!previews.views.has(viewId) || owners.get(viewId) !== owner) { await send({ action: 'close', id: opened.id }).catch(() => {}); throw new Error('The view was closed') }
        // The input channel: control for whoever may control; for someone only watching it carries just the pointer to
        // draw (its input is never passed on: screenStreamInput takes it only while this view holds the screen).
        const channel = opened.input === true
        const input = channel && (!permissions || permissions.mode === 'control')
        const binding = retained.get(viewId)
        retained.delete(viewId)
        const inputReused = !!binding && channel && attachScreenInput(opened.id, binding)
        if (binding && !inputReused) binding.close()
        video.set(viewId, { id: opened.id, send, input: channel })
        await syncInput(viewId)
        return { ...opened, input, ...(channel && !input ? { watch: true } : {}), inputReused, owner }
      } catch (error) {
        if (owners.get(viewId) === owner) await rtcClose(viewId)
        throw error
      }
    },
    screenRtcCandidate(request) {
      const { viewId, owner, candidate } = request ?? {}
      if (owner && owners.get(viewId) !== owner) throw new Error('The video session was replaced')
      const entry = video.get(viewId)
      if (!entry) throw new Error('The video session ended')
      return entry.send({ action: 'candidate', id: entry.id, candidate })
    },
    async screenInputOpen(request) {
      const { viewId, owner, offer, iceServers = [] } = request ?? {}
      if (owner && owners.get(viewId) !== owner) throw new Error('The video session was replaced')
      previews.view(viewId)
      const entry = video.get(viewId)
      if (!entry?.input) throw new Error('This view has no live input; use the frame-based view')
      const result = await entry.send({ action: 'input-open', id: entry.id, offer, iceServers, fastLan: request.fastLan === true, ...(request.gather === 'quick' ? { gather: 'quick' } : {}) })
      entry.allowed = undefined
      void syncInput(viewId)
      return result
    },
    screenRtcKeepalive(request) {
      const { viewId, owner } = request ?? {}
      previews.view(viewId)
      if (owner && owners.get(viewId) !== owner) throw new Error('The video session was replaced')
      const entry = video.get(viewId)
      if (!entry) throw new Error('The video session ended')
      return entry.send({ action: 'keepalive', id: entry.id, requestKeyframe: request.requestKeyframe === true })
    },
    screenRtcClose(request) {
      const { viewId, owner } = request ?? {}
      if (owner && owners.get(viewId) !== owner) return { closed: true }
      return rtcClose(viewId)
    },
  }

  previews.onClose = viewId => { screens.releaseViewer(viewId); void rtcClose(viewId); opener.delete(viewId); viewer.delete(viewId); sharedFileViews.delete(viewId); afterClose() }

  return {
    methods,
    assertView(viewId, connectionId) {
      if (opener.get(viewId) !== connectionId) throw new RpcError('SCREEN_FAILED', '这次远程画面已结束')
    },
    /** The owner turned files off: organization views that exchanged files close (an assistance keeps its grant). */
    restrictOrganizationFiles() { for (const [id, kind] of sharedFileViews) if (kind === 'organization') close(id, '设备所有者关闭了文件共享') },
    /** The views (and any control) opened on a connection end with it. */
    closeDesktopViews(reason) { for (const viewId of [...opener.keys()]) close(viewId, reason) },
    peerClosed(connectionId) { for (const [viewId, owner] of opener) if (owner === connectionId) close(viewId, 'The controller disconnected') },
    /** An open view only controls the desktop while the arbiter gives it the human holder. */
    views() {
      const state = screens.status('local', 'desktop')
      return [...opener.keys()].filter(id => previews.views.has(id)).map(id => ({
        deviceId: viewer.get(id), source: previews.views.get(id).source,
        mode: state.holder === 'human' && state.human?.viewer === id ? 'control' : 'view',
      }))
    },
    dispose() { for (const viewId of [...opener.keys()]) close(viewId); previews.dispose() },
  }
}
