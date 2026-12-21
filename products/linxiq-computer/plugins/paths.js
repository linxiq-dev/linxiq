/**
 * Lightweight shared plugin directory and storage path resolution helpers.
 * Kept separate from host.js/bridge.js so agent-runtime/keeper-main.mjs stays small and self-contained.
 */
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pluginOwnerError } from './hints.js'
import { shortFolder } from './runner.js'

/** Read-only lookup of one account's plugin directory, without mutating legacy folder layout. */
export function resolveAccountFolder(home, scope) {
  const short = join(home, 'plugins', scope.slice(0, 20)), long = join(home, 'plugins', scope)
  if (existsSync(short) || !existsSync(long)) return short
  return long
}

export function pluginStorage(directory, key, { publisher, usesLegacyPaths }, explicitConfig, { create = true } = {}) {
  if (typeof publisher !== 'string' || !/^[0-9a-f]{64}$/.test(publisher) || typeof usesLegacyPaths !== 'boolean') {
    throw pluginOwnerError('PLUGIN_INTEGRITY')
  }
  if (usesLegacyPaths) return { home: join(directory, 'data', key), configFile: explicitConfig ?? join(directory, 'config', key + '.json') }

  const shortPub = publisher.slice(0, 20)
  const legacyProfile = join(directory, 'publishers', publisher, key)
  const shortProfile = join(directory, 'publishers', shortPub, key)
  const useLegacyPub = existsSync(legacyProfile) && !existsSync(shortProfile)
  const pubSegment = useLegacyPub ? publisher : shortPub

  let profile = directory
  if (process.platform === 'win32' && !useLegacyPub && join(directory, 'publishers', pubSegment, key, 'data').length > 220) {
    const shortBase = shortFolder('dat', directory, publisher, key)
    if (shortBase.length + 20 < join(directory, 'publishers', pubSegment, key).length) {
      if (create) mkdirSync(shortBase, { recursive: true, mode: 0o700 })
      if (existsSync(shortBase) && !lstatSync(shortBase).isDirectory()) throw pluginOwnerError('PLUGIN_INTEGRITY')
      profile = shortBase
    }
  }
  if (profile === directory) {
    for (const part of ['publishers', pubSegment, key]) {
      profile = join(profile, part)
      if (create) {
        try { mkdirSync(profile, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      if (existsSync(profile) && !lstatSync(profile).isDirectory()) throw pluginOwnerError('PLUGIN_INTEGRITY')
    }
  }
  const home = join(profile, 'data'), configFile = explicitConfig ?? join(profile, 'config.json')
  try {
    if (!lstatSync(home).isDirectory()) throw pluginOwnerError('PLUGIN_INTEGRITY')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!explicitConfig) {
    try {
      const config = lstatSync(configFile)
      if (!config.isFile() || config.nlink !== 1) throw pluginOwnerError('PLUGIN_INTEGRITY')
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return { home, configFile }
}
