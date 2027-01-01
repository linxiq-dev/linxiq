/**
 * The Agents linxiq runs on the account's other computers, asked over the caller's own link to them (link.agents):
 * the same requests as here (client.js), answered by linxiq there under its own rules.
 *
 * A link may break while an Agent works; the Agent goes on. A request is then asked once more on a new link: reading and
 * waiting do no harm, and one that starts or tells something carries a number, so it is not done twice. A computer that
 * went down or lost its network does not say so: while an answer is awaited, the link is tried every few seconds.
 */
import { randomUUID } from 'node:crypto'
import { failure } from './connection.js'

const LOST = /Control socket failed|connection (?:closed|lost)|CONNECTION_(?:FAILED|CLOSED|LOST)|ECONNRESET|peer closed/i
const AWAY = new RegExp(`${LOST.source}|offline|TIMEOUT|timed out|AUTH_REQUIRED`, 'i')
const ONCE = new Set(['start', 'send', 'answer'])
/** Starting may fetch what the Agent needs first; the rest answers at once, or after the time it was asked to wait. */
const timeoutOf = ({ action, waitMs = 0 }) => action === 'start' || action === 'send' ? 120_000 : Math.max(30_000, Number(waitMs) + 25_000)

/** `answer`, or LOST once the link gives no sign of life twice (also for the calls of link-lost.js). */
export async function whileAlive(answer, alive, everyMs) {
  let timer, over = false, probe
  const dead = new Promise((_, reject) => {
    const look = silent => { timer = setTimeout(async () => {
      if (over) return
      const own = new AbortController()
      probe = own
      let there
      try { there = await alive(own.signal) } catch { there = false }
      finally { if (probe === own) probe = undefined }
      if (over) return
      if (!there && silent) reject(failure('connection lost: that computer gives no answer', 'CONNECTION_LOST'))
      else look(!there)
    }, silent ? 500 : everyMs) }
    look(false)
  })
  answer.catch(() => {})
  try { return await Promise.race([answer, dead]) }
  finally {
    over = true
    clearTimeout(timer)
    // A completed or cancelled call no longer needs its dedicated liveness RPC. Detach only
    // this probe, not the peer connection (other work may use it).
    probe?.abort(new Error('Watched request ended'))
  }
}

/**
 * @param {{ rpc(params: object, signal: AbortSignal | undefined, timeoutMs: number): Promise<any>, alive(): Promise<boolean>, drop(): void }} link
 * @param {{ patienceMs?: number, pauseMs?: number, now?: () => number }} options
 *   patienceMs: how long to keep asking while that computer is away (restarting, its network gone): for a command that
 *   waits in the background, which nobody would start again
 */
export async function askElsewhere({ rpc, alive, drop }, params, signal, { patienceMs = 0, pauseMs = 5000, aliveMs = 5000, now = Date.now } = {}) {
  const request = ONCE.has(params.action) ? { requestId: randomUUID(), ...params } : params
  const until = now() + patienceMs
  for (let again = false; ; again = true) {
    try { return await whileAlive(rpc(request, signal, timeoutOf(params)), alive, aliveMs) } catch (error) {
      if (error?.code === 'METHOD_NOT_FOUND') throw failure('linxiq on that computer is too old to run Agents; update it there', 'AGENTS_UNSUPPORTED')
      const why = `${error?.code ?? ''} ${error?.message ?? ''}`, away = now() < until && AWAY.test(why)
      if (signal?.aborted || (!away && (again || !LOST.test(why)))) throw error
      drop()
      if (away && again) await new Promise(resolve => setTimeout(resolve, pauseMs))
    }
  }
}

/** What a computer says of itself when linxiq there runs Agents. */
export const RUNS_AGENTS = 'link.agents.v1'

/**
 * A computer by its name or ID. A name several have (an earlier registration, another linxiq on the same computer) means
 * the one of them that is online and runs Agents, where that is only one.
 * @param {{ resolve(name: string): Promise<{ deviceId: string, name: string }>, devices(): Promise<{ deviceId: string, name: string, online?: boolean, describe?: any }[]>,
 *   describe?(deviceId: string): Promise<any> }} account  describe: for devices listed without what they say of themselves
 */
export async function computerNamed(name, { resolve, devices, describe, describeMs = 8000 }) {
  try { return await resolve(name) } catch (error) {
    const same = (await devices().catch(() => [])).filter(device => device.name === name && device.online !== false)
    const told = await Promise.all(same.map(async device => {
      if (device.describe || !describe) return device
      let timer
      const late = new Promise(done => { timer = setTimeout(done, describeMs) })
      return { ...device, describe: await Promise.race([describe(device.deviceId).catch(() => undefined), late]).finally(() => clearTimeout(timer)) }
    }))
    const able = told.filter(device => device.describe?.capabilities?.includes(RUNS_AGENTS))
    if (able.length === 1) return able[0]
    throw error
  }
}

/** `HOME/ab12cd34` is the session ab12cd34 on the computer HOME; `ab12cd34` one on this computer. */
export function sessionAt(name) {
  const at = String(name ?? '').lastIndexOf('/')
  return at > 0 ? { device: name.slice(0, at), session: name.slice(at + 1) } : { session: name }
}
export const sessionName = (device, session) => device ? `${device}/${session}` : session

/** What a start asked for that an older linxiq there passed over without a word. */
export const notKept = ({ ref, maxMs, maxSteps }, session) => Object.entries({ ref: [ref, session.ref], maxMs: [maxMs, session.limits?.maxMs], maxSteps: [maxSteps, session.limits?.maxSteps] })
  .filter(([, [wanted, kept]]) => wanted !== undefined && kept === undefined).map(([name]) => name)
