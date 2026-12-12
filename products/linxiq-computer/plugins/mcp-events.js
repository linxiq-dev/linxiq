import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { checkServerIdentity } from 'node:tls'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const MAX_REQUEST = 32 * 1024
const MAX_TEXT = 16 * 1024
const MAX_SUBSCRIPTIONS = 128
const MAX_JOBS = 512
const MAX_SEEN = 4096
const MAX_WEBHOOKS = 4
const MAX_VERIFICATIONS = 8
const MAX_ATTEMPTS = 6
const ROTATION_WINDOW = 5 * MINUTE
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26']
const SCOPE_FIELDS = ['plugin_id', 'account_id', 'chat_id']

const restricted = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['168.63.129.16', 32], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) restricted.addSubnet(ip, bits, 'ipv4')
for (const [ip, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) restricted.addSubnet(ip, bits, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

class RpcError extends Error {
  constructor(code, message, data) {
    super(message)
    this.code = code
    this.data = data
  }
}

class CallbackError extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

const invalidParams = () => new RpcError(-32602, 'Invalid params')
const forbidden = () => new RpcError(-32024, 'Event scope is not authorized')
const quota = limit => new RpcError(-32025, 'Resource exhausted', { limit })
const sha256 = value => createHash('sha256').update(value).digest()
const equal = (a, b) => timingSafeEqual(sha256(a), sha256(b))
const record = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const scopeString = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
const digestId = tuple => sha256(JSON.stringify(tuple)).toString('base64url')
const scopeKey = (name, { plugin_id, account_id, chat_id }) => JSON.stringify([name, plugin_id, account_id, chat_id])
const parts = ({ pluginId, accountId, chatId }) => ({ plugin_id: pluginId, account_id: accountId, chat_id: chatId })

function approvedScopes(rules) {
  const scopes = new Map()
  for (const rule of rules) {
    const args = parts(rule)
    if (!scopeString(rule.name) || !Object.values(args).every(scopeString) || typeof rule.includeText !== 'boolean') {
      throw new TypeError('Invalid MCP event rule')
    }
    const key = scopeKey(rule.name, args)
    const previous = scopes.get(key)
    scopes.set(key, { name: rule.name, args, includeText: rule.includeText && (previous?.includeText ?? true) })
  }
  return scopes
}

function eventDefinitions(scopes) {
  const names = Map.groupBy(scopes.values(), rule => rule.name)
  return [...names].sort(([a], [b]) => a.localeCompare(b)).map(([name, rules]) => {
    const properties = Object.fromEntries(SCOPE_FIELDS.map(field => [field, { type: 'string' }]))
    const filters = Object.fromEntries(SCOPE_FIELDS.map(field => [field, {
      type: 'string', enum: [...new Set(rules.map(rule => rule.args[field]))].sort(),
    }]))
    const payload = { ...properties }
    if (rules.some(rule => rule.includeText)) payload.text = { type: 'string' }
    return {
      name,
      description: 'New events from a locally approved device plugin and conversation.',
      delivery: ['webhook'],
      inputSchema: {
        type: 'object', properties: filters, required: SCOPE_FIELDS, additionalProperties: false,
        anyOf: rules.map(rule => ({
          properties: Object.fromEntries(SCOPE_FIELDS.map(field => [field, { const: rule.args[field] }])),
        })),
      },
      payloadSchema: { type: 'object', properties: payload, required: SCOPE_FIELDS, additionalProperties: false },
    }
  })
}

function callbackUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\//i.test(value) || /[\x00-\x20\x7f#\\]/.test(value)) {
    throw invalidParams()
  }
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw invalidParams()
  return url
}

function secretKey(value) {
  if (typeof value !== 'string' || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) throw invalidParams()
  const base64 = value.slice(6)
  const key = Buffer.from(base64, 'base64')
  const canonical = key.toString('base64')
  if (key.length < 24 || key.length > 64 || (base64 !== canonical && base64 !== canonical.replace(/=+$/, ''))) {
    throw invalidParams()
  }
  return key
}

function classifyConnection(error) {
  if (error instanceof CallbackError) return error.reason
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') return 'timeout'
  if (/^(ERR_TLS_|CERT_|UNABLE_TO_|DEPTH_|SELF_SIGNED_)/.test(error?.code ?? '')) return 'tls_error'
  return 'connection_refused'
}

function abortable(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function publicAddresses(url, resolve, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(hostname)
  if (!family && (!hostname.includes('.') || /(?:\.|^)(?:localhost|local|internal|home\.arpa)\.?$/i.test(hostname))) {
    throw new CallbackError('challenge_failed')
  }
  const addresses = family ? [{ address: hostname, family }] : await abortable(resolve(hostname, { all: true }), signal)
  const local = new BlockList()
  for (const entry of Object.values(networkInterfaces()).flat()) {
    local.addAddress(entry.address, entry.family.toLowerCase())
  }
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(({ address, family }) => {
    if (isIP(address) !== family || ![4, 6].includes(family) || address.includes('%')) return true
    const type = family === 4 ? 'ipv4' : 'ipv6'
    return restricted.check(address, type) || local.check(address, type) || (family === 6 && !globalV6.check(address, type))
  })) throw new CallbackError('challenge_failed')
  return { hostname, addresses }
}

async function postPinned({ addresses, ...options }) {
  let failure
  for (const address of addresses) {
    options.signal.throwIfAborted()
    try {
      return await postAddress({ ...options, ...address })
    } catch (error) {
      if (!error.connectFailed) throw error
      failure = error
    }
  }
  throw failure
}

function postAddress({ url, hostname, address, family, headers, body, signal, verify }) {
  return new Promise((resolve, reject) => {
    // Pin the validated address and create a direct socket for each request.
    // The original host is still used for SNI, certificate verification and HTTP routing.
    let connected = false
    const request = httpsRequest({
      protocol: 'https:',
      hostname: address,
      family,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: 'POST',
      headers: { ...headers, host: url.host },
      servername: isIP(hostname) ? '' : hostname,
      checkServerIdentity: (_host, certificate) => checkServerIdentity(hostname, certificate),
      rejectUnauthorized: true,
      agent: false,
      signal,
    }, async response => {
      const status = response.statusCode
      const retryAfter = response.headers['retry-after']
      if (!verify || status < 200 || status >= 300) {
        response.destroy()
        resolve({ status, retryAfter })
        return
      }
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          if (size > 4096) throw new CallbackError('challenge_failed')
          chunks.push(chunk)
        }
        resolve({ status, body: Buffer.concat(chunks).toString('utf8') })
      } catch (error) {
        reject(error)
      }
    })
    request.once('socket', socket => {
      socket.once('secureConnect', () => { connected = true })
    })
    request.once('error', error => {
      error.connectFailed = !connected && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(error.code)
      reject(error)
    })
    request.end(body)
  })
}

function signedHeaders(subscription, eventId, body, now, verify) {
  const stamp = String(Math.floor(now / 1000))
  const sign = secret => 'v1,' + createHmac('sha256', secretKey(secret))
    .update(eventId + '.' + stamp + '.').update(body).digest('base64')
  const signatures = [sign(subscription.secret)]
  if (!verify && subscription.previous?.until > now) signatures.push(sign(subscription.previous.secret))
  return {
    'content-type': 'application/json',
    'content-length': String(body.length),
    'webhook-id': eventId,
    'webhook-timestamp': stamp,
    'webhook-signature': signatures.join(' '),
    'x-mcp-subscription-id': subscription.id,
  }
}

function openStore(directory, key, owner) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'mcp-event-state.json')
  const empty = () => ({ subscriptions: {}, jobs: {}, seen: {} })
  const aad = Buffer.from('linxiq mcp events v1 ' + owner)
  function write(state) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(aad)
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()])
    const envelope = JSON.stringify({
      version: 1, owner, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64'),
    })
    const temp = join(directory, '.mcp-event-state.' + randomBytes(12).toString('hex'))
    try {
      writeFileSync(temp, envelope, { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temp, file)
    } finally {
      try { rmSync(temp, { force: true }) } catch {}
    }
  }
  function load() {
    try {
      const envelope = JSON.parse(readFileSync(file, 'utf8'))
      if (envelope.version !== 1 || typeof envelope.owner !== 'string') throw new Error()
      if (!equal(envelope.owner, owner)) {
        const state = empty()
        write(state)
        return state
      }
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64')).setAAD(aad)
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()])
      const state = JSON.parse(plain.toString('utf8'))
      if (![state.subscriptions, state.jobs, state.seen].every(record)) throw new Error()
      return state
    } catch (error) {
      if (error?.code === 'ENOENT') return empty()
      throw new Error('Cannot open MCP event state')
    }
  }
  return { load, write }
}

function eventTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    return false
  }
  return Number.isFinite(Date.parse(value))
}

function compactText(value) {
  const bytes = Buffer.from(value.slice(0, MAX_TEXT), 'utf8')
  return new TextDecoder().decode(bytes.subarray(0, MAX_TEXT), { stream: true })
}

function retryDelay(retryAfter, base, attempts, now) {
  let delay = base * (2 ** (attempts - 1))
  if (typeof retryAfter === 'string') {
    const requested = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now
    if (Number.isFinite(requested)) delay = Math.max(delay, requested)
  }
  return Math.min(delay, 5 * MINUTE)
}

function httpReply(res, status, body, headers) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {
    'cache-control': 'no-store',
    ...headers,
    ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
  })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

function acceptsJson(header) {
  return header.split(',').some(value => {
    const [type, ...parameters] = value.toLowerCase().split(';').map(part => part.trim())
    const quality = parameters.find(parameter => parameter.startsWith('q='))
    return ['application/json', 'application/*', '*/*'].includes(type) &&
      (quality === undefined || Number(quality.slice(2)) > 0)
  })
}

async function readRpc(req) {
  if (Number(req.headers['content-length']) > MAX_REQUEST) return { status: 413 }
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_REQUEST) return { status: 413 }
    chunks.push(chunk)
  }
  try {
    return { message: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  } catch {
    return { status: 400, code: -32700, error: 'Parse error' }
  }
}

/**
 * One authenticated, stateless MCP endpoint and durable webhook outbox per local directory.
 * Resolution and pinned HTTPS are injectable for offline tests.
 */
export function createMcpEvents({
  directory, token, rules, resolve = lookup, transport = postPinned, now = Date.now, enabled = () => true,
  ttlMs = DAY, callbackTimeoutMs = 10_000, retryBaseMs = 5000,
}) {
  if (typeof directory !== 'string' || !directory || typeof token !== 'string' ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || !Array.isArray(rules) ||
      ![ttlMs, callbackTimeoutMs, retryBaseMs].every(value => Number.isSafeInteger(value) && value > 0 && value <= DAY)) {
    throw new TypeError('Invalid MCP events configuration')
  }
  const scopes = approvedScopes(rules)
  const definitions = eventDefinitions(scopes)
  const owner = createHmac('sha256', token).update('linxiq mcp events principal').digest('base64url')
  const key = createHmac('sha256', token).update('linxiq mcp events store key').digest()
  const store = openStore(directory, key, owner)
  const shutdown = new AbortController()
  const verified = new Map()
  const verifying = new Map()
  const attemptedHosts = new Map()
  const pending = new Map()
  const running = new Map()
  let state = store.load()
  let timer
  let storageRetryAt = 0

  function available() {
    try { return enabled() === true } catch { return false }
  }

  function commit(next) {
    if (shutdown.signal.aborted) throw new Error('MCP events closed')
    store.write(next)
    state = next
    for (const item of running.values()) {
      if (!state.subscriptions[item.subId]) item.controller.abort()
    }
  }

  function purge(at) {
    let changed = false
    const subscriptions = { ...state.subscriptions }
    const jobs = { ...state.jobs }
    const seen = { ...state.seen }
    for (const [id, subscription] of Object.entries(subscriptions)) {
      if (subscription.expiresAt <= at || !scopes.has(subscription.scope)) {
        delete subscriptions[id]
        changed = true
      } else if (subscription.previous && subscription.previous.until <= at) {
        const { previous, ...current } = subscription
        subscriptions[id] = current
        changed = true
      }
    }
    for (const [id, job] of Object.entries(jobs)) {
      const subscription = subscriptions[job.subId]
      if (!subscription) {
        delete jobs[id]
        changed = true
      } else if (!scopes.get(subscription.scope).includeText && Object.hasOwn(job.event.data, 'text')) {
        const { text, ...data } = job.event.data
        jobs[id] = { ...job, event: { ...job.event, data } }
        changed = true
      }
    }
    for (const [id, until] of Object.entries(seen)) {
      if (until <= at) {
        delete seen[id]
        changed = true
      }
    }
    if (changed) commit({ subscriptions, jobs, seen })
  }

  function readSubscription(params) {
    if (!record(params) || !scopeString(params.name) || !record(params.arguments) || !record(params.delivery)) {
      throw invalidParams()
    }
    const args = params.arguments
    if (Object.keys(args).length !== SCOPE_FIELDS.length || !SCOPE_FIELDS.every(field => Object.hasOwn(args, field) && scopeString(args[field])) ||
        params.delivery.mode !== 'webhook') throw invalidParams()
    const scope = scopeKey(params.name, args)
    if (!scopes.has(scope)) throw forbidden()
    const url = callbackUrl(params.delivery.url).href
    return { id: 'sub_' + digestId([owner, url, scope]), scope, url }
  }

  async function callback(subscription, eventId, body, verify, signal) {
    if (!available()) throw new CallbackError('challenge_failed')
    const url = callbackUrl(subscription.url)
    const timeout = AbortSignal.timeout(callbackTimeoutMs)
    const requestSignal = AbortSignal.any([shutdown.signal, timeout, signal])
    const target = await publicAddresses(url, resolve, requestSignal)
    requestSignal.throwIfAborted()
    const at = now()
    const active = verify ? subscription : state.subscriptions[subscription.id]
    if (!available() || !active || (!verify && active.expiresAt <= at)) throw new CallbackError('challenge_failed')
    const headers = signedHeaders(active, eventId, body, at, verify)
    return abortable(transport({ url, ...target, headers, body, signal: requestSignal, verify }), requestSignal)
  }

  async function verifyEndpoint(subscription) {
    const at = now()
    const { url } = subscription
    for (const [key, until] of verified) if (until <= at) verified.delete(key)
    for (const [key, attempt] of attemptedHosts) if (attempt.until <= at) attemptedHosts.delete(key)
    if (verified.has(url)) return
    if (verifying.has(url)) return verifying.get(url)
    const hostname = new URL(url).hostname
    const hostWindow = attemptedHosts.get(hostname)
    if (verifying.size >= MAX_VERIFICATIONS || hostWindow?.count >= MAX_VERIFICATIONS ||
        (!hostWindow && attemptedHosts.size >= MAX_SUBSCRIPTIONS)) {
      throw quota('verifications')
    }
    attemptedHosts.set(hostname, { until: hostWindow?.until ?? at + 1000, count: (hostWindow?.count ?? 0) + 1 })
    const job = (async () => {
      const challenge = randomBytes(24).toString('base64url')
      const body = Buffer.from(JSON.stringify({ type: 'verification', challenge }), 'utf8')
      try {
        const response = await callback(subscription, 'msg_verification_' + randomBytes(18).toString('base64url'), body, true, shutdown.signal)
        if (response.status < 200 || response.status >= 300) {
          const reason = response.status >= 500 ? 'http_5xx' : response.status >= 400 ? 'http_4xx' : 'challenge_failed'
          throw new CallbackError(reason)
        }
        const echoed = JSON.parse(response.body)?.challenge
        if (typeof echoed !== 'string' || !equal(echoed, challenge)) throw new CallbackError('challenge_failed')
        if (verified.size >= MAX_SUBSCRIPTIONS) verified.delete(verified.keys().next().value)
        verified.set(url, now() + 5 * MINUTE)
      } catch (error) {
        const reason = error instanceof SyntaxError ? 'challenge_failed' : classifyConnection(error)
        throw new RpcError(-32015, 'CallbackEndpointError', { reason })
      }
    })()
    verifying.set(url, job)
    try { await job } finally { verifying.delete(url) }
  }

  async function subscribe(params) {
    const subscription = readSubscription(params)
    const { id } = subscription
    const requested = params.ttlMs
    if (requested != null && (!Number.isSafeInteger(requested) || requested <= 0)) throw invalidParams()
    if (params.cursor != null) throw invalidParams()
    subscription.secret = 'whsec_' + secretKey(params.delivery.secret).toString('base64')
    purge(now())
    if (!state.subscriptions[id] && Object.keys(state.subscriptions).length >= MAX_SUBSCRIPTIONS) throw quota('subscriptions')
    if (pending.size >= MAX_SUBSCRIPTIONS && !pending.has(id)) throw quota('subscriptions')
    const lease = pending.get(id) ?? { count: 0 }
    lease.count++
    pending.set(id, lease)
    try {
      await verifyEndpoint(subscription)
      if (!available() || pending.get(id) !== lease) throw forbidden()
      const at = now()
      purge(at)
      const current = state.subscriptions[id]
      if (!current && Object.keys(state.subscriptions).length >= MAX_SUBSCRIPTIONS) throw quota('subscriptions')
      subscription.expiresAt = at + Math.min(requested ?? ttlMs, ttlMs)
      if (current && current.secret !== subscription.secret) {
        subscription.previous = { secret: current.secret, until: at + ROTATION_WINDOW }
      } else if (current?.previous) subscription.previous = current.previous
      commit({ ...state, subscriptions: { ...state.subscriptions, [id]: subscription } })
      plan()
      return { id, refreshBefore: new Date(subscription.expiresAt).toISOString(), cursor: null, truncated: false }
    } finally {
      if (--lease.count === 0 && pending.get(id) === lease) pending.delete(id)
    }
  }

  function removeSubscription(id) {
    pending.delete(id)
    if (!state.subscriptions[id]) return
    const subscriptions = { ...state.subscriptions }
    delete subscriptions[id]
    const jobs = Object.fromEntries(Object.entries(state.jobs).filter(([, job]) => job.subId !== id))
    commit({ ...state, subscriptions, jobs })
    plan()
  }

  function nextWake() {
    let wake = Infinity
    const busy = new Set(Array.from(running.values(), item => item.subId))
    for (const sub of Object.values(state.subscriptions)) {
      wake = Math.min(wake, sub.expiresAt, sub.previous?.until ?? Infinity, now() + 1000)
    }
    for (const until of Object.values(state.seen)) wake = Math.min(wake, until)
    if (running.size < MAX_WEBHOOKS) {
      for (const job of Object.values(state.jobs)) {
        if (!busy.has(job.subId)) wake = Math.min(wake, job.nextAt)
      }
    }
    return Math.max(wake, storageRetryAt)
  }

  function plan() {
    clearTimeout(timer)
    if (shutdown.signal.aborted) return
    const wake = nextWake()
    if (Number.isFinite(wake)) timer = setTimeout(drain, Math.max(0, wake - now())).unref()
  }

  async function deliver(id, job, subscription, controller) {
    let response
    let permanentFailure = false
    try {
      const body = Buffer.from(JSON.stringify(job.event), 'utf8')
      response = await callback(subscription, job.event.eventId, body, false, controller.signal)
    } catch (error) {
      permanentFailure = error instanceof CallbackError && error.reason === 'challenge_failed'
    }
    if (controller.signal.aborted || shutdown.signal.aborted || !available() || !state.jobs[id]) return
    const at = now()
    purge(at)
    if (!state.jobs[id]) return
    if (response?.status === 410 && state.subscriptions[job.subId] === subscription) {
      removeSubscription(job.subId)
      return
    }
    const status = response?.status
    const attempts = job.attempts + 1
    const transient = !permanentFailure && (status === undefined || status >= 500 || [408, 425, 429].includes(status))
    const jobs = { ...state.jobs }
    if (transient && attempts < MAX_ATTEMPTS) {
      const nextAt = at + retryDelay(response?.retryAfter, retryBaseMs, attempts, at)
      jobs[id] = { ...job, attempts, nextAt }
    } else {
      delete jobs[id]
    }
    commit({ ...state, jobs })
  }

  function drain() {
    if (shutdown.signal.aborted) return
    if (!available()) {
      timer = setTimeout(drain, 1000).unref()
      for (const item of running.values()) item.controller.abort()
      return
    }
    const at = now()
    try {
      purge(at)
      storageRetryAt = 0
      const busy = new Set(Array.from(running.values(), item => item.subId))
      for (const [id, job] of Object.entries(state.jobs)) {
        if (running.size >= MAX_WEBHOOKS) break
        if (job.nextAt > at || busy.has(job.subId)) continue
        const subscription = state.subscriptions[job.subId]
        const controller = new AbortController()
        running.set(id, { subId: job.subId, controller })
        busy.add(job.subId)
        void deliver(id, job, subscription, controller).catch(() => {
          storageRetryAt = now() + 1000
        }).finally(() => {
          running.delete(id)
          plan()
        })
      }
    } catch {
      storageRetryAt = at + 1000
    }
    plan()
  }

  async function publish(event) {
    if (shutdown.signal.aborted || !available()) throw new Error('MCP events closed')
    if (!record(event) || typeof event.eventId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(event.eventId) ||
        !scopeString(event.name) || !Object.values(parts(event)).every(scopeString) || !eventTimestamp(event.timestamp) ||
        (event.text !== undefined && typeof event.text !== 'string')) throw new TypeError('Invalid MCP event')
    const data = parts(event)
    const scope = scopeKey(event.name, data)
    const rule = scopes.get(scope)
    if (!rule) return
    const at = now()
    purge(at)
    const identity = digestId([scope, event.eventId])
    if (Object.hasOwn(state.seen, identity)) return
    const matching = Object.values(state.subscriptions).filter(subscription => subscription.scope === scope)
    if (matching.length + Object.keys(state.jobs).length > MAX_JOBS) throw new Error('MCP event outbox is full')
    if (rule.includeText && matching.length > 0 && event.text !== undefined) data.text = compactText(event.text)
    const payload = { eventId: event.eventId, name: event.name, timestamp: event.timestamp, data, cursor: null }
    const jobs = { ...state.jobs }
    for (const subscription of matching) {
      jobs[digestId([subscription.id, identity])] = { subId: subscription.id, event: payload, attempts: 0, nextAt: at }
    }
    const seen = { ...state.seen, [identity]: at + 7 * DAY }
    const ids = Object.keys(seen)
    if (ids.length > MAX_SEEN) {
      const queued = new Set(Object.values(jobs).map(job => digestId([
        scopeKey(job.event.name, job.event.data), job.event.eventId,
      ])))
      let remaining = ids.length - MAX_SEEN
      for (const id of ids) {
        if (queued.has(id)) continue
        delete seen[id]
        if (--remaining === 0) break
      }
    }
    commit({ ...state, jobs, seen })
    plan()
  }

  async function handle(req, res) {
    if (req.url !== '/mcp') return httpReply(res, 404)
    if (req.headers.origin !== undefined) return httpReply(res, 403)
    const bearer = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '')
    if (!bearer || !equal(bearer[1], token)) {
      return httpReply(res, 401, undefined, { 'www-authenticate': 'Bearer' })
    }
    if (req.method !== 'POST') return httpReply(res, 405, undefined, { allow: 'POST' })
    if (shutdown.signal.aborted || !available()) return httpReply(res, 503)
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return httpReply(res, 415)
    if (req.headers.accept && !acceptsJson(req.headers.accept)) {
      return httpReply(res, 406)
    }
    const protocol = req.headers['mcp-protocol-version']
    if (protocol && !PROTOCOLS.includes(protocol)) return httpReply(res, 400)
    const envelope = (id, method, value) => ({ jsonrpc: '2.0', id, [method]: value })
    try {
      const { message, status, code, error } = await readRpc(req)
      if (status === 413) return httpReply(res, 413, undefined, { connection: 'close' })
      if (status) return httpReply(res, status, envelope(null, 'error', { code, message: error }))
      if (shutdown.signal.aborted || !available()) return httpReply(res, 503)
      const validId = message?.id === null || typeof message?.id === 'string' || Number.isSafeInteger(message?.id)
      if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
          (Object.hasOwn(message, 'id') && !validId)) {
        return httpReply(res, 400, envelope(null, 'error', { code: -32600, message: 'Invalid request' }))
      }
      if (!Object.hasOwn(message, 'id')) return httpReply(res, 202)
      const { id, method, params } = message
      try {
        let result
        switch (method) {
          case 'initialize': {
            const requested = params?.protocolVersion
            result = {
              protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
              capabilities: { tools: {}, events: {} },
              serverInfo: { name: 'linxiq-plugin-events', version: '1.0.0' },
            }
            break
          }
          case 'ping':
            result = {}
            break
          case 'tools/list':
            result = { tools: [] }
            break
          case 'events/list':
            if (params?.cursor != null) throw invalidParams()
            result = { events: definitions }
            break
          case 'events/subscribe':
            result = await subscribe(params)
            break
          case 'events/unsubscribe':
            removeSubscription(readSubscription(params).id)
            result = {}
            break
          default:
            throw new RpcError(-32601, 'Method not found')
        }
        return httpReply(res, 200, envelope(id, 'result', result))
      } catch (error) {
        const rpc = error instanceof RpcError ? error : new RpcError(-32603, 'Internal error')
        return httpReply(res, 200, envelope(id, 'error', { code: rpc.code, message: rpc.message, data: rpc.data }))
      }
    } catch {
      return httpReply(res, 400, envelope(null, 'error', { code: -32600, message: 'Invalid request' }))
    }
  }

  function close() {
    shutdown.abort()
    clearTimeout(timer)
    pending.clear()
    verified.clear()
  }

  purge(now())
  plan()
  return { handle, publish, close }
}
