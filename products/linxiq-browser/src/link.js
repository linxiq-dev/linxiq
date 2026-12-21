/**
 * This browser's connection to the linxiq on its computer (products/linxiq-computer/browsers.js): a WebSocket on
 * loopback, the first of three ports that answers. The browser is a connector of that computer, reached through it;
 * it has no sign-in or identity of its own. linxiq installed this extension into this browser profile and wrote
 * link.json next to it: the token it checks, which browser and profile this is, and the port linxiq listens on when
 * the system reserved the usual three (computer-id.js). It is read again before each attempt, since linxiq rewrites
 * the port when it starts again.
 *
 *   here → linxiq   { type: 'hello', token, brand, profile, profileName, version, build }, then answers and events
 *   linxiq → here   { type: 'welcome', id, computer }, then calls { id, method, params, peer }, peerClosed, ping
 *
 * The worker stays up while the socket has traffic (Chrome 116+): both ends ping every 20 s, and an alarm every
 * minute connects again after the browser stopped the worker.
 */
import { FLOW_CONFIRM_MS } from './flow.js'

const PORTS = [47821, 47822, 47823]
const PATH = '/linxiq/browser'
const PING_MS = 20_000
const OPEN_MS = 3_000

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

const state = { connected: false, id: null, computer: null, error: null, since: null }
const hostPolicy = { trustedSites: [], agentBrowserAutoOtp: false }
const peerNames = new Map() // controller device ID → its name, as linxiq says with each call
const flowChecks = new Map()
const flowRuns = new Map()
const vaultChecks = new Map()
const proxyChecks = new Map()
const foregroundChecks = new Map()
let socket = null, connecting = null, device = null, retry = 1_000, config, pinger

/** What the popup shows: connected or not, to which computer, as which browser. */
export const linkStatus = () => ({ ...state, brand: config?.brand, profile: config?.profile, profileName: config?.profileName, ...(config?.agent === true ? { agent: true } : {}), version: chrome.runtime.getManifest().version })
/** This browser is an Agent browser linxiq keeps for Agents (agent-browsers.js; link.json says agent: true). */
export const isAgentBrowser = () => config?.agent === true
/** Computer-wide trusted OTP sites synced from linxiq-service (shared across all browsers on this host). */
export const hostTrustedSites = () => [...hostPolicy.trustedSites]
/** True when this is an Agent-dedicated browser and the host enables autonomous OTP filling on HTTPS pages. */
export const agentBrowserAutoOtpEnabled = () => isAgentBrowser() && hostPolicy.agentBrowserAutoOtp === true
export const peerName = deviceId => peerNames.get(deviceId) ?? String(deviceId ?? '').slice(0, 8)

async function readConfig() {
  try {
    const response = await fetch(chrome.runtime.getURL('link.json'), { cache: 'no-store' })
    if (!response.ok) return null
    const value = await response.json()
    return typeof value?.token === 'string' && value.token ? value : null
  } catch { return null }
}

/** Send one message to linxiq; false when not connected. */
export function send(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  try { socket.send(JSON.stringify(message)); return true } catch { return false }
}

export async function proxyCredentials(challenge) {
  await connect()
  if (!isAgentBrowser() || !socket) return undefined
  const id = crypto.randomUUID()
  return new Promise(resolve => {
    const finish = credentials => { clearTimeout(timer); proxyChecks.delete(id); resolve(credentials) }
    const timer = setTimeout(finish, 5000)
    proxyChecks.set(id, finish)
    if (!send({ type: 'proxy.auth', id, challenge })) finish()
  })
}

export function foregroundAgentWindow(bounds) {
  if (!isAgentBrowser() || state.computer?.platform !== 'darwin') return Promise.resolve(undefined)
  const id = crypto.randomUUID()
  return new Promise(resolve => {
    const finish = moved => { clearTimeout(timer); foregroundChecks.delete(id); resolve(moved === true) }
    const timer = setTimeout(finish, 2600)
    foregroundChecks.set(id, finish)
    if (!send({ type: 'handoff.foreground', id, bounds })) finish(false)
  })
}

/** One port: open, say hello, wait for the welcome. */
function open(port) {
  return new Promise(resolve => {
    let ws
    try { ws = new WebSocket(`ws://127.0.0.1:${port}${PATH}`) } catch { resolve(null); return }
    const timer = setTimeout(() => { try { ws.close() } catch {} resolve(null) }, OPEN_MS)
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token: config.token, brand: config.brand, profile: config.profile, profileName: config.profileName,
      version: chrome.runtime.getManifest().version, build: chrome.runtime.getManifest().version_name }))
    ws.onmessage = event => {
      let message
      try { message = JSON.parse(event.data) } catch { return }
      if (message?.type !== 'welcome') return
      clearTimeout(timer)
      ws.onmessage = null
      resolve({ ws, welcome: message })
    }
    ws.onclose = event => { clearTimeout(timer); resolve(event.code === 4003 ? { refused: true } : null) }
    ws.onerror = () => {}
  })
}

function confirmFlowStep(ws, id, { step, url, shot, amount }) {
  return new Promise((resolve, reject) => {
    const finish = result => {
      clearTimeout(timer)
      flowChecks.delete(id)
      if (result?.allowed === true) resolve(result)
      else reject(new Error(result?.error ?? '没有收到同意，这一步没有执行'))
    }
    const timer = setTimeout(finish, FLOW_CONFIRM_MS + 60_000)
    if (socket !== ws || flowChecks.has(id) || flowRuns.get(id)?.signal.aborted) {
      clearTimeout(timer)
      reject(new Error('回放已结束，这一步没有执行'))
      return
    }
    flowChecks.set(id, { ws, step, finish })
    if (!send({ type: 'flow.step', id, step, url, ...(shot ? { shot } : {}), ...(amount ? { amount } : {}) })) finish()
  })
}

/** An input that would pay: the computer asks its person (pay.js). Resolves once they said yes; throws with what to tell the Agent. */
const payChecks = new Map()
let payAsk = 0
function askToPay(ws, id, request) {
  const ask = ++payAsk
  return new Promise((resolve, reject) => {
    const finish = answer => { clearTimeout(timer); payChecks.delete(ask); if (answer?.allowed === true) resolve(); else reject(new Error(answer?.error ?? '没能请本人同意付款，按钮没有点。把灵栖更新到最新版再试。')) }
    const timer = setTimeout(finish, 100_000)
    payChecks.set(ask, { ws, finish })
    if (socket !== ws || !send({ type: 'pay.ask', id, ask, request })) finish()
  })
}

async function dispatch(message, ws) {
  const { id, method, params, peer } = message
  if (peer?.deviceId && peer.name) peerNames.set(peer.deviceId, String(peer.name).slice(0, 80))
  const action = params?.message?.params?.arguments?.action
  const flow = method === 'link.mcp' &&
    (['flow', 'handoff'].includes(action) || action === 'fill' && typeof params.message.params.arguments.text === 'object') ? new AbortController() : undefined
  if (flow) flowRuns.set(id, flow)
  try {
    const handler = device.methods[method]
    if (!handler) throw new RpcError('METHOD_NOT_FOUND', `Method not found: ${method}`)
    const pays = request => askToPay(ws, id, request)
    const result = await handler(params ?? {}, peer ?? {}, flow ? { pays,
      confirmFlowStep: step => confirmFlowStep(ws, id, step), resolveVault: request => resolveVault(ws, id, request),
      vaultResult: result => { if (socket === ws) send({ ...result, type: 'vault.result', id }) }, signal: flow.signal,
    } : { pays })
    if (socket === ws) send({ id, result: result ?? null })
  } catch (error) {
    if (socket === ws) send({ id, error: { code: error?.code ?? 'BROWSER_FAILED', message: String(error?.message ?? error) } })
  } finally {
    if (flowRuns.get(id) === flow) flowRuns.delete(id)
  }
}

function resolveVault(ws, id, request) {
  return new Promise((resolve, reject) => {
    const finish = value => {
      clearTimeout(timer)
      vaultChecks.delete(id)
      if (value?.answer) resolve(value.answer)
      else reject(new Error(value?.error ?? '保险箱代填已取消'))
    }
    const timer = setTimeout(finish, 630_000)
    if (socket !== ws || flowRuns.get(id)?.signal.aborted || vaultChecks.has(id)) {
      clearTimeout(timer)
      reject(new Error('保险箱代填已取消'))
      return
    }
    vaultChecks.set(id, { ws, finish })
    if (!send({ ...request, type: 'vault.fill', id })) finish()
  })
}

/** Connect when not connected (at start, from the minute alarm, after a drop). */
export function connect() {
  if (socket?.readyState === WebSocket.OPEN) return Promise.resolve(linkStatus())
  connecting ??= (async () => {
    config = await readConfig() ?? config
    if (!config) { Object.assign(state, { connected: false, error: 'not-installed' }); return linkStatus() }
    let refused = false
    const given = Number.isInteger(config.port) && config.port > 0 && config.port < 65536 ? [config.port] : []
    for (const port of [...given, ...PORTS.filter(port => !given.includes(port))]) {
      const opened = await open(port)
      if (opened?.refused) refused = true
      if (!opened?.ws) continue
      const ws = opened.ws
      socket = ws
      Object.assign(state, { connected: true, id: opened.welcome.id ?? null, computer: opened.welcome.computer ?? null, error: null, since: Date.now() })
      if (Array.isArray(opened.welcome.trustedSites)) {
        hostPolicy.trustedSites = opened.welcome.trustedSites.filter(s => typeof s === 'string' && s.trim())
      }
      hostPolicy.agentBrowserAutoOtp = opened.welcome.agentBrowserAutoOtp !== false
      retry = 1_000
      socket.onmessage = event => {
        let message
        try { message = JSON.parse(event.data) } catch { return }
        if (message?.type === 'ping') { send({ type: 'pong' }); return }
        if (message?.type === 'pong') return
        if (message?.type === 'trustedSites.sync') {
          if (Array.isArray(message.sites)) hostPolicy.trustedSites = message.sites.filter(s => typeof s === 'string' && s.trim())
          if (typeof message.agentBrowserAutoOtp === 'boolean') hostPolicy.agentBrowserAutoOtp = message.agentBrowserAutoOtp
          return
        }
        if (message?.type === 'proxy.answer') {
          proxyChecks.get(message.id)?.(message.credentials)
          return
        }
        if (message?.type === 'handoff.foreground-result') {
          foregroundChecks.get(message.id)?.(message.moved)
          return
        }
        if (message?.type === 'flow.step.result') {
          const waiting = flowChecks.get(message.id)
          if (waiting?.ws === ws && waiting.step === message.step) waiting.finish(message)
          return
        }
        if (message?.type === 'pay.answer') {
          const waiting = payChecks.get(message.ask)
          if (waiting?.ws === ws) waiting.finish(message)
          return
        }
        if (message?.type === 'flow.cancel') {
          flowRuns.get(message.id)?.abort()
          flowChecks.get(message.id)?.finish()
          vaultChecks.get(message.id)?.finish()
          return
        }
        if (message?.type === 'vault.answer') {
          const waiting = vaultChecks.get(message.id)
          if (waiting?.ws === ws) waiting.finish(message)
          return
        }
        if (message?.type === 'peerClosed') { device.onPeerClosed?.({ connectionId: message.connectionId }); return }
        if (message?.id !== undefined && typeof message.method === 'string') void dispatch(message, ws)
      }
      socket.onclose = () => {
        for (const flow of flowRuns.values()) flow.abort()
        flowRuns.clear()
        for (const waiting of flowChecks.values()) if (waiting.ws === ws) waiting.finish()
        for (const waiting of vaultChecks.values()) if (waiting.ws === ws) waiting.finish()
        for (const waiting of payChecks.values()) if (waiting.ws === ws) waiting.finish()
        for (const finish of proxyChecks.values()) finish()
        for (const finish of foregroundChecks.values()) finish(false)
        socket = null
        clearInterval(pinger)
        Object.assign(state, { connected: false, error: 'disconnected' })
        setTimeout(() => { void connect() }, retry)
        retry = Math.min(retry * 2, 30_000)
      }
      clearInterval(pinger)
      pinger = setInterval(() => send({ type: 'ping' }), PING_MS)
      return linkStatus()
    }
    Object.assign(state, { connected: false, error: refused ? 'refused' : 'no-linxiq' })
    return linkStatus()
  })().finally(() => { connecting = null })
  return connecting
}

/** Start serving `methods` (device.js) to the computer's linxiq. */
export function startLink(methods) {
  device = methods
  return connect()
}
