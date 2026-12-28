/**
 * Desktop video through the native dsh-screen helper (products/dsh-screen): GStreamer capture,
 * low-latency H.264 and WebRTC with congestion control. From 0.5.0 one helper process per screen
 * serves every viewer of it (one capture and encoding); older helpers serve one viewer each. A
 * helper exits when its stdin closes.
 *
 * The helper is found at DSH_SCREEN_BIN or <DSH_HOME>/device-drivers/screen/dsh-screen[.exe]
 * (installed as an optional driver). Without it, video falls back to the werift engine.
 */
import { serveFiles } from './file-transfer.js'
import { sendSas } from './sas.js'
import { clipJoiner, clipPieces } from '../clip-chunks.js'
import { eachLine } from '../lines.js'
import { spawnSync } from 'node:child_process'
import { desktopSession, desktopSpawn } from '../../../core/sdk/desktop/spawn.js'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const streams = new Map(), LIMIT = 8, OPEN_TIMEOUT_MS = 20_000, IDLE_MS = 60_000

export function screenEngineBinary(env = process.env) {
  if (env.DSH_SCREEN_BIN && existsSync(env.DSH_SCREEN_BIN)) return env.DSH_SCREEN_BIN
  const file = join(env.DSH_HOME || join(homedir(), '.dsh'), 'device-drivers', 'screen', process.platform === 'win32' ? 'dsh-screen.exe' : 'dsh-screen')
  return existsSync(file) ? file : undefined
}

/**
 * Windows: the GStreamer runtime is found through the official installer's environment variable
 * or its usual folders, and its bin directory is put first on the helper's PATH, so nobody has
 * to edit PATH by hand. Elsewhere the system libraries are used as they are.
 */
export function gstreamerEnvironment(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return {}
  const roots = [env.GSTREAMER_1_0_ROOT_MSVC_X86_64, env.GSTREAMER_1_0_ROOT_X86_64,
    join(env.ProgramFiles || 'C:\\Program Files', 'gstreamer', '1.0', 'msvc_x86_64'), 'C:\\gstreamer\\1.0\\msvc_x86_64',
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'gstreamer', '1.0', 'msvc_x86_64')].filter(Boolean)
  const root = roots.find(dir => existsSync(join(dir, 'bin', 'gstreamer-1.0-0.dll')))
  if (!root) return {}
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'Path'
  return { [key]: `${join(root, 'bin')};${env[key] || ''}` }
}

/**
 * Environment for a self-contained bundle (products/dsh-screen/bundle.mjs): GStreamer uses only the
 * bundle's plugins, scanner, registry and libraries, never a system installation. {} when the
 * directory holds a bare binary.
 */
export function bundleEnvironment(root, platform = process.platform, env = process.env) {
  const plugins = join(root, 'plugins')
  if (!existsSync(plugins)) return {}
  const win = platform === 'win32'
  const result = {
    GST_PLUGIN_SYSTEM_PATH_1_0: plugins, GST_PLUGIN_PATH_1_0: '', GST_PLUGIN_PATH: '', GST_PLUGIN_SYSTEM_PATH: '',
    GST_PLUGIN_SCANNER_1_0: win ? join(root, 'gst-plugin-scanner.exe') : join(root, 'libexec', 'gst-plugin-scanner'),
    GST_REGISTRY_1_0: join(platform === 'darwin' && env.LINXIQ_HOME ? env.LINXIQ_HOME : root, `registry-${platform}-${process.arch}.bin`),
    GIO_MODULE_DIR: join(root, 'gio-modules'), GIO_USE_VFS: 'local',
  }
  if (platform === 'linux') result.LD_LIBRARY_PATH = [join(root, 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':')
  if (win) { const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'Path'; result[key] = `${root};${env[key] || ''}` }
  return result
}

/** A bundle uses its own GStreamer; a bare binary uses the system's (found on Windows). */
export const screenEnvironment = binary => { const bundle = bundleEnvironment(dirname(binary)); return Object.keys(bundle).length ? bundle : gstreamerEnvironment() }

/**
 * dsh-screen's version, from `--version` (cached per file): 0.5.0 adds several viewers per process
 * (shared capture and encoding) and trickle ICE.
 */
const versions = new Map()
export function screenEngineVersion(binary = screenEngineBinary()) {
  if (!binary) return undefined
  let stamp; try { stamp = `${binary}:${statSync(binary).mtimeMs}` } catch { return undefined }
  if (!versions.has(stamp)) {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: { ...process.env, ...screenEnvironment(binary) } })
    versions.set(stamp, /dsh-screen (\d+)\.(\d+)\.(\d+)/.exec(result.stdout || '')?.slice(1).map(Number))
  }
  return versions.get(stamp)
}
const atLeast = (version, [a, b, c]) => !!version && (version[0] - a || version[1] - b || version[2] - c) >= 0
/** What this device's desktop streaming supports, for a viewer before it offers. */
export function screenEngineFeatures(binary = screenEngineBinary()) {
  const version = screenEngineVersion(binary)
  // pointer (0.12.0+, Windows and macOS): the picture has no cursor; each viewer draws it from where it is.
  return { trickle: atLeast(version, [0, 5, 0]), pointer: atLeast(version, [0, 12, 0]) && ['win32', 'darwin'].includes(process.platform) }
}

// One process per screen (desktop + display) with 0.5.0+, one per viewer before. A stream id is a
// viewer; it is also the viewer's peer id inside the process.
const processes = new Map()
export const ownsScreenStream = id => streams.has(id)

// Why recent streams ended, so a viewer learns the reason instead of "session expired".
const exits = new Map()
export const screenStreamExit = id => exits.get(id)

// A view can retain its input peer while replacing its display stream. A detached peer has
// no target, so keyboard, clipboard and file operations cannot reach the preceding display.
export function attachFilesChannel(binding, channel) {
  const item = streams.get(binding.id)
  if (!item?.exchangeFiles) { channel.close(); return }
  binding.files = serveFiles(channel, { allowed: () => {
    const current = streams.get(binding.id)
    return current?.binding === binding && current.exchangeFiles && current.controlAllowed === true
  } })
  item.files = binding.files
}

/** The viewers of one screen process. */
const viewersOf = proc => [...streams.values()].filter(item => item.proc === proc && item.inputSend)
const pointerText = ({ x, y, visible }) => JSON.stringify({ t: 'p', x, y, v: visible ? 1 : 0 })
/**
 * The cursor's shape to one viewer: its picture (kept here by id, dsh-screen sends each once) the first time this
 * viewer gets that shape, its id after that.
 */
function sendCursor(item) {
  const cursor = item.proc?.cursor
  if (!cursor || !item.inputSend) return
  const seen = item.cursorSeen ??= new Set()
  const picture = cursor.id && !seen.has(cursor.id) ? item.proc.cursorImages?.get(cursor.id) : undefined
  const sent = item.inputSend(JSON.stringify({ t: 'cursor', shape: cursor.shape,
    ...(cursor.id ? { id: cursor.id, w: cursor.w, h: cursor.h, hx: cursor.hx, hy: cursor.hy } : {}), ...(picture ? { rgba: picture } : {}) }))
  if (picture && sent !== false) seen.add(cursor.id)
}
/** A viewer's channel opened: where the pointer is and what it looks like now. */
export function screenInputOpened(id) {
  const item = streams.get(id)
  if (!item?.inputSend) return
  item.cursorSeen = new Set()
  sendCursor(item)
  if (item.proc?.pointer) item.inputSend(pointerText(item.proc.pointer))
}

export function attachScreenInput(id, binding) {
  const item = streams.get(id)
  if (!item) return false
  const replaced = detachScreenInput(id)
  replaced?.close()
  binding.id = id
  item.binding = binding
  item.inputSend = binding.send
  item.files = binding.files
  return true
}

export function detachScreenInput(id) {
  const item = streams.get(id)
  const binding = item?.binding
  if (!binding) return
  binding.id = null
  item.binding = item.inputSend = item.files = null
  return binding
}

const write = (proc, message) => { try { proc.child.stdin.write(JSON.stringify(message) + '\n') } catch { /* exiting */ } }

/**
 * The clipboard shared with the viewer in control, for a stream on the screen host: that process is SYSTEM and cannot
 * reach the person's clipboard, so `dsh-screen --clipboard` runs in their session for it (none while nobody is signed
 * in). Started when a viewer takes control, ended with the stream.
 */
function clipboardHelper(proc) {
  if (!proc.onScreenHost) return null
  if (proc.helper && proc.helper.exitCode === null && proc.helper.signalCode === null) return proc.helper
  const child = desktopSpawn(proc.binary, ['--clipboard'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...screenEnvironment(proc.binary) } })
  child.stdin.on('error', () => {})
  child.on('error', () => {})
  child.stderr.on('data', () => {})
  eachLine(child.stdout, line => {
    let message; try { message = JSON.parse(line) } catch { return }
    if (typeof message?.type === 'string' && message.type.startsWith('clipboard')) proc.handleLine(line)
  })
  child.once('exit', () => { if (proc.helper === child) proc.helper = null })
  proc.helper = child
  return child
}
const toClipboard = (proc, message) => {
  const helper = proc.onScreenHost ? proc.helper : proc.child
  try { helper?.stdin.write(JSON.stringify(message) + '\n') } catch { /* exiting */ }
}

/**
 * One message from the viewer: input, injected by dsh-screen only while control is granted; or a piece of
 * the viewer's clipboard (clip-chunks.js), put on this computer's clipboard by dsh-screen when complete.
 */
export function screenStreamInput(id, text) {
  const item = streams.get(id); if (!item) return
  if (!item.controlAllowed) return
  if (!item.exchangeFiles) {
    if (text.length > 8192) return
    let message; try { message = JSON.parse(text) } catch { return }
    if (!['m', 'b', 'w', 'k', 'x', 'sas'].includes(message?.t)) return
  }
  if (text.startsWith('{"t":"clip"')) {
    let message; try { message = JSON.parse(text) } catch { return }
    item.clipboardIn ??= clipJoiner(({ kind, data }) => toClipboard(item.proc, { type: 'clipboard', peer: id, kind, data }))
    item.clipboardIn(message)
    return
  }
  if (text.length > 8192) return
  // Ctrl+Alt+Del from the viewer in control (its button): the service sends it, not dsh-screen.
  if (text === '{"t":"sas"}') { if (item.controlAllowed) void sendSas().catch(error => console.warn(error.message)); return }
  write(item.proc, { type: 'input', peer: id, data: text })
}

function stop(id) {
  const item = streams.get(id)
  if (!item) return { closed: true }
  detachScreenInput(id)?.close()
  streams.delete(id); clearInterval(item.heartbeat)
  const proc = item.proc
  proc.peers.delete(id)
  if (proc.multi && proc.peers.size) { write(proc, { type: 'peer-close', peer: id }); return { closed: true } }
  if (processes.get(proc.key) === proc) processes.delete(proc.key)
  try { proc.child.stdin.end() } catch { /* already closed */ }
  setTimeout(() => { if (proc.child.exitCode === null) proc.child.kill() }, 2000).unref()
  return { closed: true }
}

function spawnProcess(binary, environment, key) {
  // A service install runs it on its screen host (SYSTEM in the session on the screen, so it follows the screen onto
  // the sign-in screen and UAC prompts), or as the person, who cannot write the drivers folder: GStreamer keeps its
  // plugin registry in that account's own folders (otherwise it rescans every plugin at each start).
  const local = desktopSession({ screen: true })?.localAppData
  const registry = local ? { GST_REGISTRY_1_0: join(local, 'linxiq', `gst-registry-${process.platform}-${process.arch}.bin`) } : {}
  const onScreenHost = desktopSession({ screen: true })?.role === 'screen'
  const spawnAt = performance.now()
  const child = desktopSpawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, screen: true, env: { ...process.env, ...screenEnvironment(binary), ...registry, ...environment } })
  const proc = { child, key, binary, onScreenHost, timings: {}, helper: null, peers: new Set(), pending: new Map(), stats: null, error: null, stderr: '', multi: false, standby: key === null }
  // Settles with the first viewer's answer: a viewer arriving meanwhile waits for it to learn
  // whether it may join (0.5.0+) instead of starting a second capture of the same screen.
  proc.ready = new Promise((resolve, reject) => { proc.settle = { resolve, reject } }); proc.ready.catch(() => {})
  child.stderr.on('data', bytes => { proc.stderr = (proc.stderr + bytes.toString('utf8')).slice(-800); if (process.env.DSH_SCREEN_DEBUG) process.stderr.write(bytes) })
  child.stdin.on('error', () => {})
  const fail = error => { for (const { reject } of proc.pending.values()) reject(error); proc.pending.clear() }
  proc.handleLine = line => {
    let message; try { message = JSON.parse(line) } catch { return }
    const peer = message.peer ?? [...proc.pending.keys()][0] ?? [...proc.peers][0]
    if (message.type === 'startup') {
      // A standby process started long before its request: its stages count from the request, what the viewer waited.
      if (message.stage === 'request') proc.requestMs = message.ms
      // How long the stream waited for a standby still loading its plugins (0: it was ready).
      if (message.stage === 'request' && proc.takenAt !== undefined) proc.timings.standbyWaitMs = Math.round(performance.now() - proc.takenAt)
      if (message.stage === 'preloaded') proc.preloaded = true
      // The stream this standby became is up: start the next standby now, ready for a viewer coming back.
      if (message.stage === 'firstKeyUnit' && proc.onStreamUp) { const up = proc.onStreamUp; proc.onStreamUp = undefined; up() }
      if (proc.standby && proc.requestMs === undefined) return
      const ms = proc.standby ? message.ms - proc.requestMs : message.ms
      if (message.stage === 'processEntry') proc.timings.spawnToEntryMs = Math.round(performance.now() - spawnAt)
      if (['gstInit', 'encoderSelected', 'capturePlaying', 'firstCapturedAtEncoder', 'firstKeyUnit'].includes(message.stage)) proc.timings[message.stage] = ms
      if (message.stage === 'encoderSelected') Object.assign(proc.timings, { encoderSelectionMs: message.selectMs, encoderCacheHit: message.cacheHit })
    } else if (message.type === 'answer') { proc.pending.get(peer)?.resolve(message); proc.pending.delete(peer) }
    else if (message.type === 'candidate') {
      const item = streams.get(peer)
      if (item) { item.candidates.push({ candidate: message.candidate, sdpMLineIndex: message.sdpMLineIndex }); item.onCandidate?.() }
    }
    // The kinds this viewer's gathering found (dsh-screen 0.12.1+): a TURN server given and no relay candidate is logged
    // (kinds only, never the credentials) and goes to the viewer with its next keepalive, which may open the video again.
    else if (message.type === 'gathered') {
      const item = streams.get(peer)
      const gathered = { host: Number(message.host) || 0, srflx: Number(message.srflx) || 0, relay: Number(message.relay) || 0, turn: message.turn === true, ...(message.problem === 'relay-missing' ? { problem: 'relay-missing' } : {}) }
      if (item) item.gathered = gathered
      if (gathered.problem) console.warn(`screen: no TURN relay candidate for a viewer (host ${gathered.host}, srflx ${gathered.srflx}, relay 0; the TURN allocation was refused or not answered)`)
    }
    // When it came (this computer's clock): the viewer tells the capture and encode rates between two of them.
    else if (message.type === 'stats') { proc.stats = message; proc.statsAt = Math.round(performance.now()) }
    // The pointer (dsh-screen 0.12+): every viewer draws it, the picture has none (pointer.rs there).
    else if (message.type === 'pointer') {
      const number = value => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
      proc.pointer = { x: number(message.x), y: number(message.y), visible: message.visible === true }
      const text = pointerText(proc.pointer)
      for (const item of viewersOf(proc)) item.inputSend(text)
    }
    else if (message.type === 'cursor' && message.peer === undefined) {
      const id = typeof message.id === 'string' && /^[0-9a-f]{16}$/.test(message.id) ? message.id : undefined
      const side = value => Math.min(256, Math.max(0, Math.round(Number(value) || 0)))
      proc.cursor = { shape: String(message.shape ?? 'default').slice(0, 32), ...(id ? { id, w: side(message.w), h: side(message.h), hx: side(message.hx), hy: side(message.hy) } : {}) }
      if (id && typeof message.rgba === 'string' && message.rgba.length < 200_000) {
        proc.cursorImages ??= new Map()
        if (proc.cursorImages.size >= 64) proc.cursorImages.delete(proc.cursorImages.keys().next().value)
        proc.cursorImages.set(id, message.rgba)
      }
      for (const item of viewersOf(proc)) sendCursor(item)
    }
    // Before 0.12: the cursor's shape for the viewer in control only (the picture showed it to the others).
    else if (message.type === 'cursor') streams.get(peer)?.inputSend?.(JSON.stringify({ t: 'cursor', shape: String(message.shape ?? 'default').slice(0, 32) }))
    else if (message.type === 'text-focus') {
      const item = streams.get(peer)
      if (item?.proc === proc && item.controlAllowed && typeof message.id === 'string' && /^[a-zA-Z0-9-]{1,48}$/.test(message.id)) {
        item.inputSend?.(JSON.stringify({ t: 'text-focus', id: message.id, editable: message.editable === true }))
      }
    }
    // Copied here while the viewer controls: to the viewer, in pieces.
    else if (message.type === 'clipboard') {
      const item = streams.get(peer)
      if (item?.exchangeFiles && (!item.organization || item.controlAllowed) && item.inputSend) for (const piece of clipPieces(message)) item.inputSend(piece)
    }
    // Files copied here while the viewer controls: offered to it (it downloads them on the files channel).
    else if (message.type === 'clipboard-files') {
      const item = streams.get(peer), paths = Array.isArray(message.paths) ? message.paths.filter(path => typeof path === 'string').slice(0, 500) : []
      if (item?.files && item.inputSend && paths.length) void item.files.offer(paths).then(offer => { if (offer.files.length) item.inputSend(JSON.stringify(offer)) }, error => console.warn(`copied files not offered: ${error.message}`))
    }
    else if (message.type === 'debug') console.warn(`dsh-screen: ${String(message.message ?? '').slice(0, 300)}`)
    // This computer's sound could not be captured (the picture goes on without it).
    else if (message.type === 'audio-error') console.warn(`dsh-screen sound: ${String(message.message ?? '').slice(0, 300)}`)
    // This computer's clipboard could not be read or written (the copied files stay unoffered).
    else if (message.type === 'clipboard-error') console.warn(`dsh-screen clipboard: ${String(message.message ?? '').slice(0, 200)}`)
    // A hardware encoder present here failed its test encode; the helper went on with the next one.
    else if (message.type === 'encoder-fallback') proc.encoderFallback = message
    else if (message.type === 'error') {
      if (message.peer && proc.pending.has(message.peer)) { proc.pending.get(message.peer).reject(new Error(message.message)); proc.pending.delete(message.peer) }
      else if (message.peer) { const item = streams.get(message.peer); if (item) item.error = message.message }
      else { proc.error = message.message; fail(new Error(message.message)) }
    }
  }
  eachLine(child.stdout, proc.handleLine)
  child.once('error', error => fail(error))
  child.once('exit', code => {
    try { proc.helper?.stdin.end() } catch { /* gone */ }
    if (standby?.proc === proc) standby = null
    if (processes.get(proc.key) === proc) processes.delete(proc.key)
    const reason = proc.error || proc.stderr.trim().split('\n').filter(line => !/rtp_session_on_timeout/.test(line)).pop() || `exit code ${code}`
    fail(new Error(`The screen streaming driver exited (${code}): ${reason.slice(0, 300)}`))
    const running = [...proc.peers]
    if (running.length) process.emitWarning(`dsh-screen stopped unexpectedly (${code}): ${reason.slice(0, 300)}`)
    for (const id of running) { exits.set(id, { code, reason: reason.slice(0, 300), at: Date.now() }); stop(id) }
    while (exits.size > 32) exits.delete(exits.keys().next().value)
  })
  return proc
}

/**
 * A dsh-screen started ahead and left waiting for its request, with its plugins loaded (0.11.2+ loads them before it
 * reads the request): the next stream takes it instead of starting one. Loading the plugins was most of a cold start
 * (Windows: about 1 s of the 1.3 s before the capture played). One at a time, for the default environment and the
 * desktop session it was started in; started again once the stream that took it is up (its first key unit), or
 * STANDBY_REFILL_MS after it was taken (a viewer that found none starts its own process meanwhile).
 */
let standby = null
let standbyTimer = null
let standbyEpoch = 0 // closeScreenStandby cancels the refills planned before it
const STANDBY_REFILL_MS = 1_500
/** A standby is kept this long after a viewer last asked for it (its device list open there, or a view): then let go. */
const STANDBY_KEEP_MS = 10 * 60_000
let standbyWanted = -Infinity
let standbyExpiry = null
const sessionKey = () => JSON.stringify(desktopSession({ screen: true }) ?? null)

/**
 * Start the standby now, when a viewer asks what video it supports (it lists this computer, or is about to open it),
 * and keep it STANDBY_KEEP_MS from then: nobody looking, no stream process and no encoder session held. Never throws.
 */
export function warmScreenStandby(binary = screenEngineBinary()) {
  if (!binary || process.env.LINXIQ_SCREEN_STANDBY === '0') return false
  standbyWanted = Date.now()
  clearTimeout(standbyExpiry)
  standbyExpiry = setTimeout(() => { if (Date.now() - standbyWanted >= STANDBY_KEEP_MS) closeScreenStandby() }, STANDBY_KEEP_MS)
  standbyExpiry.unref?.()
  if (standby) {
    // One started before the desktop session changed (or before a service's screen host came up) is replaced.
    if (standby.binary === binary && standby.session === sessionKey() && standby.proc.child.exitCode === null) return false
    closeScreenStandby()
  }
  try {
    const proc = spawnProcess(binary, {}, null)
    standby = { proc, binary, session: sessionKey(), at: Date.now() }
    proc.child.once('error', () => { if (standby?.proc === proc) standby = null })
    return true
  } catch { return false }
}

function refillStandby(binary, taken) {
  clearTimeout(standbyTimer)
  const epoch = standbyEpoch
  // Refilled only while one is wanted (a viewer asked in the last STANDBY_KEEP_MS).
  const refill = () => { if (epoch !== standbyEpoch || Date.now() - standbyWanted >= STANDBY_KEEP_MS) return; clearTimeout(standbyTimer); warmScreenStandby(binary) }
  standbyTimer = setTimeout(refill, STANDBY_REFILL_MS)
  standbyTimer.unref?.()
  if (taken) taken.onStreamUp = refill
}

/** The standby for this stream, or undefined (then the caller starts a process as before). */
function takeStandby(binary, environment, key) {
  if (Object.keys(environment).length) return undefined
  const ready = standby
  standby = null
  const proc = ready?.proc
  const usable = proc && proc.child.exitCode === null && !proc.child.signalCode && ready.binary === binary && ready.session === sessionKey()
  refillStandby(binary, usable ? proc : undefined)
  if (!usable) {
    try { proc?.child.kill() } catch { /* gone */ }
    return undefined
  }
  proc.key = key
  proc.takenAt = performance.now()
  proc.timings.standby = true
  proc.timings.standbyAgeMs = Date.now() - ready.at
  if (proc.preloaded) proc.timings.standbyPreloaded = true
  return proc
}

/** Stop the standby (the runtime is closing, or video is switched off). */
export function closeScreenStandby() {
  standbyEpoch++
  clearTimeout(standbyTimer)
  clearTimeout(standbyExpiry)
  const ready = standby
  standby = null
  try { ready?.proc.child.stdin.end() } catch { /* gone */ }
}

/**
 * Open one viewer's stream. sourceKind 'test' streams a test pattern (checks without a desktop).
 * 60 fps: pointer motion and scrolling look smooth; congestion control lowers the bitrate (not the
 * frame rate) on slow links, and a still desktop costs little. With `trickle` the answer comes at
 * once and ICE candidates are exchanged through `candidate` and keepalive (0.5.0+).
 */
/**
 * The remote window's quality presets (its 画质 menu): frame rate, the widest picture and the bitrate range. Without
 * one the stream is 平衡. 清晰 stays within 3840 wide, the most hardware H.264 encoders take.
 */
export const SCREEN_QUALITY = {
  smooth: { fps: 30, maxWidth: 1280, startKbps: 2000, maxKbps: 4000 },
  balanced: { fps: 60, maxWidth: 1920, startKbps: 4000, maxKbps: 12000 },
  sharp: { fps: 60, maxWidth: 3840, startKbps: 8000, maxKbps: 30000 },
}
// Desktop viewers that request the office profile keep the same starting bitrate at 30 fps.
// Other clients and explicit smooth/sharp presets retain their negotiated settings.
const officeBalanced = { fps: 30, maxWidth: 2560, startKbps: 4000, maxKbps: 12000 }
const encoderPreference = environment => (environment.DSH_SCREEN_ENCODER ?? process.env.DSH_SCREEN_ENCODER)?.trim() || undefined

export async function openScreenStream({ offer, iceServers = [], environment = {}, fps: askedFps, maxWidth: askedWidth, startKbps: askedStart, minKbps = 300, maxKbps: askedMax, sourceKind = 'desktop', trickle = false, inlineCandidates = false, officeProfile = false, quality, display, organization = false, exchangeFiles = true, iceTcp = true, lan = false, preferRelay = false, keepaliveMs } = {}, binary = screenEngineBinary()) {
  if (!binary) throw new Error('The screen streaming driver (dsh-screen) is not installed')
  if (!offer || offer.type !== 'offer' || typeof offer.sdp !== 'string' || offer.sdp.length > 100_000) throw new Error('Invalid WebRTC offer')
  if (streams.size >= LIMIT) throw new Error('Too many video streams')
  const features = screenEngineFeatures(binary)
  if (trickle && !features.trickle) throw new Error('This dsh-screen does not support trickle ICE; offer with gathered candidates')
  // One capture per display and quality: viewers of the same ones share it.
  const presetName = Object.hasOwn(SCREEN_QUALITY, quality) ? quality : 'balanced'
  const office = officeProfile && presetName === 'balanced'
  const preset = office ? officeBalanced : SCREEN_QUALITY[presetName]
  // A viewer on the LAN starts at the ceiling: climbing there from the preset's start took a dozen bitrate changes,
  // and each stalls VideoToolbox (vtenc reconfigures its session; 2 to 5 pictures dropped, a visible stutter).
  // Congestion control still lowers it where the LAN cannot carry it.
  const fps = askedFps ?? preset.fps, maxWidth = askedWidth ?? preset.maxWidth, maxKbps = askedMax ?? preset.maxKbps
  const startKbps = askedStart ?? (lan ? maxKbps : preset.startKbps)
  const monitor = typeof display === 'string' && display.length <= 64 ? display : undefined
  const key = JSON.stringify([binary, sourceKind, environment.DISPLAY ?? null, monitor ?? null, fps, maxWidth, minKbps, startKbps, maxKbps, office, encoderPreference(environment) ?? null])
  const id = randomUUID()
  let proc = processes.get(key)
  if (proc) { try { await proc.ready } catch { proc = undefined } }
  const join = !!proc && proc.multi && proc.child.exitCode === null
  const source = { kind: sourceKind === 'test' ? 'test' : 'desktop', ...(environment.DISPLAY ? { display: environment.DISPLAY } : {}), ...(monitor ? { monitor } : {}) }
  if (!join) { proc = (sourceKind === 'desktop' ? takeStandby(binary, environment, key) : undefined) ?? spawnProcess(binary, environment, key); processes.set(key, proc) }
  // For the process's viewers (later ones join its ICE settings); a few ms (one route lookup).
  const openedAt = performance.now(), since = () => Math.round(performance.now() - openedAt)
  const localAddresses = join ? [] : await addressesFor(iceServers)
  const steps = { addresses: since() }
  const item = { proc, seen: Date.now(), error: null, heartbeat: null, candidates: [], organization, exchangeFiles }
  streams.set(id, item); proc.peers.add(id)
  // A viewer that says how often it keeps the stream alive is gone after three of those missed (at least 6 s): its
  // stream and, the last one, its process end within 10 s. Older viewers (every 10 s) keep the minute.
  const idle = Number.isFinite(keepaliveMs) && keepaliveMs > 0 ? Math.min(IDLE_MS, Math.max(6_000, 3 * keepaliveMs)) : IDLE_MS
  item.heartbeat = setInterval(() => { if (Date.now() - item.seen > idle) stop(id) }, idle < IDLE_MS ? 1_000 : 10_000); item.heartbeat.unref()
  try {
    const answer = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The screen streaming driver did not answer in time${proc.stderr?.trim() ? ` (${proc.stderr.trim().split('\n').slice(-3).join(' ')})` : ''}`)), OPEN_TIMEOUT_MS)
      proc.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      // iceTcp false: the viewer reached this computer over UDP (its link is on the LAN), so no ICE-TCP candidates.
      const tcp = iceTcp === false && !preferRelay ? { iceTcp: false } : {}
      const relayPolicy = preferRelay === true ? { preferRelay: true } : {}
      if (join) write(proc, { type: 'peer', peer: id, offer: { sdp: offer.sdp }, iceServers, trickle, ...tcp, ...relayPolicy })
      // Encoder: hardware first (NVENC, Quick Sync, AMF, VA-API, VideoToolbox), then x264;
      // DSH_SCREEN_ENCODER=software|hardware|nvenc|qsv|amf|va|vtenc|x264|openh264 narrows the choice.
      else write(proc, { offer: { sdp: offer.sdp }, source, fps, maxWidth, startKbps, minKbps, maxKbps, iceServers, peer: id, trickle, ...tcp, ...relayPolicy, ...(localAddresses.length ? { localAddresses } : {}), ...(office ? { softwareMaxWidth: 1920 } : {}), ...(proc.onScreenHost ? { clipboard: false } : {}), ...(encoderPreference(environment) ? { encoder: encoderPreference(environment) } : {}) })
    })
    steps.answered = since()
    if (!join) {
      proc.displays = Array.isArray(answer.displays) ? answer.displays.slice(0, 16) : []
      proc.display = typeof answer.display === 'string' ? answer.display : undefined
      proc.multi = answer.multiPeer === true
      proc.settle.resolve()
      if (!proc.multi && processes.get(key) === proc) processes.delete(key)
    }
    // Trickle: dsh-screen answers before it gathers, and this computer's candidates follow a few ms later. The viewer
    // starts its checks once it has them: return the first ones with the answer rather than at its next keepalive.
    if (trickle && inlineCandidates) await firstCandidates(item)
    steps.candidates = since()
    // Live input: 0.4.1+ takes it on stdin (relayed from the viewer's input connection).
    return { id, ...(trickle && inlineCandidates ? { candidates: item.candidates.splice(0) } : {}), ...('gpuPipeline' in answer ? { gpuPipeline: answer.gpuPipeline === true } : {}), timings: { ...proc.timings, open: steps }, answer: { type: 'answer', sdp: answer.sdp }, codec: 'H264', encoder: answer.encoder, hardwareEncoder: answer.hardwareEncoder === true, ...(proc.encoderFallback ? { encoderFallback: proc.encoderFallback.failed } : {}), transport: 'webrtc', engine: 'dsh-screen', source: 'desktop', input: answer.stdinInput === true, trickle: answer.trickle === true, shared: join,
      displays: proc.displays ?? [], ...(proc.display ? { display: proc.display } : {}), quality: presetName }
  } catch (error) {
    if (!join) { proc.settle.reject(error); if (processes.get(key) === proc) processes.delete(key) }
    stop(id); throw error
  }
}

/**
 * The local addresses dsh-screen gathers on (main.mjs sets the provider). Gathering on every Hyper-V, VMware, VPN and
 * IPv6 address made 55 candidates on a Windows host and its sockets about 250 ms before the first one.
 * LINXIQ_SCREEN_ALL_INTERFACES=1 gathers on every interface again.
 */
let screenAddresses = async () => []
export function setScreenAddresses(provider) { screenAddresses = provider; recentAddresses = undefined }
async function lookUpAddresses(iceServers) {
  try { return (await screenAddresses(iceServers) ?? []).filter(address => typeof address === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(address)).slice(0, 4) }
  catch { return [] }
}
/**
 * The lookup (a route lookup and the interface list: 6 to 8 ms on Windows) is made when a viewer asks for the video's
 * features, just before it offers (warmScreenAddresses), for the ICE servers of the stream before; a stream opened within
 * ADDRESSES_REUSE_MS of a lookup for its ICE servers takes that one. A video restarted later, maybe on another network,
 * looks them up again.
 */
const ADDRESSES_REUSE_MS = 2_000
let recentAddresses // { key, at, iceServers, addresses }
const addressesKey = iceServers => JSON.stringify((Array.isArray(iceServers) ? iceServers : []).map(server => server?.urls ?? null))
async function addressesFor(iceServers) {
  if (process.env.LINXIQ_SCREEN_ALL_INTERFACES === '1') return []
  const key = addressesKey(iceServers)
  if (recentAddresses?.key !== key || performance.now() - recentAddresses.at > ADDRESSES_REUSE_MS) recentAddresses = { key, at: performance.now(), iceServers, addresses: lookUpAddresses(iceServers) }
  return recentAddresses.addresses
}
/** This computer's addresses for the ICE servers (as its streams gather on), for the viewer's input connection. */
export const screenInputAddresses = iceServers => addressesFor(iceServers)
export function warmScreenAddresses() {
  if (process.env.LINXIQ_SCREEN_ALL_INTERFACES === '1' || !recentAddresses || performance.now() - recentAddresses.at < 200) return
  const { key, iceServers } = recentAddresses
  recentAddresses = { key, at: performance.now(), iceServers, addresses: lookUpAddresses(iceServers) }
}

/**
 * Until the stream's first candidates are in, at most FIRST_CANDIDATES_MS. Those of each interface come together: the
 * reads of dsh-screen's output until two turns of the event loop bring none (a timer would wait a whole 15.6 ms clock
 * tick on Windows).
 */
const FIRST_CANDIDATES_MS = 120
const turn = () => new Promise(resolve => setImmediate(resolve))
async function firstCandidates(item) {
  if (!item.candidates.length) {
    await new Promise(resolve => {
      const timer = setTimeout(done, FIRST_CANDIDATES_MS)
      function done() { clearTimeout(timer); item.onCandidate = undefined; resolve() }
      item.onCandidate = done
    })
  }
  for (let quiet = 0, seen = item.candidates.length, turns = 0; seen && quiet < 2 && turns < 50; turns++) {
    await turn()
    if (item.candidates.length === seen) quiet++
    else { seen = item.candidates.length; quiet = 0 }
  }
}

export function screenStreamOperation({ action, id, allow, candidate, who, requestKeyframe } = {}) {
  if (action === 'close') return stop(id)
  const item = streams.get(id)
  if (!item) throw new Error('Video session expired')
  item.seen = Date.now()
  const stats = item.proc.stats, mine = stats?.peers?.[id]
  // Grant or withdraw the viewer's keyboard and mouse (it holds control of the screen or not).
  if (action === 'input') {
    item.controlAllowed = allow === true
    // `who` controls: dsh-screen names them on the sign-in screen and UAC prompts (its own banner there).
    write(item.proc, { type: 'control', peer: id, allow: allow === true, ...(typeof who === 'string' ? { who: who.slice(0, 40) } : {}) })
    // The person's clipboard follows the same control (a stream on the screen host).
    if (!allow && item.organization) item.clipboardIn = undefined
    const helper = item.exchangeFiles ? (allow === true ? clipboardHelper(item.proc) : item.proc.helper) : null
    if (helper) try { helper.stdin.write(JSON.stringify({ type: 'control', peer: id, allow: allow === true }) + '\n') } catch { /* exiting */ }
    return { input: stats?.input ?? null }
  }
  // A viewer's ICE candidate (trickle).
  if (action === 'candidate') {
    if (!candidate || typeof candidate.candidate !== 'string' || candidate.candidate.length > 1000) throw new Error('Invalid ICE candidate')
    write(item.proc, { type: 'candidate', peer: id, candidate: candidate.candidate, sdpMLineIndex: Number(candidate.sdpMLineIndex) || 0 }); return { added: true }
  }
  if (action === 'keepalive' && requestKeyframe && Date.now() - (item.proc.keyframeAt ?? 0) >= 1000) {
    item.proc.keyframeAt = Date.now()
    write(item.proc, { type: 'keyframe', peer: id })
  }
  const candidates = item.candidates.splice(0)
  const gathered = item.gathered && !item.gatheredSent ? (item.gatheredSent = true, item.gathered) : undefined
  // The stream's pictures so far (dsh-screen stats flow: captured, given to the encoder, encoded): the viewer tells
  // the computer's capture and encode rates from them, next to what it receives.
  return { ...(gathered ? { gathered } : {}), ...(stats?.flow ? { flow: stats.flow, flowAt: item.proc.statsAt } : {}), active: true, timings: item.proc.timings, connected: mine?.connection ?? stats?.connection ?? 'new', bitrateKbps: mine?.bitrateKbps ?? stats?.bitrateKbps ?? null, error: item.error, input: stats?.input ?? null, audio: stats?.audio ?? null, viewers: item.proc.peers.size, ...(candidates.length ? { candidates } : {}) }
}

export function closeScreenStreams() { for (const id of [...streams.keys()]) stop(id); closeScreenStandby() }
