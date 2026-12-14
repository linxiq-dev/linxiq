/**
 * The desktop pet 小糯米 (linxiq-pet, pet/): optional and off until the person switches it on (the tray's 小糯米 menu).
 * Its character frames are not part of the installer: they are downloaded once, on the person's request, from the
 * Remote server's resource hosting, checked against their SHA-256 and kept in <home>/pet/<version>/.
 *
 *   linxiq-pet/current/release.json   { version, file, sha256, size }   published by pet/publish.sh
 *   linxiq-pet/<version>/<file>       a tar of clips.json and clips/<clip>/<NNN>.webp
 *
 * Frames of another major version than FRAMES_MAJOR do not fit this pet (2.x: walking and running are continuous takes
 * with root motion; 1.x had separate turn/walk/stop clips): they count as missing and the published ones are
 * downloaded again, also when she was switched on before. While she is switched on, newer published frames of the same
 * major version (a fix: 2.0.1 corrected two clips the video model had zoomed in on) are fetched at start, when the
 * desktop is there and every 6 hours; she then starts again with them, and only then is the old set removed.
 *
 *   control  pet { enabled?: boolean, download?: true, remove?: true } → status
 *            enabled: true without frames downloads them first, then shows her; false takes her off the screen
 *   status   { enabled, running, assets: { state: missing | downloading | ready | error, version?, received?, size?, error? } }
 *   notice(op, step)    a bubble while an Agent operates this computer: who and its task (once per operator and minute)
 *   desktopReady()      the person's desktop is there (signed in; in a service install the session host connected):
 *                       she comes back if she is switched on. A window that goes without being asked (a crash, the
 *                       session ended) is started again, at most 3 times in 10 minutes.
 *
 * settings.pet = { enabled, prefs } (prefs: size, reminders, where she stands — what the pet window reports).
 * The window is started like the cards' (desktopSpawn: in a service install, in the person's session).
 */
import { desktopSession, desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import readline from 'node:readline'

const RESOURCE = 'linxiq-pet'
/** The major version of the character frames this pet draws (see above). */
const FRAMES_MAJOR = 2
const fits = version => Number(String(version).split('.')[0]) === FRAMES_MAJOR
const MAX_SIZE = 300 * 1024 * 1024
const EXE = process.platform === 'win32' ? 'linxiq-pet.exe' : 'linxiq-pet'
/** The only files a frames archive may hold. */
const ALLOWED = /^(clips\.json|clips\/[A-Za-z0-9_-]{1,32}\/\d{3}\.webp)$/
const NOTICE_MS = 60_000
const RESTART_MS = 5_000
const REFRESH_MS = 6 * 60 * 60_000
const RESTARTS = 3
const RESTART_WINDOW_MS = 10 * 60_000
/** At most `length` characters (by code point), with an ellipsis when cut. */
const short = (text, length) => { const chars = [...String(text ?? '')]; return chars.length > length ? `${chars.slice(0, length - 1).join('')}…` : chars.join('') }

export function petBinary(env = process.env) {
  if (env.LINXIQ_PET_BIN && existsSync(env.LINXIQ_PET_BIN)) return env.LINXIQ_PET_BIN
  const program = process.argv[1] ? dirname(process.argv[1]) : process.cwd()
  // In linxiq.app she is a helper app of her own (Contents/Helpers/linxiq-pet.app): see macos/bundle.sh.
  return [join(program, EXE), join(program, '..', 'Helpers', 'linxiq-pet.app', 'Contents', 'MacOS', EXE), join(program, '..', 'MacOS', EXE),
    join(program, '..', '..', 'products', 'linxiq-computer', 'pet', 'target', 'release', EXE)].find(existsSync)
}

/** The files of an uncompressed (ustar) tar: [{ name, data }]; only regular files, names checked by the caller. */
export function untar(buffer) {
  const files = []
  const text = (start, length) => buffer.toString('utf8', start, start + length).replace(/\0.*$/s, '')
  for (let at = 0; at + 512 <= buffer.length;) {
    const header = buffer.subarray(at, at + 512)
    if (header.every(byte => byte === 0)) break
    const size = Number.parseInt(text(at + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(header[156] || 48)
    const prefix = text(at + 345, 155)
    const name = (prefix ? `${prefix}/` : '') + text(at, 100)
    if (!Number.isSafeInteger(size) || size < 0 || at + 512 + size > buffer.length) throw new Error('The frames archive is damaged')
    if (type === '0') files.push({ name: name.replace(/^\.\//, ''), data: buffer.subarray(at + 512, at + 512 + size) })
    at += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

export function createPet({ home, settings, writeSettings, server, authorization, log = () => {}, fetch: request = globalThis.fetch }) {
  const dir = join(home, 'pet')
  let child = null, leaving = null, byeExpected = false
  let download = null, progress = null, failure = null, abort = null
  // Bumped when the frames are removed: a download in progress then does not unpack them again.
  let generation = 0
  let restarts = [], retry = null, closing = false
  // The frames the running window draws from (not removed under her), and when the published ones were last looked at.
  let drawing = null, checkedAt = 0, refreshTimer = null
  const noticed = new Map()

  const prefs = () => settings.pet ?? {}
  const save = changes => { settings.pet = { ...prefs(), ...changes }; writeSettings(settings) }

  /** The downloaded frames: { version, path } or null. */
  function installed() {
    try {
      const current = JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8'))
      const path = join(dir, String(current.version))
      return /^[\w.-]+$/.test(String(current.version)) && fits(current.version) && existsSync(join(path, 'clips.json')) ? { version: current.version, path } : null
    } catch { return null }
  }

  async function get(path, { json = false, signal } = {}) {
    const url = new URL(`/api/v1/resources/${RESOURCE}/${path}`, server())
    const limit = () => { const timeout = AbortSignal.timeout(json ? 30_000 : 30 * 60_000); return signal ? AbortSignal.any([timeout, signal]) : timeout }
    // The frames are not secret: a server may publish them openly; otherwise this computer's device sign-in reads them.
    let response = await request(url, { signal: limit() })
    if (response.status === 401 || response.status === 403) {
      const token = await authorization()
      response = await request(url, { headers: { authorization: `Bearer ${token}` }, signal: limit() })
    }
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
    return response
  }

  async function fetchFrames(signal) {
    const mine = generation
    const release = await (await get('current/release.json', { json: true, signal })).json()
    const version = String(release?.version ?? '')
    if (!/^[\w.-]+$/.test(version) || !/^[\w.-]+\.tar$/.test(String(release.file)) || !/^[0-9a-f]{64}$/.test(String(release.sha256))) throw new Error('The published release of the character frames is not valid')
    if (!fits(version)) throw new Error(`The published character frames ${version} do not fit this linxiq (${FRAMES_MAJOR}.x needed)`)
    if (installed()?.version === version) return installed()
    log(`pet: downloading the character frames ${version}`)
    const response = await get(`${encodeURIComponent(version)}/${encodeURIComponent(release.file)}`, { signal })
    const size = Number(response.headers.get('content-length')) || Number(release.size) || 0
    if (size > MAX_SIZE) throw new Error('The character frames are larger than expected')
    progress = { version, received: 0, size }
    // One buffer of the announced size (the archive is held once, not as chunks and then a copy of them).
    const hash = createHash('sha256'), chunks = []
    let whole = size > 0 ? Buffer.allocUnsafe(size) : null
    for await (const chunk of response.body) {
      hash.update(chunk)
      if (whole && progress.received + chunk.length <= whole.length) whole.set(chunk, progress.received)
      else { if (whole) { chunks.push(whole.subarray(0, progress.received)); whole = null } chunks.push(chunk) }
      progress.received += chunk.length
      if (progress.received > MAX_SIZE) throw new Error('The character frames are larger than expected')
    }
    if (hash.digest('hex') !== release.sha256) throw new Error('The character frames do not match their published SHA-256')
    if (mine !== generation) throw new Error('The character frames were removed while they downloaded')
    const files = untar(whole ? whole.subarray(0, progress.received) : Buffer.concat(chunks))
    if (!files.some(file => file.name === 'clips.json')) throw new Error('The frames archive has no clips.json')
    const bad = files.find(file => !ALLOWED.test(file.name))
    if (bad) throw new Error(`The frames archive holds an unexpected file: ${bad.name.slice(0, 80)}`)
    // Unpack beside, then swap in: an interrupted unpack never leaves half a set as the current one.
    const target = join(dir, version), part = `${target}.part`
    rmSync(part, { recursive: true, force: true })
    for (const file of files) { mkdirSync(dirname(join(part, file.name)), { recursive: true }); writeFileSync(join(part, file.name), file.data) }
    rmSync(target, { recursive: true, force: true }); renameSync(part, target)
    writeFileSync(join(dir, 'current.json'), JSON.stringify({ version, sha256: release.sha256, at: new Date().toISOString() }))
    for (const old of installedVersions()) if (old !== version && join(dir, old) !== drawing) rmSync(join(dir, old), { recursive: true, force: true })
    log(`pet: character frames ${version} ready (${files.length} files)`)
    return installed()
  }

  function installedVersions() {
    try { return readdir(dir).filter(name => /^[\w.-]+$/.test(name) && name !== 'current.json' && !name.endsWith('.part')) } catch { return [] }
  }

  /** Download the frames once at a time; the tray shows the progress. */
  function ensureFrames() {
    download ??= (async () => {
      failure = null
      abort = new AbortController()
      try { return await fetchFrames(abort.signal) } catch (error) { failure = error.message; log(`pet: ${error.message}`); throw error } finally { progress = null; download = null; abort = null }
    })()
    return download
  }

  function start() {
    if (child && child.exitCode === null) return
    const frames = installed(), binary = petBinary()
    if (!frames) return
    if (!binary) { failure = 'linxiq-pet is not installed on this computer'; log(`pet: ${failure}`); return }
    // Switched off a moment ago and on again: the one still waving goodbye goes now (never two of her).
    if (leaving && leaving.exitCode === null) { try { leaving.kill() } catch {} }
    leaving = null
    const local = desktopSession()?.localAppData
    // She is drawn natively (no WebView): the data an earlier version's WebView kept is not needed.
    rmSync(local ? join(local, 'linxiq', 'pet-webview') : join(home, 'pet-webview'), { recursive: true, force: true })
    const args = ['--assets', frames.path, '--prefs', JSON.stringify(prefs().prefs ?? {})]
    drawing = frames.path
    const spawned = desktopSpawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false })
    child = spawned; byeExpected = false
    let unstarted = false
    spawned.stdin.on('error', () => {})
    spawned.stderr.on('data', bytes => log(`pet: ${bytes.toString('utf8').trim().slice(0, 300)}`))
    // Not started at all (in a service install: nobody signed in yet): desktopReady() starts her when someone is.
    spawned.once('error', error => { unstarted = true; log(`pet: ${error.message}`); if (child === spawned) child = null })
    spawned.once('exit', () => {
      if (child !== spawned) return
      child = null
      // She went without being asked (a crash, the person's session ended): back again while she is switched on.
      if (!unstarted && !closing && prefs().enabled === true) restartLater()
    })
    readline.createInterface({ input: spawned.stdout }).on('error', () => {}).on('line', line => {
      let message; try { message = JSON.parse(line) } catch { return }
      if (message.type === 'prefs' && message.prefs && typeof message.prefs === 'object') save({ prefs: message.prefs })
      // The person said goodbye from her own menu: she stays off until switched on again.
      else if (message.type === 'bye' && !byeExpected) save({ enabled: false })
      else if (message.type === 'error') log(`pet: ${message.message}`)
    })
  }

  /** Start her again a little later, unless she keeps going (then she stays off until switched on or signed in again). */
  function restartLater() {
    const now = Date.now()
    restarts = restarts.filter(at => now - at < RESTART_WINDOW_MS)
    if (restarts.length >= RESTARTS) { log('pet: linxiq-pet keeps closing; it starts again when switched on in the tray'); return }
    restarts.push(now)
    clearTimeout(retry)
    retry = setTimeout(() => { retry = null; if (!closing && prefs().enabled === true && !child) start() }, RESTART_MS)
    retry.unref?.()
  }

  function stop() {
    clearTimeout(retry); retry = null
    if (!child) return
    byeExpected = true
    const going = child
    leaving = going
    try { going.stdin.write(JSON.stringify({ type: 'bye' }) + '\n') } catch {}
    // She waves and runs off the screen (she ends herself once she is past its edge: from the middle of a wide screen
    // that is over 10 seconds); then she is closed in any case. (Her stdin closing ends her at once.)
    setTimeout(() => { try { going.stdin.end() } catch {} ; setTimeout(() => { if (going.exitCode === null) going.kill() }, 3000).unref?.() }, 20000).unref?.()
    child = null
  }

  const send = message => { try { child?.stdin.write(JSON.stringify(message) + '\n') } catch {} }

  function status() {
    const frames = installed()
    const assets = download ? { state: 'downloading', ...(progress ?? {}) }
      : frames ? { state: 'ready', version: frames.version }
      : failure ? { state: 'error', error: failure } : { state: 'missing' }
    return { enabled: prefs().enabled === true, running: Boolean(child && child.exitCode === null), assets }
  }

  refreshTimer = setInterval(() => refresh(), REFRESH_MS)
  refreshTimer.unref?.()

  /** Newer frames published while she is on (and has a set): downloaded, then she starts again with them. */
  async function refresh() {
    if (closing || prefs().enabled !== true || download || !installed() || Date.now() - checkedAt < REFRESH_MS / 6) return
    checkedAt = Date.now()
    try {
      const release = await (await get('current/release.json', { json: true })).json()
      if (!fits(release?.version) || String(release.version) === installed()?.version) return
      await ensureFrames()
      if (!child || child.exitCode !== null || closing) return
      // She goes (quietly, no goodbye) and comes back drawing the new set; the old one is removed after.
      const going = child, old = drawing
      child = null; byeExpected = true
      going.once('exit', () => {
        if (closing || prefs().enabled !== true) return
        start()
        if (old && old !== installed()?.path) rmSync(old, { recursive: true, force: true })
      })
      try { going.stdin.write(JSON.stringify({ type: 'close' }) + '\n') } catch { going.kill() }
    } catch (error) { log(`pet: looking for newer character frames: ${error.message}`) }
  }

  /** Switched on: show her, downloading her frames first if they are missing (or of an earlier major version). */
  function show() {
    if (installed()) { start(); refresh(); return }
    ensureFrames().then(() => { if (prefs().enabled === true && !closing) start() }).catch(() => {})
  }

  return {
    /** At start: show her if she was on. */
    start() { if (prefs().enabled === true) show() },
    async control(params = {}) {
      if (params.remove === true) {
        generation += 1; abort?.abort()
        stop(); save({ enabled: false })
        rmSync(dir, { recursive: true, force: true })
        return status()
      }
      if (params.download === true) { ensureFrames().catch(() => {}); return status() }
      if (typeof params.enabled === 'boolean') {
        save({ enabled: params.enabled })
        if (!params.enabled) stop()
        else { restarts = []; show() }
      }
      return status()
    },
    status,
    say(text) { if (child) send({ type: 'say', text: String(text).slice(0, 80) }) },
    /**
     * An Agent operates this computer (op: the coordinator's operator): she says who and what it is doing, by its task
     * ("Claude Code 正在上传第 3 期"), once per operator and minute. Short enough for her bubble (three lines at most).
     */
    notice(op) {
      if (!child) return
      const key = String(op?.id ?? op?.controller ?? ''), now = Date.now()
      if (now - (noticed.get(key) ?? 0) < NOTICE_MS) return
      noticed.set(key, now)
      const who = short(op?.assistant || op?.controller || 'Agent', 20)
      send({ type: 'say', text: op?.task ? `${who} 正在${short(op.task, 30)}` : `${who} 正在操作这台电脑` })
    },
    /** The person's desktop is there: she comes back if she is switched on (after a restart of linxiq, a sign-in). */
    desktopReady() {
      if (closing || prefs().enabled !== true || (child && child.exitCode === null)) return
      clearTimeout(retry); retry = null; restarts = []
      show()
    },
    close() { closing = true; clearTimeout(retry); clearInterval(refreshTimer); if (child) { byeExpected = true; send({ type: 'close' }); child = null } },
  }
}

function readdir(path) { return existsSync(path) ? readdirSync(path) : [] }
