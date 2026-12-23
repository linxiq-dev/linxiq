/**
 * Calling the account's published services from this computer, without a browser (linxiq docs/design/
 * identity-and-access.md, section 8): this computer's linxiq trades its own credential for a token to one service
 * (POST /oauth/token, token exchange: 15 minutes, nothing to confirm — signing in here was the consent) and sends it in
 * Linxiq-Token for external access. An eligible same-account service uses the direct device path first.
 * The decision is made before forwarding any body; failed writes are never replayed on the other transport.
 *
 *   accessToken(target)   a token for scripts (`linxiq token <服务>`): the caller holds it a few minutes
 *   connect(target, port) a local entry http://127.0.0.1:<port> that this linxiq keeps (across restarts): programs
 *                         and MCP clients call it as if the service ran here; HTTP, streamed answers and WebSockets
 *   call(...)             one request (the Agents' link_services call)
 *
 * A target is a service's https address (its page too) or its name or hostname as the account's workbench lists it
 * (its own services and those shared with it). Local entries listen on 127.0.0.1 only: any program of this computer
 * may use them, as any program here may act as this computer anyway.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer, request as localRequest } from 'node:http'
import { connect as localConnect } from 'node:net'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange'
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'
/** A token is asked for again this long before it ends. */
const RENEW_MS = 60_000
const LIST_TTL_MS = 60_000
/** Local entries: a port per service, stable (derived from its hostname) unless the person picks one. */
const PORT_FIRST = 18100, PORT_SPAN = 800
const MAX_ENTRIES = 20
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host'])
const MESSAGES = {
  SERVICE_TARGET_UNKNOWN: '账号里没有这个服务：用服务的 https 地址，或者「服务」里列出的名称',
  invalid_grant: '这台电脑不能打开这个服务（没有权限、服务已暂停或已移除）',
  invalid_target: '服务地址不对',
  unsupported_grant_type: '这个灵栖服务器还不支持用设备身份调用服务，请先升级服务端',
}

export const stablePort = host => PORT_FIRST + (createHash('sha256').update(host).digest().readUInt32BE(0) % PORT_SPAN)
const fail = (message, code) => Object.assign(new Error(message), { code })

/**
 * @param {{ home: string, server: () => string | undefined, account: () => string | undefined, token: () => Promise<string>,
 *   fetch?: typeof fetch, log?: (line: string) => void, upstream?: { request: typeof httpsRequest, connect: typeof tlsConnect } }} options
 */
export function createServiceAccess({ home, direct, server, account, token, fetch: request = globalThis.fetch, log = () => {},
  upstream = { request: httpsRequest, connect: tlsConnect } }) {
  const tokens = new Map(), pending = new Map(), listening = new Map()
  let catalog, entries = [], loadedFrom

  async function api(method, path, body) {
    const base = server()
    if (!base) throw fail('这台电脑还没有登录灵栖账号', 'SERVICE_UNSUPPORTED')
    const response = await request(new URL(path, base), {
      method, headers: { authorization: `Bearer ${await token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw fail(`灵栖服务器拒绝了请求（${data?.error?.code ?? response.status}）`, data?.error?.code)
    return data
  }

  /** The account's services by hostname: its own and those shared with it (read at most once a minute). */
  async function services() {
    if (!catalog || Date.now() - catalog.at > LIST_TTL_MS) {
      // Any computer of the account (a sandbox an Agent added too) reads its directory; an older Server has only the
      // workbench, which only the person's own computers may read.
      let items
      try { items = (await api('GET', '/api/v1/services/directory')).items ?? [] }
      catch (error) {
        if (error.code && error.code !== 'METHOD_NOT_FOUND') throw error
        const list = await api('GET', '/api/v1/workbench/services')
        items = [...(list.items ?? []), ...(list.shared ?? [])]
      }
      const found = items.flatMap(item => {
        try {
          const parsed = new URL(item.url)
          return [{ name: item.name, host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase(), port: Number(parsed.port || 443), url: item.url }]
        } catch { return [] }
      })
      catalog = { at: Date.now(), found }
    }
    return catalog.found
  }

  /** A target → { host, hostname, port, name, path }: an https address of a service, or a name or host from the workbench. */
  async function resolve(target) {
    const text = String(target ?? '').trim()
    if (!text) throw fail('要指明是哪个服务：它的 https 地址或名称', 'SERVICE_TARGET_UNKNOWN')
    let address
    try { address = new URL(text) } catch { address = undefined }
    const list = await services()
    if (address) {
      if (address.protocol !== 'https:') throw fail('服务地址要是 https://…', 'SERVICE_TARGET_UNKNOWN')
      const wanted = address.host.toLowerCase()
      const found = list.find(item => item.host === wanted)
      if (!found) throw fail(MESSAGES.SERVICE_TARGET_UNKNOWN, 'SERVICE_TARGET_UNKNOWN')
      return { ...found, path: address.pathname + address.search }
    }
    const lower = text.toLowerCase()
    const found = list.find(item => item.host === lower || item.hostname === lower) ?? list.find(item => item.name === text)
    if (!found) throw fail(MESSAGES.SERVICE_TARGET_UNKNOWN, 'SERVICE_TARGET_UNKNOWN')
    return { ...found, path: '/' }
  }

  /**
   * A token to `host`, from the cache while it has more than a minute left; one exchange at a time per host and actor.
   * actor: the Agent this computer calls for (its controller's device ID, an Agent's link_services): the token names it
   * (linxiq_actor; the service's computer then records the Agent as the caller). A Server that does not take it for
   * this device (an older one ignores it) gives a token for this computer alone.
   */
  async function tokenFor(host, actor) {
    const slot = actor ? `${host}\n${actor}` : host
    const kept = tokens.get(slot)
    if (kept && kept.expiresAt - RENEW_MS > Date.now()) return kept
    if (!pending.has(slot)) {
      pending.set(slot, (async () => {
        const base = server()
        if (!base) throw fail('这台电脑还没有登录灵栖账号', 'SERVICE_UNSUPPORTED')
        const subject = await token(), endpoint = new URL('/oauth/token', base)
        // This computer's token bound to its process's key (DPoP, the SDK's dpop.ts) goes with its proof.
        const proof = globalThis[Symbol.for('linxiq.dpop')]?.proof('POST', endpoint.href, subject)
        const response = await request(endpoint, {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(proof ? { dpop: proof } : {}) }, signal: AbortSignal.timeout(30_000),
          body: new URLSearchParams({ grant_type: TOKEN_EXCHANGE, subject_token: subject, subject_token_type: ACCESS_TOKEN_TYPE, resource: `https://${host}`,
            ...(actor ? { linxiq_actor: actor } : {}) }),
        })
        const data = await response.json().catch(() => ({}))
        // The caller is not one of this account's devices (or not any more): the call is this computer's own.
        if (actor && data.error === 'invalid_request') return tokenFor(host)
        if (!response.ok || typeof data.access_token !== 'string') {
          const code = data.error ?? `HTTP_${response.status}`
          throw fail(MESSAGES[code] ?? `没能拿到这个服务的令牌（${code}）`, code)
        }
        const issued = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in ?? 300) * 1000 }
        tokens.set(slot, issued)
        return issued
      })().finally(() => pending.delete(slot)))
    }
    return pending.get(slot)
  }

  // ---- Local entries ----

  const files = () => {
    const scope = createHash('sha256').update(JSON.stringify([server() ?? '', account() ?? ''])).digest('hex').slice(0, 24)
    const dir = join(home, 'services')
    return { dir, file: join(dir, `${scope}.entries.json`) }
  }
  function load() {
    const { file } = files()
    if (loadedFrom === file) return
    loadedFrom = file
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      entries = Array.isArray(saved.entries) ? saved.entries.filter(item => typeof item?.host === 'string' && Number.isInteger(item.port)) : []
    } catch { entries = [] }
  }
  function save() {
    const { dir, file } = files()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(file, JSON.stringify({ entries }, null, 2) + '\n', 0o600)
  }

  /** The headers a request takes to the service: its own, minus hop-by-hop ones, plus the token. */
  function outgoing(headers, host, access) {
    const out = {}
    for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP.has(name) && !name.startsWith('linxiq-')) out[name] = value
    out.host = host
    if (access) out['linxiq-token'] = access
    return out
  }

  /** One local entry: http://127.0.0.1:<port> → https://<host>, the token added (and renewed) by this linxiq. */
  function listen(entry) {
    const failed = (res, error) => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: error.code ?? 'SERVICE_UNREACHABLE', message: error.message } }))
    }
    async function route(req) {
      const local = direct && await direct('https://'+entry.host+'/').catch(()=>undefined)
      if (local) {
        const target = new URL(local)
        const headers = outgoing(req.headers,target.host)
        if (headers.origin === 'http://127.0.0.1:'+entry.port) headers.origin = target.origin
        return { local:true, address:{host:target.hostname,port:Number(target.port)}, headers, path:target.pathname.slice(0,-1)+req.url }
      }
      const access = (await tokenFor(entry.host,entry.actor)).token
      const parsed = new URL('https://' + entry.host)
      const port = Number(parsed.port || 443)
      return { address:{host:parsed.hostname,port,servername:parsed.hostname}, headers:outgoing(req.headers,parsed.host,access), path:req.url }
    }
    const proxy = createServer(async (req, res) => {
      let via
      try { via = await route(req) } catch (error) { failed(res,error);return }
      const send = via.local ? localRequest : upstream.request
      const out = send({ ...via.address, method:req.method, path:via.path, headers:via.headers }, answer => {
        const headers = { ...answer.headers }
        delete headers.connection; delete headers['keep-alive']; delete headers['transfer-encoding']
        res.writeHead(answer.statusCode ?? 502, headers)
        answer.pipe(res)
      })
      out.on('error', error => failed(res, error))
      res.on('close', () => out.destroy())
      req.pipe(out)
    })
    proxy.on('upgrade', async (req, socket, head) => {
      let via
      try { via = await route(req) } catch { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); return }
      const connect = via.local ? localConnect : upstream.connect
      const remote = connect({ ...via.address, ALPNProtocols:['http/1.1'] }, () => {
        const headers = { ...via.headers, connection:'Upgrade', upgrade:req.headers.upgrade }
        remote.write(`${req.method} ${via.path} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`)
        if (head?.length) remote.write(head)
        remote.pipe(socket); socket.pipe(remote)
      })
      const close = () => { remote.destroy(); socket.destroy() }
      // Either side ending ends both (the HTTP server keeps upgraded sockets half-open otherwise).
      for (const side of [remote, socket]) for (const event of ['error', 'end', 'close']) side.on(event, close)
    })
    return new Promise((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(entry.port, '127.0.0.1', () => { proxy.off('error', reject); proxy.on('error', error => log(`service entry ${entry.host}: ${error.message}`)); resolve(proxy) })
    })
  }

  async function open(entry) {
    if (listening.has(entry.host)) return
    listening.set(entry.host, await listen(entry))
    log(`service entry: http://127.0.0.1:${entry.port} → https://${entry.host}`)
  }
  const view = entry => ({ name: entry.name, host: entry.host, url: `http://127.0.0.1:${entry.port}`, port: entry.port, listening: listening.has(entry.host) })

  return {
    resolve,
    /** A token to one service for a script; the caller keeps it a few minutes (`linxiq token`). */
    async accessToken(target) {
      const found = await resolve(target)
      const issued = await tokenFor(found.host)
      return { token: issued.token, expiresAt: issued.expiresAt, host: found.host, name: found.name }
    },
    /**
     * A local entry for a service (kept across restarts); the same service again answers its entry. actor: the Agent
     * that asked for it (link_services connect): its MCP client calls through it, so the calls are that Agent's.
     */
    async connect(target, port, actor) {
      load()
      const found = await resolve(target)
      let entry = entries.find(item => item.host === found.host)
      if (!entry) {
        if (entries.length >= MAX_ENTRIES) throw fail(`本机入口最多 ${MAX_ENTRIES} 个，先断开不用的`, 'SERVICE_ENTRY_LIMIT')
        const wanted = port === undefined ? undefined : Number(port)
        if (wanted !== undefined && (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535)) throw fail('端口要在 1024 到 65535 之间', 'INVALID_ARGUMENT')
        const used = new Set(entries.map(item => item.port))
        let chosen = wanted ?? stablePort(found.host)
        if (wanted === undefined) while (used.has(chosen)) chosen = PORT_FIRST + ((chosen - PORT_FIRST + 1) % PORT_SPAN)
        else if (used.has(chosen)) throw fail(`端口 ${chosen} 已经给了别的服务`, 'INVALID_ARGUMENT')
        entry = { host: found.host, name: found.name, port: chosen, ...(typeof actor === 'string' && actor ? { actor } : {}) }
        try { await open(entry) } catch (error) { throw fail(error.code === 'EADDRINUSE' ? `本机端口 ${chosen} 已被占用，用 --port 换一个` : error.message, error.code) }
        entries.push(entry); save()
      } else await open(entry)
      return view(entry)
    },
    async disconnect(target) {
      load()
      const text = String(target ?? '').trim()
      let host = text.toLowerCase()
      try { host = new URL(text).host.toLowerCase() } catch {
        host = entries.find(item => item.name === text || item.host === host || item.host.split(':')[0] === host)?.host ?? host
      }
      const entry = entries.find(item => item.host === host)
      if (!entry) throw fail('没有这个服务的本机入口', 'SERVICE_ENTRY_NOT_FOUND')
      const proxy = listening.get(host)
      proxy?.close(); proxy?.closeAllConnections?.(); listening.delete(host)
      entries = entries.filter(item => item !== entry); save()
      return { removed: entry.name ?? entry.host }
    },
    connections() { load(); return { items: entries.map(view) } },
    /** One request to a service (the Agents' link_services call): its answer, the body cut at 64 KB. */
    async call({ target, method = 'GET', path, headers = {}, body, actor, signal }) {
      const found = await resolve(target)
      const local = direct && await direct('https://'+found.host+'/').catch(()=>undefined)
      const issued = local ? null : await tokenFor(found.host, typeof actor === 'string' && actor ? actor : undefined)
      const at = typeof path === 'string' && path.startsWith('/') ? path : found.path
      const payload = body === undefined || body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
      const response = await request(local ? local.slice(0,-1)+at : `https://${found.host}${at}`, {
        method: String(method).toUpperCase(), redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        headers: { ...(payload && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...headers, ...(issued ? { 'linxiq-token': issued.token } : {}) },
        ...(payload ? { body: payload } : {}),
      })
      const text = await response.text()
      const kept = Object.fromEntries([...response.headers].filter(([name]) => ['content-type', 'location', 'mcp-session-id', 'www-authenticate'].includes(name)))
      return { status: response.status, headers: kept, body: text.slice(0, 65_536), ...(text.length > 65_536 ? { truncated: text.length } : {}) }
    },
    /** Opens the entries kept from before (after signing in or a restart). */
    async start() {
      load()
      for (const entry of entries) await open(entry).catch(error => log(`service entry ${entry.host}: ${error.message}`))
    },
    close() { for (const proxy of listening.values()) { proxy.close(); proxy.closeAllConnections?.() } listening.clear() },
  }
}
