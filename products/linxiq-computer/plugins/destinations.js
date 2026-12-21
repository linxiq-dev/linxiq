import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { createControllerTarget } from './controllers.js'
import { createEventRouter, isCompany, isWake, normalizeRule } from './event-router.js'
import { createMcpEvents } from './mcp-events.js'

const TYPES = new Set(['codex', 'workspace-agent', 'webhook', 'dsh', 'mcp-events'])
const HASH_DIRECTORY = /^[a-f0-9]{64}$/
/** Those that fetch what is for them, and events nobody is to have: nothing is set up for them here. */
const bare = targetId => targetId.startsWith('peer:') || isCompany(targetId) || isWake(targetId) || targetId === 'drop'
const TARGET_ID = /^[^\s\p{C}]+$/u
const BEARER = /^[A-Za-z0-9._~+/-]+=*$/

function fingerprint(value) {
  const canonical = JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    }
    return item
  })
  return createHash('sha256').update(canonical).digest('hex')
}

function isEnabled(enabled) {
  try { return enabled() === true } catch { return false }
}

function credentialOf(env, name) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]{0,127}$/i.test(name)) throw new TypeError('Invalid plugin target credential name')
  const value = env[name]
  if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) throw new TypeError('Plugin target credential is missing or invalid')
  return value
}

function configuredDestinations(targets, rules, env) {
  const byId = new Map()
  for (const target of targets) {
    if (typeof target?.id !== 'string' || target.id.length > 256 || !TARGET_ID.test(target.id) ||
        /^(?:peer|company|wake):/.test(target.id) || !TYPES.has(target.type) || byId.has(target.id)) {
      throw new TypeError('Invalid or duplicate plugin destination')
    }
    byId.set(target.id, structuredClone(target))
  }
  const ids = new Set()
  const normalized = []
  for (const rule of rules) {
    const value = normalizeRule(rule)
    if (!value || ids.has(value.id)) throw new TypeError('Invalid or duplicate plugin routing rule')
    if (!bare(value.targetId) && !byId.has(value.targetId)) throw new TypeError('Plugin routing rule references an unknown destination')
    ids.add(value.id)
    normalized.push(value)
  }

  const referenced = Map.groupBy(normalized.filter(rule => !bare(rule.targetId)), rule => rule.targetId)
  const specifications = new Map()
  const ports = new Set()
  const mcpTokens = new Set()
  for (const [targetId, targetRules] of referenced) {
    const target = byId.get(targetId)
    const credentialName = target.type === 'webhook' ? target.secretEnv : target.tokenEnv
    const usesCredential = ['workspace-agent', 'webhook', 'mcp-events'].includes(target.type)
    const credential = usesCredential ? credentialOf(env, credentialName) : undefined
    if (target.type === 'mcp-events') {
      if (!Number.isSafeInteger(target.port) || target.port < 1024 || target.port > 65535 || ports.has(target.port) ||
          credential.length < 32 || credential.length > 4096 || !BEARER.test(credential) || mcpTokens.has(credential)) {
        throw new TypeError('Invalid or duplicate MCP event listener configuration')
      }
      ports.add(target.port)
      mcpTokens.add(credential)
    }
    const orderedRules = [...targetRules].sort((a, b) => a.id.localeCompare(b.id))
    const profile = fingerprint([target, credential, target.type === 'mcp-events' ? orderedRules : null])
    specifications.set(targetId, { target, profile, credentialName, credential, rules: orderedRules })
  }
  const routerRules = normalized.map(rule => {
    const target = specifications.get(rule.targetId)
    return target ? { ...rule, id: fingerprint([rule.id, target.profile]) } : rule
  })
  const secretNames = new Set([...byId.values()].flatMap(target => [target.tokenEnv, target.secretEnv])
    .filter(name => typeof name === 'string').map(name => name.toLowerCase()))
  return { specifications, routerRules, secretNames }
}

async function cleanProfiles(root, keep) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw new Error('Plugin destinations directory is invalid')
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!HASH_DIRECTORY.test(entry.name) || keep.has(entry.name)) continue
    const removed = resolve(root, entry.name)
    if (dirname(removed) !== root) throw new Error('Plugin destination path escaped its storage directory')
    await rm(removed, { recursive: true, force: true })
  }
}

function startListener(port, handle) {
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5000, maxHeaderSize: 8192 }, handle)
  server.on('clientError', (_error, socket) => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(server)
    })
  })
}

async function closeListener(server) {
  if (!server.listening) return
  await new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  })
}

/**
 * Owns the local destination controllers and listeners for one event router.
 * The caller awaits close before recreating an instance for the same directory.
 */
export async function createDestinations({
  directory, targets = [], rules = [], enabled = () => true, env = process.env,
  createController = createControllerTarget, createMcp = createMcpEvents,
  controllerOptions = {}, mcpOptions = {}, routerOptions = {},
} = {}) {
  if (typeof directory !== 'string' || !directory || !Array.isArray(targets) || !Array.isArray(rules) ||
      typeof enabled !== 'function') throw new TypeError('Invalid plugin destination configuration')
  const base = resolve(directory)
  const root = join(base, 'plugin-destinations-v1')
  const initialEnabled = isEnabled(enabled)
  const { specifications, routerRules, secretNames } = initialEnabled
    ? configuredDestinations(targets, rules, env)
    : { specifications: new Map(), routerRules: [], secretNames: new Set() }
  const allowed = () => initialEnabled && isEnabled(enabled)
  const controllers = new Map()
  const helpers = []
  const listeners = []
  let active = false
  let router
  let closing
  const permitted = () => active && allowed()

  function close({ revoke = false } = {}) {
    if (closing) return closing
    active = false
    closing = (async () => {
      const shutdownListeners = Promise.all(listeners.map(closeListener))
      for (const helper of helpers) helper.close()
      if (revoke) await router?.status()
      await router?.close()
      await shutdownListeners
      if (revoke) await cleanProfiles(root, new Set())
    })()
    return closing
  }

  try {
    const profiles = new Set([...specifications.values()].map(item => item.profile))
    // Check the store before opening listeners. Only prune old subscriptions after the new
    // targets are known to work. A rejected port or credential must not destroy the old queue.
    await mkdir(root, {recursive:true, mode:0o700})
    if (!(await lstat(root)).isDirectory()) throw new Error('Plugin destinations directory is invalid')
    const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !secretNames.has(name.toLowerCase())))
    const mcpListeners = []
    for (const spec of specifications.values()) {
      const { target, profile, credentialName, credential } = spec
      const statePath = join(root, profile)
      if (target.type === 'mcp-events') {
        const listener = { statePath, spec, service: undefined }
        listeners.push(await startListener(target.port, (req, res) => {
          if (permitted() && listener.service) return listener.service.handle(req, res)
          res.writeHead(503, { 'cache-control': 'no-store' }).end()
        }))
        mcpListeners.push(listener)
      } else {
        const controllerEnv = credentialName ? { ...childEnv, [credentialName]: credential } : childEnv
        const controller = createController({ queueWaitMs: 15_000, ...controllerOptions, directory: statePath, target, env: controllerEnv })
        helpers.push(controller)
        controllers.set(target.id, controller)
      }
    }
    active = true
    for (const listener of mcpListeners) {
      const { spec, statePath } = listener
      const service = createMcp({
        ...mcpOptions, directory: statePath, token: spec.credential, rules: spec.rules, enabled: permitted,
      })
      listener.service = service
      helpers.push(service)
      controllers.set(spec.target.id, {
        async deliver(event) {
          try { await service.publish(event) } catch {
            throw Object.assign(new Error('MCP event could not be queued'), { retryable: permitted() })
          }
        },
      })
    }
    router = createEventRouter({
      maxAttempts: 12, ...routerOptions, directory: base, rules: routerRules, enabled: permitted,
      isTargetAuthorized: id => id.startsWith('peer:') || isCompany(id) || isWake(id) || controllers.has(id),
      async deliver(id, event, deliveryId, { signal }) {
        signal.throwIfAborted()
        const controller = controllers.get(id)
        if (!permitted() || !controller) throw new Error('Plugin event destination is closed')
        await controller.deliver(event, { signal, deliveryId })
      },
    })
    const status = await router.status()
    if (status.storageError) throw new Error('Plugin event queue is unavailable')
    await cleanProfiles(root, profiles)
    return { ...router, close }
  } catch (error) {
    await close()
    throw error
  }
}
