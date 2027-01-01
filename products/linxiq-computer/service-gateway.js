/**
 * The local gateway of the service workbench (services.js): listens on 127.0.0.1 and is reached by the domestic
 * workbench publisher channel (`service-workbench-channel.js`) or desktop peer transport (`storage/service-peer.js`).
 * It forwards a request to a published service's target only when the request carries a valid Ed25519
 * `Linxiq-Assertion` signed for that service, its host (including `:20444` when present) and a version not older
 * than the service's. The targets come from this computer (set locally), never from a request.
 *
 *   route(serviceId) → { target: URL, host, version, active, authorization? } | { handle(req, res), host, version, active } | undefined
 */
import { duplexPair } from 'node:stream'
import { createPublicKey, verify } from 'node:crypto'
import { Agent as HttpAgent, createServer, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { directRequest, directResponse, normalizeDirectMode } from './service-direct-resource.js'

export const GATEWAY_PORTS = [47831, 47832, 47833]
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex')
/** 1.0 assertions have a 30-second lifetime (services.ts ASSERTION_TTL_SECONDS); allow small clock skew. */
const ASSERTION_TTL_S = 30
const CLOCK_SKEW_S = 15

/** The Worker's public key from its raw form (base64url, 32 bytes). */
export function edgePublicKey(raw) {
  const bytes = Buffer.from(String(raw ?? ''), 'base64url')
  if (bytes.length !== 32) throw new Error('The edge key is not an Ed25519 public key')
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, bytes]), format: 'der', type: 'spki' })
}

/**
 * A refusal the Worker should check with the Server (linxiq-edge: it asks again and answers 404 for a service just
 * removed, the paused page for one just paused): the service is not this gateway's, or not open, by now.
 */
const refusedHeader = reason => ['unknown service', 'paused', 'revoked', 'wrong host'].includes(reason) ? { 'Linxiq-Refused': reason } : {}

/** The claims of a valid 1.0 assertion for a service this gateway serves, or the reason it is refused. */
export function checkAssertion(header, key, route, now = Date.now() / 1000) {
  const [body, signature] = String(header ?? '').split('.')
  if (!body || !signature || !key) return { refused: 'no assertion' }
  let claims
  try {
    if (!verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64url'))) return { refused: 'bad signature' }
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch { return { refused: 'bad assertion' } }
  // 1.0 LinxiqAssertionClaims: { v:1, sub, svc, host, via, iat, exp } (seconds). `v` is the protocol version, not service.version.
  if (claims?.v !== 1) return { refused: 'bad assertion' }
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') return { refused: 'expired' }
  if (claims.exp <= now - CLOCK_SKEW_S || claims.exp > now + ASSERTION_TTL_S + CLOCK_SKEW_S || claims.iat > now + CLOCK_SKEW_S) return { refused: 'expired' }
  const service = route(String(claims.svc ?? ''))
  if (!service || (service.id && service.id !== claims.svc)) return { refused: 'unknown service' }
  const normHost = value => String(value ?? '').toLowerCase().replace(/:443$/, '')
  if (service.host && normHost(claims.host) !== normHost(service.host)) return { refused: 'wrong host' }
  if (!service.active) return { refused: 'paused' }
  return { claims: { ...claims, u: claims.sub, g: claims.sub, k: claims.via === 'bearer' ? 'device' : claims.via === 'share_token' ? 'connector' : 'browser' }, service }
}

function page(res, status, title, text, headers = {}) {
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>`
    + '<style>body{font:15px/1.6 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1f2328}h1{font-size:1.3rem}p{color:#57606a}</style>'
    + `</head><body><h1>${title}</h1><p>${text}</p><p>灵栖服务工作台</p></body></html>`)
}

/** The request's headers as the service gets them: from its own origin, without ours or the hop-by-hop ones. */
function forwardHeaders(req, service, upgrade) {
  const target = service.target, outside = `https://${service.host}`
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name === 'host' || name === 'linxiq-assertion' || name.startsWith('cf-access-') || (HOP.has(name) && !upgrade)) continue
    headers[name] = value
  }
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = req.headers.upgrade }
  headers.host = target.host
  // Apps that compare Origin (or Referer) with their own address see a request from themselves.
  if (headers.origin === outside) headers.origin = target.origin
  if (typeof headers.referer === 'string' && headers.referer.startsWith(outside + '/')) headers.referer = target.origin + headers.referer.slice(outside.length)
  // The service's own credential, kept on this computer (services.js): a cloud connector's Authorization carried
  // linxiq's token (the Worker took it off), so the app gets its own here, whoever called.
  if (service.authorization) headers.authorization = service.authorization
  headers['x-forwarded-proto'] = 'https'
  headers['x-forwarded-host'] = service.host
  const client = req.headers['x-forwarded-for']
  if (typeof client === 'string') headers['x-forwarded-for'] = client
  return headers
}

/** The service's answer as the visitor gets it: its own address in redirects becomes the service's public one. */
function replyHeaders(headers, service) {
  const out = {}
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP.has(name)) out[name] = value
  const location = out.location
  if (typeof location === 'string' && location.startsWith(service.target.origin)) out.location = `https://${service.host}${location.slice(service.target.origin.length) || '/'}`
  return out
}

/** onCall(service, claims): each request let in (the account's activity counts them: activity-upload.js). */
export function createGateway({ edgeKey, route, log = () => {}, ports = GATEWAY_PORTS, onCall = () => {} }) {
  /** Open connections per service, with the version that let them in. */
  const open = new Map()
  const upstreamHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15_000 })
  const upstreamHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15_000, rejectUnauthorized: false })
  let server, port, key, keyRaw
  const currentKey = () => {
    const raw = edgeKey()
    if (raw !== keyRaw) { key = raw ? edgePublicKey(raw) : undefined; keyRaw = raw }
    return key
  }
  const track = (id, { v: version, u: userId }, closable, serviceVersion) => {
    let set = open.get(id)
    if (!set) open.set(id, set = new Set())
    const entry = { version: Number.isInteger(serviceVersion) ? serviceVersion : (Number.isInteger(version) ? version : 1), userId, closable }
    set.add(entry)
    return () => { set.delete(entry); if (!set.size) open.delete(id) }
  }
  // Only sockets created here and handed to the authenticated peer transport can
  // carry an account identity. No HTTP header switches the public gateway to this path.
  const peers = new WeakMap()
  const check = req => {
    const claims = peers.get(req.socket)
    if (claims) {
      const service = route(claims.s)
      if (!service?.active || service.host !== claims.h || service.version !== claims.v ||
          service.userIds && !service.userIds.includes(claims.u)) return { refused: 'revoked' }
      delete req.headers['linxiq-assertion']
      return { service, claims }
    }
    const publicKey = currentKey()
    if (!publicKey) return { refused: 'no edge key' }
    return checkAssertion(req.headers['linxiq-assertion'], publicKey, route)
  }

  function handle(req, res) {
    const allowed = check(req)
    if (!allowed.service) {
      log(`services gateway: refused ${req.method} (${allowed.refused})`)
      page(res, 403, '不能访问', '这个请求没有通过灵栖的访问检查。', refusedHeader(allowed.refused))
      return
    }
    const { service, claims } = allowed, target = service.target
    try { onCall(service, claims) } catch { /* the record never breaks a request */ }
    // A service this computer answers itself (a stdio MCP server: service-stdio.js), not an address to forward to.
    if (service.handle) {
      const untrack = track(service.id, claims, () => res.destroy(), service.version)
      res.on('close', untrack)
      service.handle(req, res, claims)
      return
    }
    const isHttps = target.protocol === 'https:'
    const send = isHttps ? httpsRequest : httpRequest
    const upstream = send({
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: req.method,
      path: req.url,
      agent: isHttps ? upstreamHttpsAgent : upstreamHttpAgent,
      headers: forwardHeaders(req, service, false),
      ...(isHttps ? { rejectUnauthorized: false } : {}),
    }, answer => {
      res.writeHead(answer.statusCode ?? 502, replyHeaders(answer.headers, service))
      // Node keeps the headers back until the first piece of the body: an event stream with nothing to say yet would
      // look to its visitor like a connection that never opened.
      if (answer.headers['content-length'] === undefined) res.flushHeaders()
      answer.pipe(res)
    })
    upstream.on('socket', s => { try { s.setNoDelay(true) } catch {} })
    const untrack = track(service.id, claims, () => { upstream.destroy(); res.destroy() }, service.version)
    res.on('close', () => { untrack(); upstream.destroy() })
    upstream.on('error', error => page(res, 502, '应用没有响应', `电脑上的服务（${target.host}）没有响应：${error.code ?? error.message}`))
    req.pipe(upstream)
  }

  function upgrade(req, socket, head) {
    const allowed = check(req)
    if (!allowed.service) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
    const { service, claims } = allowed, target = service.target
    try { onCall(service, claims) } catch { /* the record never breaks a request */ }
    if (service.handle) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return }
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
    const upstream = target.protocol === 'https:' ? tlsConnect({ host: target.hostname, port, servername: target.hostname, rejectUnauthorized: false }) : netConnect(port, target.hostname)
    const untrack = track(service.id, claims, () => { upstream.destroy(); socket.destroy() }, service.version)
    const close = () => { untrack(); upstream.destroy(); socket.destroy() }
    upstream.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      const headers = forwardHeaders(req, service, true)
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map(item => `${name}: ${item}`))]
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(socket); socket.pipe(upstream)
    })
    upstream.on('error', close); socket.on('error', close); upstream.on('close', close); socket.on('close', close)
  }

  async function listen() {
    if (server) return port
    for (const candidate of [...ports, 0]) {
      const next = createServer(handle)
      // Disable Node.js default 5-minute requestTimeout so long-running LLM SSE / API streams stay alive.
      next.requestTimeout = 0
      next.headersTimeout = 0
      next.on('upgrade', upgrade)
      next.on('clientError', (_error, socket) => socket.destroy())
      try {
        await new Promise((resolve, reject) => { next.once('error', reject); next.listen(candidate, '127.0.0.1', resolve) })
        server = next; port = next.address().port
        return port
      } catch (error) {
        if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
      }
    }
    throw new Error('The services gateway found no port')
  }

  const internal = createServer(handle)
  internal.requestTimeout = 0
  internal.headersTimeout = 0
  internal.on('upgrade',upgrade)
  internal.on('clientError',(_error,socket)=>socket.destroy())

  function directRoute({ id, host, version, user } = {}) {
    const service = route(id)
    if (!service?.active || service.handle || !service.target) return undefined
    const normHost = value => String(value ?? '').toLowerCase().replace(/:443$/, '')
    if (service.host && normHost(host) !== normHost(service.host)) return undefined
    if (service.version !== version) return undefined
    if (service.userIds && !service.userIds.includes(user)) return undefined
    if (normalizeDirectMode(service.directMode) === 'off') return undefined
    return service
  }

  function directRead(binding, spec, signal) {
    const service = directRoute(binding)
    if (!service) return Promise.resolve({ ok: false, code: 'REVOKED' })
    const checked = directRequest({ mode: service.directMode, paths: service.directPaths }, spec)
    if (!checked.ok) return Promise.resolve({ ok: false, code: checked.code, reason: checked.reason })
    if (signal?.aborted) return Promise.resolve({ ok: false, code: 'ABORTED' })
    try { onCall(service, { u: binding.user, g: binding.user, k: 'browser-direct', v: service.version }) } catch {}

    const target = service.target
    const isHttps = target.protocol === 'https:'
    const send = isHttps ? httpsRequest : httpRequest
    const headers = { ...checked.headers, host: target.host, 'x-forwarded-proto': 'https', 'x-forwarded-host': service.host }
    // Local service credentials stay on host; visitor cookies are NEVER sent on direct reads.
    if (service.authorization) headers.authorization = service.authorization

    return new Promise(resolve => {
      let settled = false
      const done = value => { if (!settled) { settled = true; resolve(value) } }
      const upstream = send({
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        method: checked.method,
        path: checked.path,
        agent: isHttps ? upstreamHttpsAgent : upstreamHttpAgent,
        headers,
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      }, answer => {
        const validated = directResponse(answer)
        if (!validated.ok) {
          answer.destroy()
          untrack()
          done({ ok: false, code: validated.code, reason: validated.reason })
          return
        }
        const abort = () => { untrack(); answer.destroy(); upstream.destroy() }
        answer.on('close', untrack)
        answer.on('end', untrack)
        done({ ok: true, status: validated.status, headers: validated.headers, stream: answer, abort })
      })
      upstream.on('socket', s => { try { s.setNoDelay(true) } catch {} })
      const untrack = track(service.id, { v: service.version, u: binding.user }, () => upstream.destroy(), service.version)
      const onAbort = () => { untrack(); upstream.destroy(); done({ ok: false, code: 'ABORTED' }) }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      upstream.on('close', () => signal?.removeEventListener?.('abort', onAbort))
      upstream.on('error', error => {
        untrack()
        done({ ok: false, code: 'UPSTREAM_ERROR', reason: error.code ?? error.message })
      })
      upstream.end()
    })
  }

  return {
    directRoute,
    directRead,
    peer({id,host,version,user},device) {
      const service=route(id)
      if (!service?.active || service.host!==host || service.version!==version ||
          service.userIds && !service.userIds.includes(user)) throw Error('服务已停用或不再允许访问')
      const [inside,outside]=duplexPair()
      peers.set(inside,{s:id,h:host,v:version,u:user,k:'device',g:'device:'+device})
      inside.on('error',()=>outside.destroy())
      outside.on('close',()=>inside.destroy())
      inside.on('close',()=>outside.destroy())
      internal.emit('connection',inside)
      return outside
    },
    listen,
    get port() { return port },
    /** Ends the connections a service let in before `version` (all of them when it stops). */
    revoke(id, version = Infinity) {
      for (const entry of [...(open.get(id) ?? [])]) if (entry.version < version) entry.closable()
    },
    keepUsers(id, userIds) {
      const allowed = new Set(userIds)
      for (const entry of [...(open.get(id) ?? [])]) if (!allowed.has(entry.userId)) entry.closable()
    },
    close() {
      for (const set of open.values()) for (const entry of [...set]) entry.closable()
      open.clear()
      try { upstreamHttpAgent.destroy() } catch {}
      try { upstreamHttpsAgent.destroy() } catch {}
      server?.close(); server?.closeAllConnections?.(); server = undefined; port = undefined
    },
  }
}
