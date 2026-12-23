import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  opendirSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { desktopSpawn } from '../../../core/sdk/desktop/spawn.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { memoryOf } from './memory.js'
import { pluginOwnerError } from './hints.js'
import { LXP_MAX_BYTES, MAX_PACKAGE_ENTRIES, METADATA_BYTES, PACKAGE_BYTES, SIGNATURE_FILE, decodeLxp, isRetiredPluginId, lxpBlocks, packagePath } from './lxp.js'

const LEGACY_PACKAGE_BYTES = 32 * 1024 * 1024
const MAX_TOOLS = 256
const MAX_PENDING = 64
/** A resident plugin's, whose calls may each wait for minutes. */
const MAX_PENDING_RESIDENT = 256
/** The longest a tool of a resident plugin may take: what a controller waits for a call (eleven minutes) less a margin. */
const MAX_TOOL_MS = 600_000
const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/
const KEY_ID = /^[A-Za-z0-9_-]{1,128}$/
const SHA256 = /^[a-f0-9]{64}$/
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const PLATFORMS = new Set(['win32-x64', 'win32-arm64', 'win32-ia32', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'])
const PLATFORM = `${process.platform}-${process.arch}`
const NODE_ENTRIES = new Set(['.js', '.cjs', '.mjs'])
const PROTOCOL = '2025-06-18'
const PROTOCOL_VERSIONS = new Set(['2025-03-26', PROTOCOL, '2025-11-25'])
const SHORT_HASH_LEN = 20
const WIN_MAX_PATH = 259
const WIN_MAX_DIR = 247
const WIN_INLINE_PACKAGES_LIMIT = 170
const decoder = new TextDecoder('utf-8', { fatal: true })

function checkWindowsExecutablePaths(executable, workingDir, platform = process.platform) {
  if (platform !== 'win32') return
  if (executable.length >= WIN_MAX_PATH || dirname(executable).length >= WIN_MAX_DIR || workingDir.length >= WIN_MAX_DIR) {
    throw fail(
      'PLUGIN_PATH_TOO_LONG',
      `Plugin path exceeds Windows MAX_PATH (${WIN_MAX_PATH} chars): entry=${executable.length}, cwd=${workingDir.length}`,
    )
  }
}

function checkWindowsPackagePaths(target, files, entry, platform = process.platform) {
  if (platform !== 'win32') return
  let longest = join(target, SIGNATURE_FILE).length
  for (const name of files.keys()) {
    const len = join(target, name).length
    if (len > longest) longest = len
  }
  const entryPath = join(target, entry)
  if (longest >= WIN_MAX_PATH || entryPath.length >= WIN_MAX_PATH || dirname(entryPath).length >= WIN_MAX_DIR) {
    throw fail(
      'PLUGIN_PATH_TOO_LONG',
      `Installed plugin path exceeds Windows MAX_PATH (${WIN_MAX_PATH} chars): max=${longest}, entry=${entryPath.length}`,
    )
  }
}

/**
 * A short folder for what a deep linxiq home leaves no room for in a Windows path. It is kept like the home itself:
 * never the system's temporary folder, which Windows empties by itself.
 */
export const shortFolder = (kind, ...of) => join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'lxq', kind, hash(of.join('\0')).slice(0, 16))

/** Where a store keeps its packages; made by the first installation. */
function packagesRoot(root, platform = process.platform) {
  const inline = join(root, 'packages')
  if (platform === 'win32' && inline.length > WIN_INLINE_PACKAGES_LIMIT && !existsSync(inline)) {
    const short = shortFolder('pkg', root)
    if (short.length + 20 < inline.length) return short
  }
  return inline
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = (code, message) => Object.assign(new Error(message), { code })

function rejectRetired(id) {
  if (isRetiredPluginId(id)) throw pluginOwnerError('PLUGIN_RETIRED')
}

function checkId(id) {
  if (!matches(id, PLUGIN_ID) || !packagePath(id)) throw new Error('Invalid plugin id')
  return id
}

function validateManifest(manifest) {
  if (!object(manifest) || ![1, 2].includes(manifest.manifestVersion)) throw new Error('Invalid plugin manifest version')
  const modern = manifest.manifestVersion === 2
  checkId(manifest.id)
  rejectRetired(manifest.id)
  if (!matches(manifest.version, VERSION) || manifest.version.length > 100 || !packagePath(manifest.entry)) {
    throw new Error('Invalid plugin version or entry')
  }
  const runtime = modern ? manifest.runtime : 'node'
  const extension = extname(manifest.entry)
  const script = NODE_ENTRIES.has(extension)
  // A program of its own: an .exe on Windows, an executable file of any other name on a Mac or Linux.
  if (!['node', 'mcp', 'native'].includes(runtime) || (runtime === 'node' && !script) || (runtime === 'native' && script)) {
    throw new Error('Invalid plugin runtime or entry')
  }
  if (modern) {
    const { platforms, title, resources, settings, resident } = manifest
    if (!Array.isArray(platforms) || !platforms.length || platforms.some(platform => !PLATFORMS.has(platform)) ||
        new Set(platforms).size !== platforms.length || (!script && !platforms.every(platform => platform.startsWith('win32-') === (extension === '.exe')))) {
      throw new Error('Invalid plugin platform declarations')
    }
    if ((title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 128 || /[\u0000-\u001f]/.test(title))) ||
        (resources !== undefined && typeof resources !== 'boolean') ||
        (settings !== undefined && typeof settings !== 'boolean')) throw new Error('Invalid plugin title, resources or settings declaration')
    // Kept running by linxiq itself (residents.js). Its events go through linxiq/<name> requests, not through routes.
    if (resident !== undefined && (!object(resident) || Object.keys(resident).some(field => field !== 'memoryMb') ||
        !Number.isSafeInteger(resident.memoryMb) || resident.memoryMb < 32 || resident.memoryMb > 4096 || manifest.events?.length !== 0)) {
      throw new Error('Invalid resident plugin declaration')
    }
  }
  if (!Array.isArray(manifest.tools) || manifest.tools.length > MAX_TOOLS ||
      !manifest.tools.every(tool => object(tool) && matches(tool.name, NAME) && matches(tool.scope, NAME) &&
        ['read', 'write'].includes(tool.effect)) || new Set(manifest.tools.map(tool => tool.name)).size !== manifest.tools.length) {
    throw new Error('Invalid plugin manifest tools')
  }
  if (modern) {
    const draftTools = new Set(manifest.tools.filter(tool => tool.effect === 'write' && tool.approval === 'draft').map(tool => tool.name))
    if (manifest.tools.some(tool => (tool.prepares !== undefined && (tool.effect !== 'read' || !draftTools.has(tool.prepares))) ||
      (tool.approval !== undefined && (tool.effect !== 'write' || !['draft', 'each'].includes(tool.approval))))) {
      throw new Error('Invalid plugin preparation or approval metadata')
    }
    if (manifest.tools.some(({ timeoutMs }) => timeoutMs !== undefined &&
      (!manifest.resident || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MAX_TOOL_MS))) {
      throw new Error('Invalid plugin tool time limit')
    }
  }
  if (!Array.isArray(manifest.events) || manifest.events.length > MAX_TOOLS ||
      !manifest.events.every(event => matches(event, NAME)) || new Set(manifest.events).size !== manifest.events.length) {
    throw new Error('Invalid plugin manifest events')
  }
  return manifest
}

/** Whether the entry is a program the system starts itself, not a script for linxiq's Node. */
const isNative = manifest => manifest.manifestVersion === 2 && !NODE_ENTRIES.has(extname(manifest.entry))

function checkPlatform(manifest) {
  if (manifest.manifestVersion === 2 && !manifest.platforms.includes(PLATFORM)) {
    throw fail('PLUGIN_PLATFORM_UNSUPPORTED', `Plugin is not available on ${PLATFORM}`)
  }
}

function directoryPath(path, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw new Error('Plugin path must be a directory without links')
  return realpathSync(path)
}

function plainFile(path, limit, original = lstatSync(path)) {
  if (!original.isFile() || original.nlink !== 1 || original.size > limit) throw new Error('Invalid plugin file or size limit exceeded')
  const handle = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const actual = fstatSync(handle)
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== original.dev || actual.ino !== original.ino || actual.size !== original.size) {
      throw new Error('Plugin file changed while reading')
    }
    const buffer = Buffer.alloc(actual.size + 1)
    let offset = 0
    while (offset <= actual.size) {
      const count = readSync(handle, buffer, offset, buffer.length - offset, null)
      if (!count) break
      offset += count
    }
    if (offset !== actual.size) throw new Error('Plugin file changed while reading')
    return buffer.subarray(0, offset)
  } finally {
    closeSync(handle)
  }
}

function json(buffer) {
  return JSON.parse(decoder.decode(buffer))
}

function readDirectory(source) {
  const root = directoryPath(source)
  const files = new Map()
  const names = new Set()
  let bytes = 0
  let signature
  function walk(directory, prefix = '') {
    const before = files.size
    const listing = opendirSync(directory)
    try {
      for (let next = listing.readSync(); next; next = listing.readSync()) {
        const path = prefix + next.name
        const canonical = path.toLowerCase()
        if (!packagePath(path) || names.has(canonical) || names.size >= MAX_PACKAGE_ENTRIES) {
          throw new Error('Invalid, conflicting, or excessive plugin paths')
        }
        names.add(canonical)
        const absolute = join(directory, next.name)
        const stat = lstatSync(absolute)
        if (path === SIGNATURE_FILE) {
          signature = plainFile(absolute, METADATA_BYTES, stat)
        } else if (stat.isDirectory()) {
          walk(absolute, path + '/')
        } else {
          const limit = path === 'plugin.json' ? METADATA_BYTES : PACKAGE_BYTES
          const data = plainFile(absolute, Math.min(limit, PACKAGE_BYTES - bytes), stat)
          bytes += data.length
          files.set(path, data)
        }
      }
    } finally { listing.closeSync() }
    if (prefix && files.size === before) throw new Error('Plugin package contains an empty directory')
  }
  walk(root)
  return { ...packageContents(files, signature, root), pathCount: names.size }
}

function packageContents(files, signature, root) {
  if (!files.has('plugin.json')) throw new Error('Plugin package needs plugin.json')
  const manifest = validateManifest(json(files.get('plugin.json')))
  if (!files.has(manifest.entry)) throw new Error('Plugin entry is missing from the package')
  if (manifest.manifestVersion === 1 && [...files.values()].reduce((size, data) => size + data.length, 0) > LEGACY_PACKAGE_BYTES) {
    throw new Error('Plugin package exceeds the version 1 size limit')
  }
  const inventory = [...files.keys()].sort().map(path => ({ path, sha256: hash(files.get(path)) }))
  return { manifest, root, files, inventory, signature }
}

function readPackage(source) {
  const stat = lstatSync(source)
  if (stat.isDirectory()) return readDirectory(source)
  if (extname(source).toLowerCase() !== '.lxp') throw new Error('Plugin source must be a package directory or .lxp file')
  const files = decodeLxp(plainFile(source, LXP_MAX_BYTES, stat))
  const signature = files.get(SIGNATURE_FILE)
  files.delete(SIGNATURE_FILE)
  return packageContents(files, signature)
}

function futurePath(path) {
  try { return realpathSync(path) } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error
    return join(futurePath(dirname(path)), basename(path))
  }
}

function inside(root, path) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

function signaturePayload(keyId, files) {
  return Buffer.from(JSON.stringify({ formatVersion: 1, keyId, files }), 'utf8')
}

/** Sign the exact portable file inventory. The caller owns the private release key. */
export function signPlugin(sourceDir, keyId, privateKeyPem) {
  if (!matches(keyId, KEY_ID)) throw new Error('Invalid plugin signing key id')
  const key = createPrivateKey(privateKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Plugin signing requires an Ed25519 private key')
  const { root, inventory, manifest, signature: prior, pathCount } = readDirectory(sourceDir)
  if (!prior && pathCount >= MAX_PACKAGE_ENTRIES) throw new Error('Plugin package contains too many paths to add its signature')
  const signature = sign(null, signaturePayload(keyId, inventory), key).toString('base64')
  const envelope = Buffer.from(JSON.stringify({ formatVersion: 1, keyId, files: inventory, signature }) + '\n')
  if (envelope.length > METADATA_BYTES) throw new Error('Plugin signature exceeds its size limit')
  writeFileAtomic(join(root, SIGNATURE_FILE), envelope)
  return manifest
}

/** Package a signed directory for offline distribution. Installation always verifies the signature again. */
export function packPlugin(sourceDir, outputFile) {
  const pack = readDirectory(resolve(sourceDir))
  const { files, signature, manifest, root } = pack
  readSignature(pack)
  const output = resolve(outputFile)
  if (extname(output).toLowerCase() !== '.lxp') throw new Error('Plugin package output must end in .lxp')
  const target = join(futurePath(dirname(output)), basename(output))
  if (inside(root, target)) throw new Error('Keep the .lxp output outside the signed plugin directory')
  files.set(SIGNATURE_FILE, signature)
  const blocks = lxpBlocks(files)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const handle = openSync(target, 'wx', 0o600)
  try {
    try {
      for (const block of blocks) writeFileSync(handle, block)
      fsyncSync(handle)
    } finally { closeSync(handle) }
  } catch (error) {
    try { unlinkSync(target) } catch { /* Retain the original error. */ }
    throw error
  }
  return manifest
}

function readSignature(pack) {
  if (!pack.signature) throw new Error('Plugin package has no signature')
  const envelope = json(pack.signature)
  if (!object(envelope) || envelope.formatVersion !== 1 || !matches(envelope.keyId, KEY_ID) ||
      !Array.isArray(envelope.files) || !matches(envelope.signature, /^[A-Za-z0-9+/]{86}==$/)) {
    throw new Error('Invalid plugin signature envelope')
  }
  if (JSON.stringify(envelope.files) !== JSON.stringify(pack.inventory)) throw new Error('Plugin signature does not match the file inventory')
  return envelope
}

function verifyPackage(source, keys) {
  const pack = readPackage(source)
  const envelope = readSignature(pack)
  const key = keys.get(envelope.keyId)
  if (!key) throw fail('PLUGIN_UNTRUSTED_SIGNER', 'Untrusted plugin signing key')
  const payload = signaturePayload(envelope.keyId, pack.inventory)
  if (!verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) throw new Error('Invalid plugin package signature')
  // The key ID and files can stay the same across releases signed with different keys.
  const digest = createHash('sha256').update('linxiq-plugin-revision\0').update(payload).update('\0').update(pack.signature).digest('hex')
  return { ...pack, digest, legacyDigest: hash(payload), publisher: hash(key.export({ type: 'spki', format: 'der' })) }
}

/** A package checked against its publisher's public key, on any system: its manifest and the key ID it was signed with. */
export function readPluginPackage(source, publicKeyPem) {
  const key = createPublicKey(publicKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Plugin publishers use Ed25519 keys')
  const pack = readPackage(resolve(source)), { keyId } = readSignature(pack)
  return { manifest: verifyPackage(resolve(source), new Map([[keyId, key]])).manifest, keyId }
}

function archiveHash(pack) {
  const entries = new Map(pack.files).set(SIGNATURE_FILE, pack.signature)
  const digest = createHash('sha256')
  for (const block of lxpBlocks(entries)) digest.update(block)
  return digest.digest('hex')
}

/** Install signed content into immutable revisions and switch the active version atomically. */
export function createPluginStore({ directory, trustedKeys = {} }) {
  const keys = new Map(Object.entries(trustedKeys).map(([keyId, pem]) => {
    if (!matches(keyId, KEY_ID) || !/^-----BEGIN PUBLIC KEY-----\r?\n/.test(String(pem))) {
      throw new Error('Invalid trusted plugin key id or public PEM')
    }
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Trusted plugin keys must be Ed25519 public keys')
    return [keyId, key]
  }))
  const root = directoryPath(resolve(directory), true)
  const packages = packagesRoot(root)
  const states = directoryPath(join(root, 'state'), true)
  const stateFile = id => join(states, `${checkId(id)}.json`)

  function readState(id) {
    directoryPath(states)
    const file = stateFile(id)
    let stat
    try { stat = lstatSync(file) } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    const state = json(plainFile(file, 1024, stat))
    if (!object(state) || (state.legacyPublisher !== undefined && state.legacyPublisher !== null && !matches(state.legacyPublisher, SHA256)) ||
        (state.previous !== null && !matches(state.previous, SHA256)) ||
        (!matches(state.current, SHA256) && !(state.current === null && state.previous === null && matches(state.legacyPublisher, SHA256)))) {
      throw new Error('Invalid plugin activation state')
    }
    return state
  }

  function revision(id, digest) {
    directoryPath(packages)
    const folder = directoryPath(join(packages, checkId(id)))
    const shortPath = join(folder, digest.slice(0, SHORT_HASH_LEN))
    const fullPath = join(folder, digest)
    if (existsSync(shortPath)) return shortPath
    if (existsSync(fullPath)) return fullPath
    return shortPath
  }

  function verifyRevision(id, digest) {
    const pack = verifyPackage(revision(id, digest), keys)
    if (pack.manifest.id !== id || (pack.digest !== digest && pack.legacyDigest !== digest)) {
      throw new Error('Plugin revision does not match activation state')
    }
    return pack
  }

  function currentRevision(id, state) {
    if (!state?.current) return undefined
    try { return verifyRevision(id, state.current) } catch { return undefined }
  }

  function legacyOwner(id, state, current) {
    if (state?.legacyPublisher !== undefined) return state.legacyPublisher
    if (!current) return null
    // The previous layout keyed storage by plugin ID. Keep it only when its recorded
    // revisions can establish a single verified publisher.
    if (state.previous) {
      try { if (verifyRevision(id, state.previous).publisher !== current.publisher) return null } catch { return null }
    }
    return current.publisher
  }

  function mutate(id, change) {
    directoryPath(states)
    const lock = join(states, `${checkId(id)}.lock`)
    try { mkdirSync(lock, { mode: 0o700 }) } catch (error) {
      if (error.code === 'EEXIST') throw fail('PLUGIN_STORE_BUSY', 'Plugin installation is being changed')
      throw error
    }
    try { return change(readState(id)) } finally { rmdirSync(lock) }
  }

  /** Damaged files (a program a virus scanner took away) make room for the same version installed anew. */
  function setAside(folder, target) {
    const aside = join(folder, `.broken-${randomUUID().slice(0, 8)}`)
    renameSync(target, aside)
    // What cannot be deleted now (a file still open on Windows) stays there, under a name nothing looks for.
    try { rmSync(aside, { recursive: true, force: true }) } catch { /* left aside */ }
  }

  function installRevision({ files, signature, manifest, digest }) {
    directoryPath(packages, true)
    const folder = directoryPath(join(packages, manifest.id), true)
    const shortTarget = join(folder, digest.slice(0, SHORT_HASH_LEN))
    const fullTarget = join(folder, digest)
    let target = shortTarget
    for (const candidate of [shortTarget, fullTarget]) {
      try { lstatSync(candidate) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
      let existing
      try { existing = verifyPackage(candidate, keys) } catch { setAside(folder, candidate); continue }
      if (existing.manifest.id === manifest.id && (existing.digest === digest || existing.legacyDigest === digest)) return
      if (candidate === fullTarget) throw new Error('Plugin revision does not match activation state')
      target = fullTarget
    }
    checkWindowsPackagePaths(target, files, manifest.entry)
    const staging = mkdtempSync(join(folder, '.stage-'))
    try {
      for (const [name, data] of files) {
        const path = join(staging, name)
        if (process.platform === 'win32' && path.length >= WIN_MAX_PATH) {
          throw fail('PLUGIN_PATH_TOO_LONG', `Staging plugin path exceeds Windows MAX_PATH (${WIN_MAX_PATH} chars)`)
        }
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(path, data, { flag: 'wx', mode: name === manifest.entry && isNative(manifest) ? 0o700 : 0o600 })
      }
      writeFileSync(join(staging, SIGNATURE_FILE), signature, { flag: 'wx', mode: 0o600 })
      renameSync(staging, target)
    } finally {
      // `staging` was created by mkdtemp directly under this plugin's checked directory.
      rmSync(staging, { recursive: true, force: true })
    }
  }

  function resolvedVersion(id, state, pinLegacy = false) {
    if (!state?.current) return null
    const pack = verifyRevision(id, state.current)
    const { manifest, root, publisher } = pack
    checkPlatform(manifest)
    const legacyPublisher = legacyOwner(id, state, pack)
    if (pinLegacy && state.legacyPublisher === undefined) {
      writeFileAtomic(stateFile(id), JSON.stringify({ ...state, legacyPublisher }))
    }
    return { manifest, root, entry: join(root, manifest.entry), publisher, usesLegacyPaths: legacyPublisher === publisher }
  }

  function resolvePlugin(id, { pinLegacy = false } = {}) {
    rejectRetired(id)
    const state = readState(id)
    if (pinLegacy && state?.current && state.legacyPublisher === undefined) {
      return mutate(id, locked => resolvedVersion(id, locked, true))
    }
    return resolvedVersion(id, state)
  }

  function rollbackRevision(id, state) {
    rejectRetired(id)
    if (!state?.previous) throw new Error('No previous plugin revision')
    const pack = verifyRevision(id, state.previous)
    checkPlatform(pack.manifest)
    const current = currentRevision(id, state)
    if (current && current.publisher !== pack.publisher) throw new Error('Plugin rollback would switch publishers')
    const legacyPublisher = state.legacyPublisher === undefined ? current?.publisher ?? null : state.legacyPublisher
    return { manifest: pack.manifest, legacyPublisher }
  }

  return {
    inspect(source, { receipt = false } = {}) {
      const { manifest, digest } = verifyPackage(resolve(source), keys)
      checkPlatform(manifest)
      return receipt ? { manifest, digest } : manifest
    },
    samePublisher(id, source, expectedDigest) {
      if (isRetiredPluginId(id)) return false
      try {
        const state = readState(id)
        if (!state?.current) return false
        const prior = verifyRevision(id, state.current)
        const next = verifyPackage(resolve(source), keys)
        checkPlatform(next.manifest)
        return next.manifest.id === id && (expectedDigest === undefined || next.digest === expectedDigest) && prior.publisher === next.publisher
      } catch { return false }
    },
    install(source, { expectedId, expectedDigest } = {}) {
      if (expectedId !== undefined) rejectRetired(expectedId)
      const pack = verifyPackage(resolve(source), keys)
      const { manifest, digest } = pack
      rejectRetired(manifest.id)
      checkPlatform(manifest)
      if (expectedId !== undefined && manifest.id !== checkId(expectedId)) throw new Error('Plugin id does not match expected package')
      if (expectedDigest !== undefined && digest !== expectedDigest) throw fail('PLUGIN_SOURCE_CHANGED', 'Plugin source changed after inspection')
      return mutate(manifest.id, state => {
        const previous = currentRevision(manifest.id, state)
        if (previous?.digest === digest) return manifest
        installRevision(pack)
        writeFileAtomic(stateFile(manifest.id), JSON.stringify({ current: digest,
          previous: previous?.publisher === pack.publisher ? state.current : null, legacyPublisher: legacyOwner(manifest.id, state, previous) }))
        return manifest
      })
    },
    list({ onUnavailable } = {}) {
      directoryPath(states)
      const installed = []
      for (const file of readdirSync(states).sort()) {
        if (extname(file) !== '.json') continue
        const id = basename(file, '.json')
        if (!matches(id, PLUGIN_ID) || !packagePath(id) || isRetiredPluginId(id)) continue
        try {
          const plugin = resolvePlugin(id)
          if (plugin) installed.push(plugin.manifest)
        } catch (error) {
          const code = error.code === 'PLUGIN_UNTRUSTED_SIGNER' ? error.code : 'PLUGIN_INVALID_REVISION'
          onUnavailable?.(id, { code })
        }
      }
      return installed
    },
    matchesArchive(id, sha256) {
      if (!matches(sha256, SHA256) || isRetiredPluginId(id)) return false
      try {
        const state = readState(id)
        if (!state?.current) return false
        const pack = verifyRevision(id, state.current)
        checkPlatform(pack.manifest)
        return archiveHash(pack) === sha256
      } catch { return false }
    },
    canRollback(id) {
      if (isRetiredPluginId(id)) return false
      try { rollbackRevision(id, readState(id)); return true } catch { return false }
    },
    remove(id) {
      return mutate(id, state => {
        if (!state?.current) return false
        const legacyPublisher = legacyOwner(id, state, currentRevision(id, state))
        if (legacyPublisher) writeFileAtomic(stateFile(id), JSON.stringify({ current: null, previous: null, legacyPublisher }))
        else unlinkSync(stateFile(id))
        return true
      })
    },
    rollback(id) {
      rejectRetired(id)
      return mutate(id, state => {
        const { manifest, legacyPublisher } = rollbackRevision(id, state)
        writeFileAtomic(stateFile(id), JSON.stringify({ current: state.previous, previous: state.current, legacyPublisher }))
        return manifest
      })
    },
    resolve: resolvePlugin,
  }
}

/** The methods linxiq and a resident plugin ask each other by. */
const OURS = 'linxiq/'
const rpcId = value => (typeof value === 'string' && value.length <= 256) || Number.isSafeInteger(value)
const field = (value, limit) => typeof value === 'string' && value.length > 0 &&
  value.length <= limit && !/[\u0000-\u001f]/.test(value)
const cancelled = () => fail('PLUGIN_CANCELLED', 'Plugin call was cancelled')

function normalizedEvent(params, allowEvents, modern) {
  if (!object(params) || !allowEvents.has(params.name)) return null
  const { resourceId, ...event } = params
  if (resourceId !== undefined) {
    if (!modern || !field(resourceId, 256) || (event.chatId !== undefined && event.chatId !== resourceId)) return null
    event.chatId = resourceId
  }
  if (!['eventId', 'accountId', 'chatId'].every(key => field(event[key], 256)) ||
      !matches(event.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/) ||
      !Number.isFinite(Date.parse(event.timestamp)) ||
      (event.senderId !== undefined && !field(event.senderId, 256)) ||
      (event.text !== undefined && (typeof event.text !== 'string' || Buffer.byteLength(event.text) > 16_384)) ||
      !Object.keys(event).every(key => ['eventId', 'name', 'accountId', 'chatId', 'timestamp', 'text', 'senderId'].includes(key))) return null
  return event
}

function snapshotBindings(resources) {
  const keys = new Set()
  if (!Array.isArray(resources) || resources.length > 512) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid plugin resource bindings')
  return resources.map(resource => {
    if (!object(resource) || Object.keys(resource).length !== 3 || !field(resource.accountId, 256) ||
        !field(resource.resourceId, 256) || typeof resource.receiveEvents !== 'boolean') {
      throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid plugin resource binding')
    }
    const { accountId, resourceId, receiveEvents } = resource
    const key = JSON.stringify([accountId, resourceId])
    if (keys.has(key)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Duplicate plugin resource binding')
    keys.add(key)
    return { accountId, resourceId, receiveEvents }
  })
}

function awaitSignal(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled())
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

/**
 * Start a trusted plugin's MCP server. Each child gets its own bounded RPC session.
 *
 * A resident plugin (manifest.resident) is a program of linxiq itself and differs in this: `spawn` starts it as linxiq
 * runs, not in the person's session; its tools may take minutes, and one that takes too long or is cancelled does not
 * end it (a ping every so often tells whether it still answers); it is started again when it holds more memory than
 * its manifest allows; it asks linxiq things with linxiq/<name> requests (`methods`), and linxiq it (ask, tell); and it
 * is told to end, by the end of its stdin, before it is killed.
 */
export function createPluginRunner({
  entry, manifest, home, configFile, verifyEntry, onEvent, onResourceNotification, onStatus, onStderr = () => {}, onExit = () => {}, bindings = [], requestTimeoutMs = 5_000, callTimeoutMs = 30_000,
  resourceTimeoutMs = 15_000, eventTimeoutMs = 15_000, restartBaseMs = 250, restartMaxMs = 30_000, maxLineBytes = 1024 * 1024,
  spawn = desktopSpawn, methods = {}, measure = memoryOf, memoryEveryMs = 30_000, pingEveryMs = 30_000, stopMs = 4_000,
}) {
  validateManifest(manifest)
  checkPlatform(manifest)
  const modern = manifest.manifestVersion === 2
  if (modern && (typeof entry !== 'string' || !isAbsolute(entry) || typeof verifyEntry !== 'function')) {
    throw fail('PLUGIN_INTEGRITY', 'Version 2 plugins require a verified absolute entry')
  }
  const pluginId = manifest.id
  const resident = modern ? manifest.resident : undefined
  const maxPending = resident ? MAX_PENDING_RESIDENT : MAX_PENDING
  const usesResources = modern && manifest.resources === true
  const allowed = new Map(manifest.tools.map(({ name, scope, effect, prepares, approval, timeoutMs }) => [name, { name, scope, effect,
    ...(modern && timeoutMs !== undefined && { timeoutMs }), ...(modern && prepares !== undefined && { prepares }), ...(modern && approval !== undefined && { approval }),
  }]))
  const allowEvents = new Set(manifest.events)
  const executable = resolve(entry)
  const native = isNative(manifest)
  if (native && extname(executable) !== extname(manifest.entry)) throw fail('PLUGIN_INTEGRITY', 'Native plugins require a fixed executable entry')
  const workingDirectory = directoryPath(resolve(home), true)
  const env = {
    ...((process.platform === 'win32' && process.env.SystemRoot) ? { SystemRoot: process.env.SystemRoot } : {}),
    LINXIQ_PLUGIN_HOME: workingDirectory,
    LINXIQ_PLUGIN_CONFIG: configFile ? resolve(configFile) : join(workingDirectory, 'config.json'),
  }
  const limits = [requestTimeoutMs, callTimeoutMs, resourceTimeoutMs, eventTimeoutMs, restartBaseMs, restartMaxMs, memoryEveryMs, pingEveryMs, stopMs]
  if (limits.some(value => !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) ||
      restartMaxMs < restartBaseMs || !Number.isSafeInteger(maxLineBytes) || maxLineBytes < 256 || maxLineBytes > 4 * 1024 * 1024) {
    throw new Error('Invalid plugin runner limits')
  }
  const lifetime = new AbortController()
  const children = new Set()
  let session, retiring, booting, closing, restartTimer, failures = 0, retryAt = 0
  let activeBindings = usesResources ? snapshotBindings(bindings) : []
  let bindingWork = Promise.resolve()

  function status(state, detail = {}) {
    try { Promise.resolve(onStatus?.({ state, pluginId, ...detail })).catch(() => {}) } catch { /* Status does not affect the runner. */ }
  }

  function restart(error) {
    if (lifetime.signal.aborted) return
    const retryInMs = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.min(failures++, 30))
    retryAt = Date.now() + retryInMs
    restartTimer = setTimeout(() => startSession().catch(() => {}), retryInMs)
    restartTimer.unref()
    status('backoff', { code: error.code, reason: error.message, retryInMs })
  }

  /** The end of a session. A `grace` (ms) lets its process end by itself once its stdin closed. */
  function stop(current, error, grace = 0) {
    if (session !== current) return
    session = undefined
    clearTimeout(current.lateTimer)
    clearInterval(current.memoryTimer)
    clearInterval(current.pingTimer)
    for (const asking of current.asked.values()) asking.abort(error)
    for (const request of current.requests.values()) request.reject(error)
    for (const timer of current.events.values()) clearTimeout(timer)
    current.events.clear()
    if (current.child.exitCode === null && current.child.signalCode === null) {
      const { child } = current
      const kill = () => { try { child.kill('SIGKILL') } catch { /* The process may already be exiting. */ } }
      retiring = child
      if (grace) {
        child.stdin.end()
        const timer = setTimeout(kill, grace)
        child.once('exit', () => clearTimeout(timer))
      } else kill()
    }
    if (current.readyAt && Date.now() - current.readyAt >= restartMaxMs) failures = 0
    restart(error)
  }

  /**
   * This process is to end and start anew: it did not answer, answered nonsense, or holds too much memory. A write
   * still running in it is waited for first (no longer than a call may take), and no new one is given to it.
   */
  function retire(current, error, id = Symbol('retired')) {
    if (session !== current) return
    current.late.set(id, error)
    current.lateTimer ??= setTimeout(() => stop(current, error), callTimeoutMs)
    endRetired(current)
  }
  function endRetired(current) {
    const [error] = current.late.values()
    if (!error) { clearTimeout(current.lateTimer); current.lateTimer = undefined; return }
    if (![...current.requests.values()].some(request => request.writes)) stop(current, error)
  }

  function send(current, message, onSend) {
    if (session !== current) throw fail('PLUGIN_UNAVAILABLE', 'Plugin session is unavailable')
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, 'utf8')
    if (bytes.length > maxLineBytes + 1) throw fail('PLUGIN_MESSAGE_LIMIT', 'Plugin message exceeds the size limit')
    if (current.child.stdin.writableLength + bytes.length > maxLineBytes * 4) {
      const error = fail('PLUGIN_MESSAGE_LIMIT', 'Plugin input stopped draining')
      stop(current, error)
      throw error
    }
    onSend?.()
    current.child.stdin.write(bytes)
  }

  /** `writes`: it may change something, so cancelling it leaves its result unknown. `onSend` runs right before it goes out, and may still refuse it. */
  function request(current, method, params, timeoutMs, { signal, onResult, onSend, writes = false } = {}) {
    if (signal?.aborted) return Promise.reject(cancelled())
    if (current.requests.size >= maxPending || writes && current.late.size) return Promise.reject(fail('PLUGIN_BUSY', 'Too many pending plugin calls'))
    const id = ++current.nextId
    return new Promise((resolve, reject) => {
      function finish(settle, value) {
        current.requests.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        settle(value)
        if (current.late.size) endRetired(current)
      }
      const cancel = reason => { try { send(current, { method: 'notifications/cancelled', params: { requestId: id, reason } }) } catch { /* Session is closing. */ } }
      function abort() {
        const error = writes ? fail('PLUGIN_WRITE_UNKNOWN', 'Plugin write was interrupted; its result is unknown') : cancelled()
        finish(reject, error)
        cancel('Cancelled by the caller')
        if (writes && !resident) stop(current, error)
      }
      const timer = setTimeout(() => {
        const error = fail('PLUGIN_TIMEOUT', `Plugin ${method} timed out`)
        finish(reject, error)
        if (resident && current.tools && method !== 'ping') cancel('No answer in time')
        else retire(current, error, id)
      }, timeoutMs)
      current.requests.set(id, {
        writes,
        resolve(value) { onResult?.(value); finish(resolve, value) },
        reject: error => finish(reject, error),
      })
      signal?.addEventListener('abort', abort, { once: true })
      try { send(current, { id, method, ...(params === undefined ? {} : { params }) }, onSend) } catch (error) { finish(reject, error) }
    })
  }

  /** A linxiq/<name> request of a resident plugin. It may take as long as it needs, and ends with the process or a notifications/cancelled. */
  function handleAsked(current, { id, method, params }) {
    const name = method.slice(OURS.length), run = Object.hasOwn(methods, name) ? methods[name] : undefined
    const asking = new AbortController()
    if (id !== undefined) {
      if (!run) { reply(current, id, { error: { code: -32601, message: 'Method not found' } }); return }
      if (current.asked.has(id)) throw fail('PLUGIN_PROTOCOL', 'Plugin reused a pending request id')
      if (current.asked.size >= maxPending) { reply(current, id, { error: { code: -32000, message: 'Too many pending requests' } }); return }
      current.asked.set(id, asking)
    } else if (!run) return
    const done = value => {
      if (id === undefined || current.asked.get(id) !== asking) return
      current.asked.delete(id)
      if (session !== current) return
      try { send(current, { id, ...value }) } catch (error) {
        // Too long, or nothing that can be written: no reason to end the program.
        reply(current, id, { error: { code: -32000, message: error.code === 'PLUGIN_MESSAGE_LIMIT' ? 'The answer is too long for one message' : 'The answer cannot be sent' } })
      }
    }
    // Its own words go back: this program is linxiq's.
    Promise.resolve().then(() => run(params ?? {}, { pluginId, signal: asking.signal })).then(
      result => done({ result: object(result) ? result : { value: result ?? null } }),
      error => done({ error: { code: -32000, message: String(error?.message ?? error).slice(0, 1000), ...(typeof error?.code === 'string' && { data: { code: error.code } }) } }))
  }

  function reply(current, id, value) {
    if (session !== current) return
    try { send(current, { id, ...value }) } catch (error) { stop(current, error) }
  }

  function handlePluginRequest(current, { id, method, params }) {
    if (resident && current.initialized) {
      if (method.startsWith(OURS)) { handleAsked(current, { id, method, params }); return }
      if (method === 'notifications/cancelled' && object(params)) {
        const asking = current.asked.get(params.requestId)
        current.asked.delete(params.requestId)
        asking?.abort(cancelled())
        return
      }
    }
    if (id === undefined) {
      if (!current.initialized || !onResourceNotification) return
      if (method === 'notifications/resources/updated' && object(params) && field(params.uri, 1024)) {
        try { Promise.resolve(onResourceNotification({ method, uri: params.uri })).catch(() => {}) } catch { /* Notification errors do not stop the runner. */ }
      } else if (method === 'notifications/resources/list_changed') {
        try { Promise.resolve(onResourceNotification({ method })).catch(() => {}) } catch { /* Notification errors do not stop the runner. */ }
      }
      return
    }
    const reject = (code, message) => reply(current, id, { error: { code, message } })
    if (method === 'ping') { reply(current, id, { result: {} }); return }
    if (method !== 'plugins/emit') { reject(-32601, 'Method not found'); return }
    const event = normalizedEvent(params, allowEvents, modern)
    if (!current.initialized || (usesResources && !current.bound) || !event || !onEvent) {
      reject(-32602, 'Plugin event is unavailable or invalid')
      return
    }
    if (current.events.has(id)) throw fail('PLUGIN_PROTOCOL', 'Plugin reused a pending request id')
    if (current.events.size >= MAX_PENDING) { reject(-32000, 'Too many pending plugin events'); return }
    function complete(accepted) {
      if (current.events.get(id) !== timer) return
      current.events.delete(id)
      clearTimeout(timer)
      if (accepted) reply(current, id, { result: { accepted: true } })
      else reject(-32000, 'Plugin event was rejected')
    }
    const timer = setTimeout(() => complete(false), eventTimeoutMs)
    current.events.set(id, timer)
    Promise.resolve().then(() => onEvent(event)).then(
      response => complete(response !== false && response?.accepted !== false),
      () => complete(false),
    )
  }

  function receive(current, message) {
    if (!object(message) || message.jsonrpc !== '2.0' || (message.id !== undefined && !rpcId(message.id))) {
      throw fail('PLUGIN_PROTOCOL', 'Invalid plugin JSON-RPC message')
    }
    if (typeof message.method === 'string' && !Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')) {
      handlePluginRequest(current, message)
      return
    }
    const hasResult = Object.hasOwn(message, 'result'), hasError = Object.hasOwn(message, 'error')
    if (message.id === undefined || Object.hasOwn(message, 'method') || hasResult === hasError ||
        (hasError && (!object(message.error) || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string'))) {
      throw fail('PLUGIN_PROTOCOL', 'Invalid plugin JSON-RPC response')
    }
    const request = current.requests.get(message.id)
    // An answer after its time: the process is not stuck after all.
    if (!request && current.late.delete(message.id)) endRetired(current)
    if (hasError) request?.reject(fail('PLUGIN_RPC_ERROR', `Plugin request failed (${message.error.code})`))
    else request?.resolve(message.result)
  }

  function listen(current) {
    const { child } = current
    let pending, length = 0
    const gone = () => stop(current, fail('PLUGIN_UNAVAILABLE', 'Plugin process stopped'))
    function exited() {
      gone()
      if (retiring === child) retiring = undefined
    }
    child.on('error', error => {
      stop(current, fail(error.code === 'NO_SESSION' ? 'NO_SESSION' : 'PLUGIN_UNAVAILABLE',
        error.code === 'NO_SESSION' ? 'No signed-in desktop session is available' : 'Plugin process could not start'))
    })
    child.once('exit', (code, signal) => { try { onExit({ code, signal }) } catch { /* Only a record. */ } exited() })
    child.once('close', exited)
    child.stdin.on('error', gone)
    child.stdout.on('error', gone)
    child.stdout.once('end', gone)
    child.stderr.on('error', gone)
    child.stderr.on('data', chunk => { try { onStderr(chunk) } catch { /* Only a record. */ } })
    child.stdout.on('data', chunk => {
      try {
        let offset = 0
        while (offset < chunk.length && session === current) {
          const newline = chunk.indexOf(10, offset)
          const end = newline === -1 ? chunk.length : newline
          if (length + end - offset > maxLineBytes) throw fail('PLUGIN_MESSAGE_LIMIT', 'Plugin output exceeds the size limit')
          let line = chunk.subarray(offset, end)
          if (length || newline === -1) {
            pending ??= Buffer.allocUnsafe(maxLineBytes)
            line.copy(pending, length)
            length += line.length
            if (newline === -1) break
            line = pending.subarray(0, length)
            length = 0
          }
          offset = newline + 1
          receive(current, json(line))
        }
      } catch (error) {
        stop(current, error.code === 'PLUGIN_MESSAGE_LIMIT' ? error : fail('PLUGIN_PROTOCOL', 'Invalid plugin stdout message'))
      }
    })
  }

  async function listTools(current) {
    const tools = new Map(), cursors = new Set()
    let cursor
    do {
      const page = await request(current, 'tools/list', cursor ? { cursor } : {}, requestTimeoutMs)
      if (!object(page) || !Array.isArray(page.tools) || page.tools.length > MAX_TOOLS) {
        throw fail('PLUGIN_PROTOCOL', 'Invalid plugin tools list')
      }
      for (const tool of page.tools) {
        const declared = object(tool) && allowed.get(tool.name)
        if (!declared || tools.has(tool.name) || !object(tool.inputSchema) || tool.inputSchema.type !== 'object' ||
            (tool.description !== undefined && typeof tool.description !== 'string')) {
          throw fail('PLUGIN_PROTOCOL', 'Plugin declared an unexpected, duplicate or invalid tool')
        }
        tools.set(tool.name, { ...declared, description: tool.description ?? '', inputSchema: tool.inputSchema })
      }
      cursor = page.nextCursor
      if (cursor !== undefined && (!field(cursor, 1024) || cursors.has(cursor) || cursors.size >= MAX_TOOLS)) {
        throw fail('PLUGIN_PROTOCOL', 'Invalid plugin tools cursor')
      }
      cursors.add(cursor)
    } while (cursor !== undefined)
    return tools
  }

  async function discover(current) {
    const initialized = await request(current, 'initialize', {
      protocolVersion: PROTOCOL,
      // How a resident program knows that it runs as one, and what it may ask (an older linxiq runs it like any plugin).
      capabilities: resident ? { experimental: { 'linxiq.com/resident': { memoryMb: resident.memoryMb, methods: Object.keys(methods) } } } : {},
      clientInfo: { name: 'linxiq-plugin-runner', version: '1' },
    }, requestTimeoutMs)
    if (!object(initialized) || !PROTOCOL_VERSIONS.has(initialized.protocolVersion) || !object(initialized.capabilities) ||
        !object(initialized.serverInfo) || typeof initialized.serverInfo.name !== 'string' || typeof initialized.serverInfo.version !== 'string') {
      throw fail('PLUGIN_PROTOCOL', 'Invalid plugin initialization response')
    }
    current.initialized = true
    const resCap = object(initialized.capabilities.resources) ? initialized.capabilities.resources : null
    current.resourceCapabilities = resCap ? {
      ...(resCap.subscribe === true ? { subscribe: true } : {}),
      ...(resCap.listChanged === true ? { listChanged: true } : {}),
    } : null
    send(current, { method: 'notifications/initialized' })
    return listTools(current)
  }

  /** A result of the wrong shape ends the process, like no answer at all. */
  function shaped(current, ok, result, message) {
    if (ok) return result
    const error = fail('PLUGIN_PROTOCOL', message)
    retire(current, error)
    throw error
  }

  async function resourceRequest(current, method, params, options, timeoutMs = requestTimeoutMs) {
    const result = await request(current, method, params, timeoutMs, options)
    return shaped(current, object(result), result, 'Invalid plugin resource response')
  }

  /** Looks after a resident program while it runs: whether it still answers, and the memory it holds. */
  function watch(current) {
    current.pingTimer = setInterval(() => {
      request(current, 'ping', {}, resourceTimeoutMs).catch(() => { /* No answer retires it; any answer is a sign of life. */ })
    }, pingEveryMs).unref()
    let measuring = false
    current.memoryTimer = setInterval(async () => {
      if (measuring || !current.child.pid) return
      measuring = true
      const bytes = await Promise.resolve(measure(current.child.pid)).catch(() => undefined)
      measuring = false
      if (bytes > resident.memoryMb * 1024 * 1024) {
        clearInterval(current.memoryTimer)
        retire(current, fail('PLUGIN_MEMORY', `Plugin holds ${Math.round(bytes / 1024 / 1024)} MB, more than its limit of ${resident.memoryMb} MB`))
      }
    }, memoryEveryMs).unref()
  }

  async function bindResources(current, resources) {
    function accepted(result) { return object(result) && result.ok !== false && result.accepted !== false }
    const result = await resourceRequest(current, 'plugins/bind', { resources }, {
      onResult(value) { if (accepted(value)) current.bound = true },
    })
    if (!accepted(result)) throw fail('PLUGIN_RESOURCE_BIND', 'Plugin refused its resource bindings')
    return result
  }

  async function boot() {
    let current
    try {
      const wait = retryAt - Date.now()
      if (wait > 0) await delay(wait, undefined, { signal: lifetime.signal })
      if (lifetime.signal.aborted) throw lifetime.signal.reason
      if (retiring) throw fail('PLUGIN_STOPPING', 'Previous plugin process has not exited yet')
      status('starting')
      if (verifyEntry) {
        try {
          if (verifyEntry() !== true) throw new Error('Unexpected plugin revision')
        } catch {
          throw fail('PLUGIN_INTEGRITY', 'Plugin revision failed its integrity check')
        }
      }
      if (lifetime.signal.aborted) throw lifetime.signal.reason
      const spawnCwd = native ? dirname(executable) : workingDirectory
      checkWindowsExecutablePaths(executable, spawnCwd)
      const heap = resident ? [`--max-old-space-size=${resident.memoryMb}`] : []
      const child = spawn(native ? executable : process.execPath, native ? [] : [...heap, executable], {
        cwd: spawnCwd, env, exactEnv: true, shell: false,
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, person: true,
      })
      current = { child, requests: new Map(), events: new Map(), asked: new Map(), late: new Map(), nextId: 0 }
      session = current
      const done = new Promise(resolve => child.once('close', resolve))
      children.add(done)
      done.then(() => children.delete(done))
      listen(current)
      const tools = await discover(current)
      if (usesResources) await bindResources(current, activeBindings)
      if (session !== current) throw fail('PLUGIN_UNAVAILABLE', 'Plugin session is unavailable')
      current.tools = tools
      current.readyAt = Date.now()
      if (resident) watch(current)
      status('ready', { tools: structuredClone([...current.tools.values()]), resources: current.resourceCapabilities ? structuredClone(current.resourceCapabilities) : null })
      return current
    } catch (error) {
      if (lifetime.signal.aborted) throw lifetime.signal.reason
      const failure = error.code?.startsWith('PLUGIN_') || error.code === 'NO_SESSION' ? error :
        fail('PLUGIN_UNAVAILABLE', 'Plugin process could not start')
      if (current) stop(current, failure)
      else restart(failure)
      throw failure
    }
  }

  function startSession() {
    if (lifetime.signal.aborted) return Promise.reject(lifetime.signal.reason)
    if (session?.tools) return Promise.resolve(session)
    if (!booting) {
      clearTimeout(restartTimer)
      booting = Promise.resolve().then(boot).finally(() => { booting = undefined })
    }
    return booting
  }

  return {
    async start() {
      const current = await startSession()
      return structuredClone([...current.tools.values()])
    },
    async refreshTools({ signal } = {}) {
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      const tools = await listTools(current)
      if (session !== current) throw fail('PLUGIN_UNAVAILABLE', 'Plugin session is unavailable')
      current.tools = tools
      const list = structuredClone([...current.tools.values()])
      status('ready', { tools: list })
      return list
    },
    async resources(options = {}) {
      const { signal } = options
      const wake = Object.hasOwn(options, 'wake') ? options.wake : false
      if (!usesResources) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not declare resource management')
      if (typeof wake !== 'boolean') throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid plugin wake request')
      if (signal?.aborted) throw cancelled()
      return resourceRequest(await awaitSignal(startSession(), signal), 'plugins/resources', wake ? { wake:true } : {}, { signal }, resourceTimeoutMs)
    },
    async settingsGet(context = {}, { signal } = {}) {
      if (manifest.manifestVersion !== 2 || manifest.settings !== true) {
        throw fail('PLUGIN_SETTINGS_UNAVAILABLE', 'Plugin does not provide a settings page')
      }
      if (!object(context)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid plugin settings context')
      if (signal?.aborted) throw cancelled()
      return resourceRequest(await awaitSignal(startSession(), signal), 'plugins/settings.get', { context }, { signal }, resourceTimeoutMs)
    },
    async settingsSet(change = {}, context = {}, { signal } = {}) {
      if (manifest.manifestVersion !== 2 || manifest.settings !== true) {
        throw fail('PLUGIN_SETTINGS_UNAVAILABLE', 'Plugin does not provide a settings page')
      }
      if (!object(change) || !object(context)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid plugin settings update')
      if (signal?.aborted) throw cancelled()
      return resourceRequest(await awaitSignal(startSession(), signal), 'plugins/settings.set', { change, context }, { signal }, resourceTimeoutMs)
    },
    async bind(resources) {
      if (!usesResources) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not declare resource management')
      const snapshot = snapshotBindings(resources)
      const operation = bindingWork.then(async () => {
        const current = await startSession()
        // What a plugin with its own page decided holds, also when it answers too late and has to start again.
        if (manifest.settings === true) activeBindings = snapshot
        const result = await bindResources(current, snapshot)
        activeBindings = snapshot
        return result
      })
      bindingWork = operation.catch(() => {})
      return operation
    },
    async call(name, args = {}, { caller = 'local', approved = false, signal, requestId, onSend } = {}) {
      const tool = allowed.get(name)
      if (!tool) throw fail('PLUGIN_TOOL_UNAVAILABLE', 'Unknown plugin tool')
      if (tool.effect === 'write' && approved !== true) throw fail('PLUGIN_APPROVAL_REQUIRED', 'Plugin write requires approval')
      if (!object(args) || !field(caller, 256) || (requestId !== undefined && !field(requestId, 256))) {
        throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid plugin call arguments or caller')
      }
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      if (!current.tools.has(name)) throw fail('PLUGIN_TOOL_UNAVAILABLE', 'Plugin tool is unavailable')
      const result = await request(current, 'tools/call', {
        name, arguments: args,
        _meta: { 'linxiq.com/caller': caller, 'linxiq.com/approved': approved === true,
          ...(requestId === undefined ? {} : { 'linxiq.com/requestId': requestId }) },
      }, tool.timeoutMs ?? callTimeoutMs, { signal, onSend, writes: tool.effect === 'write' })
      return shaped(current, object(result) && (Array.isArray(result.content) || result.content === undefined && object(result.structuredContent)) &&
        (result.isError === undefined || typeof result.isError === 'boolean'), result, 'Invalid plugin tool result')
    },
    /** A linxiq/<name> request of linxiq's own to a resident plugin. */
    async ask(name, params = {}, { signal, timeoutMs = callTimeoutMs } = {}) {
      if (!resident) throw fail('PLUGIN_NOT_RESIDENT', 'Only a resident plugin takes requests of linxiq')
      if (!matches(name, NAME) || !object(params)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid request to a plugin')
      if (signal?.aborted) throw cancelled()
      return request(await awaitSignal(startSession(), signal), OURS + name, params, timeoutMs, { signal })
    },
    /** A linxiq/<name> notification to a resident plugin; false while it does not run. */
    tell(name, params = {}) {
      if (!resident || !session?.tools || !matches(name, NAME) || !object(params)) return false
      try { send(session, { method: OURS + name, params }); return true } catch { return false }
    },
    resourceCapabilities() {
      return session?.resourceCapabilities ? structuredClone(session.resourceCapabilities) : null
    },
    async listResources({ cursor, signal } = {}) {
      if (cursor !== undefined && !field(cursor, 1024)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid resource cursor')
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      if (!current.resourceCapabilities) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not support MCP resources')
      const result = await request(current, 'resources/list', cursor ? { cursor } : {}, resourceTimeoutMs, { signal })
      return shaped(current, object(result) && Array.isArray(result.resources), result, 'Invalid plugin resources/list result')
    },
    async listResourceTemplates({ cursor, signal } = {}) {
      if (cursor !== undefined && !field(cursor, 1024)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid resource cursor')
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      if (!current.resourceCapabilities) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not support MCP resources')
      const result = await request(current, 'resources/templates/list', cursor ? { cursor } : {}, resourceTimeoutMs, { signal })
      return shaped(current, object(result) && Array.isArray(result.resourceTemplates), result, 'Invalid plugin resources/templates/list result')
    },
    async readResource(uri, { signal } = {}) {
      if (!field(uri, 1024)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid resource URI')
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      if (!current.resourceCapabilities) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not support MCP resources')
      const result = await request(current, 'resources/read', { uri }, callTimeoutMs, { signal })
      return shaped(current, object(result) && Array.isArray(result.contents), result, 'Invalid plugin resources/read result')
    },
    async subscribeResource(uri, { signal } = {}) {
      if (!field(uri, 1024)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid resource URI')
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      if (!current.resourceCapabilities?.subscribe) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not support MCP resource subscriptions')
      const result = await request(current, 'resources/subscribe', { uri }, resourceTimeoutMs, { signal })
      return shaped(current, object(result), result, 'Invalid plugin resources/subscribe result')
    },
    async unsubscribeResource(uri, { signal } = {}) {
      if (!field(uri, 1024)) throw fail('PLUGIN_INVALID_ARGUMENTS', 'Invalid resource URI')
      if (signal?.aborted) throw cancelled()
      const current = await awaitSignal(startSession(), signal)
      if (!current.resourceCapabilities?.subscribe) throw fail('PLUGIN_RESOURCE_UNAVAILABLE', 'Plugin does not support MCP resource subscriptions')
      const result = await request(current, 'resources/unsubscribe', { uri }, resourceTimeoutMs, { signal })
      return shaped(current, object(result), result, 'Invalid plugin resources/unsubscribe result')
    },
    close() {
      if (closing) return closing
      closing = Promise.resolve().then(async () => {
        await booting?.catch(() => {})
        let timer
        try {
          await Promise.race([Promise.all(children), new Promise(resolve => { timer = setTimeout(resolve, 1_000 + (resident ? stopMs : 0)).unref() })])
        } finally { clearTimeout(timer) }
      })
      const error = fail('PLUGIN_CLOSED', 'Plugin runner is closed')
      lifetime.abort(error)
      clearTimeout(restartTimer)
      if (session) stop(session, error, resident ? stopMs : 0)
      status('closed')
      return closing
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && basename(process.argv[1]) === 'runner.js') {
  const [command, directory, id, keyFile, ...extra] = process.argv.slice(2)
  try {
    if (command === 'pack' && directory && id && keyFile === undefined) {
      const manifest = packPlugin(directory, id)
      console.log(`Packed ${manifest.id} ${manifest.version}`)
    } else if (command === 'sign' && directory && id && keyFile && !extra.length) {
      if (inside(realpathSync(directory), realpathSync(keyFile))) {
        throw new Error('Keep the private signing key outside the plugin package')
      }
      const manifest = signPlugin(directory, id, readFileSync(keyFile))
      console.log(`Signed ${manifest.id} ${manifest.version}`)
    } else {
      throw new Error('Usage: node runner.js sign <package-directory> <key-id> <private-key.pem>\n       node runner.js pack <signed-package-directory> <output.lxp>')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
