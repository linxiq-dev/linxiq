/**
 * On-demand single-process Mihomo multi-port gateway (本机常驻按需 Mihomo 多端口代理网关).
 *
 * - Zero idle RAM: no Mihomo process runs when there are 0 active leases.
 * - One Mihomo process serves N active leases, each on its own unauthenticated loopback mixed port
 *   (`127.0.0.1:<port>`, supporting HTTP CONNECT + SOCKS5 so Chromium never needs `--host-resolver-rules`).
 * - Each lease has its own `select` proxy-group (`SLOT_<leaseId>`) containing the chosen node plus
 *   same-country healthy backups, allowing hot-swap (`rebind`) via Mihomo REST API without restarting
 *   the browser or dropping the extension connection.
 * - Hard anti-leak defaults: `allow-lan: false`, `ipv6: false`, `rules: ["MATCH,REJECT"]`.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { desktopSession } from '../../core/sdk/desktop/spawn.js'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { fetchPinned } from './pinned-download.js'
import { instantiateStickyProxy, localeForCountry, parseProxyUriToClash } from './proxy-pool.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const isWin = () => process.platform === 'win32'

export const MIHOMO_VERSION = 'v1.19.34'
/** The SHA-256 GitHub lists for each asset of that release: a new version needs its own. */
export const MIHOMO_MANIFEST = Object.freeze({
  version: MIHOMO_VERSION,
  assets: {
    'win32-x64': { archive: 'zip', url: `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-windows-amd64-${MIHOMO_VERSION}.zip`,
      sha256: 'f6b855de8722781caea62686f0301f89625fc558d48c1103ffdd98dad7f7f488' },
    'win32-arm64': { archive: 'zip', url: `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-windows-arm64-${MIHOMO_VERSION}.zip`,
      sha256: '076cb04a21377675bcf009b8d1dd83006ce2464aa537e37bce1faf6d3504f554' },
    'darwin-arm64': { archive: 'gz', url: `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-darwin-arm64-${MIHOMO_VERSION}.gz`,
      sha256: '1a7a20eca63fbbaec90137717465bfde488d0db2a3a79b8fadebf9b2545b6e4c' },
    'darwin-x64': { archive: 'gz', url: `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-darwin-amd64-${MIHOMO_VERSION}.gz`,
      sha256: '089b033be801ff365b6558851115238b443b237433aa0841bc3fa41ad75a3927' },
    'linux-x64': { archive: 'gz', url: `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-linux-amd64-${MIHOMO_VERSION}.gz`,
      sha256: '223fab877e5795ce780ba39902e5f0b1113c1256ae244a7160f1165e017e9ccc' },
    'linux-arm64': { archive: 'gz', url: `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-linux-arm64-${MIHOMO_VERSION}.gz`,
      sha256: 'daaf78a6240a282cdfd75bcbf98fe321f6bd52765cc29e79f344191198f0b50f' },
  },
})

export function findMihomoBinary(home, { platform = process.platform, includeGlobal = true } = {}) {
  const win = platform === 'win32'
  const binName = win ? 'mihomo.exe' : 'mihomo'
  const globalMatch = includeGlobal && platform === process.platform
  const local = globalMatch ? (desktopSession()?.localAppData ?? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')) : null
  const candidates = [
    globalMatch ? process.env.LINXIQ_MIHOMO_BIN : null,
    join(home, 'bin', binName),
    ...(local ? [join(local, 'linxiq', 'bin', binName)] : []),
    ...(globalMatch ? (win ? ['C:\\ProgramData\\linxiq\\bin\\mihomo.exe'] : ['/usr/local/bin/mihomo', '/usr/bin/mihomo']) : []),
  ].filter(Boolean)
  return candidates.find(file => existsSync(file)) ?? null
}

function runBin(file, args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || stdout || error.message).trim()))
      else resolve(String(stdout ?? ''))
    })
  })
}

const inflightMihomoDownloads = new Map()

/** Locate mihomo locally, or download the pinned release into `<home>/bin` on demand. */
export async function ensureMihomoBinary(home, {
  log = () => {},
  platform = process.platform,
  arch = process.arch,
  download,
  extractZip,
  assets = MIHOMO_MANIFEST.assets,
} = {}) {
  const existing = findMihomoBinary(home, { platform, includeGlobal: !download && platform === process.platform })
  if (existing) return existing
  const targetKey = `${platform}-${arch}`
  const asset = assets[targetKey]
  if (!asset) {
    throw Object.assign(new Error(`当前平台 (${targetKey}) 暂无预置 Mihomo 内核，请设置 LINXIQ_MIHOMO_BIN`), { code: 'MIHOMO_NOT_FOUND' })
  }
  const destDir = join(home, 'bin')
  const binName = platform === 'win32' ? 'mihomo.exe' : 'mihomo'
  const destPath = join(destDir, binName)
  if (inflightMihomoDownloads.has(destPath)) return inflightMihomoDownloads.get(destPath)

  const job = (async () => {
    mkdirSync(destDir, { recursive: true })
    const tmpDir = join(destDir, `.mihomo-dl-${process.pid}-${Date.now()}`)
    mkdirSync(tmpDir, { recursive: true })
    const archivePath = join(tmpDir, `mihomo.${asset.archive}`)
    try {
      log(`mihomo-gateway: downloading pinned mihomo ${MIHOMO_VERSION} (${targetKey})...`)
      await fetchPinned(asset, archivePath, download ?? ((url, file) =>
        runBin(platform === 'win32' ? 'curl.exe' : 'curl', ['-L', '--fail', '--connect-timeout', '15', '--max-time', '90', '--retry', '3', '-o', file, url], 105_000)))
      const staged = `${destPath}.${process.pid}.tmp`
      if (asset.archive === 'gz') {
        writeFileSync(staged, gunzipSync(readFileSync(archivePath)))
        try { chmodSync(staged, 0o755) } catch {}
        renameSync(staged, destPath)
      } else {
        if (extractZip) {
          await extractZip(archivePath, tmpDir)
        } else {
          const tar = platform === 'win32' ? 'tar.exe' : 'tar'
          await runBin(tar, ['-xf', archivePath, '-C', tmpDir], 60_000)
        }
        const extracted = readdirSync(tmpDir).find(name => /^mihomo.*\.exe$/i.test(name))
        if (!extracted) throw new Error('Mihomo 压缩包解压后未找到可执行文件')
        renameSync(join(tmpDir, extracted), destPath)
      }
      log(`mihomo-gateway: mihomo ${MIHOMO_VERSION} ready at ${destPath}`)
      return destPath
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
      inflightMihomoDownloads.delete(destPath)
    }
  })()
  inflightMihomoDownloads.set(destPath, job)
  return job
}

/** Find an unused loopback TCP port starting from `startPort` (or OS ephemeral when omitted). */
export function findFreePort(preferred = 0) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', () => {
      if (preferred > 0) findFreePort(0).then(resolve, reject)
      else reject(new Error('无法分配本机回环代理端口'))
    })
    server.listen(preferred, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function tryBindPort(port) {
  return new Promise(resolve => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function waitPortFree(port, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await tryBindPort(port)) return true
    if (Date.now() >= deadline) return false
    await sleep(120)
  }
}

const normPath = (p, platform = process.platform) => {
  const s = String(p ?? '')
  return platform === 'win32' ? s.replaceAll('/', '\\').toLowerCase() : s
}

/** Verify a process command line belongs specifically to linxiq's own Mihomo gateway config (never user's Clash). */
export function isOwnMihomoCommand(commandLine, configFile, platform = process.platform) {
  if (!commandLine || !configFile) return false
  const cmd = normPath(commandLine, platform)
  const cfg = normPath(configFile, platform)
  return cmd.includes('mihomo') && cmd.includes(cfg)
}

async function inspectPidCommand(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  try {
    if (platform === 'win32') {
      const out = await runBin('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty CommandLine`,
      ], 10_000)
      return out.trim()
    }
    const out = await runBin('ps', ['-p', String(pid), '-o', 'command='], 10_000)
    return out.trim()
  } catch {
    return ''
  }
}

function curlJson(proxyUrl, targetUrl, { timeoutSec = 8, call = execFile } = {}) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const bin = isWin() ? 'curl.exe' : 'curl'
    const args = ['-sS', '--fail', '--max-time', String(timeoutSec), '--noproxy', '', '--proxy', proxyUrl, targetUrl]
    call(bin, args, { timeout: (timeoutSec + 2) * 1000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) { reject(error); return }
      try { resolve({ data: JSON.parse(String(stdout)), latencyMs: Date.now() - started }) }
      catch (err) { reject(err) }
    })
  })
}

/**
 * Probe a local proxy port for real IPv4 exit, GeoIP, timezone, ISP, and IPv6 drift.
 * Comparing `api4.ipify.org` (forced IPv4) vs `ipwho.is` catches upstream nodes that silently route dual-stack
 * requests out a different IPv6/country endpoint.
 */
export async function probeProxyPort(port, { call = execFile } = {}) {
  const proxy = `http://127.0.0.1:${port}`
  const [geoRes, v4Res] = await Promise.allSettled([
    curlJson(proxy, 'https://ipwho.is/', { timeoutSec: 8, call }),
    curlJson(proxy, 'https://api4.ipify.org?format=json', { timeoutSec: 6, call }),
  ])
  const geo = geoRes.status === 'fulfilled' ? geoRes.value.data : null
  const latencyMs = geoRes.status === 'fulfilled' ? geoRes.value.latencyMs : (v4Res.status === 'fulfilled' ? v4Res.value.latencyMs : null)
  const ipv4 = v4Res.status === 'fulfilled' && typeof v4Res.value.data?.ip === 'string' ? v4Res.value.data.ip : ''
  const geoIp = geo && geo.success !== false && typeof geo.ip === 'string' ? geo.ip : ''
  const exitIp = ipv4 || geoIp
  if (!exitIp) return { ok: false, error: '代理出口不可达' }

  const hasIpv6Drift = Boolean(geoIp && geoIp.includes(':'))
  const country = String(geo?.country_code || '').toUpperCase()
  const loc = localeForCountry(country || 'US')
  const conn = geo?.connection ?? {}
  return {
    ok: true,
    exitIp,
    ipv4,
    hasIpv6Drift,
    country,
    city: String(geo?.city || ''),
    timezone: String(geo?.timezone?.id || loc.timezone),
    lang: loc.lang,
    acceptLanguage: loc.acceptLanguage,
    lat: typeof geo?.latitude === 'number' ? geo.latitude : null,
    lng: typeof geo?.longitude === 'number' ? geo.longitude : null,
    isp: String(conn.isp || conn.org || ''),
    asn: conn.asn ?? null,
    latencyMs,
  }
}

export class MihomoGateway {
  /**
   * @param {{ home: string, pool: import('./proxy-pool.js').ProxyPool,
   *   binary?: () => string | null | Promise<string | null>,
   *   findBinary?: () => string | null,
   *   probe?: (port: number) => Promise<object>, spawnProc?: typeof spawn, fetchApi?: typeof fetch,
   *   inspectPid?: (pid: number) => Promise<string>, killPid?: (pid: number, signal?: string | number) => void,
   *   platform?: string, log?: (line: string) => void }} options
   */
  constructor({
    home,
    pool,
    binary,
    findBinary,
    probe = probeProxyPort,
    spawnProc = spawn,
    fetchApi = fetch,
    inspectPid,
    killPid = process.kill.bind(process),
    platform = process.platform,
    log = () => {},
  }) {
    const hasCustomBinary = typeof binary === 'function'
    Object.assign(this, {
      home,
      pool,
      binary: hasCustomBinary ? binary : () => ensureMihomoBinary(home, { log }),
      findBinary: typeof findBinary === 'function' ? findBinary : () => findMihomoBinary(home),
      hasCustomBinary,
      probe,
      spawnProc,
      fetchApi,
      inspectPid: typeof inspectPid === 'function' ? inspectPid : pid => inspectPidCommand(pid, platform),
      killPid,
      platform,
      log,
    })
    this.workDir = join(home, 'mihomo-gateway')
    this.configFile = join(this.workDir, 'gateway.json')
    this.pidFile = join(this.workDir, 'gateway.pid.json')
    this.leasesFile = join(this.workDir, 'leases.json')
    this.leases = new Map() // leaseId -> { leaseId, ownerId, port, group, nodeId, clashName, node, exit, backups, createdAt }
    this.proc = null
    this.ctrlPort = null
    this.secret = randomBytes(12).toString('hex')
    this.nextPort = 18001
    this.serial = Promise.resolve()
  }

  enqueue(work) {
    const next = this.serial.then(work)
    this.serial = next.catch(() => {})
    return next
  }

  /** Resolve binary outside `this.serial` so slow downloads never block `release` or other queued ops. */
  async resolveBinary() {
    if (!this.hasCustomBinary) {
      const local = this.findBinary()
      if (local) return local
    }
    const bin = await this.binary()
    if (!bin) throw Object.assign(new Error('未找到 Mihomo 代理内核（可设置 LINXIQ_MIHOMO_BIN 或将其放入 linxiq/bin/mihomo）'), { code: 'MIHOMO_NOT_FOUND' })
    return bin
  }

  readSavedLeases() {
    try {
      const doc = JSON.parse(readFileSync(this.leasesFile, 'utf8'))
      return doc && typeof doc.leases === 'object' && doc.leases ? doc.leases : {}
    } catch { return {} }
  }

  writeSavedLeases(leases) {
    mkdirSync(this.workDir, { recursive: true })
    writeFileAtomic(this.leasesFile, JSON.stringify({ version: 1, leases }, null, 2) + '\n', 0o600)
  }

  saveLeaseRecord(entry) {
    if (!entry?.ownerId) return
    const saved = this.readSavedLeases()
    saved[entry.ownerId] = {
      ownerId: entry.ownerId,
      port: entry.port,
      nodeId: entry.nodeId,
      country: entry.exit?.country || entry.node?.country || '',
      bucket: entry.node?.bucket || '',
      updatedAt: Date.now(),
    }
    try { this.writeSavedLeases(saved) } catch (err) { this.log(`mihomo-gateway: failed to persist lease (${err.message})`) }
  }

  savedLease(ownerId) {
    if (!ownerId) return null
    const rec = this.readSavedLeases()[ownerId]
    return rec && Number.isInteger(rec.port) && rec.port > 0 && typeof rec.nodeId === 'string' ? rec : null
  }

  clearSavedLease(ownerId) {
    if (!ownerId) return
    const saved = this.readSavedLeases()
    if (!(ownerId in saved)) return
    delete saved[ownerId]
    try { this.writeSavedLeases(saved) } catch { /* ignore */ }
  }

  writePidRecord(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return
    mkdirSync(this.workDir, { recursive: true })
    try {
      writeFileAtomic(this.pidFile, JSON.stringify({
        version: 1,
        pid,
        configFile: this.configFile,
        startedAt: Date.now(),
      }, null, 2) + '\n', 0o600)
    } catch { /* ignore */ }
  }

  removePidRecord() {
    try { rmSync(this.pidFile, { force: true }) } catch { /* ignore */ }
  }

  /**
   * Clean up an orphan Mihomo process left behind by a previous crashed linxiq process.
   * Verifies both PID and exact `gateway.json` config path so unrelated user Clash/Mihomo instances are never touched.
   */
  async cleanupOrphan() {
    let saved
    try { saved = JSON.parse(readFileSync(this.pidFile, 'utf8')) } catch { return { cleaned: false, reason: 'none' } }
    const pid = Number(saved?.pid)
    const configFile = typeof saved?.configFile === 'string' ? saved.configFile : this.configFile
    if (!Number.isInteger(pid) || pid <= 0) {
      this.removePidRecord()
      return { cleaned: false, reason: 'invalid' }
    }
    if (this.proc && this.proc.pid === pid && this.proc.exitCode === null) {
      return { cleaned: false, reason: 'active' }
    }
    const cmdLine = await this.inspectPid(pid).catch(() => '')
    if (!cmdLine) {
      this.removePidRecord()
      return { cleaned: false, reason: 'not-running' }
    }
    if (!isOwnMihomoCommand(cmdLine, configFile, this.platform)) {
      this.log(`mihomo-gateway: stale PID ${pid} does not match ${configFile}, refusing to kill`)
      this.removePidRecord()
      return { cleaned: false, reason: 'mismatch' }
    }
    try { this.killPid(pid) } catch { /* may already be exiting */ }
    for (let i = 0; i < 15; i++) {
      const still = await this.inspectPid(pid).catch(() => '')
      if (!still) break
      await sleep(100)
    }
    this.removePidRecord()
    this.log(`mihomo-gateway: cleaned up orphan mihomo process (pid ${pid})`)
    return { cleaned: true, pid }
  }

  activeExitIps(excludeLeaseId = null) {
    const ips = new Set()
    for (const [id, lease] of this.leases) {
      if (id !== excludeLeaseId && lease.exit?.exitIp) ips.add(lease.exit.exitIp)
    }
    return ips
  }

  /** Choose the best candidate node matching criteria, avoiding IPs already leased on this host or excluded globally. */
  async pickCandidate({ nodeId, country, bucket, preferResidential = true, preferIpv4 = true, excludeIps = [], excludeNodeIds = [] } = {}) {
    const all = await this.pool.rawNodes({ bucket, country, includeDead: Boolean(nodeId) })
    if (!all.length) throw Object.assign(new Error('代理池中没有匹配的可用节点，请先在「代理池」添加并同步代理源'), { code: 'PROXY_NO_NODE' })
    if (nodeId) {
      const exact = all.find(n => n.id === nodeId)
      if (!exact) throw Object.assign(new Error(`代理池中未找到节点 ${nodeId}`), { code: 'PROXY_NODE_NOT_FOUND' })
      return { chosen: exact, backups: all.filter(n => n.id !== exact.id) }
    }
    const blockedIps = new Set([...this.activeExitIps(), ...excludeIps.map(String)])
    const blockedIds = new Set(excludeNodeIds)
    const looksDatacenterName = name => /(?:^|[\s_-])(?:bgp|idc|dc|datacenter|cloud|vps)(?:$|[\s_-])/i.test(String(name ?? ''))
    const score = node => {
      let s = 0
      if (node.status === 'healthy') s += 100
      if (preferResidential) {
        if (node.ipRisk === 'residential') s += 140
        else if (node.ipRisk === 'datacenter') s -= 160
        else if (looksDatacenterName(node.name)) s -= 45
      } else if (node.ipRisk === 'datacenter') {
        s -= 30
      }
      if (preferIpv4 && node.hasIpv6Drift) s -= 40
      if (node.exitIp && blockedIps.has(node.exitIp)) s -= 200
      if (blockedIds.has(node.id)) s -= 500
      if (Number.isFinite(node.latencyMs)) s -= Math.min(node.latencyMs / 100, 30)
      return s
    }
    const ranked = [...all].sort((a, b) => score(b) - score(a))
    const chosen = ranked[0]
    if (!chosen || blockedIds.has(chosen.id)) throw Object.assign(new Error('没有其他可切换的备用代理节点'), { code: 'PROXY_NO_BACKUP' })
    return { chosen, backups: ranked.slice(1, 12) }
  }

  materializeClash(node, alias, { sessionKey = '' } = {}) {
    if (node.dynamicSession && node.templateUrl) {
      const url = instantiateStickyProxy(node.templateUrl, { dynamic: true, sessionKey })
      const parsed = parseProxyUriToClash(url)
      if (parsed) return { ...parsed, name: alias }
    }
    return { ...node.clash, name: alias }
  }

  buildConfig() {
    const proxies = []
    const proxyGroups = []
    const listeners = []
    const addedProxies = new Map() // alias -> clash
    for (const lease of this.leases.values()) {
      const groupMembers = []
      const allNodes = [lease.node, ...lease.backups]
      for (const n of allNodes) {
        const alias = n.dynamicSession ? `${lease.leaseId}_${n.id}` : n.id
        if (!addedProxies.has(alias)) {
          const item = this.materializeClash(n, alias, { sessionKey: lease.pinNode ? lease.ownerId : '' })
          if (n.frontProxy) {
            const frontAlias = `front_${n.sourceId}`
            if (!addedProxies.has(frontAlias)) {
              const front = { ...n.frontProxy, name: frontAlias }
              addedProxies.set(frontAlias, front)
              proxies.push(front)
            }
            item['dialer-proxy'] = frontAlias
          }
          addedProxies.set(alias, item)
          proxies.push(item)
        }
        if (!groupMembers.includes(alias)) groupMembers.push(alias)
      }
      // Put active clashName first so Mihomo selects it by default
      const ordered = [lease.clashName, ...groupMembers.filter(m => m !== lease.clashName)]
      proxyGroups.push({ name: lease.group, type: 'select', proxies: ordered })
      listeners.push({ name: `in_${lease.leaseId}`, type: 'mixed', port: lease.port, listen: '127.0.0.1', proxy: lease.group })
    }
    return {
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      ipv6: false,
      'find-process-mode': 'off',
      'unified-delay': true,
      mode: 'rule',
      'log-level': 'warning',
      'external-controller': `127.0.0.1:${this.ctrlPort}`,
      secret: this.secret,
      proxies,
      'proxy-groups': proxyGroups,
      listeners,
      rules: ['MATCH,REJECT'],
    }
  }

  async waitController(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const res = await this.fetchApi(`http://127.0.0.1:${this.ctrlPort}/version`, {
          headers: { Authorization: `Bearer ${this.secret}` },
          signal: AbortSignal.timeout(500),
        })
        if (res.ok) return true
      } catch { /* retrying */ }
      await sleep(120)
    }
    return false
  }

  async applyConfig(resolvedBin = null) {
    if (!this.leases.size) { await this.stop(); return }
    mkdirSync(this.workDir, { recursive: true })
    if (!this.ctrlPort) this.ctrlPort = await findFreePort(18990)
    const cfg = this.buildConfig()
    writeFileSync(this.configFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 })

    // If Mihomo is already alive, hot-reload config in-place via REST API (keeps existing listeners/connections seamless)
    if (this.proc && this.proc.exitCode === null) {
      try {
        const res = await this.fetchApi(`http://127.0.0.1:${this.ctrlPort}/configs?force=true`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: this.configFile }),
          signal: AbortSignal.timeout(4000),
        })
        if (res.ok) return
      } catch (err) {
        this.log(`mihomo-gateway: hot reload failed (${err.message}), restarting daemon`)
      }
      await this.stop()
    }

    await this.cleanupOrphan().catch(() => {})
    const bin = resolvedBin || await this.resolveBinary()
    if (!bin) throw Object.assign(new Error('未找到 Mihomo 代理内核（可设置 LINXIQ_MIHOMO_BIN 或将其放入 linxiq/bin/mihomo）'), { code: 'MIHOMO_NOT_FOUND' })
    const proc = this.spawnProc(bin, ['-d', this.workDir, '-f', this.configFile], { stdio: 'ignore', windowsHide: true })
    this.proc = proc
    this.writePidRecord(proc.pid)
    proc.on('exit', () => {
      if (this.proc === proc) {
        this.proc = null
        this.removePidRecord()
      }
    })
    if (!await this.waitController(8000)) {
      await this.stop()
      throw Object.assign(new Error('Mihomo 代理网关启动超时'), { code: 'MIHOMO_START_FAILED' })
    }
  }

  /** Lease a dedicated loopback proxy port (`http://127.0.0.1:<port>` + `socks5://127.0.0.1:<port>`). */
  async lease({ ownerId, nodeId, port: requestedPort, strictPort = false, pinNode = false, country, bucket, preferResidential = true, preferIpv4 = true, excludeIps = [], excludeNodeIds = [], probe = true } = {}) {
    // Resolve/download Mihomo BEFORE acquiring `this.serial` so slow downloads never block `release` or other ops.
    const resolvedBin = (!this.proc || this.proc.exitCode !== null) ? await this.resolveBinary() : null
    return this.enqueue(async () => {
      // Reuse existing active lease for same ownerId if country/node/port matches
      const existing = ownerId ? [...this.leases.values()].find(l => l.ownerId === ownerId) : null
      if (existing
        && (!country || existing.exit?.country === String(country).toUpperCase())
        && (!nodeId || existing.nodeId === nodeId)
        && (!requestedPort || existing.port === requestedPort)) {
        return this.formatLease(existing)
      }
      if (existing) this.leases.delete(existing.leaseId)

      const maxResidentialTries = (!nodeId && preferResidential && probe) ? 4 : 1
      const skippedDcIds = []
      let fallbackDc = null
      let port
      if (existing && (!requestedPort || existing.port === requestedPort)) {
        port = existing.port
      } else if (Number.isInteger(requestedPort) && requestedPort > 0) {
        if (!this.proc || this.proc.exitCode !== null) await this.cleanupOrphan().catch(() => {})
        const takenByOther = [...this.leases.values()].some(l => l.port === requestedPort)
        const free = !takenByOther && await waitPortFree(requestedPort, 2000)
        if (!free) {
          if (strictPort) throw Object.assign(new Error(`代理端口 ${requestedPort} 已被占用，无法恢复原租约`), { code: 'PROXY_PORT_IN_USE' })
          port = await findFreePort(this.nextPort++)
        } else {
          port = requestedPort
        }
      } else {
        port = await findFreePort(this.nextPort++)
      }

      for (let attempt = 0; attempt < maxResidentialTries; attempt++) {
        let picked
        try {
          picked = await this.pickCandidate({
            nodeId,
            country,
            bucket,
            preferResidential,
            preferIpv4,
            excludeIps,
            excludeNodeIds: [...excludeNodeIds, ...skippedDcIds],
          })
        } catch (err) {
          if (fallbackDc) break
          throw err
        }
        const { chosen, backups } = picked
        if (attempt > 0 && chosen.ipRisk === 'datacenter' && fallbackDc) break
        const leaseId = `lease_${randomBytes(4).toString('hex')}`
        const clashName = chosen.dynamicSession ? `${leaseId}_${chosen.id}` : chosen.id
        const entry = {
          leaseId,
          ownerId: ownerId || leaseId,
          port,
          group: `SLOT_${leaseId}`,
          nodeId: chosen.id,
          pinNode: Boolean(pinNode),
          clashName,
          node: chosen,
          backups,
          exit: null,
          createdAt: Date.now(),
        }
        this.leases.set(leaseId, entry)
        try {
          await this.applyConfig(resolvedBin)
          if (probe) {
            const exit = await this.probe(port)
            if (!exit?.ok) throw Object.assign(new Error(`所选代理节点 ${chosen.name} 不可达`), { code: 'PROXY_UNREACHABLE' })
            entry.exit = exit
            await this.pool.recordProbe(chosen.id, exit).catch(() => {})
            const probedRisk = exit.ipRisk || (await this.pool.rawNodes({ includeDead: true }).then(list => list.find(n => n.id === chosen.id)?.ipRisk).catch(() => undefined))
            if (maxResidentialTries > 1 && attempt + 1 < maxResidentialTries && probedRisk === 'datacenter') {
              if (!fallbackDc) fallbackDc = { chosen, backups, exit }
              skippedDcIds.push(chosen.id)
              this.leases.delete(leaseId)
              continue
            }
          }
          this.saveLeaseRecord(entry)
          return this.formatLease(entry)
        } catch (error) {
          this.leases.delete(leaseId)
          if (attempt + 1 < maxResidentialTries && error?.code === 'PROXY_UNREACHABLE') {
            skippedDcIds.push(chosen.id)
            continue
          }
          await this.applyConfig(resolvedBin).catch(() => {})
          if (fallbackDc) break
          throw error
        }
      }

      if (fallbackDc) {
        const leaseId = `lease_${randomBytes(4).toString('hex')}`
        const clashName = fallbackDc.chosen.dynamicSession ? `${leaseId}_${fallbackDc.chosen.id}` : fallbackDc.chosen.id
        const entry = {
          leaseId,
          ownerId: ownerId || leaseId,
          port,
          group: `SLOT_${leaseId}`,
          nodeId: fallbackDc.chosen.id,
          pinNode: Boolean(pinNode),
          clashName,
          node: fallbackDc.chosen,
          backups: fallbackDc.backups,
          exit: fallbackDc.exit,
          createdAt: Date.now(),
        }
        this.leases.set(leaseId, entry)
        await this.applyConfig(resolvedBin)
        this.saveLeaseRecord(entry)
        return this.formatLease(entry)
      }
      throw Object.assign(new Error('代理池中没有匹配的可用节点，请先在「代理池」添加并同步代理源'), { code: 'PROXY_NO_NODE' })
    })
  }

  /** Hot-swap upstream node for an active lease WITHOUT restarting the browser or changing its local port. */
  rebind(leaseIdOrOwner, { nodeId, sameCountry = true, excludeIps = [], probe = true } = {}) {
    return this.enqueue(async () => {
      const entry = this.leases.get(leaseIdOrOwner) ?? [...this.leases.values()].find(l => l.ownerId === leaseIdOrOwner)
      if (!entry) throw Object.assign(new Error(`未找到活跃代理租约 ${leaseIdOrOwner}`), { code: 'LEASE_NOT_FOUND' })

      const targetCountry = sameCountry ? (entry.exit?.country || entry.node.country || undefined) : undefined
      const { chosen } = await this.pickCandidate({
        nodeId,
        country: targetCountry,
        bucket: entry.node.bucket,
        excludeIps: [...excludeIps, ...(entry.exit?.exitIp ? [entry.exit.exitIp] : [])],
        excludeNodeIds: nodeId ? [] : [entry.nodeId],
      })
      const prevNodeId = entry.nodeId
      const prevNode = entry.node
      const prevClashName = entry.clashName
      const prevBackups = [...entry.backups]
      const targetAlias = chosen.dynamicSession ? `${entry.leaseId}_${chosen.id}` : chosen.id
      const inGroup = [entry.node, ...entry.backups].some(n => n.id === chosen.id)

      const rollback = async () => {
        entry.nodeId = prevNodeId
        entry.node = prevNode
        entry.clashName = prevClashName
        entry.backups = prevBackups
        if (this.proc && this.proc.exitCode === null) {
          const res = await this.fetchApi(`http://127.0.0.1:${this.ctrlPort}/proxies/${encodeURIComponent(entry.group)}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: prevClashName }),
            signal: AbortSignal.timeout(4000),
          }).catch(() => ({ ok: false }))
          if (!res?.ok) await this.applyConfig().catch(() => {})
        }
      }

      entry.nodeId = chosen.id
      entry.node = chosen
      entry.clashName = targetAlias

      try {
        if (inGroup && this.proc && this.proc.exitCode === null) {
          const res = await this.fetchApi(`http://127.0.0.1:${this.ctrlPort}/proxies/${encodeURIComponent(entry.group)}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: targetAlias }),
            signal: AbortSignal.timeout(4000),
          })
          if (!res.ok) await this.applyConfig()
        } else {
          if (!entry.backups.some(b => b.id === chosen.id)) entry.backups.unshift(chosen)
          await this.applyConfig()
        }

        if (probe) {
          const exit = await this.probe(entry.port)
          if (!exit?.ok) throw Object.assign(new Error(`切换后的代理节点 ${chosen.name} 不可达`), { code: 'PROXY_UNREACHABLE' })
          entry.exit = exit
          await this.pool.recordProbe(chosen.id, exit).catch(() => {})
        }
      } catch (err) {
        await rollback()
        throw err
      }
      this.saveLeaseRecord(entry)
      return this.formatLease(entry)
    })
  }

  release(leaseIdOrOwner) {
    return this.enqueue(async () => {
      const entry = this.leases.get(leaseIdOrOwner) ?? [...this.leases.values()].find(l => l.ownerId === leaseIdOrOwner)
      if (!entry) {
        this.clearSavedLease(leaseIdOrOwner)
        return { released: false }
      }
      this.leases.delete(entry.leaseId)
      this.clearSavedLease(entry.ownerId)
      await this.applyConfig()
      return { released: true, leaseId: entry.leaseId, ownerId: entry.ownerId }
    })
  }

  status() {
    return {
      running: Boolean(this.proc && this.proc.exitCode === null),
      binaryFound: Boolean(this.findBinary()),
      leaseCount: this.leases.size,
      leases: [...this.leases.values()].map(l => this.formatLease(l)),
    }
  }

  formatLease(entry) {
    const country = entry.exit?.country || entry.node.country || ''
    const loc = localeForCountry(country || 'US')
    return {
      leaseId: entry.leaseId,
      ownerId: entry.ownerId,
      port: entry.port,
      http: `http://127.0.0.1:${entry.port}`,
      socks5: `socks5://127.0.0.1:${entry.port}`,
      nodeId: entry.nodeId,
      nodeName: entry.node.name,
      bucket: entry.node.bucket,
      exitIp: entry.exit?.exitIp || entry.node.exitIp || '',
      ipv4: entry.exit?.ipv4 || entry.node.ipv4 || '',
      hasIpv6Drift: Boolean(entry.exit?.hasIpv6Drift),
      country,
      city: entry.exit?.city || entry.node.city || '',
      timezone: entry.exit?.timezone || entry.node.timezone || loc.timezone,
      lang: entry.exit?.lang || entry.node.lang || loc.lang,
      acceptLanguage: entry.exit?.acceptLanguage || entry.node.acceptLanguage || loc.acceptLanguage,
      isp: entry.exit?.isp || entry.node.isp || '',
      ipRisk: entry.node.ipRisk ?? 'unknown',
      latencyMs: entry.exit?.latencyMs ?? entry.node.latencyMs ?? null,
    }
  }

  async stop() {
    const proc = this.proc
    this.proc = null
    if (proc && proc.exitCode === null) {
      try { proc.kill() } catch {}
      await sleep(150)
    }
    this.removePidRecord()
    try { rmSync(this.configFile, { force: true }) } catch {}
  }
}
