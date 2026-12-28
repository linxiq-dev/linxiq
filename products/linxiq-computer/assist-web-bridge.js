/**
 * Web Assist host bridge for a target Mac (Linxiq 1.0 §10.2):
 * pairs one `/api/v1/assist/grants` grant with the Go Data Plane opaque E2EE relay (`/ws/v1/assist`, role `host`)
 * and a local `dsh-screen --assist-web` capture/input/clipboard process.
 *
 * Lifecycle and safety rules:
 *  - One bridge joins the relay as soon as a live target grant exists (even before a helper redeems it), so a web helper
 *    redeeming a link/device code finds `peerOnline: true` and its one-shot `assist.e2ee init` is answered immediately.
 *  - Screen capture (`dsh-screen --assist-web`) starts ONLY while a helper peer is in the room (or a claimed grant is
 *    starting) and stops on `assist.peer_left` (which also releases every held key/button via input.rs `set_allowed(false)`).
 *  - Input injection requires `permissions.mode === 'control'` (or `control === true`); clipboard sync requires `clipboard !== false`.
 *  - After `assist.e2ee` ack, binary frames wait `metaDelayMs` so the browser finishes `completeAck` (XEdDSA verify + HKDF)
 *    before any ciphertext arrives (`webAssistCrypto.ts` rejects decrypts before `recvKey` exists).
 *  - Congestion: deltas are dropped when the host socket's bufferedAmount exceeds `maxBufferedBytes` (protects Go's
 *    128-message `sendCh` from `SLOW_CONSUMER` disconnects); a fresh keyframe is requested once drained.
 */
import { spawn } from 'node:child_process'
import WebSocket from 'ws'
import { eachLine } from './lines.js'
import { screenEngineBinary, screenEnvironment } from './computer/screen-engine.js'
import { ASSIST_CODECS, connectAssistHostRelay } from './assist-web-e2ee.js'

const INPUT_TYPES = new Set(['m', 'b', 'w', 'k', 'x'])
const QUALITY_KBPS = { low: 1200, balanced: 2600, auto: 3000, high: 5200 }

export function relayWsUrl(serverOrigin) {
  const url = new URL(String(serverOrigin))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/ws/v1/assist'
  url.search = ''
  url.hash = ''
  return url.href
}

/** Strict 4-key LinkPermissions for permission decisions; flat badges for Web meta.permissions. */
export function projectWebPermissions(raw = {}) {
  const mode = raw.mode === 'view' || raw.control === false ? 'view' : 'control'
  const control = mode === 'control'
  return {
    control,
    files: control && raw.files !== false,
    commands: control && raw.commands !== false,
    agents: control && raw.agents !== false,
    clipboard: raw.clipboard !== false,
  }
}

export function canInjectInput(perms) {
  if (!perms) return false
  if (perms.mode !== undefined) return perms.mode === 'control'
  return perms.control === true
}

/**
 * Spawns `dsh-screen --assist-web` speaking JSON lines:
 *   stdout -> { type:'started', displays, activeDisplay, width, height }
 *             { type:'video', codec, keyframe, timestampUs, width, height, data: base64 Annex B }
 *             { type:'clipboard', kind, data }   (copied on the Mac by the person)
 *             { type:'error', message }
 *   stdin  -> first line { source, fps, maxWidth, startKbps, encoder? }
 *             { type:'control', allow } | { type:'input', data } | { type:'clipboard', kind:'text', data }
 *             { type:'keyframe' } | { type:'bitrate', kbps }
 */
export function createDshScreenTap({
  source = { kind: 'desktop' },
  fps = 15,
  maxWidth = 1920,
  startKbps = 2600,
  encoder,
  binary = screenEngineBinary(),
  spawnImpl = spawn,
  log = () => {},
} = {}) {
  const listeners = { video: new Set(), clipboard: new Set(), exit: new Set() }
  let child, startedMeta = null, stopped = false, exited = false, startPromise
  const writeLine = obj => {
    if (!child || child.stdin.destroyed || !child.stdin.writable) return
    try { child.stdin.write(JSON.stringify(obj) + '\n') } catch (error) { log(`assist-web tap write: ${error.message}`) }
  }

  function start() {
    if (startPromise) return startPromise
    startPromise = new Promise((resolve, reject) => {
      if (!binary) { reject(new Error('找不到屏幕采集引擎 dsh-screen，请更新灵栖客户端后重试')); return }
      const env = { ...process.env, ...screenEnvironment(binary) }
      try {
        child = spawnImpl(binary, ['--assist-web'], { stdio: ['pipe', 'pipe', 'pipe'], env })
      } catch (error) { reject(error); return }

      const stderrTail = []
      child.stderr?.on('data', chunk => {
        for (const line of String(chunk).split('\n').map(s => s.trim()).filter(Boolean)) {
          stderrTail.push(line)
          if (stderrTail.length > 12) stderrTail.shift()
        }
      })

      let settled = false, sawStarted = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child?.kill('SIGKILL') } catch { /* ignore */ }
        reject(new Error('屏幕采集启动超时'))
      }, 15_000)
      timer.unref?.()

      eachLine(child.stdout, line => {
        let msg
        try { msg = JSON.parse(line) } catch { return }
        if (msg.type === 'started') {
          sawStarted = true
          startedMeta = {
            displays: Array.isArray(msg.displays) ? msg.displays : [],
            activeDisplay: msg.activeDisplay ?? msg.displays?.[0]?.id,
            width: msg.width, height: msg.height,
          }
          if (!settled) { settled = true; clearTimeout(timer); resolve(startedMeta) }
        } else if (msg.type === 'video') {
          for (const cb of listeners.video) cb(msg)
        } else if (msg.type === 'clipboard') {
          for (const cb of listeners.clipboard) cb(msg)
        } else if (msg.type === 'error') {
          const err = new Error(String(msg.message || '屏幕采集错误'))
          log(`assist-web tap: ${err.message}`)
          if (!settled) { settled = true; clearTimeout(timer); reject(err) }
        }
      }, () => {
        exited = true
        if (!settled) {
          settled = true; clearTimeout(timer)
          reject(new Error(stderrTail.find(l => l.includes('屏幕录制')) || (sawStarted ? '屏幕采集提前退出' : stderrTail.at(-1) || '屏幕采集进程未能启动')))
        }
        for (const cb of listeners.exit) cb()
      })

      child.on('error', error => {
        if (!settled) { settled = true; clearTimeout(timer); reject(error) }
      })
      child.on('exit', () => {
        exited = true
        if (!settled) {
          settled = true; clearTimeout(timer)
          reject(new Error(stderrTail.at(-1) || '屏幕采集进程提前退出'))
        }
      })

      writeLine({ source, fps, maxWidth, startKbps, ...(encoder ? { encoder } : {}) })
    })
    return startPromise
  }

  return {
    start,
    displays: () => startedMeta?.displays ?? [],
    activeDisplay: () => startedMeta?.activeDisplay,
    isRunning: () => Boolean(child && !exited && !stopped),
    onVideo: cb => { listeners.video.add(cb); return () => listeners.video.delete(cb) },
    onClipboard: cb => { listeners.clipboard.add(cb); return () => listeners.clipboard.delete(cb) },
    onExit: cb => { listeners.exit.add(cb); return () => listeners.exit.delete(cb) },
    setAllowed: allow => writeLine({ type: 'control', allow: Boolean(allow) }),
    sendInput: message => writeLine({ type: 'input', data: JSON.stringify(message) }),
    setClipboard: (kind, data) => writeLine({ type: 'clipboard', kind, data }),
    requestKeyframe: () => writeLine({ type: 'keyframe' }),
    setQuality: preset => writeLine({ type: 'bitrate', kbps: QUALITY_KBPS[preset] ?? QUALITY_KBPS.auto }),
    selectDisplay: id => writeLine({ type: 'display', id: String(id) }),
    async stop() {
      stopped = true
      try { writeLine({ type: 'control', allow: false }) } catch { /* ignore */ }
      if (!child || exited) return
      try { child.stdin.end() } catch { /* ignore */ }
      await new Promise(resolve => {
        const t = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } resolve() }, 1500)
        t.unref?.()
        child.once('exit', () => { clearTimeout(t); resolve() })
      })
    },
  }
}

/**
 * One grant's Web E2EE host bridge. Most I/O is injectable (`videoTapFactory`, `connectRelay`, `WebSocketImpl`, `now`)
 * so tests can run full real-crypto handshakes without a display or a network socket.
 */
export function createAssistWebBridge({
  grantId,
  deviceId,
  wsUrl,
  deviceToken,
  permissions = {},
  expiresAt,
  claimed = false,
  signTranscript,
  widen,
  videoTapFactory = opts => createDshScreenTap(opts),
  tapOptions = {},
  connectRelay = connectAssistHostRelay,
  WebSocketImpl = WebSocket,
  metaDelayMs = 400,
  maxBufferedBytes = 512 * 1024,
  now = Date.now,
  log = () => {},
  onEnded = () => {},
}) {
  let perms = { ...permissions }
  let relay = null, tap = null, tapStarting = null, tapUnsubs = []
  let closed = false, closeReason, endNotified = false
  let e2eeReadyAt = 0, metaSent = false, peerOnline = false, needKeyframe = false
  let notBefore = Infinity, expireTimer = null, metaTimer = null, metaDeadline = 0
  const statsState = { grantId, status: 'idle', peerOnline: false, e2eeReady: false, videoFrames: 0, droppedFrames: 0, inputs: 0, startedAt: now(), lastError: undefined }

  function syncInput() {
    if (!tap) return
    try { tap.setAllowed?.(!closed && peerOnline && canInjectInput(perms)) } catch { /* ignore */ }
  }

  function canSendBinary() {
    return !closed && relay && relay.isOpen() && relay.isReady() && now() >= notBefore
  }

  function sendMeta(force = false) {
    if (!canSendBinary() || (!force && metaSent && tap === null)) return
    const displays = tap ? (tap.displays?.() ?? []) : []
    const activeDisplay = tap?.activeDisplay?.() ?? displays.find(d => d.primary)?.id ?? displays[0]?.id
    try {
      if (relay.sendControl({ t: 'meta', ...(displays.length ? { displays, activeDisplay } : {}), permissions: projectWebPermissions(perms) }) !== false) metaSent = true
    } catch (error) { statsState.lastError = error.message }
  }

  function onVideoFrame(frame) {
    if (!canSendBinary()) { statsState.droppedFrames += 1; return }
    try {
      if (relay.bufferedAmount() > maxBufferedBytes) {
        needKeyframe = true
        statsState.droppedFrames += 1
        return
      }
      if (needKeyframe) {
        if (frame.keyframe) needKeyframe = false
        else { statsState.droppedFrames += 1; return }
      }
      relay.sendVideo({
        codec: ASSIST_CODECS.H264,
        keyframe: Boolean(frame.keyframe),
        timestampUs: Number(frame.timestampUs ?? 0),
        width: Number(frame.width || 0),
        height: Number(frame.height || 0),
        data: Buffer.isBuffer(frame.data) ? frame.data : Buffer.from(String(frame.data), 'base64'),
      })
      statsState.videoFrames += 1
      if (relay.bufferedAmount() > maxBufferedBytes * 0.8) needKeyframe = true
    } catch (error) {
      statsState.lastError = error.message
    }
  }

  function ensureTap() {
    if (closed || tap || tapStarting) return tapStarting ?? Promise.resolve(tap)
    const factoryTap = videoTapFactory({ grantId, ...tapOptions })
    tap = factoryTap
    metaSent = false
    tapUnsubs = [
      factoryTap.onVideo?.(onVideoFrame) ?? (() => {}),
      factoryTap.onClipboard?.(msg => {
        if (closed || msg.kind !== 'text' || typeof msg.data !== 'string' || perms.clipboard === false) return
        if (!canSendBinary() || !metaSent) return
        try { relay.sendControl({ t: 'clipboard', data: msg.data.slice(0, 262_144) }) } catch { /* ignore */ }
      }) ?? (() => {}),
      factoryTap.onExit?.(() => {
        if (!closed) {
          tap = null
          for (const off of tapUnsubs.splice(0)) { try { off?.() } catch { /* ignore */ } }
        }
      }) ?? (() => {}),
    ]
    tapStarting = Promise.resolve(factoryTap.start())
      .then(() => {
        tapStarting = null
        if (closed) { void factoryTap.stop?.(); return }
        syncInput()
        maybeAnnounceVideo()
      })
      .catch(error => {
        tapStarting = null
        statsState.lastError = error?.message ?? String(error)
        log(`assist-web bridge ${grantId}: video tap failed: ${statsState.lastError}`)
        if (closed) return
        // Tell the web page why it cannot see the screen instead of silently showing black, then stop cleanly.
        try {
          if (relay?.isOpen() && relay.isReady() && now() >= notBefore) relay.sendControl({ t: 'ended', reason: `屏幕采集未启动：${statsState.lastError}` })
        } catch { /* ignore */ }
        close('video-failed')
      })
    return tapStarting
  }

  function clearMetaTimer() {
    if (metaTimer !== null) { clearTimeout(metaTimer); metaTimer = null }
  }

  function maybeAnnounceVideo() {
    clearMetaTimer()
    if (closed || !peerOnline || metaSent) return
    if (!tap || !canSendBinary()) {
      // setTimeout can fire a hair before notBefore (ms truncation) or before the relay is ready; retry until meta is out.
      if (now() < metaDeadline) {
        metaTimer = setTimeout(() => { metaTimer = null; maybeAnnounceVideo() }, 20)
        metaTimer.unref?.()
      }
      return
    }
    sendMeta(true)
    if (metaSent) { try { tap.requestKeyframe?.() } catch { /* ignore */ } }
  }

  function schedulePostHandshake() {
    clearMetaTimer()
    metaSent = false
    notBefore = now() + metaDelayMs
    metaDeadline = now() + Math.max(2_000, metaDelayMs * 4)
    statsState.e2eeReady = true
    statsState.status = 'running'
    const waitMs = Math.max(0, notBefore - now())
    metaTimer = setTimeout(() => { metaTimer = null; maybeAnnounceVideo() }, waitMs)
    metaTimer.unref?.()
    // Also start capture right away when a helper is in the room so the first frame is ready.
    if (peerOnline) void ensureTap()
  }

  function onPeerState(state) {
    if (closed) return
    if ('peerOnline' in state) {
      const wasOnline = peerOnline
      peerOnline = Boolean(state.peerOnline)
      statsState.peerOnline = peerOnline
      syncInput()
      if (peerOnline && !wasOnline) void ensureTap()
      if (!peerOnline) {
        // Helper left the room (closed tab or reload): stop capturing & release keys, stay on the relay for its return.
        clearMetaTimer()
        needKeyframe = true
        metaSent = false
        void stopTap()
      }
    }
    if (state.e2eeReady) schedulePostHandshake()
  }

  async function stopTap() {
    const current = tap
    tap = null
    for (const off of tapUnsubs.splice(0)) { try { off?.() } catch { /* ignore */ } }
    if (current) { try { await current.stop?.() } catch { /* ignore */ } }
  }

  function onControl(m) {
    if (closed || !m || typeof m !== 'object') return
    statsState.inputs += 1
    if (INPUT_TYPES.has(m.t)) {
      if (!peerOnline || !canInjectInput(perms)) return
      try { tap?.sendInput?.(m) } catch (error) { statsState.lastError = error.message }
      return
    }
    if (m.t === 'clipboard') {
      if (perms.clipboard === false) return
      if (typeof m.data === 'string') {
        try { tap?.setClipboard?.('text', m.data.slice(0, 262_144)) } catch { /* ignore */ }
      }
      return
    }
    if (m.t === 'quality') {
      try { tap?.setQuality?.(String(m.preset ?? 'auto')); tap?.requestKeyframe?.() } catch { /* ignore */ }
      return
    }
    if (m.t === 'display' && typeof m.id === 'string') {
      try { tap?.selectDisplay?.(m.id) } catch { /* ignore */ }
      if (relay?.isOpen() && relay.isReady()) {
        try { relay.sendControl({ t: 'meta', activeDisplay: m.id, permissions: projectWebPermissions(perms) }) } catch { /* ignore */ }
      }
      return
    }
    if (m.t === 'elevate') {
      void (async () => {
        try {
          // Only widen locally once the authoritative server-side grant update succeeded; otherwise
          // local input gates and server grant permissions would diverge.
          if (typeof widen !== 'function') throw new Error('widen handler unavailable')
          await widen(['files', 'commands', 'agents'])
        } catch (error) {
          log(`assist-web bridge ${grantId}: widen failed: ${error.message}`)
          return
        }
        perms = { ...perms, mode: 'control', files: true, commands: true, agents: true }
        syncInput()
        sendMeta(true)
      })()
      return
    }
    if (m.t === 'ended') {
      void close(m.reason || 'helper_ended')
    }
  }

  async function close(reason = 'closed') {
    if (closed) return
    closed = true
    closeReason = reason
    statsState.status = 'closed'
    clearTimeout(expireTimer)
    clearMetaTimer()
    perms = { ...perms, mode: 'view', files: false, commands: false, agents: false }
    try { tap?.setAllowed?.(false) } catch { /* ignore */ }
    try { relay?.close?.() } catch { /* ignore */ }
    await stopTap()
    if (!endNotified) { endNotified = true; onEnded(reason, { ...statsState, reason }) }
  }

  return {
    grantId,
    status: () => ({ ...statsState, peerOnline, ready: Boolean(relay?.isReady()), hasTap: Boolean(tap), closeReason }),
    async start() {
      if (closed) return this
      statsState.status = 'starting'
      const token = typeof deviceToken === 'function' ? await deviceToken() : await deviceToken
      if (closed) return this
      relay = await connectRelay({
        wsUrl,
        grantId,
        deviceId,
        deviceToken: String(token ?? ''),
        displays: [],
        signTranscript,
        WebSocketImpl,
        onControl,
        onPeerState,
        onEnded: reason => {
          // 'replaced' means a newer host bridge took over this grant's room; never race it.
          void close(reason)
        },
      })
      if (closed) { relay.close?.(); return this }
      if (expiresAt && Number(expiresAt) > 0) {
        const delay = Math.max(1000, Number(expiresAt) - now())
        expireTimer = setTimeout(() => { void close('expired') }, delay)
        expireTimer.unref?.()
      }
      if (peerOnline || claimed) void ensureTap()
      return this
    },
    close,
    _handleControlForTests: onControl,
  }
}

/**
 * Keeps host bridges in sync with `assistHost.activeTargetGrants()` (polled by `assist.js` + local subscriptions).
 * Tombstones per grantId prevent respawn loops when a grant was revoked/ended locally before the next list refresh.
 */
export function createAssistWebBridgeManager({
  assistHost,
  server,
  deviceId: deviceIdOf,
  deviceToken,
  signTranscript,
  widen,
  videoTapFactory,
  tapOptions = {},
  connectRelay,
  WebSocketImpl,
  metaDelayMs,
  maxConcurrent = 4,
  now = Date.now,
  log = () => {},
}) {
  const bridges = new Map() // grantId -> { bridge, started: Promise, grant }
  const tombstones = new Map() // grantId -> reason (cleared only once grantId disappears from activeTargetGrants)
  let closed = false, unsub = null, syncTimer = null, syncQueued = false

  function currentGrants() {
    if (typeof assistHost?.activeTargetGrants === 'function') return assistHost.activeTargetGrants()
    return []
  }

  function makeBridge(grant) {
    const origin = server?.()
    if (!origin) return null
    const bridge = createAssistWebBridge({
      grantId: grant.grantId,
      deviceId: deviceIdOf?.() ?? grant.deviceId,
      wsUrl: relayWsUrl(origin),
      deviceToken,
      permissions: grant.permissions,
      expiresAt: grant.expiresAt,
      claimed: grant.claimed,
      signTranscript,
      widen: keys => widen?.(grant.grantId, keys),
      videoTapFactory,
      tapOptions,
      ...(connectRelay ? { connectRelay } : {}),
      ...(WebSocketImpl ? { WebSocketImpl } : {}),
      ...(metaDelayMs !== undefined ? { metaDelayMs } : {}),
      now,
      log,
      onEnded: (reason) => {
        tombstones.set(grant.grantId, reason)
        // A replacement host now owns the room; drop our stale handle quietly without touching the new bridge.
        if (bridges.get(grant.grantId)?.bridge === bridge) bridges.delete(grant.grantId)
      },
    })
    return bridge
  }

  async function sync() {
    if (closed) return
    if (syncQueued) return
    syncQueued = true
    try {
      const origin = server?.()
      const grants = origin ? currentGrants() : []
      const liveIds = new Set(grants.map(g => g.grantId))
      for (const id of [...tombstones.keys()]) if (!liveIds.has(id)) tombstones.delete(id)

      for (const [id, entry] of bridges) {
        if (!liveIds.has(id)) {
          bridges.delete(id)
          await entry.bridge.close('grant-removed').catch(() => {})
        }
      }
      for (const grant of grants) {
        if (closed) break
        if (tombstones.has(grant.grantId)) continue
        const existing = bridges.get(grant.grantId)
        if (existing) {
          // Grant still active: permissions may have changed via elevate on another device; keep live bridge simple.
          continue
        }
        const runningCount = [...bridges.values()].length
        if (runningCount >= maxConcurrent) break
        const bridge = makeBridge(grant)
        if (!bridge) continue
        const entry = { bridge, grant, started: null }
        bridges.set(grant.grantId, entry)
        entry.started = bridge.start().catch(error => {
          log(`assist-web manager: bridge ${grant.grantId} failed to start: ${error?.message ?? error}`)
          // Auth/ticket/network failures: tombstone until the grant disappears so we never spin reconnects.
          tombstones.set(grant.grantId, 'start-failed')
          if (bridges.get(grant.grantId)?.bridge === bridge) bridges.delete(grant.grantId)
          void bridge.close('start-failed')
        })
      }
    } finally {
      syncQueued = false
    }
  }

  return {
    sync,
    status: () => ({
      closed,
      tombstones: tombstones.size,
      bridges: [...bridges.values()].map(e => ({ grantId: e.grant.grantId, ...e.bridge.status() })),
    }),
    start() {
      if (closed || unsub) return this
      unsub = assistHost?.subscribe?.(() => { void sync() }) ?? null
      syncTimer = setInterval(() => { void sync() }, 15_000)
      syncTimer.unref?.()
      void sync()
      return this
    },
    async stop() {
      closed = true
      try { unsub?.() } catch { /* ignore */ }
      unsub = null
      clearInterval(syncTimer)
      const all = [...bridges.values()]
      bridges.clear()
      await Promise.allSettled(all.map(e => e.bridge.close('manager-stopped')))
    },
  }
}
