/** The version-pinned desktop driver (Cua) installed for this linxiq runtime, under its home (DSH_HOME). */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const DEVICE_DRIVER_VERSIONS = Object.freeze({ desktop: '0.38.0' })
export const deviceDriverDirectory = (env = process.env) => resolve(env.DSH_HOME || join(homedir(), '.dsh'), 'device-drivers')

/**
 * The driver an installed linxiq carries beside its runtime (LINXIQ_BUNDLED_DRIVERS, set by main.mjs: a Mac's
 * linxiq.app has it in Contents/Resources/drivers, macos/bundle.sh): the pinned version only.
 */
export function bundledDeviceDriver(env = process.env) {
  const dir = env.LINXIQ_BUNDLED_DRIVERS
  if (typeof dir !== 'string' || !dir || !isAbsolute(dir)) return {}
  const sdk = join(dir, 'node_modules', '@trycua', 'cua-driver')
  try {
    if (JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')).version !== DEVICE_DRIVER_VERSIONS.desktop) return {}
    const desktop = join(sdk, 'dist', 'index.js')
    return statSync(desktop).isFile() ? { desktop, desktopVersion: DEVICE_DRIVER_VERSIONS.desktop, bundled: true } : {}
  } catch { return {} }
}

/**
 * The desktop driver to run: the one linxiq carries (bundledDeviceDriver), else the one installed under its home
 * (`linxiq drivers`; the Windows installer puts its own there). Invalid, partial, foreign-platform or removed
 * installations are never executed.
 */
export function managedDeviceDrivers(env = process.env, { platform = process.platform, arch = process.arch } = {}) {
  const bundled = bundledDeviceDriver(env)
  if (bundled.desktop) return bundled
  const root = deviceDriverDirectory(env)
  let manifest
  try { manifest = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8')) } catch { return {} }
  if (manifest?.version !== 1 || manifest.platform !== platform || manifest.arch !== arch ||
      manifest.desktopVersion !== DEVICE_DRIVER_VERSIONS.desktop ||
      typeof manifest.bundle !== 'string' || !/^install-[A-Za-z0-9_-]+$/.test(manifest.bundle)) return {}
  const bundle = resolve(root, manifest.bundle)
  const executable = path => {
    if (typeof path !== 'string' || !path || isAbsolute(path)) return undefined
    const full = resolve(bundle, path), child = relative(bundle, full)
    if (!child || child.startsWith('..') || isAbsolute(child) || !existsSync(full)) return undefined
    try { return statSync(full).isFile() ? full : undefined } catch { return undefined }
  }
  const desktop = executable(manifest.desktop)
  return desktop ? { desktop, desktopVersion: manifest.desktopVersion } : {}
}
