/**
 * The discussions of the assistances this computer gives (canvas/discussion.js keeps them here): what is said in one goes to
 * the window on the computer that is helped (canvas/mirror.js there), and what the person there says comes back, over the
 * link this computer's linxiq has to it, with the method link.assist:
 *
 *   show { name, messages | message, listening, note }   → { name: what the person there is called, boot }
 *   next { after, boot, waitMs }                          → { items: [{ n, say | did | name, picture?, about? }], boot }
 *
 * Everything that was said is sent again after a broken link and taken up again after what came last, so nothing is lost or
 * said twice. A computer whose linxiq has no link.assist is helped as before, without a discussion. The link is let go once
 * nobody does anything for a while: the Server ends an assistance nobody is linked to.
 */
const WAITS = [500, 2_000, 5_000, 15_000], IDLE_MS = 10 * 60_000
/** It does not know link.assist (or does not let it through), or the assistance ended. */
const OLD = new Set(['METHOD_NOT_FOUND', 'UNSUPPORTED_METHOD', 'PERMISSION_DENIED'])

/**
 * @param {{ link: () => Promise<object>, helping: (grant: object, relay: (part: object) => void) => object, busy?: (deviceId: string) => boolean,
 *   log?: (line: string) => void, clock?: () => number, sleep?: (ms: number) => Promise<void>, waitMs?: number }} options
 *   link: this computer's own controller; helping: canvas/discussion.js; busy: the person has that computer's screen open
 */
export function createAssistTalks({ link, helping, busy = () => false, log = () => {}, clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.()), waitMs = 25_000 }) {
  /** grant → { talk, stopped, queue } */
  const going = new Map()

  /** The discussion of one assistance, for as long as it lasts. → once it is there: whether there is one */
  function begin({ grantId, deviceId, name }) {
    const known = going.get(grantId)
    if (known) { known.at = clock(); return known.there }
    const one = { grantId, deviceId, at: clock(), stopped: false, linked: false, sending: Promise.resolve() }
    going.set(grantId, one)
    one.there = new Promise(resolve => { void run(one, name, resolve).catch(error => log(`assist: ${error.message}`)).finally(() => { going.delete(grantId); resolve(false) }) })
    return one.there
  }

  async function run(one, name, there) {
    const { grantId, deviceId } = one
    const relay = part => { if (one.linked) send(one, part) }
    for (let tries = 0, last = {}; !one.stopped; tries++) {
      try {
        const remote = await (await link()).connect(deviceId)
        one.ask = (op, params, timeoutMs = 30_000) => remote.client.rpc('link.assist', { op, ...params }, undefined, { timeoutMs })
        // Does it know this at all? Asked before there is a discussion to show here.
        if (!one.talk) { const first = await one.ask('next', { waitMs: 0 }); one.talk = helping({ grantId, deviceId, name }, relay); last = { after: 0, boot: first.boot } }
        const whole = await one.talk.whole()
        one.linked = true
        const said = await one.ask('show', whole)
        if (said?.name) await one.talk.heard({ name: said.name })
        one.talk.away(false); tries = 0
        await one.talk.open(); there(true)
        for (;;) {
          if (one.stopped) return
          const { items = [], boot } = await one.ask('next', { ...last, waitMs }, waitMs + 15_000)
          if (boot !== last.boot) last = { after: 0, boot }
          for (const item of items) if (item.n > last.after) { last = { after: item.n, boot }; await one.talk.heard(item) }
          if (items.length) one.at = clock()
          // Forgotten: nobody looks, nobody works, nobody speaks.
          if (!busy(deviceId) && clock() - Math.max(one.at, one.talk.at()) > IDLE_MS) { (await link()).drop?.(deviceId); return end(one) }
        }
      } catch (error) {
        one.linked = false
        if (OLD.has(error?.code) && !one.talk) { log(`assist: no discussion with ${name}: ${error.code}`); return }
        if (one.stopped || error?.code === 'ASSIST_ENDED' || !await goesOn(one)) return end(one)
        one.talk?.away(true)
        await sleep(WAITS[Math.min(tries, WAITS.length - 1)])
      }
    }
  }
  /** One after the other, in the order they were said. What does not get through is in the whole that follows. */
  function send(one, part) {
    one.sending = one.sending.then(async () => { if (one.linked) await one.ask('show', await one.talk.sent(part)) }).catch(error => log(`assist: ${error.message}`))
  }
  async function goesOn({ grantId }) {
    try { const found = await link(); found.cache = undefined; return (await found.devices()).some(device => device.assistGrant?.grantId === grantId) } catch { return true }
  }
  function end(one) { one.stopped = true; one.linked = false; one.talk?.over(); one.talk = undefined }

  return {
    begin,
    /** The assistances there are already (linxiq started again, or an Agent here began one). */
    async resume() {
      const found = await link(), devices = await found.devices()
      // linxiq has just started: what was listed now is not what the others go by for the next seconds.
      found.cache = undefined
      for (const { assistGrant, deviceId, name, online } of devices) if (assistGrant && online !== false) void begin({ grantId: assistGrant.grantId, deviceId, name })
    },
    /** Asks the person there for more: → link.assist ask, for the person here (terminal/window.js). */
    async ask(deviceId, params, timeoutMs) { return (await (await link()).connect(deviceId)).client.rpc('link.assist', { op: 'ask', ...params }, undefined, { timeoutMs }) },
    ended(grantId) { const one = going.get(grantId); if (one) end(one) },
    stop() { for (const one of going.values()) { one.stopped = true; one.linked = false } },
    count: () => going.size,
  }
}
