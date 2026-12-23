/**
 * The local gateway of the service workbench (services.js): the only thing this computer's Cloudflare Tunnel reaches
 * (127.0.0.1, its port in the tunnel's ingress). It forwards a request to a published service's target only when the
 * request carries a Linxiq-Assertion the linxiq-edge Worker signed (Ed25519, 30 seconds) for that service, its hostname
 * and a version not older than the service's (a visitor removed or the service paused ends older sessions at once,
 * long connections included). The targets come from this computer (the person set them here), never from a request.
 *
 *   route(serviceId) → { target: URL, host, version, active, authorization? } | { handle(req, res), host, version, active } | undefined
 */
import { duplexPair } from 'node:stream'
import { createPublicKey, verify } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { directRequest, directResponse, isLoopback } from './service-direct-resource.js'

export const GATEWAY_PORTS = [47831, 47832, 47833]
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex')
const MAX_AHEAD_S = 120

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

/** The claims of a valid assertion for a service this gateway serves, or the reason it is refused. */
export function checkAssertion(header, key, route, now = Date.now() / 1000) {
  const [body, signature] = String(header ?? '').split('.')
  if (!body || !signature) return { refused: 'no assertion' }
  let claims
  try {
    if (!verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64url'))) return { refused: 'bad signature' }
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch { return { refused: 'bad assertion' } }
  if (typeof claims?.e !== 'number' || claims.e <= now || claims.e > now + MAX_AHEAD_S) return { refused: 'expired' }
  const service = route(String(claims.s ?? ''))
  if (!service) return { refused: 'unknown service' }
  if (claims.h !== service.host) return { refused: 'wrong host' }
  if (!service.active) return { refused: 'paused' }
  if (typeof claims.v !== 'number' || claims.v < service.version) return { refused: 'revoked' }
  if (service.userIds && !service.userIds.includes(claims.u)) return { refused: 'revoked' }
  return { claims, service }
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
  const client = req.headers['cf-connecting-ip']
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
export function createGateway({ edgeKey, companyKey = () => undefined, route, log = () => {}, ports = GATEWAY_PORTS, onCall = () => {} }) {
  /** Open connections per service, with the version that let them in. */
  const open = new Map()
  let server, port, key, keyRaw, directKey, directRaw
  const currentKey = () => {
    const raw = edgeKey()
    if (raw !== keyRaw) { key = raw ? edgePublicKey(raw) : undefined; keyRaw = raw }
    return key
  }
  const track = (id, { v: version, u: userId }, closable) => {
    let set = open.get(id)
    if (!set) open.set(id, set = new Set())
    const entry = { version, userId, closable }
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
    const proof = req.headers['linxiq-assertion']
    const allowed = checkAssertion(proof, publicKey, route)
    if (allowed.refused !== 'bad signature') return allowed
    const raw = companyKey()
    if (raw !== directRaw) { directKey = raw ? edgePublicKey(raw) : undefined; directRaw = raw }
    return directKey ? checkAssertion(proof, directKey, id => {
      const service = route(id)
      return service?.companyOffice ? service : undefined
    }) : allowed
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
      const untrack = track(service.id, claims, () => res.destroy())
      res.on('close', untrack)
      service.handle(req, res, claims)
      return
    }
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const upstream = send({ hostname: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80), method: req.method, path: req.url,
      headers: forwardHeaders(req, service, false), ...(target.protocol === 'https:' ? { rejectUnauthorized: false } : {}) }, answer => {
      res.writeHead(answer.statusCode ?? 502, replyHeaders(answer.headers, service))
      // Node keeps the headers back until the first piece of the body: an event stream with nothing to say yet would
      // look to its visitor like a connection that never opened.
      if (answer.headers['content-length'] === undefined) res.flushHeaders()
      answer.pipe(res)
    })
    const untrack = track(service.id, claims, () => { upstream.destroy(); res.destroy() })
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
    const untrack = track(service.id, claims, () => { upstream.destroy(); socket.destroy() })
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
  internal.on('upgrade',upgrade)
  internal.on('clientError',(_error,socket)=>socket.destroy())
  const directRoute = ({ service: id, host, version, user }) => {
    const service = route(id)
    return service?.active && service.directPaths?.length && service.host === host && service.version === version &&
      (!service.userIds || service.userIds.includes(user)) && isLoopback(service.target?.hostname) ? service : undefined
  }
  return {
    directRoute,
    directRead(binding, spec, signal) {
      const service = directRoute(binding)
      if (!service || !directRequest(service.directPaths, spec)) return Promise.reject(Object.assign(new Error('Direct request declined'), { code: 'POLICY' }))
      const { target } = service
      const send = target.protocol === 'https:' ? httpsRequest : httpRequest
      const claims = { v: binding.version, u: binding.user, k: 'browser', s: service.id, h: service.host }
      return new Promise((resolve, reject) => {
        const hostname = target.hostname.replace(/^\[|\]$/g, '')
        const upstream = send({ hostname: hostname === 'localhost' ? '127.0.0.1' : hostname, port: target.port,
          method: spec.method, path: spec.path, signal,
          headers: forwardHeaders({ headers: { ...spec.headers, 'accept-encoding': 'identity' } }, service, false),
          ...(target.protocol === 'https:' && { rejectUnauthorized: false }) }, response => {
          const head = directResponse(response, spec)
          if (!head) {
            upstream.destroy()
            reject(Object.assign(new Error('Direct response declined'), { code: 'POLICY' }))
            return
          }
          try { onCall(service, claims) } catch { /* activity recording is optional */ }
          resolve({ ...head, body: response })
        })
        const untrack = track(service.id, claims, () => upstream.destroy(new Error('Direct access was revoked')))
        upstream.on('error', reject)
        upstream.on('close', untrack)
        upstream.end()
      })
    },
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
      server?.close(); server?.closeAllConnections?.(); server = undefined; port = undefined
    },
  }
}
