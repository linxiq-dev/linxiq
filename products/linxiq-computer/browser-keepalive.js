/**
 * Randomized browser keepalive runner (随机间隔常驻保活调度器).
 *
 * Designed for persistent cloud-agent web apps (e.g., Muse cloud VM) that auto-sleep after inactivity:
 * each running Agent browser with `keepalive: { enabled: true, url?, minIntervalSec, maxIntervalSec }`
 * gets its own independent randomized delay so N browsers never fire in robotic lockstep.
 *
 * On each tick, sends a gentle `reload` (or `open` if the keepalive session tab isn't open yet) over the
 * local browser hub without stealing foreground focus. Skips while a human holds takeover/handoff.
 */
export class BrowserKeepalive {
  /**
   * @param {{ profiles: import('./agent-browsers.js').AgentBrowsers, callBrowser: (browserId: string, args: object) => Promise<object>,
   *   now?: () => number, rng?: () => number, pollMs?: number, log?: (line: string) => void }} options
   */
  constructor({ profiles, callBrowser, now = Date.now, rng = Math.random, pollMs = 30_000, log = () => {} }) {
    Object.assign(this, { profiles, callBrowser, now, rng, pollMs, log })
    this.nextAt = new Map() // profileId -> epoch ms
    this.inflight = new Set()
    this.lastResult = new Map() // profileId -> { at, ok, url?, error? }
    this.timer = null
  }

  scheduleNext(profile) {
    const minSec = Math.max(60, Number(profile.keepalive?.minIntervalSec) || 600)
    const maxSec = Math.max(minSec, Number(profile.keepalive?.maxIntervalSec) || Math.max(1200, minSec))
    const minMs = minSec * 1000
    const maxMs = maxSec * 1000
    const delay = Math.round(minMs + this.rng() * (maxMs - minMs))
    const at = this.now() + delay
    this.nextAt.set(profile.id, at)
    return at
  }

  async tick() {
    const activeIds = new Set()
    for (const profile of this.profiles.list()) {
      if (!profile.running || profile.keepalive?.enabled !== true) continue
      activeIds.add(profile.id)
      if (this.inflight.has(profile.id)) continue
      const due = this.nextAt.get(profile.id)
      if (!due) { this.scheduleNext(profile); continue }
      if (this.now() < due) continue
      await this.ping(profile)
    }
    for (const id of this.nextAt.keys()) if (!activeIds.has(id)) this.nextAt.delete(id)
  }

  async ping(profile) {
    if (this.inflight.has(profile.id)) return null
    this.inflight.add(profile.id)
    try {
      const session = 'keepalive'
      const url = profile.keepalive?.url
      let res
      // Try gentle reload on existing keepalive tab first; if no tab yet and url configured, open it.
      res = await this.callBrowser(profile.browser, { session, action: 'reload', observe: false }).catch(async err => {
        if (url && /no tab/i.test(String(err?.message ?? ''))) {
          return this.callBrowser(profile.browser, { session, action: 'open', url, observe: false })
        }
        throw err
      })
      if (res?.success === false && url && /no tab/i.test(String(res?.error ?? ''))) {
        res = await this.callBrowser(profile.browser, { session, action: 'open', url, observe: false })
      }
      const record = { at: this.now(), ok: res?.success !== false, url: res?.page?.url, ...(res?.error ? { error: res.error } : {}) }
      this.lastResult.set(profile.id, record)
      this.profiles.touch?.(profile.id)
      this.scheduleNext(profile)
      this.log(`keepalive: ${profile.title} refreshed (${record.ok ? record.url || 'ok' : record.error})`)
      return record
    } catch (error) {
      const record = { at: this.now(), ok: false, error: error.message }
      this.lastResult.set(profile.id, record)
      this.scheduleNext(profile)
      this.log(`keepalive: ${profile.title} failed (${error.message})`)
      return record
    } finally {
      this.inflight.delete(profile.id)
    }
  }

  status(profileId) {
    return {
      nextAt: this.nextAt.get(profileId) ?? null,
      last: this.lastResult.get(profileId) ?? null,
    }
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => { void this.tick().catch(() => {}) }, this.pollMs)
    this.timer.unref?.()
  }

  stop() {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }
}
