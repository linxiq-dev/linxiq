/** Provision the version-pinned desktop driver (Cua) of this linxiq runtime without running package build scripts. */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEVICE_DRIVER_VERSIONS, deviceDriverDirectory, managedDeviceDrivers } from './drivers.js'
import { transaction } from '../../../core/sdk/gateway/transaction.js'
import { writeJson } from '../../../core/sdk/gateway/storage.js'
import { packageManagerInvocation } from '../../../scripts/lib/package-manager.mjs'

const files = fileURLToPath(new URL('./driver-deps', import.meta.url))
const regularFile = file => { try { return typeof file === 'string' && statSync(file).isFile() } catch { return false } }

function invoke(command, args, { cwd, env, shell = false, capture = false, timeout = 600_000 } = {}) {
  const result = spawnSync(command, args, { cwd, env, shell, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', timeout })
  if (result.error || result.status !== 0) throw new Error(`${basename(command)} failed${result.error ? `: ${result.error.message}` : ` with exit code ${result.status}`}`)
  return result.stdout?.trim() || ''
}

/** Injection of run and platform is for isolated tests; the CLI uses real defaults. */
export async function installManagedDeviceDrivers({ home, files: manifests = files, env = process.env, platform = process.platform, arch = process.arch, musl = platform === 'linux' && !process.report?.getReport?.()?.header?.glibcVersionRuntime, run = invoke } = {}) {
  if (!home) throw new Error('A data directory is required for the desktop driver')
  if (!['win32', 'darwin', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch) || platform === 'linux' && musl) throw new Error(`No desktop driver for ${platform}/${arch}${musl ? ' (musl)' : ''}`)
  const scopedEnv = { ...env, DSH_HOME: home }, root = deviceDriverDirectory(scopedEnv)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return transaction(join(root, 'install'), async () => {
    const prior = managedDeviceDrivers(scopedEnv, { platform, arch })
    const verifyVersion = desktop => {
      // Import the actual platform-specific native module before publishing it.
      const probe = `import { readFileSync } from 'node:fs'; import { dirname, join } from 'node:path'; import { pathToFileURL } from 'node:url'; const file = process.argv[1]; const pkg = JSON.parse(readFileSync(join(dirname(dirname(file)), 'package.json'), 'utf8')); const sdk = await import(pathToFileURL(file).href); if (!sdk.CuaDriver) throw new Error('CuaDriver export missing'); process.stdout.write('cua-driver ' + pkg.version);`
      const version = run(process.execPath, ['--input-type=module', '-e', probe, desktop], { env: scopedEnv, capture: true })
      if (version !== `cua-driver ${DEVICE_DRIVER_VERSIONS.desktop}`) throw new Error(`Unexpected Cua SDK version: ${version || 'no output'}`)
    }
    if (prior.desktop) {
      let valid = false
      try { verifyVersion(prior.desktop); valid = true } catch { console.log('The installed desktop driver needs repair; preparing a replacement.') }
      if (valid) { console.log('Reusing the installed desktop driver.'); return { ...prior, reused: true } }
    }
    const metadata = JSON.parse(readFileSync(join(manifests, 'package.json'), 'utf8'))
    if (metadata.dependencies?.['@trycua/cua-driver'] !== DEVICE_DRIVER_VERSIONS.desktop) throw new Error('Driver package versions do not match runtime support')
    const stage = mkdtempSync(join(root, 'install-')); let published = false
    try {
      for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(manifests, name), join(stage, name))
      const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund']
      const npmEnv = { ...scopedEnv }
      // pnpm/npm can inject project and global selectors into nested scripts.
      // Keep the install confined to the staging project, independent of the caller.
      for (const key of Object.keys(npmEnv)) if (/^npm_config_(?:prefix|global|location|workspace|workspaces|include_workspace_root)$/i.test(key)) delete npmEnv[key]
      const manager = packageManagerInvocation('npm', args, { env: npmEnv, platform })
      console.log(`Installing the desktop driver: Cua Driver ${DEVICE_DRIVER_VERSIONS.desktop}.`)
      run(manager.command, manager.args, { cwd: stage, env: npmEnv, shell: manager.shell })
      const desktop = join(stage, 'node_modules', '@trycua', 'cua-driver', 'dist', 'index.js')
      if (!regularFile(desktop)) throw new Error('The pinned driver package did not contain the Cua SDK for this platform')
      verifyVersion(desktop)
      writeJson(join(root, 'current.json'), { version: 1, platform, arch, bundle: basename(stage), desktopVersion: DEVICE_DRIVER_VERSIONS.desktop, desktop: relative(stage, desktop) })
      published = true
      return { desktop, reused: false }
    } finally { if (!published) rmSync(stage, { recursive: true, force: true }) }
  })
}
