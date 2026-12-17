/**
 * Randomized browser keepalive runner (随机间隔常驻保活调度器).
 *
 * Designed for persistent cloud-agent web apps that auto-sleep after inactivity:
 * each running Agent browser with `keepalive: { enabled: true, url?, minIntervalSec, maxIntervalSec }`
 * gets its own independent randomized delay so N browsers never fire in robotic lockstep.
 *
 * Only ever acts on Agent browsers (never personal Chrome/Edge). Calls the extension's dedicated
 * `link.keepalive` RPC, which refreshes an already-open normal tab matching the URL origin (or opens
 * a normal background tab in an existing window — no `keepalive` session or tab group), skips & retries
 * later when the user/Agent/handoff/takeover/unsent-input is active, and returns a hidden-window-safe
 * post-reload health check.
 */
import { isAgentProfile } from './browsers.js'

const DEFAULT_RETRY_SEC = 120

export class BrowserKeepalive {
  /**
   * @param {{ profiles: import('./agent-browsers.js').AgentBrowsers,
   *   callKeepalive?: (browserId: string, params: object) => Promise<object>,
   *   callBrowser?: (browserId: string, params: object) => Promise<object>,
   *   now?: () => number, rng?: () => number, pollMs?: number, retryDelaySec?: number, log?: (line: string) => void }} options
   */
  constructor({ profiles, callKeepalive, callBrowser, now = Date.now, rng = Math.random, pollMs = 30_000, retryDelaySec = DEFAULT_RETRY_SEC, log = () => {} }) {
    const invoke = callKeepalive ?? callBrowser
    Object.assign(this, { profiles, callKeepalive: invoke, now, rng, pollMs, retryDelaySec, log })
    this.nextAt = new Map() // profileId -> epoch ms
    this.inflight = new Set()
    this.lastResult = new Map() // profileId -> { at, ok, skipped?, reason?, action?, url?, title?, healthy?, visibilityState?, error? }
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

  scheduleRetry(profile) {
    const minSec = Math.max(30, Math.min(this.retryDelaySec, Number(profile.keepalive?.minIntervalSec) || this.retryDelaySec))
    const at = this.now() + minSec * 1000
    this.nextAt.set(profile.id, at)
    return at
  }

  async tick() {
    const activeIds = new Set()
    for (const profile of this.profiles.list()) {
      if (!profile.running || profile.keepalive?.enabled !== true) continue
      if (!isAgentProfile(profile.id)) continue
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
    if (!isAgentProfile(profile?.id)) {
      return { at: this.now(), ok: false, skipped: true, reason: 'not-agent-browser', error: '保活仅允许在 Agent 浏览器运行' }
    }
    if (this.inflight.has(profile.id)) return null
    this.inflight.add(profile.id)
    try {
      const url = profile.keepalive?.url
      if (!url) {
        const record = { at: this.now(), ok: false, healthy: false, error: '未配置保活 URL' }
        this.lastResult.set(profile.id, record)
        this.scheduleNext(profile)
        return record
      }
      const res = await this.callKeepalive(profile.browser, {
        url,
        protectUrls: [url],
        ...(profile.keepalive?.activityMode ? { activityMode: profile.keepalive.activityMode } : {}),
        ...(profile.keepalive?.activitySelector ? { activitySelector: profile.keepalive.activitySelector } : {}),
      })
      if (res?.skipped === true) {
        const record = {
          at: this.now(),
          ok: true,
          skipped: true,
          reason: res.reason || 'busy',
          ...(res.url ? { url: res.url } : {}),
        }
        this.lastResult.set(profile.id, record)
        this.scheduleRetry(profile)
        this.log(`keepalive: ${profile.title} skipped (${record.reason}), retrying later`)
        return record
      }
      const healthy = res?.healthy !== false && res?.ok !== false
      const record = {
        at: this.now(),
        ok: healthy,
        skipped: false,
        ...(res?.action ? { action: res.action } : {}),
        ...(res?.url ? { url: res.url } : {}),
        ...(res?.title ? { title: res.title } : {}),
        healthy,
        ...(res?.visibilityState ? { visibilityState: res.visibilityState } : {}),
        ...(res?.interaction ? { interaction: res.interaction } : {}),
        ...(res?.error ? { error: res.error } : {}),
      }
      this.lastResult.set(profile.id, record)
      this.profiles.touch?.(profile.id)
      this.scheduleNext(profile)
      this.log(`keepalive: ${profile.title} ${record.action || 'refreshed'} (${record.ok ? record.url || 'ok' : record.error || 'unhealthy'})`)
      return record
    } catch (error) {
      const record = { at: this.now(), ok: false, healthy: false, error: error.message }
      this.lastResult.set(profile.id, record)
      this.scheduleRetry(profile)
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
