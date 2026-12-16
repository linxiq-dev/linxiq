/**
 * An Agent's subscriptions to plugin resources on other computers, kept on this side over whatever happens to the link.
 *
 *   keepSubscriptions  over links to computers (agent-links.js for every process of an Agent; a process's own link). A
 *                      computer keeps a subscription as long as the connection it came on, and links are replaced all
 *                      the time (off the relay, after a lost network, when linxiq there starts again): each is made
 *                      again on the new link.
 *   holdSubscriptions  in an Agent's process, over linxiq on this computer, which also starts again (an update).
 *
 * Restored, a resource is reported as updated once: what changed in between was not heard, so the Agent reads it again.
 * A subscription ends when the Agent or its process does, or when the computer refuses it for good (refusedForGood).
 * Anything else (offline, paused, a Server that does not answer) only puts it off.
 */
import { authLost } from './agent-auth.js'
import { askOver, linkAway } from './link-lost.js'

export const UPDATED = 'notifications/resources/updated'
export const RESOURCES_CHANGED = 'notifications/resources/list_changed'
export const TOOLS_CHANGED = 'notifications/tools/list_changed'
/** linxiq's own: the permission for it was taken back. MCP has no word for that, so the Agent is not told. */
export const ENDED = 'linxiq/subscription-ended'

/** Tries to restore: the first wait, and the longest. */
const RETRY_MS = [1_000, 60_000]
/** Subscriptions of one computer restored at the same time. */
const LANES = 8

/** The permission was taken back, the computer left the account, or the plugin knows no such resource (JSON-RPC codes). */
const FOR_GOOD = new Set(['PERMISSION_DENIED', 'DEVICE_NOT_FOUND', -32601, -32602])
export const refusedForGood = error => FOR_GOOD.has(error?.code)
/** What keeps one subscription of a computer from being restored keeps them all: it is not reached, takes nothing now (from this Agent), or the sign-in here is over. */
const NOT_NOW = new Set(['PAUSED', 'PLUGIN_AWAY', 'DISCONNECTED_BY_OWNER'])
const sameForAll = error => authLost(error) || linkAway(error) || NOT_NOW.has(error?.code)

const pause = (ms, waiting) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
  if (waiting) waiting.wake = () => { clearTimeout(timer); resolve() }
})
/** `promise`, or the caller's own end: what it waited for goes on for the others. */
function unlessGone(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const gone = () => reject(signal.reason)
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', gone))
    if (signal.aborted) gone(); else signal.addEventListener('abort', gone, { once: true })
  })
}
/** The controller's `mcp` over this very link, so that what the computer answered is known to be about it. */
const over = (link, remote) => Object.create(link, { connect: { value: async () => remote }, drop: { value: () => {} } })

/**
 * @param {{ open(): Promise<any>, onEvent(event: { deviceId: string, connector?: string, method: string, uri?: string }, holders?: Set<string>): void,
 *   onSignedOut?: (holders: Set<string>, tries: number) => void, retryMs?: number[] }} options
 *   open: the link controller, now; onEvent: what a computer says by itself (`holders`: who subscribed to it, for UPDATED);
 *   onSignedOut: the sign-in of the link stopped working, so nothing can be restored before it is renewed
 */
export function keepSubscriptions({ open, onEvent, onSignedOut = () => {}, retryMs: [first, longest] = RETRY_MS }) {
  /** key → { deviceId, connector, uri, holders, on, next, placing }; on: the connection the computer confirmed it on */
  const subs = new Map()
  const heard = new WeakSet()
  /** Each computer's newest connection: one it replaced still says the same for a while. */
  const newest = new Map()
  /** Subscriptions just given up, until the computer knows: one made again right after must come after it. */
  const leaving = new Map()
  const restoring = new Map() // deviceId → { wake }
  let closed = false
  const keyOf = (deviceId, connector, uri) => JSON.stringify([deviceId, connector, uri])
  const live = sub => !!sub.on && sub.on.isClosed !== true && (newest.get(sub.deviceId) ?? sub.on) === sub.on
  const lost = deviceId => [...subs.values()].filter(sub => sub.deviceId === deviceId && sub.on && !live(sub))

  function hear(deviceId, remote) {
    const client = remote?.client
    if (closed || typeof client?.onEvent !== 'function' || client.isClosed === true || heard.has(client)) return
    heard.add(client)
    newest.set(deviceId, client)
    client.onEvent(payload => told(deviceId, client, payload))
    client.onClose?.(() => {
      if (newest.get(deviceId) === client) newest.delete(deviceId)
      void restore(deviceId)
    })
    void restore(deviceId)
  }
  function told(deviceId, client, payload) {
    if (closed) return
    // None is known when one that came later is gone already.
    const current = (newest.get(deviceId) ?? client) === client
    if (payload?.event === 'link.tools') {
      if (current) onEvent({ deviceId, method: TOOLS_CHANGED })
      return
    }
    const { connector, method, uri } = payload?.event === 'plugin.resource' && payload.data || {}
    if (typeof connector !== 'string' || !connector.startsWith('plugin:')) return
    if (method === RESOURCES_CHANGED && current) onEvent({ deviceId, connector, method })
    if (![UPDATED, ENDED].includes(method) || typeof uri !== 'string') return
    const key = keyOf(deviceId, connector, uri), sub = subs.get(key)
    if (method === ENDED) { if (sub?.on === client) end(key, sub) }
    else if (sub && (sub.on === client || sub.next === client)) onEvent({ deviceId, connector, method, uri }, sub.holders)
  }

  /** For every holder: it is not made again by itself, whatever the Agent may do later. */
  function end(key, sub) {
    if (subs.get(key) !== sub) return
    subs.delete(key)
    onEvent({ deviceId: sub.deviceId, connector: sub.connector, method: ENDED, uri: sub.uri }, sub.holders)
  }

  /** Subscribed on the computer's link of now; those who ask meanwhile have the same answer. */
  function place(key, sub) {
    return sub.placing ??= (async () => {
      await leaving.get(key)
      if (closed) throw new Error('linxiq on this computer is stopping')
      const link = await open()
      const before = sub.on
      const placed = await askOver(link, sub.deviceId, async remote => {
        hear(sub.deviceId, remote)
        sub.next = remote.client
        await over(link, remote).mcp(sub.deviceId, sub.connector, 'resources/subscribe', { uri: sub.uri })
        return remote.client
      }, { reads: true })
      sub.on = placed
      if (subs.get(key) !== sub) { if (!subs.has(key)) leave(key, sub) }
      else if (before && before !== placed) onEvent({ deviceId: sub.deviceId, connector: sub.connector, method: UPDATED, uri: sub.uri }, sub.holders)
    })().catch(error => {
      // Given up meanwhile: the computer may have it all the same, from now or from before.
      if (!subs.has(key)) leave(key, sub, sub.next ?? sub.on)
      throw error
    }).finally(() => {
      sub.placing = sub.next = undefined
      // The link was replaced while the computer answered.
      if (subs.get(key) === sub && sub.on && !live(sub)) void restore(sub.deviceId)
    })
  }

  /** Those of a computer that its present link does not carry, tried until it does. */
  async function restore(deviceId) {
    const running = restoring.get(deviceId)
    if (running) { running.wake?.(); return }
    const waiting = {}
    restoring.set(deviceId, waiting)
    try {
      for (let wait = first, signedOutTries = 0; !closed; wait = Math.min(longest, wait * 2)) {
        const due = lost(deviceId)
        if (!due.length) return
        let signedOut = false
        await Promise.all(Array.from({ length: LANES }, async () => {
          for (let sub; !closed && (sub = due.shift());) {
            const key = keyOf(sub.deviceId, sub.connector, sub.uri)
            if (subs.get(key) !== sub) continue
            try { await place(key, sub) }
            catch (error) {
              if (refusedForGood(error)) end(key, sub)
              else if (sameForAll(error)) { signedOut ||= authLost(error); due.length = 0 }
            }
          }
        }))
        if (signedOut) onSignedOut(new Set(lost(deviceId).flatMap(sub => [...sub.holders])), ++signedOutTries)
        if (lost(deviceId).length) { await pause(wait, waiting); waiting.wake = undefined }
      }
    } finally { restoring.delete(deviceId) }
  }

  function leave(key, sub, client = sub.on) {
    if (!client || client.isClosed === true) return undefined
    const gone = (async () => {
      const link = await open()
      await over(link, { client }).mcp(sub.deviceId, sub.connector, 'resources/unsubscribe', { uri: sub.uri })
    })().catch(() => {}).finally(() => { if (leaving.get(key) === gone) leaving.delete(key) })
    leaving.set(key, gone)
    return gone
  }
  function letGo(key, sub, holder) {
    if (!sub.holders.delete(holder) || sub.holders.size || subs.get(key) !== sub) return undefined
    subs.delete(key)
    // One still being made is given up once the computer has it (place).
    return sub.placing ? undefined : leave(key, sub)
  }

  return {
    /** Hear what computers say by themselves over this controller's links, from the moment each is made. */
    follow(link) {
      if (typeof link.keep !== 'function') return
      const keep = link.keep.bind(link)
      link.keep = (deviceId, pending) => { keep(deviceId, pending); pending.then(remote => hear(deviceId, remote), () => {}) }
    },
    /** Always asked of the computer, also when it was subscribed before: an Agent that asks again wants to be sure. */
    async subscribe(holder, deviceId, connector, uri, { signal } = {}) {
      const key = keyOf(deviceId, connector, uri)
      let sub = subs.get(key)
      if (!sub) subs.set(key, sub = { deviceId, connector, uri, holders: new Set() })
      const had = sub.holders.has(holder)
      sub.holders.add(holder)
      try { await unlessGone(place(key, sub), signal) }
      catch (error) {
        if (refusedForGood(error)) end(key, sub)
        else if (!had) void letGo(key, sub, holder)
        void restore(deviceId)
        throw error
      }
    },
    async unsubscribe(holder, deviceId, connector, uri) {
      const key = keyOf(deviceId, connector, uri), sub = subs.get(key)
      if (sub) await letGo(key, sub, holder)
    },
    /** `holder` is gone, with all it subscribed to. */
    async release(holder) { await Promise.all([...subs].map(([key, sub]) => letGo(key, sub, holder))) },
    held: holder => [...subs.values()].filter(sub => sub.holders.has(holder)).length,
    has: (holder, deviceId, connector, uri) => subs.get(keyOf(deviceId, connector, uri))?.holders.has(holder) === true,
    get size() { return subs.size },
    close() { closed = true; subs.clear() },
  }
}

/**
 * @param {{ subscribe(deviceId: string, connector: string, uri: string, options?: any): Promise<any>, unsubscribe(deviceId: string, connector: string, uri: string, options?: any): Promise<any>,
 *   onEvent(event: any): void, ready?: (since: number) => Promise<boolean>, retryMs?: number[] }} options
 *   ready: whether it makes sense to try now (`since`: when they were last lost)
 */
export function holdSubscriptions({ subscribe, unsubscribe, onEvent, ready = async () => true, retryMs: [first, longest] = RETRY_MS }) {
  const held = new Map() // uri → { deviceId, connector }
  /** Those not known to be subscribed any more; false once the Agent was told to read it again. */
  const lost = new Map()
  const asks = new Set() // the Agent's own subscribes under way: { uri, over }, over once it gave the resource up
  const running = new Set() // deviceId: each computer by itself, as one may keep its answer waiting for long
  let since = 0, times = 0
  const lostOf = deviceId => [...lost.keys()].filter(uri => held.get(uri)?.deviceId === deviceId)
  async function restore(deviceId) {
    if (running.has(deviceId)) return
    running.add(deviceId)
    try {
      for (let wait = first, uris; (uris = lostOf(deviceId)).length;) {
        // Asked often while linxiq here starts again (that costs nothing), less and less often when a computer does not answer.
        if (!await ready(since)) { await pause(first); continue }
        for (const uri of uris) {
          const entry = held.get(uri), time = times
          if (!entry || !lost.has(uri)) continue
          try { await subscribe(entry.deviceId, entry.connector, uri) }
          catch (error) {
            if (!refusedForGood(error)) { if (sameForAll(error)) break; continue }
            lost.delete(uri)
            if (held.get(uri) === entry) held.delete(uri)
            continue
          }
          if (time !== times) break
          const silent = lost.get(uri)
          lost.delete(uri)
          if (silent && held.has(uri)) onEvent({ ...entry, method: UPDATED, uri })
        }
        if (!lostOf(deviceId).length) return
        await pause(wait)
        wait = Math.min(longest, wait * 2)
      }
    } finally { running.delete(deviceId) }
  }
  return {
    async subscribe(deviceId, connector, uri, options) {
      const time = times, ask = { uri, over: false }
      asks.add(ask)
      try { await subscribe(deviceId, connector, uri, options) }
      catch (error) {
        if (refusedForGood(error)) { held.delete(uri); lost.delete(uri) }
        throw error
      } finally { asks.delete(ask) }
      if (ask.over) return
      held.set(uri, { deviceId, connector })
      if (time === times) lost.delete(uri)
      else { lost.set(uri, true); void restore(deviceId) }
    },
    unsubscribe(deviceId, connector, uri, options) {
      held.delete(uri); lost.delete(uri)
      for (const ask of asks) if (ask.uri === uri) ask.over = true
      return unsubscribe(deviceId, connector, uri, options)
    },
    event(event) {
      if (event.method === UPDATED && lost.has(event.uri)) lost.set(event.uri, false)
      if (event.method === ENDED) { held.delete(event.uri); lost.delete(event.uri) }
      onEvent(event)
    },
    /** What carried them is gone. */
    lost() {
      times++
      if (!held.size) return
      since = Date.now()
      for (const uri of held.keys()) lost.set(uri, true)
      for (const deviceId of new Set([...held.values()].map(entry => entry.deviceId))) void restore(deviceId)
    },
    close() { held.clear(); lost.clear() },
  }
}
