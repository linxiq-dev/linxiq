/**
 * The browsers on this computer (2026-11-27: the extension is part of linxiq, no sign-in of its own). Each browser
 * profile with the linxiq extension connects here over loopback (the computer-id ports, WebSocket
 * /linxiq/browser) and becomes a connector of this computer: `browser:<id>`, such as browser:edge-default.
 * Controllers reach it through this computer like its desktop, under the same owner switches, pause, record and
 * screen arbitration.
 *
 * Who may connect: an extension linxiq installed. Installing copies the extension into a folder per browser
 * profile with link.json { token, brand, profile, profileName }; the extension presents the token in its hello.
 * Web pages cannot open this socket (their Origin is not chrome-extension://) and cannot read the token.
 *
 * Messages, JSON over the socket:
 *   extension → here   { type: 'hello', token, brand, profile, profileName?, version }   first, within 5 s
 *   here → extension   { id, method, params, peer: { deviceId, connectionId, name } }      a controller's call
 *   extension → here   { id, result } | { id, error: { code, message } }
 *   here → extension   { type: 'peerClosed', connectionId }                               a controller left
 *   extension → here   { type: 'event', event }                                           its screen journal (takeovers …)
 *   extension → here   { type: 'flow.step', id, step, url }                               confirmation within a call
 *   here → extension   { type: 'flow.step.result', id, step, allowed?, error? }
 *   both               { type: 'ping' } / { type: 'pong' }                                every 20 s (keeps its worker up)
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WebSocketServer } from 'ws'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { whereTo } from './where-to.js'

export const BROWSER_PATH = '/linxiq/browser'
const HELLO_MS = 5_000
const PING_MS = 20_000
const CALL_MS = 120_000
const MAX_MESSAGE = 64 * 1024 * 1024
const BRANDS = { chrome: 'Chrome', edge: 'Edge', brave: 'Brave', opera: 'Opera', vivaldi: 'Vivaldi', chromium: 'Chromium', fingerprint: 'Fingerprint Chrome' }

export const brandName = brand => BRANDS[brand] ?? (brand ? brand[0].toUpperCase() + brand.slice(1) : 'Browser')
/** A browser profile's connector ID: brand and profile folder, lowercase letters, digits and dashes. */
export const browserId = (brand, profile) => `${brand}-${profile}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'browser'

/** An Agent browser's profile (agent-browsers.js): a data folder of its own that linxiq keeps, `agent-<6 hex>`. */
export const isAgentProfile = profile => /^agent-[0-9a-f]{6}$/.test(String(profile ?? ''))
/** How an Agent browser is named among the computer's browsers: "Agent·小红书". */
export const agentBrowserName = name => `Agent·${name}`

export class BrowserError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

const MAX_TRUSTED_SITES = 256
function normalizeTrustedHost(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw || raw.includes('*') || (raw.includes(':') && !/^https?:\/\//i.test(raw)) || (raw.includes('/') && !/^https?:\/\//i.test(raw))) return ''
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.port) return ''
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
    return host && !host.includes('..') && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ? host : ''
  } catch { return '' }
}
function sanitizeTrustedSites(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(normalizeTrustedHost).filter(Boolean))].sort().slice(0, MAX_TRUSTED_SITES)
}

export class BrowserHub {
  /**
   * @param {{ file: string, log?: (line: string) => void, onChange?: () => void, onEvent?: (id: string, event: object) => void, onConnect?: (entry: object) => void, computer?: () => object | null }} options
   *   file: where the token is kept (the runtime's home); onChange: the set of browsers changed; onEvent: a browser's
   *   screen journal event (takeover, handback …) for this computer's journal; computer: who this computer is, told to
   *   each browser that connects (its popup shows it); onConnect: a browser connected ({ id, brand, profile, version }).
   */
  constructor({ file, log = () => {}, onChange = () => {}, onEvent = () => {}, onConnect = () => {}, computer = () => null, onProxyAuth, onForeground, onWindowBounds }) {
    this.onConnect = onConnect
    this.onProxyAuth = onProxyAuth
    this.onForeground = onForeground
    this.onWindowBounds = onWindowBounds
    this.file = file
    this.computer = computer
    this.log = log
    this.onChange = onChange
    this.onEvent = onEvent
    this.browsers = new Map() // id → { id, brand, profile, profileName, version, socket, pending, connectedAt }
    this.views = new Map() // view ID → browser ID (a view's later calls name only the view)
    this.next = 1
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE })
  }

  /** Read persisted browsers.json config safely. */
  readStore() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }

  writeStore(data) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n', 0o600)
  }

  /** The secret linxiq writes into the extension folders it installs (created once, kept in `file`). */
  token() {
    if (this.secret) return this.secret
    let saved = this.readStore()
    if (typeof saved.token !== 'string' || saved.token.length < 32) {
      saved = { ...saved, version: 1, token: randomBytes(32).toString('base64url') }
      this.writeStore(saved)
    }
    return (this.secret = saved.token)
  }

  /** Computer-wide trusted OTP hosts synced across all browsers on this host (including new Agent browsers). */
  trustedSites() {
    return sanitizeTrustedSites(this.readStore().trustedSites)
  }

  /** Whether Agent-dedicated browsers automatically allow filling verified 4-8 digit OTP inputs on HTTPS pages (default true; passwords/cards remain blocked). */
  agentBrowserAutoOtp() {
    return this.readStore().agentBrowserAutoOtp !== false
  }

  setTrustedSites(sites) {
    const next = sanitizeTrustedSites(sites)
    const saved = { ...this.readStore(), version: 1, token: this.token(), trustedSites: next }
    this.writeStore(saved)
    this.broadcastTrustedPolicy()
    return next
  }

  setAgentBrowserAutoOtp(enabled) {
    const flag = enabled !== false
    const saved = { ...this.readStore(), version: 1, token: this.token(), agentBrowserAutoOtp: flag }
    this.writeStore(saved)
    this.broadcastTrustedPolicy()
    return flag
  }

  broadcastTrustedPolicy() {
    const payload = { type: 'trustedSites.sync', sites: this.trustedSites(), agentBrowserAutoOtp: this.agentBrowserAutoOtp() }
    for (const entry of this.browsers.values()) this.send(entry, payload)
  }

  /** An HTTP upgrade on the loopback server: true when it was this socket's (handled), false otherwise. */
  upgrade(request, socket, head) {
    if (new URL(request.url ?? '/', 'http://127.0.0.1').pathname !== BROWSER_PATH) return false
    const origin = String(request.headers.origin ?? '')
    if (!origin.startsWith('chrome-extension://')) { socket.destroy(); return true }
    this.wss.handleUpgrade(request, socket, head, ws => this.accept(ws))
    return true
  }

  accept(ws) {
    let entry = null
    const hello = setTimeout(() => ws.close(4001, 'hello expected'), HELLO_MS)
    ws.on('message', data => {
      let message
      try { message = JSON.parse(String(data)) } catch { return }
      if (!entry) {
        clearTimeout(hello)
        entry = this.register(ws, message)
        if (!entry) ws.close(4003, 'not installed by linxiq')
        return
      }
      this.receive(entry, message)
    })
    ws.on('close', () => { clearTimeout(hello); if (entry) this.unregister(entry) })
    ws.on('error', () => {})
  }

  register(ws, hello) {
    if (hello?.type !== 'hello' || typeof hello.token !== 'string') return null
    const expected = Buffer.from(this.token()), given = Buffer.from(hello.token)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) { this.log('browsers: a connection with a wrong token was refused'); return null }
    const brand = /^[a-z]{2,16}$/.test(hello.brand) ? hello.brand : 'chrome'
    const profile = typeof hello.profile === 'string' && hello.profile ? hello.profile.slice(0, 64) : 'Default'
    const id = browserId(brand, profile)
    // The same profile again (its worker restarted): the new socket replaces the old one.
    const old = this.browsers.get(id)
    if (old) { this.unregister(old); old.socket.close(4000, 'replaced') }
    const entry = { id, brand, profile, profileName: typeof hello.profileName === 'string' ? hello.profileName.slice(0, 64) : undefined,
      version: typeof hello.version === 'string' ? hello.version.slice(0, 32) : undefined,
      build: typeof hello.build === 'string' ? hello.build.slice(0, 64) : undefined, socket: ws, pending: new Map(), connectedAt: Date.now() }
    entry.ping = setInterval(() => this.send(entry, { type: 'ping' }), PING_MS)
    this.browsers.set(id, entry)
    this.send(entry, {
      type: 'welcome',
      id,
      computer: this.computer(),
      trustedSites: this.trustedSites(),
      agentBrowserAutoOtp: this.agentBrowserAutoOtp(),
    })
    this.log(`browsers: ${this.name(entry)} connected (${id}, ${entry.version ?? '?'})`)
    this.onChange()
    try { this.onConnect(entry) } catch (error) { this.log(`browsers: ${error.message}`) }
    return entry
  }

  unregister(entry) {
    clearInterval(entry.ping)
    if (this.browsers.get(entry.id) !== entry) return
    this.browsers.delete(entry.id)
    for (const { reject } of entry.pending.values()) reject(new BrowserError('BROWSER_GONE', `${this.name(entry)} disconnected (the browser closed or its extension restarted)`))
    for (const [view, owner] of this.views) if (owner === entry.id) this.views.delete(view)
    this.log(`browsers: ${this.name(entry)} disconnected`)
    this.onChange()
  }

  receive(entry, message) {
    if (message?.type === 'ping') { this.send(entry, { type: 'pong' }); return }
    if (message?.type === 'pong') return
    if (message?.type === 'handoff.foreground') {
      const { id, bounds } = message
      if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || !isAgentProfile(entry.profile)) return
      if (entry.foreground) { this.send(entry, { type: 'handoff.foreground-result', id, moved: false }); return }
      entry.foreground = true
      void Promise.resolve().then(() => this.onForeground?.(entry.id, bounds)).catch(() => false)
        .then(moved => this.send(entry, { type: 'handoff.foreground-result', id, moved: moved === true }))
        .finally(() => { entry.foreground = false })
      return
    }
    if (message?.type === 'proxy.auth') {
      const { id, challenge } = message
      if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || !isAgentProfile(entry.profile) || !this.onProxyAuth) return
      void Promise.resolve().then(() => this.onProxyAuth(entry.id, challenge)).then(
        credentials => this.send(entry, { type: 'proxy.answer', id, credentials }),
        () => this.send(entry, { type: 'proxy.answer', id }),
      )
      return
    }
    if (message?.type === 'window.bounds') {
      if (isAgentProfile(entry.profile) && message.bounds && typeof message.bounds === 'object') {
        try { this.onWindowBounds?.(entry.id, message.bounds) } catch { /* ignore */ }
      }
      return
    }
    if (message?.type === 'trustedSites.set') {
      if (Array.isArray(message.sites)) {
        try { this.setTrustedSites(message.sites) } catch { /* ignore */ }
      }
      return
    }
    if (message?.type === 'event' && message.event && typeof message.event === 'object') { this.onEvent(entry.id, message.event); return }
    const waiting = message?.id !== undefined ? entry.pending.get(message.id) : undefined
    if (message?.type === 'vault.fill') {
      const { id, reference, document } = message
      const answer = result => this.send(entry, { type: 'vault.answer', id, ...result })
      if (!waiting?.resolveVault || waiting.filling) { answer({ error: '没有可用的保险箱代填授权' }); return }
      waiting.filling = true
      void Promise.resolve().then(() => waiting.resolveVault({ reference, document, signal: waiting.signal })).then(
        value => { if (!waiting.signal.aborted) answer({ answer: value }) },
        error => { if (!waiting.signal.aborted) answer({ error: error.code === 'VAULT_FILL_REFUSED' ? error.message : '保险箱代填未获允许' }) },
      ).finally(() => { waiting.filling = false })
      return
    }
    if (message?.type === 'vault.result') {
      if (waiting?.resolveVault && typeof message.ticket === 'string') waiting.vaultResult?.(message.ticket, message.ok === true)
      return
    }
    if (message?.type === 'pay.ask') {
      const { id, ask, request } = message
      const answer = result => this.send(entry, { type: 'pay.answer', id, ask, ...result })
      if (!waiting?.pays || !request || typeof request !== 'object' || typeof request.url !== 'string' || request.url.length > 16_384) { answer({ error: '这台电脑上的灵栖没法请本人同意付款，没有点' }); return }
      void Promise.resolve().then(() => waiting.pays(request)).then(() => answer({ allowed: true }), error => answer({ error: String(error.message).slice(0, 500) }))
      return
    }
    if (message?.type === 'flow.step') {
      const { id, step, url, shot, amount } = message
      const send = result => this.send(entry, { type: 'flow.step.result', id, step, ...result })
      if (!waiting?.confirmFlowStep || waiting.confirming || !Number.isInteger(step) || step <= waiting.lastStep ||
        typeof url !== 'string' || url.length > 16_384) {
        send({ error: '这一步没有可用的回放授权' })
        return
      }
      waiting.confirming = true
      waiting.lastStep = step
      void Promise.resolve().then(() => waiting.confirmFlowStep({ step, url, signal: waiting.signal, ...(typeof shot === 'string' ? { shot } : {}), ...(typeof amount === 'string' ? { amount: amount.slice(0, 40) } : {}) })).then(
        answer => { if (!waiting.signal.aborted) send({ allowed: answer?.allowed === true }) },
        error => { if (!waiting.signal.aborted) send({ error: error.message }) },
      ).finally(() => { waiting.confirming = false })
      return
    }
    if (!waiting) return
    if (message.error) waiting.reject(new BrowserError(String(message.error.code ?? 'BROWSER_FAILED'), String(message.error.message ?? 'The browser call failed')))
    else waiting.resolve(message.result)
  }

  send(entry, message) {
    try { entry.socket.send(JSON.stringify(message)); return true } catch { return false }
  }

  /** The connected browsers, with display names that tell several profiles of one browser apart. */
  list() {
    return [...this.browsers.values()].map(entry => ({ id: entry.id, brand: entry.brand, profile: entry.profile, profileName: entry.profileName,
      name: this.name(entry), version: entry.version, connectedAt: entry.connectedAt, ...(isAgentProfile(entry.profile) ? { agent: true } : {}) }))
  }

  /** "Edge", or "Edge（个人）" when this computer has more than one profile of Edge connected; an Agent browser "Agent·小红书". */
  name(entry) {
    if (isAgentProfile(entry.profile)) return agentBrowserName(entry.profileName || entry.profile)
    const brand = brandName(entry.brand)
    const several = [...this.browsers.values()].filter(other => other.brand === entry.brand && !isAgentProfile(other.profile)).length > 1
    return several ? `${brand}（${entry.profileName || entry.profile}）` : brand
  }

  get(id) {
    const entry = this.browsers.get(id)
    if (!entry) throw new BrowserError('BROWSER_NOT_CONNECTED', `No browser ${id} is connected to this computer now (open it, or have the person install the linxiq extension in it: ${whereTo('浏览器管理', 'browsers install <浏览器>')})`)
    return entry
  }

  /** One call to a browser: the extension's method with the calling controller. */
  call(id, method, params, peer, { timeoutMs = CALL_MS, confirmFlowStep, resolveVault, vaultResult, pays, signal } = {}) {
    let entry
    try { entry = this.get(id) } catch (error) { return Promise.reject(error) }
    const requestId = this.next++
    return new Promise((resolve, reject) => {
      const lifetime = new AbortController()
      const stop = () => {
        clearTimeout(timer)
        entry.pending.delete(requestId)
        signal?.removeEventListener('abort', abort)
        lifetime.abort()
      }
      const fail = error => {
        if (signal) this.send(entry, { type: 'flow.cancel', id: requestId })
        stop()
        reject(error)
      }
      const abort = () => fail(new BrowserError('BROWSER_CANCELLED', '这次浏览器操作已取消'))
      const timer = setTimeout(() => fail(new BrowserError('BROWSER_TIMEOUT', `${this.name(entry)} did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
      entry.pending.set(requestId, { resolve: result => { stop(); resolve(result) }, reject: fail,
        ...(pays ? { pays } : {}),
        ...(resolveVault ? { resolveVault, vaultResult, signal: lifetime.signal } : {}),
        ...(confirmFlowStep ? { confirmFlowStep, signal: lifetime.signal, lastStep: 0, confirming: false } : {}) })
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      const sent = this.send(entry, { id: requestId, method, params: params ?? {}, peer: peer ? { deviceId: peer.deviceId, connectionId: peer.connectionId, name: peer.name } : undefined })
      if (!sent) fail(new BrowserError('BROWSER_GONE', `${this.name(entry)} is not reachable`))
    })
  }

  /** Resolves true when browser `id` is connected (now or within `ms`), false otherwise. */
  waitFor(id, ms) {
    if (this.browsers.has(id)) return Promise.resolve(true)
    return new Promise(resolve => {
      const done = value => { clearTimeout(timer); clearInterval(check); resolve(value) }
      const timer = setTimeout(() => done(false), ms)
      const check = setInterval(() => { if (this.browsers.has(id)) done(true) }, 250)
    })
  }

  /** A controller's connection closed: each browser ends what it opened (views, takeovers). */
  peerClosed(connectionId) {
    for (const entry of this.browsers.values()) this.send(entry, { type: 'peerClosed', connectionId })
  }

  close() {
    for (const entry of [...this.browsers.values()]) { this.unregister(entry); entry.socket.close(1001, 'linxiq is stopping') }
    this.wss.close()
  }
}

/** The token file in a runtime home. */
export const browsersFile = home => join(home, 'browsers.json')
