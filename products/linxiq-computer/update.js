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
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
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

export function defaultRun(file, { onError, interactive = false } = {}) {
  const report = error => {
    console.warn(`auto-update: failed to launch ${basename(file)}: ${error.message}`)
    try { onError?.(error) } catch { /* ignore */ }
  }
  const launchElevated = () => {
    const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const escaped = String(file).replace(/'/g, "''")
    const script = `Start-Process -FilePath '${escaped}' -ArgumentList '/S' -Verb RunAs`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const elevated = spawn(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    elevated.on('error', report)
    elevated.on('exit', code => {
      if (typeof code === 'number' && code !== 0) {
        report(new Error(`安装程序提权未完成（已取消或退出码 ${code}）`))
      }
    })
    elevated.unref()
  }
  let child
  try {
    child = spawn(file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true })
  } catch (error) {
    if (process.platform === 'win32' && error?.code === 'EACCES' && interactive) {
      launchElevated()
      return
    }
    report(error)
    return
  }
  child.on('error', error => {
    if (process.platform === 'win32' && error?.code === 'EACCES' && interactive) {
      launchElevated()
      return
    }
    report(error)
  })
  child.unref()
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
 * The person can also ask for it (关于与诊断 → 软件更新): `ask({ look: true })` only looks for a newer version, `ask()`
 * fetches and installs it, `ask({ interrupt: true })` also while somebody operates this computer. The checks are the same.
 *
 *   createAutoUpdate({ home, version, server, possible, enabled, busy, log }) → { start, check, ask, status, stop }
 *   possible: whether this linxiq is one that updates at all; enabled: whether it does so on its own.
 */
const FIRST_CHECK_MS = 60_000
const CHECK_EVERY_MS = 10 * 60_000
const BUSY_RETRY_MS = 2 * 60_000
/** An install ends this process; one that has not by then did not go through. */
const INSTALL_MS = 3 * 60_000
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

/** The packages these updates keep in <home>/updates, by the version in their names: Windows, the Mac, the Agent package. */
const PACKAGE = /^linxiq-(?:setup-(.+)\.exe|(.+)-macos-arm64\.dmg|agent-(.+)\.tar\.gz)$/i
/** What an update leaves there without a version: an uploaded installer, a download or upload cut short. */
const LEFTOVER = /^linxiq-(?:setup-update\.exe|.+\.part)$/i

/**
 * Removes what earlier updates left in <home>/updates: the packages older than the linxiq running now, and uploads,
 * partial downloads and empty DMG mount points from before it started (`since`). This version's package and a newer one
 * stay, and so does every file not named like these. Returns { count, bytes } of what went.
 */
export function tidyUpdates(dir, { version, since }) {
  let names = [], count = 0, bytes = 0
  try { names = readdirSync(dir) } catch { /* no update yet */ }
  for (const name of names) {
    const path = join(dir, name), packaged = PACKAGE.exec(name)
    try {
      const info = statSync(path), before = info.mtimeMs < since
      if (info.isDirectory()) {
        // rmdir, not a recursive delete: one that is still mounted, or holds anything, stays.
        if (before && /^mount-\w{6}$/.test(name)) rmdirSync(path)
        continue
      }
      const old = packaged && newerVersion(version, packaged[1] ?? packaged[2] ?? packaged[3])
      if (!old && !(before && LEFTOVER.test(name))) continue
      rmSync(path)
      count++; bytes += info.size
    } catch { /* in use, or not ours to delete: the next start tries again */ }
  }
  return { count, bytes }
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

export function createAutoUpdate({ home, version, server, possible = () => true, enabled = () => true, busy = () => false, log = () => {}, platform = process.platform, run = defaultRun, releaseKeys = RELEASE_KEYS, fetch: request = globalThis.fetch,
  updater = platformUpdater(platform, join(home, 'updates')), restart = () => {} }) {
  const dir = join(home, 'updates'), since = Date.now()
  let state = { state: 'idle' }, checking = null, ready = null, timers = [], retry
  const later = (ms, fn) => { const timer = setTimeout(fn, ms); timer.unref?.(); timers.push(timer); return timer }
  /** The update `next` is there, but somebody operates this computer: later. */
  function waits(next) {
    state = { state: 'waiting', version: next, reason: 'Someone is operating this computer' }
    clearTimeout(retry)
    retry = later(BUSY_RETRY_MS, () => void check())
    return state
  }
  function installs(next) {
    log(`auto-update: installing ${next} (from ${version})`)
    const installing = state = { state: 'installing', version: next }
    const watchdog = later(INSTALL_MS, () => {
      if (state === installing) {
        ready = null
        state = { state: 'error', error: '更新没有装上，还是原来的版本，可以再试一次', at: new Date().toISOString() }
      }
    })
    return {
      fail(error) {
        clearTimeout(watchdog)
        ready = null
        const message = error instanceof Error ? error.message : String(error || '安装程序启动失败')
        log(`auto-update: ${message}`)
        if (state === installing) {
          state = { state: 'error', error: message, at: new Date().toISOString() }
        }
      },
    }
  }

  async function publicRelease(url, options) {
    try { return await request(url, options) }
    catch (error) {
      // Only public HTTPS release files. Some cloud VMs have a proxy-aware
      // curl but no Node env proxy support. Both paths still verify signatures.
      if (platform !== 'linux' || request !== globalThis.fetch || url.protocol !== 'https:' ||
          url.username || url.password || url.origin !== new URL(server()).origin ||
          !(url.pathname === '/api/v1/site' || url.pathname.startsWith('/api/v1/resources/linxiq-agent/'))) throw error
      const archive = url.pathname.endsWith('.tar.gz')
      const max = archive ? MAX_SIZE : 2 * 1024 * 1024
      const seconds = archive ? 180 : 30
      try {
        const { stdout } = await promisify(execFile)('curl', ['-qfsS', '--proto', '=https', '--connect-timeout', '10',
          '--max-time', String(seconds), '--max-filesize', String(max), '--url', url.href],
          { encoding:'buffer', maxBuffer:max, timeout:(seconds+2)*1000 })
        return new Response(stdout)
      } catch {
        throw new Error('无法下载灵栖更新，请核对主机的网络和代理。检查更新无需登录。')
      }
    }
  }

  /**
   * The Agent package's SHA256SUMS beside it, signed with a release key (release-keys.js), must list the package with
   * the SHA-256 the homepage gives: what a server alone cannot make up.
   */
  async function checkSignedSums(release) {
    const folder = new URL('.', release.url)
    const [sums, sig] = await Promise.all(['SHA256SUMS', 'SHA256SUMS.sig'].map(async name => {
      const response = await publicRelease(new URL(name, folder), { signal: AbortSignal.timeout(30_000) })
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
    const response = await publicRelease(source, { signal: AbortSignal.timeout(15 * 60_000) })
    if (!response.ok) throw new Error(`downloading ${release.installer}: HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length')) || undefined, parts = []
    let received = 0
    for await (const part of response.body ?? []) {
      parts.push(part); received += part.length
      if (received > MAX_SIZE) break
      if (total && state.state === 'downloading') state = { ...state, received, total }
    }
    const bytes = Buffer.concat(parts)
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

  /** Versions that previously crashed repeatedly on boot and were automatically rolled back by daemon.js. */
  function isRolledBackBadVersion(ver) {
    if (!ver) return false
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'bad-versions.json'), 'utf8'))
      return Array.isArray(parsed) && parsed.some(entry => (typeof entry === 'string' ? entry : entry?.version) === ver)
    } catch { return false }
  }

  /** A Mac or Linux release from the homepage (self-update.js): downloaded, checked, staged; installed when idle. */
  async function onceFromSite({ look, interrupt, asked }) {
    const why = updater.blocked()
    if (why === 'managed') { state = { state: 'managed', reason: 'Updated by the system service timer (host.sh)' }; return state }
    if (why) { state = { state: 'unsupported', reason: why }; return state }
    // A Mac app already swapped for a newer one while this one kept running (its update did not stop it): start the
    // app on disk instead of installing the same version again, once nobody operates this computer.
    const installed = updater.installedVersion?.()
    if (installed && newerVersion(installed, version)) {
      if (look) { state = { state: 'available', version: installed }; return state }
      if (busy() && !interrupt) return waits(installed)
      log(`auto-update: ${installed} is on disk, this is still ${version}: starting it again`)
      state = { state: 'restarting', version: installed }
      ready = null
      updater.relaunch()
      return state
    }
    const base = server()
    let release
    try {
      const response = await publicRelease(new URL('/api/v1/site', base), { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`site: HTTP ${response.status}`)
      release = siteRelease(await response.json(), base, updater.kind)
    } catch (error) {
      if (!ready || look) throw error
      // Offline fallback: keep the already-staged update if the site check momentarily fails during idle retry.
      release = null
    }
    if (release !== null) {
      if (!release || !newerVersion(release.version, version)) {
        ready = null
        state = { state: 'current', version, published: release?.version ?? null, at: new Date().toISOString() }
        return state
      }
      if (!asked && isRolledBackBadVersion(release.version)) {
        ready = null
        log(`auto-update: skipping ${release.version} (previously rolled back after startup crash)`)
        state = { state: 'skipped', version: release.version, reason: 'previously rolled back after startup crash', at: new Date().toISOString() }
        return state
      }
      if (look) { state = { state: 'available', version: release.version }; return state }
      // Always supersede a previously staged older version when a newer release is published.
      if (!ready || ready.version !== release.version) {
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
    }
    if (look) { state = { state: 'available', version: ready.version }; return state }
    if (busy() && !interrupt) {
      log(`auto-update: ${ready.version} waits until nobody operates this computer`)
      return waits(ready.version)
    }
    const inst = installs(ready.version)
    const staged = ready.staged
    const targetVersion = ready.version
    ready = null
    try {
      await updater.install(staged, { version: targetVersion })
      restart()
    } catch (error) {
      inst.fail(error)
    }
    return state
  }

  async function once(asked) {
    if (!possible() || (!asked && !enabled())) { state = { state: 'off' }; return state }
    if (asked) state = { state: 'checking' }
    const { look = false, interrupt = false } = asked ?? {}
    if (platform !== 'win32') {
      if (!updater) { state = { state: 'unsupported', reason: `No self-update on ${platform}` }; return state }
      try { return await onceFromSite({ look, interrupt, asked: Boolean(asked) }) } catch (error) {
        ready = null
        state = { state: 'error', error: error.message, at: new Date().toISOString() }
        log(`auto-update: ${error.message}`)
        return state
      }
    }
    try {
      const base = server()
      let release
      let fetchFailed = false
      try {
        const response = await request(new URL(`/api/v1/resources/${RELEASES}/current/release.json`, base), { signal: AbortSignal.timeout(30_000) })
        if (!response.ok) throw new Error(`release.json: HTTP ${response.status}`)
        release = await response.json()
      } catch (error) {
        if (!ready || !existsSync(ready.file) || look) throw error
        fetchFailed = true
      }
      if (!fetchFailed) {
        if (typeof release?.version !== 'string' || !newerVersion(release.version, version)) {
          ready = null
          state = { state: 'current', version, published: release?.version ?? null, at: new Date().toISOString() }
          return state
        }
        // Signed with a release key (release-keys.js): a server that serves something else gets nothing installed.
        if (!verifyReleaseManifest(release, releaseKeys)) throw new Error('更新包签名不对，没有安装（release.json 没有有效的发布签名）')
        if (!INSTALLER.test(String(release.installer)) || !/^[0-9a-f]{64}$/.test(String(release.sha256))) throw new Error('release.json names no valid installer')
        if (!asked && isRolledBackBadVersion(release.version)) {
          ready = null
          log(`auto-update: skipping ${release.version} (previously rolled back after startup crash)`)
          state = { state: 'skipped', version: release.version, reason: 'previously rolled back after startup crash', at: new Date().toISOString() }
          return state
        }
        if (look) { state = { state: 'available', version: release.version }; return state }
        // Always supersede a previously staged older installer (e.g. rc.31 -> rc.32) as soon as a newer release appears.
        if (!ready || ready.version !== release.version || !existsSync(ready.file)) {
          ready = { version: release.version, file: await download(base, release) }
        }
      }
      if (look) { state = { state: 'available', version: ready.version }; return state }
      if (busy() && !interrupt) {
        log(`auto-update: ${ready.version} waits until nobody operates this computer`)
        return waits(ready.version)
      }
      const targetFile = ready.file
      const inst = installs(ready.version)
      ready = null
      setTimeout(() => {
        try {
          const maybePromise = run(targetFile, { onError: error => inst.fail(error), interactive: Boolean(asked) })
          if (maybePromise && typeof maybePromise.catch === 'function') {
            maybePromise.catch(error => inst.fail(error))
          }
        } catch (error) {
          inst.fail(error)
        }
      }, START_DELAY_MS).unref?.()
      return state
    } catch (error) {
      state = { state: 'error', error: error.message, at: new Date().toISOString() }
      log(`auto-update: ${error.message}`)
      return state
    }
  }

  /** Check now (one check at a time): the release, a download, the install when idle. */
  function check(asked) { checking ??= once(asked).finally(() => { checking = null }); return checking }

  /** What the person asks for here (see above). A check that is under way already shows its own state. */
  async function ask({ look = false, interrupt = false } = {}) {
    if (checking && !interrupt) return state
    await checking
    return ['installing', 'restarting'].includes(state.state) ? state : check({ look, interrupt })
  }

  /** Once per start, a minute in: an update that got this far went through, and the packages before it are done with. */
  function tidy() {
    if (!possible()) return
    const { count, bytes } = tidyUpdates(dir, { version, since })
    if (count) log(`auto-update: removed ${count} old package${count === 1 ? '' : 's'} (${Math.round(bytes / 1e6)} MB)`)
  }

  return {
    start() {
      if (platform !== 'win32' && !updater) return
      later(FIRST_CHECK_MS, () => { tidy(); void check() })
      const every = setInterval(() => void check(), CHECK_EVERY_MS); every.unref?.(); timers.push(every)
    },
    check: () => check(),
    ask,
    status: () => ({ version, ...state }),
    stop() { for (const timer of timers) { clearTimeout(timer); clearInterval(timer) } timers = [] },
  }
}
