/**
 * Updating a linxiq computer from a controller (`link.update`, `linxiq update <device> <setup.exe>`).
 *
 * Running the installer from the computer connector (launch_app with /S) never answers: the installer
 * stops this runtime first, so the call times out and its outcome is unknown. Here the runtime answers
 * "started" first and runs the installer a moment later; the controller then waits for the computer to
 * come back with the new version.
 *
 *   { stage: 'begin', size, sha256 }        start an upload (needs the files switch: it writes a file here)
 *   { stage: 'chunk', offset, data }        base64 bytes at offset, in order
 *   { stage: 'install', sha256 }            run the uploaded installer once its size and SHA-256 match
 *   { stage: 'install', path }              or an installer already on this computer (linxiq-setup-*.exe)
 *
 * Installing is the same power as launch_app of a program already on this computer; uploading is the
 * same as the files connector, so it follows the files switch.
 */
import { RELEASE_KEYS, verifyDetached, verifyReleaseManifest } from './release-keys.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createLinuxUpdater, createMacUpdater, siteRelease } from './self-update.js'

const MAX_SIZE = 200 * 1024 * 1024
const INSTALLER = /^linxiq-setup-[\w.-]+\.exe$/i
const START_DELAY_MS = 800

export function createUpdater({ home, version, filesAllowed, platform = process.platform, run = defaultRun }) {
  const dir = join(home, 'updates'), part = join(dir, 'linxiq-setup.exe.part')
  let upload = null

  function installer(path) {
    if (typeof path !== 'string' || !isAbsolute(path) || !INSTALLER.test(basename(path))) throw new Error('path must be the absolute path of a linxiq-setup-<version>.exe on this computer')
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`No installer at ${path}`)
    return path
  }

  return function update(params = {}) {
    if (platform !== 'win32') throw new Error('Updating from a controller is only available for the Windows installer')
    const { stage } = params
    if (stage === 'begin' || stage === 'chunk') {
      if (!filesAllowed()) throw Object.assign(new Error('Uploading an installer needs the files switch of this computer on; or put the installer on this computer and install it by path'), { code: 'FILES_OFF' })
    }
    if (stage === 'begin') {
      const size = Number(params.size), sha256 = String(params.sha256 ?? '').toLowerCase()
      if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_SIZE || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('begin needs size (bytes) and sha256 (hex)')
      mkdirSync(dir, { recursive: true }); writeFileSync(part, Buffer.alloc(0))
      upload = { size, sha256, received: 0 }
      return { ok: true, version }
    }
    if (stage === 'chunk') {
      if (!upload) throw new Error('No upload started: begin first')
      if (Number(params.offset) !== upload.received) throw new Error(`Expected offset ${upload.received}`)
      const data = Buffer.from(String(params.data ?? ''), 'base64')
      if (!data.length || upload.received + data.length > upload.size) throw new Error('The chunk is empty or goes past the announced size')
      appendFileSync(part, data); upload.received += data.length
      return { ok: true, received: upload.received }
    }
    if (stage === 'install') {
      let file
      if (params.path !== undefined) file = installer(params.path)
      else {
        if (!upload || upload.received !== upload.size) throw new Error('The upload is not complete')
        const digest = createHash('sha256').update(readFileSync(part)).digest('hex')
        if (digest !== String(params.sha256 ?? upload.sha256).toLowerCase() || digest !== upload.sha256) { upload = null; rmSync(part, { force: true }); throw new Error('The uploaded installer does not match its SHA-256; upload it again') }
        file = join(dir, 'linxiq-setup-update.exe'); rmSync(file, { force: true }); renameSync(part, file); upload = null
      }
      // Answer first: the installer stops this runtime, then starts the tray (and this runtime) again.
      setTimeout(() => run(file), START_DELAY_MS).unref?.()
      return { started: true, from: version, installer: basename(file) }
    }
    throw new Error('stage must be begin, chunk or install')
  }
}

function defaultRun(file) {
  spawn(file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

/** The Mac's or Linux's self-update for the linxiq running here (self-update.js); none elsewhere. */
function platformUpdater(platform, dir) {
  const script = process.argv[1] ? resolve(process.argv[1]) : ''
  if (platform === 'darwin') return createMacUpdater({ app: resolve(dirname(script), '..', '..'), dir })
  if (platform === 'linux') return createLinuxUpdater({ runtime: dirname(script), dir })
  return undefined
}

/**
 * Self-update from the Remote server's resource hosting (the Windows installer, published by windows/publish.sh):
 * linxiq-windows/current/release.json names the newest release ({ version, installer, sha256 }, and url when the
 * official server points at a GitHub Release asset; then a failed GitHub download falls back to the server's copy,
 * …?mirror=1). A newer one
 * is downloaded into <home>/updates, checked against its SHA-256 and installed silently (/S) once nobody operates
 * this computer; the installer restarts the tray and this runtime. Off with settings.autoUpdate false or
 * LINXIQ_AUTO_UPDATE=0.
 *
 *   createAutoUpdate({ home, version, server, enabled, busy, log }) → { start, check, status, stop }
 */
const FIRST_CHECK_MS = 60_000
const CHECK_EVERY_MS = 10 * 60_000
const BUSY_RETRY_MS = 2 * 60_000
const RELEASES = 'linxiq-windows'

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/** A stable version follows its prereleases; compare rc.10 and rc.2 numerically. */
export function newerVersion(a, b) {
  const [x, y] = [versionPattern.exec(String(a)), versionPattern.exec(String(b))]
  if (!x || !y) return false
  for (let i = 1; i <= 3; i++) {
    if (x[i] !== y[i]) return BigInt(x[i]) > BigInt(y[i])
  }
  if (!x[4] || !y[4]) return !x[4] && !!y[4]
  const [next, current] = [x[4].split('.'), y[4].split('.')]
  for (let i = 0; i < Math.min(next.length, current.length); i++) {
    if (next[i] === current[i]) continue
    const numeric = /^\d+$/
    const [n, c] = [numeric.test(next[i]), numeric.test(current[i])]
    if (n && c) {
      if (BigInt(next[i]) === BigInt(current[i])) continue
      return BigInt(next[i]) > BigInt(current[i])
    }
    if (n !== c) return c
    return next[i] > current[i]
  }
  return next.length > current.length
}

function installerUrl(base, release) {
  const local = new URL(`/api/v1/resources/${RELEASES}/${encodeURIComponent(release.version)}/${encodeURIComponent(release.installer)}`, base)
  if (release.url === undefined || release.url === local.href || release.url === local.pathname) return local
  if (typeof release.url !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.version) ||
      release.installer !== `linxiq-setup-${release.version}.exe`) {
    throw new Error('Expected a stable GitHub release installer')
  }
  const expected = `https://github.com/linxiq-dev/linxiq/releases/download/v${release.version}/${release.installer}`
  if (release.url !== expected) throw new Error('Release installer URL does not match the official GitHub tag')
  return new URL(release.url)
}

export function createAutoUpdate({ home, version, server, enabled = () => true, busy = () => false, log = () => {}, platform = process.platform, run = defaultRun, releaseKeys = RELEASE_KEYS, fetch: request = globalThis.fetch,
  updater = platformUpdater(platform, join(home, 'updates')), restart = () => {} }) {
  const dir = join(home, 'updates')
  let state = { state: 'idle' }, checking = null, ready = null, timers = []
  const later = (ms, fn) => { const timer = setTimeout(fn, ms); timer.unref?.(); timers.push(timer) }

  /**
   * The Agent package's SHA256SUMS beside it, signed with a release key (release-keys.js), must list the package with
   * the SHA-256 the homepage gives: what a server alone cannot make up.
   */
  async function checkSignedSums(release) {
    const folder = new URL('.', release.url)
    const [sums, sig] = await Promise.all(['SHA256SUMS', 'SHA256SUMS.sig'].map(async name => {
      const response = await request(new URL(name, folder), { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`更新包签名不对，没有安装（${name}: HTTP ${response.status}）`)
      return Buffer.from(await response.arrayBuffer())
    }))
    let signature
    try { signature = JSON.parse(sig.toString('utf8')) } catch { /* not a signature */ }
    if (!verifyDetached(sums, signature, releaseKeys)) throw new Error('更新包签名不对，没有安装（SHA256SUMS 没有有效的发布签名）')
    const listed = new Map(sums.toString('utf8').split('\n').map(line => line.trim().split(/\s+\*?/)).filter(parts => parts.length === 2).map(([sha, name]) => [name, sha]))
    if (listed.get(release.file) !== release.sha256) throw new Error('更新包和签过名的清单对不上，没有安装')
  }

  async function fetchInstaller(source, release) {
    const response = await request(source, { signal: AbortSignal.timeout(15 * 60_000) })
    if (!response.ok) throw new Error(`downloading ${release.installer}: HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > MAX_SIZE) throw new Error(`${release.installer} is larger than ${MAX_SIZE} bytes`)
    if (createHash('sha256').update(bytes).digest('hex') !== release.sha256) throw new Error(`${release.installer} does not match the published SHA-256`)
    return bytes
  }

  async function download(base, release) {
    const source = installerUrl(base, release)
    const file = join(dir, release.installer)
    if (existsSync(file) && createHash('sha256').update(readFileSync(file)).digest('hex') === release.sha256) return file
    log(`auto-update: downloading ${release.version}`)
    state = { state: 'downloading', version: release.version }
    let bytes
    try {
      bytes = await fetchInstaller(source, release)
    } catch (error) {
      // GitHub is the official source; the server may keep a copy of the same installer for when GitHub is unreachable.
      if (source.hostname !== 'github.com') throw error
      log(`auto-update: ${error.message}; trying the server's copy`)
      bytes = await fetchInstaller(new URL(`/api/v1/resources/${RELEASES}/${encodeURIComponent(release.version)}/${encodeURIComponent(release.installer)}?mirror=1`, base), release)
    }
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${file}.part`, bytes); rmSync(file, { force: true }); renameSync(`${file}.part`, file)
    return file
  }

  /** A Mac or Linux release from the homepage (self-update.js): downloaded, checked, staged; installed when idle. */
  async function onceFromSite() {
    const why = updater.blocked()
    if (why === 'managed') { state = { state: 'managed', reason: 'Updated by the system service timer (host.sh)' }; return state }
    if (why) { state = { state: 'unsupported', reason: why }; return state }
    // A Mac app already swapped for a newer one while this one kept running (its update did not stop it): start the
    // app on disk instead of installing the same version again, once nobody operates this computer.
    const installed = updater.installedVersion?.()
    if (installed && newerVersion(installed, version)) {
      if (busy()) {
        state = { state: 'waiting', version: installed, reason: 'Someone is operating this computer' }
        later(BUSY_RETRY_MS, check)
        return state
      }
      log(`auto-update: ${installed} is on disk, this is still ${version}: starting it again`)
      state = { state: 'restarting', version: installed }
      ready = null
      updater.relaunch()
      return state
    }
    if (!ready) {
      const base = server()
      const response = await request(new URL('/api/v1/site', base), { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`site: HTTP ${response.status}`)
      const release = siteRelease(await response.json(), base, updater.kind)
      if (!release || !newerVersion(release.version, version)) { state = { state: 'current', version, published: release?.version ?? null, at: new Date().toISOString() }; return state }
      // A Mac's update is checked by its code signature (self-update.js); the Agent package by its signed SHA256SUMS.
      if (updater.kind === 'agent') await checkSignedSums(release)
      const file = join(dir, release.file)
      if (!(existsSync(file) && createHash('sha256').update(readFileSync(file)).digest('hex') === release.sha256)) {
        log(`auto-update: downloading ${release.version}`)
        state = { state: 'downloading', version: release.version }
        const bytes = await fetchInstaller(release.url, { installer: release.file, sha256: release.sha256 })
        mkdirSync(dir, { recursive: true })
        writeFileSync(`${file}.part`, bytes); rmSync(file, { force: true }); renameSync(`${file}.part`, file)
      }
      state = { state: 'preparing', version: release.version }
      ready = { version: release.version, staged: await updater.prepare(file) }
    }
    if (busy()) {
      state = { state: 'waiting', version: ready.version, reason: 'Someone is operating this computer' }
      log(`auto-update: ${ready.version} waits until nobody operates this computer`)
      later(BUSY_RETRY_MS, check)
      return state
    }
    log(`auto-update: installing ${ready.version} (from ${version})`)
    state = { state: 'installing', version: ready.version }
    updater.install(ready.staged)
    ready = null
    restart()
    return state
  }

  async function once() {
    if (!enabled()) { state = { state: 'off' }; return state }
    if (platform !== 'win32') {
      if (!updater) { state = { state: 'unsupported', reason: `No self-update on ${platform}` }; return state }
      try { return await onceFromSite() } catch (error) {
        ready = null
        state = { state: 'error', error: error.message, at: new Date().toISOString() }
        log(`auto-update: ${error.message}`)
        return state
      }
    }
    try {
      if (!ready) {
        const base = server()
        const response = await request(new URL(`/api/v1/resources/${RELEASES}/current/release.json`, base), { signal: AbortSignal.timeout(30_000) })
        if (!response.ok) throw new Error(`release.json: HTTP ${response.status}`)
        const release = await response.json()
        if (typeof release?.version !== 'string' || !newerVersion(release.version, version)) { state = { state: 'current', version, published: release?.version ?? null, at: new Date().toISOString() }; return state }
        // Signed with a release key (release-keys.js): a server that serves something else gets nothing installed.
        if (!verifyReleaseManifest(release, releaseKeys)) throw new Error('更新包签名不对，没有安装（release.json 没有有效的发布签名）')
        if (!INSTALLER.test(String(release.installer)) || !/^[0-9a-f]{64}$/.test(String(release.sha256))) throw new Error('release.json names no valid installer')
        ready = { version: release.version, file: await download(base, release) }
      }
      if (busy()) {
        state = { state: 'waiting', version: ready.version, reason: 'Someone is operating this computer' }
        log(`auto-update: ${ready.version} waits until nobody operates this computer`)
        later(BUSY_RETRY_MS, check)
        return state
      }
      log(`auto-update: installing ${ready.version} (from ${version})`)
      state = { state: 'installing', version: ready.version }
      setTimeout(() => run(ready.file), START_DELAY_MS).unref?.()
      return state
    } catch (error) {
      state = { state: 'error', error: error.message, at: new Date().toISOString() }
      log(`auto-update: ${error.message}`)
      return state
    }
  }

  /** Check now (one check at a time): the release, a download, the install when idle. */
  function check() { checking ??= once().finally(() => { checking = null }); return checking }

  return {
    start() {
      if (platform !== 'win32' && !updater) return
      later(FIRST_CHECK_MS, check)
      const every = setInterval(check, CHECK_EVERY_MS); every.unref?.(); timers.push(every)
    },
    check,
    status: () => ({ version, ...state }),
    stop() { for (const timer of timers) { clearTimeout(timer); clearInterval(timer) } timers = [] },
  }
}
