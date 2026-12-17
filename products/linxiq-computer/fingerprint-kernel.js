/**
 * Verified pinned fingerprint-chromium kernel manager (锁定稳定版指纹内核管理).
 *
 * Pinned version: adryfish/fingerprint-chromium 148.0.7778.215
 * Verified on Windows (2026-12-17):
 *   - 0 Canvas/WebGL SIGSEGV crashes (avoids upstream 150.0.7871.186 regression)
 *   - 4/4 linxiq-browser MV3 auto-load via --load-extension & --silent-debugger-extension-api (0 yellow bar)
 *   - 100% green rebrowser-bot-detector (with --fingerprint-brand=Chrome), sannysoft, CreepJS (0% headless/stealth)
 *   - ~272 MB Private RAM per --headless=new instance
 *
 * Upgrades are intentionally manual and smoke-verified: override via LINXIQ_FINGERPRINT_CHROME or bump KERNEL_MANIFEST.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { desktopSession } from '../../core/sdk/desktop/spawn.js'
import { fetchPinned } from './pinned-download.js'

export const FINGERPRINT_KERNEL_VERSION = '148.0.7778.215'

/** The SHA-256 GitHub lists for each asset of that release: a new version needs its own. */
export const KERNEL_MANIFEST = Object.freeze({
  version: FINGERPRINT_KERNEL_VERSION,
  assets: {
    win32: {
      url: `https://github.com/adryfish/fingerprint-chromium/releases/download/${FINGERPRINT_KERNEL_VERSION}/ungoogled-chromium_${FINGERPRINT_KERNEL_VERSION}-1.1_windows_x64.zip`,
      sha256: '9ef3f471b7a6641b4224532522b29141ce3746e27d55788d88e2fd951f362579',
      archive: 'zip',
      exeName: 'chrome.exe',
    },
    darwin: {
      url: `https://github.com/adryfish/fingerprint-chromium/releases/download/${FINGERPRINT_KERNEL_VERSION}/ungoogled-chromium_${FINGERPRINT_KERNEL_VERSION}-1.1_macos.dmg`,
      sha256: 'b72f091e2e1a7583eed389c4b8e3534ed355e568af8c8bbf8fc30a25e23ca679',
      archive: 'dmg',
      exeName: 'Chromium.app/Contents/MacOS/Chromium',
    },
    linux: {
      url: `https://github.com/adryfish/fingerprint-chromium/releases/download/${FINGERPRINT_KERNEL_VERSION}/ungoogled-chromium-${FINGERPRINT_KERNEL_VERSION}-1-x86_64_linux.tar.xz`,
      sha256: '70d239830332e5820aa34dfcb284161cac0429eee25da642830afe04bda717f4',
      archive: 'tar.xz',
      exeName: 'chrome',
    },
  },
})

const WINDOW_SIZES = Object.freeze({
  win32: ['1366,768', '1440,900', '1536,864', '1280,800', '1600,900'],
  darwin: ['1440,900', '1512,982', '1280,800', '1680,1050'],
  linux: ['1366,768', '1440,900', '1600,900', '1280,800'],
})

const PLATFORM_MAP = Object.freeze({ win32: 'windows', darwin: 'macos', linux: 'linux' })
const PLATFORM_VERSION = Object.freeze({ win32: '10.0.19045', darwin: '15.0.0', linux: '' })

export function randomFingerprintSeed() {
  // Positive 32-bit integer in [100_000_000, 2_147_483_647]
  return 100_000_000 + (randomBytes(4).readUInt32BE(0) % 2_000_000_000)
}

export function defaultFingerprintConfig(platform = process.platform) {
  const sizes = WINDOW_SIZES[platform] ?? WINDOW_SIZES.win32
  const idx = randomBytes(1)[0] % sizes.length
  return {
    seed: randomFingerprintSeed(),
    platform: PLATFORM_MAP[platform] ?? 'windows',
    platformVersion: PLATFORM_VERSION[platform] ?? '',
    brand: 'Chrome',
    brandVersion: FINGERPRINT_KERNEL_VERSION,
    windowSize: sizes[idx],
  }
}

export function checkFingerprintConfig(input, platform = process.platform) {
  const base = defaultFingerprintConfig(platform)
  if (!input || typeof input !== 'object') return base
  const seed = Number.isInteger(input.seed) && input.seed > 0 ? input.seed : base.seed
  const windowSize = typeof input.windowSize === 'string' && /^\d{3,4},\d{3,4}$/.test(input.windowSize) ? input.windowSize : base.windowSize
  // Never allow cross-OS spoofing (causes CreepJS font/CSS/TLS contradictions)
  return {
    seed,
    platform: base.platform,
    platformVersion: base.platformVersion,
    brand: 'Chrome',
    brandVersion: typeof input.brandVersion === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(input.brandVersion) ? input.brandVersion : FINGERPRINT_KERNEL_VERSION,
    windowSize,
  }
}

function kernelsRoot(home) {
  const local = desktopSession()?.localAppData ?? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  return join(local ? join(local, 'linxiq') : home, 'kernels', `fingerprint-chromium-${FINGERPRINT_KERNEL_VERSION}`)
}

function findFileRecursive(dir, fileName, maxDepth = 3) {
  if (maxDepth < 0 || !existsSync(dir)) return null
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) return full
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const hit = findFileRecursive(join(dir, entry.name), fileName, maxDepth - 1)
      if (hit) return hit
    }
  }
  return null
}

/** Locate the verified fingerprint-chromium executable if installed on this computer. */
export function findFingerprintKernel(home = '') {
  const envExe = process.env.LINXIQ_FINGERPRINT_CHROME
  if (envExe && existsSync(envExe)) return envExe
  const asset = KERNEL_MANIFEST.assets[process.platform]
  if (!asset) return null
  const roots = [
    kernelsRoot(home),
    ...(home ? [join(home, 'kernels', `fingerprint-chromium-${FINGERPRINT_KERNEL_VERSION}`)] : []),
  ]
  for (const root of roots) {
    if (process.platform === 'darwin') {
      const direct = join(root, asset.exeName)
      if (existsSync(direct)) return direct
    } else {
      const found = findFileRecursive(root, asset.exeName, 3)
      if (found) return found
    }
  }
  return null
}

/** Safe low-RAM + C++ fingerprint launch flags (never uses --disable-gpu, --single-process, or --host-resolver-rules). */
export function fingerprintLaunchArgs({ fingerprint, geo, display = 'visible', maxV8HeapMb = 384, windowBounds } = {}) {
  const fp = checkFingerprintConfig(fingerprint)
  const heap = Number.isInteger(maxV8HeapMb) && maxV8HeapMb >= 128 && maxV8HeapMb <= 4096 ? maxV8HeapMb : 384
  const hasSavedSize = windowBounds && Number.isFinite(windowBounds.width) && Number.isFinite(windowBounds.height)
    && windowBounds.width >= 200 && windowBounds.height >= 150
  const sizeArg = hasSavedSize ? `${Math.round(windowBounds.width)},${Math.round(windowBounds.height)}` : fp.windowSize
  const args = [
    '--disable-background-networking',
    // Keep cloud-agent pages running when their window is occluded or idle.
    // These flags affect only the dedicated Agent fingerprint process.
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=TabGroupsSaveV2,TabGroupsSaveUIUpdate,TabGroupSyncServiceDesktopMigration',
    '--disk-cache-size=10485760',
    '--media-cache-size=10485760',
    `--js-flags=--max-old-space-size=${heap}`,
    `--fingerprint=${fp.seed}`,
    `--fingerprint-platform=${fp.platform}`,
    ...(fp.platformVersion ? [`--fingerprint-platform-version=${fp.platformVersion}`] : []),
    `--fingerprint-brand=${fp.brand}`,
    `--fingerprint-brand-version=${fp.brandVersion}`,
    `--window-size=${sizeArg}`,
  ]
  if (display !== 'headless' && windowBounds && Number.isFinite(windowBounds.left) && Number.isFinite(windowBounds.top)) {
    args.push(`--window-position=${Math.round(windowBounds.left)},${Math.round(windowBounds.top)}`)
  }
  if (geo?.timezone) args.push(`--timezone=${geo.timezone}`)
  if (geo?.lang) args.push(`--lang=${geo.lang}`)
  if (geo?.acceptLanguage) {
    // Chromium's --accept-lang expects plain language tags (e.g. "en-US,en") and adds ;q= weights itself.
    const cleanAcceptLang = String(geo.acceptLanguage)
      .split(',')
      .map(part => part.split(';')[0].trim())
      .filter(Boolean)
      .join(',')
    if (cleanAcceptLang) args.push(`--accept-lang=${cleanAcceptLang}`)
  }
  if (display === 'headless') args.push('--headless=new')
  return args
}

function runCommand(file, args, timeout = 300_000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || stdout || error.message).trim()))
      else resolve(String(stdout ?? ''))
    })
  })
}

/** Download and extract the pinned fingerprint-chromium kernel on demand (Win32 / Linux). */
export async function ensureFingerprintKernel(home = '', { log = () => {} } = {}) {
  const existing = findFingerprintKernel(home)
  if (existing) return existing
  const asset = KERNEL_MANIFEST.assets[process.platform]
  if (!asset || asset.archive === 'dmg') {
    throw Object.assign(new Error(`请先安装指纹内核 ${FINGERPRINT_KERNEL_VERSION} 或设置 LINXIQ_FINGERPRINT_CHROME`), { code: 'KERNEL_INSTALL_MANUAL' })
  }
  const dest = kernelsRoot(home)
  mkdirSync(dest, { recursive: true })
  const archivePath = join(dest, `kernel.${asset.archive}`)
  log(`browsers: downloading pinned fingerprint-chromium ${FINGERPRINT_KERNEL_VERSION}...`)
  await fetchPinned(asset, archivePath, (url, file) =>
    runCommand(process.platform === 'win32' ? 'curl.exe' : 'curl', ['-L', '--fail', '--retry', '3', '-o', file, url], 300_000))
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
  await runCommand(tar, ['-xf', archivePath, '-C', dest], 120_000)
  const exe = findFingerprintKernel(home)
  if (!exe) throw new Error('指纹内核解压后未找到可执行文件')
  log(`browsers: fingerprint-chromium ${FINGERPRINT_KERNEL_VERSION} ready at ${exe}`)
  return exe
}
