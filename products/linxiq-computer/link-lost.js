/**
 * A request to another computer whose link breaks before the answer is in. The computer may have carried it out: an
 * Agent told only "Control socket failed" did the same thing again (submitted a form twice). So:
 *
 *   what only reads     is asked again on a new link;
 *   what changes things is not: the Agent is told that it may have been carried out, and to look first (MAY_HAVE_RUN);
 *   nothing was sent    (that computer could not be reached) is said as such (NOT_SENT), and is tried twice.
 *
 * A tool call has a request ID, and the linxiq that took it answers the same ID with the first result
 * (computer/requests.js): while that linxiq still runs, the call is asked for again and nobody notices the break.
 *
 * A plugin's call goes the same way where linxiq says that it keeps those (link.events `keeps`): it knows them again also
 * after a restart (plugins/writes.js). An earlier linxiq does not know them at all, and is not asked again.
 *
 * A computer that crashed or lost its network does not say so, and a call waits up to eleven minutes for its person: the
 * link is tried meanwhile, and one that gives no sign of life counts as broken.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readsOnly } from '../../core/sdk/desktop/index.js'
import { onlyReadsPage } from './agent-decision.js'
import { whileAlive } from './agent-runtime/remote.js'
import { PART_ACTIONS } from './computer/file-parts.js'

const LOST = /Control socket failed|TRANSPORT_CLOSED|CLIENT_CLOSED|CONNECTION_(?:FAILED|CLOSED|LOST)|(?:connection|transport|client|channel|socket)(?: has)?(?: been)? (?:closed|lost|failed)|transport is not connected|handshake (?:timed out|failed)|ECONNRESET/i
const TIMEOUT = /RPC_TIMEOUT|RPC \S+ timed out|BROWSER_TIMEOUT/
/** The browser closed, or its extension restarted, in the middle of the call: it is back within seconds, or not at all. */
const browserWent = error => error?.code === 'BROWSER_GONE' && /disconnected/.test(String(error.message))
const BROWSER_BACK_MS = 2_000
const told = error => `${error?.code ?? ''} ${error?.message ?? ''}`
/** The link went under the request, whatever was then met on the way back (that computer offline, for one). */
const broken = (remote, error) => remote.client?.isClosed === true || LOST.test(told(error))
/** Closes that very link, which its controller then forgets: dropped by name, it could be a newer one that other calls are on. */
const drop = (link, deviceId, { client }) => {
  if (client?.isClosed === true) return
  if (client?.close) void client.close().catch(() => {}); else link.drop(deviceId)
}
/** Answers of this module itself: said once, whoever passes them on. */
const SAID = new Set(['MAY_HAVE_RUN', 'NOT_SENT'])
const said = (message, code, cause) => Object.assign(new Error(message, { cause }), { code })
/** The link to that computer is away: what may be asked twice can be asked again in a while. */
export const linkAway = error => SAID.has(error?.code) || error?.code === 'HOST_OFFLINE' || LOST.test(told(error))
const reason = error => String(error?.message || error?.code || error).replace(/[.。]$/, '')

const mayHaveRun = (error, look = 'look at what is there now') => said(
  `No answer came from that computer (${reason(error)}). This may already have been carried out there: ${look} first, and do it again only if it did not happen.`, 'MAY_HAVE_RUN', error)
const notSent = error => said(`That computer could not be reached (${reason(error)}). Nothing was sent, so nothing was done there: try again in a moment.`, 'NOT_SENT', error)

/** How often the link is tried while an answer is awaited, and how long that may take: behind a big file on a slow line, long. */
export const LIVENESS = { every: 5_000, answer: 20_000 }
/** Short reconnect delays when recovering an active call over a transient transport drop (e.g. long link_browser session). */
export const RECONNECT = { delaysMs: [0, 250, 750] }

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted'))
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    timer.unref?.()
    function onAbort() { clearTimeout(timer); reject(signal?.reason ?? new Error('Aborted')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Cancel just this caller's wait for a potentially shared connect/boot lookup. */
function waitForLink(start, signal) {
  signal?.throwIfAborted()
  if (!signal) return start()
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => { signal.throwIfAborted(); return start() }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort)).catch(reject)
  })
}

const TRACE_CODES = new Set(['MAY_HAVE_RUN','NOT_SENT','CONNECTION_BROKE','CONNECTION_FAILED','CONNECTION_CLOSED','TRANSPORT_CLOSED','CLIENT_CLOSED','HOST_OFFLINE','RPC_TIMEOUT','RPC_ABORTED','NO_SESSION','LINXIQ_HERE_GONE','BROWSER_TIMEOUT','BROWSER_GONE','PAUSED','PERMISSION_DENIED'])
function recoveryTrace(requestId, name) {
  const requestTag = createHash('sha256').update(String(requestId)).digest('hex').slice(0,16)
  const tool = ['command','files','computer','browser','services'].includes(name) ? name : 'other'
  const start = performance.now()
  return (phase, decision, error, flags = {}) => {
    // stderr is safe for stdio MCP. Never record user arguments, boot IDs, device IDs or arbitrary error text.
    try { console.error('link.call.recovery ' + JSON.stringify({requestTag,tool,phase,decision,elapsedMs:Math.round(performance.now()-start),
      ...(error ? {code:TRACE_CODES.has(error.code)?error.code:'OTHER'} : {}), ...flags})) } catch {}
  }
}

async function reconnectQuietly(link, deviceId, signal, trace = () => {}) {
  const delays = Array.isArray(RECONNECT.delaysMs) && RECONNECT.delaysMs.length ? RECONNECT.delaysMs : [0]
  for (let i = 0; i < delays.length; i += 1) {
    signal?.throwIfAborted()
    if (delays[i] > 0) {
      await sleepAbortable(delays[i], signal)
    }
    let pending
    try {
      const remote = await waitForLink(() => (pending = link.connect(deviceId)), signal)
      signal?.throwIfAborted()
      trace('connect','recovery-ready',undefined, transportTrace(remote))
      return remote
    } catch (err) {
      signal?.throwIfAborted()
      if (err?.code === 'HOST_OFFLINE' || !LOST.test(told(err))) return undefined
      // The rejected attempt may already have been replaced by another caller.
      if (pending) link.drop(deviceId, pending)
    }
  }
  return undefined
}
/** The answer, or a lost connection once that computer is silent twice. Any answer is a sign of life, also that it knows no such request. */
function watched(remote, answer, trace = () => {}) {
  const { rpc } = remote.client ?? {}
  if (!rpc) return answer
  const received = () => remote.client.getStats?.().bytesReceived ?? 0
  return whileAlive(answer, async signal => {
    const before = received()
    trace('watch','probe-start')
    try {
      await remote.client.rpc('link.alive', {}, signal, { timeoutMs: LIVENESS.answer })
      trace('watch','probe-reply')
      return true
    } catch (error) {
      if (signal.aborted) { trace('watch','probe-cancelled'); return false }
      const there = !(TIMEOUT.test(told(error)) || broken(remote, error)) || received() > before
      trace('watch',there ? 'probe-traffic' : 'probe-silent',error)
      return there
    }
  }, LIVENESS.every)
}

/** A link to a computer, opened again once when that fails; NOT_SENT when it stays so. */
function transportTrace(remote) {
  try {
    const mode = remote?.client?.getStats?.()?.mode
    return ['LAN','P2P','Relay','TURN','WebRTC','RELAY','WEBRTC'].includes(mode) ? { transport: mode } : {}
  } catch { return {} }
}

export async function reach(link, deviceId, signal, trace = () => {}) {
  for (let again = false; ; again = true) {
    let pending
    try {
      const remote = await waitForLink(() => (pending = link.connect(deviceId)), signal)
      signal?.throwIfAborted()
      trace('connect','ready',undefined,transportTrace(remote))
      return remote
    } catch (error) {
      if (signal?.aborted) { trace('connect','cancelled-not-sent',error); throw signal.reason }
      if (!LOST.test(told(error))) { trace('connect','not-sent',error); throw error }
      trace('connect',again?'not-sent':'retry-before-dispatch',error)
      if (pending) link.drop(deviceId, pending)
      if (again) throw notSent(error)
    }
  }
}

/**
 * One request over a link to a computer.
 * @param {{ connect(deviceId: string): Promise<any>, drop(deviceId: string): void }} link
 * @param {(remote: any) => Promise<any>} run  sends it
 * @param {{ reads?: boolean, repeats?: boolean, watches?: boolean, look?: string, signal?: AbortSignal }} options
 *   reads: it changes nothing there; repeats: asked again it gives the first answer (its request ID); watches: `run`
 *   itself sees to a link that gives no sign of life; look: how to see what it did
 */
export async function askOver(link, deviceId, run, { reads = false, repeats = false, watches = false, look, signal, trace = () => {} } = {}) {
  for (let again = false; ; again = true) {
    const remote = await reach(link, deviceId, signal, trace)
    try { signal?.throwIfAborted(); return await (watches ? run(remote) : watched(remote, run(remote), trace)) }
    catch (error) {
      if (signal?.aborted || SAID.has(error?.code)) { trace('reply', signal?.aborted ? 'cancelled' : 'classified', error); throw error }
      // linxiq on this computer, which passes requests on, went in the middle of this one (a link of the caller's own takes over).
      const passing = error?.code === 'LINXIQ_HERE_GONE'
      if (passing && (reads || repeats || error.sent === false)) throw error
      const went = browserWent(error), late = TIMEOUT.test(told(error)), broke = !passing && broken(remote, error)
      if (!passing && !broke && !went && !late) throw error
      if (broke) drop(link, deviceId, remote)
      if (!reads) { trace('reply','may-have-run',error); throw mayHaveRun(error, look) }
      if (again || late) { trace('reply','read-no-retry',error); throw error }
      trace('reply','retry-read',error)
      if (went) await new Promise(resolve => setTimeout(resolve, BROWSER_BACK_MS))
    }
  }
}

const LOOK = {
  browser: 'look at the page (snapshot or text) for what it did',
  computer: 'read the window again (get_window_state) for what it did',
  command: 'check what the command was to change',
  files: 'stat or read the file',
  services: 'list the services',
}
// The pieces of a copy (computer/file-parts.js) do the same when they come twice.
const READS = { files: ['list', 'stat', 'read', ...PART_ACTIONS], services: ['list', 'connections'] }
/** Whether a tool call changes nothing on the computer or in the browser it goes to, or nothing more when it comes twice. */
export function onlyReads(name, args = {}) {
  if (name === 'browser') return onlyReadsPage(args)
  if (name === 'computer') return readsOnly(String(args.action ?? '')) || args.action === 'control'
  return READS[name]?.includes(args.action) === true
}

const boots = new WeakMap()
/** Which run of linxiq is at the other end (link.events: another `boot` once it started anew) and what it `keeps`, asked once per link. */
function runOf(remote) {
  let run = boots.get(remote.client)
  if (!run) boots.set(remote.client, run = Promise.resolve(remote.client.rpc?.('link.events', { waitMs: 0 }, undefined, { timeoutMs: 10_000 }))
    .then(reply => ({ boot: reply?.boot, plugins: Array.isArray(reply?.keeps) && reply.keeps.includes('plugins'), retryOnly: Array.isArray(reply?.keeps) && reply.keeps.includes('tool-retry-only-v1') }), () => ({})))
  return run
}
const isPlugin = connector => String(connector).startsWith('plugin:')

/**
 * `link` for one sending, over `remote`. The SDK's controller sends a tool call again by itself when its link broke,
 * also to a linxiq that started anew meanwhile and does not know it: then it ran twice.
 */
function once(link, remote, signal, trace = () => {}) {
  let failed
  const client = { rpc: async (...args) => {
    // Trace just the actual tools/call RPC owned by this request, not arbitrary control RPC
    // or payload. The mode is the locally observed carrier, not proof of each frame's route.
    const toolRpc = args[0] === 'link.mcp' && args[1]?.message?.method === 'tools/call'
    if (toolRpc) trace('rpc','start',undefined,transportTrace(remote))
    try {
      const reply = await remote.client.rpc(...args)
      if (toolRpc) trace('rpc','result',undefined,transportTrace(remote))
      return reply
    } catch (error) {
      failed = error
      if (toolRpc) trace('rpc','error',error,transportTrace(remote))
      throw error
    }
  } }
  return Object.create(link, {
    connect: { value: deviceId => !failed ? Promise.resolve({ ...remote, client }) : signal?.aborted ? link.connect(deviceId) : Promise.reject(failed) },
    drop: { value: () => {} },
  })
}

/** A connector tool called on a computer, which runs it at most once whatever the link does. */
export function callDevice(link, deviceId, connector, name, args, { requestId = newRequestId(), signal, meta } = {}) {
  const trace = recoveryTrace(requestId, name)
  const plugin = isPlugin(connector), reads = !plugin && onlyReads(name, args)
  const look = plugin ? 'read it back with this plugin' : LOOK[name]
  let attempt = 0
  const send = async (over, retryOnly = false) => {
    const number = ++attempt
    signal?.throwIfAborted()
    trace('dispatch','start',undefined,{attempt:number,...(retryOnly?{retryOnly:true}:{})})
    try {
      const result = await over.call(deviceId, connector, name, args, { requestId, signal, meta: retryOnly ? { ...meta, 'linxiq.com/retryOnly': true } : meta })
      trace('dispatch','result',undefined,{attempt:number})
      return result
    } catch (error) { trace('dispatch','error',error,{attempt:number}); throw error }
  }
  // linxiq here passes it on (agent-links.js), and looks after the link there.
  // If the shared local bridge goes away after dispatch, its caller cannot prove the remote
  // boot/capability. Never let an ordinary non-read retry cross that boundary.
  if (link.shared) return askOver({ connect: async () => ({}), drop: id => link.drop(id) }, deviceId, () => send(link), { reads, repeats: reads, look, signal, trace })
  if (reads) return askOver(link, deviceId, remote => send(once(link, remote, signal, trace)), { reads, repeats: true, signal, trace })
  return askOver(link, deviceId, async remote => {
    const run = runOf(remote)
    try { return await watched(remote, send(once(link, remote, signal, trace)), trace) }
    catch (error) {
      if (signal?.aborted || !broken(remote, error)) throw error
      drop(link, deviceId, remote)
      trace('reply','checking-boot',error)
      const took = await waitForLink(() => run, signal)
      const back = took.boot ? await reconnectQuietly(link, deviceId, signal, trace) : undefined
      const now = back && await waitForLink(() => runOf(back), signal)
      signal?.throwIfAborted()
      // Updated meanwhile, it keeps them now, and knows nothing of this one, which the earlier one took.
      if (!now || !(plugin ? took.plugins && now.plugins : connector === 'computer' && took.retryOnly && now.retryOnly && now.boot === took.boot)) {
        trace('boot','do-not-replay',error,{bootConfirmed:!!now?.boot && !!took.boot,bootMatches:!!now?.boot && now.boot===took.boot, retryOnlyCompatible:connector==='computer' && !!took.retryOnly && !!now?.retryOnly})
        throw error
      }
      trace('boot','retry-same-request-id',error,{bootConfirmed:!!now.boot && !!took.boot,bootMatches:!!now.boot && now.boot===took.boot,retryOnlyCompatible:connector==='computer' && !!took.retryOnly && !!now.retryOnly})
      const again = watched(back, send(once(link, back, signal, trace), !plugin), trace)
      // Nobody signed in there yet, the plugin not started: no answer about the first one either.
      return plugin ? again.catch(() => { throw error }) : again
    }
  }, { repeats: false, watches: true, look, signal, trace })
}

/** A request to a plugin connector there that may come twice: its resources, and its events (an answered one comes again). */
export const askPlugin = (link, deviceId, connector, method, params, options) => link.shared ? link.mcp(deviceId, connector, method, params, options)
  : askOver(link, deviceId, () => link.mcp(deviceId, connector, method, params, options), { reads: method !== 'tools/call', signal: options?.signal })
export const newRequestId = () => randomUUID().replaceAll('-', '')

const saying = new WeakMap()
/**
 * A controller's signal on the computer it operates (ends with its connection), with a reason its Agent can use: the
 * same request asked again on a new link is answered with how the first one ended.
 */
export function sayingWhy(signal) {
  let own = saying.get(signal)
  if (!own) {
    const stop = new AbortController()
    const broke = () => stop.abort(said('The connection to this computer broke while this ran, and it was stopped: part of it may have been done. Look at what is there now before doing it again.', 'CONNECTION_BROKE'))
    if (signal.aborted) broke(); else signal.addEventListener('abort', broke, { once: true })
    saying.set(signal, own = stop.signal)
  }
  return own
}
