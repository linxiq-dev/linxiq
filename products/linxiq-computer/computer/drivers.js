/** The version-pinned desktop driver (Cua) installed for this linxiq runtime, under its home (DSH_HOME). */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const DEVICE_DRIVER_VERSIONS = Object.freeze({ desktop: '0.38.0' })
export const deviceDriverDirectory = (env = process.env) => resolve(env.DSH_HOME || join(homedir(), '.dsh'), 'device-drivers')

/** Invalid, partial, foreign-platform or removed installations are never executed. */
export function managedDeviceDrivers(env = process.env, { platform = process.platform, arch = process.arch } = {}) {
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
