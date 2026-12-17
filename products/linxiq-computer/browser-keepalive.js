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
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const DEFAULT_RETRY_SEC = 120
let focusInFlight = false
const sessionExpiredUrl = value => {
  try { return /(?:^|\/)(?:login|signin|sign-in)(?:\/|$)/i.test(new URL(value).pathname) } catch { return false }
}

/** Read the Windows input idle clock without touching any window. Test callers inject this dependency. */
export function windowsInputIdleMs({ platform = process.platform, exec = execFile } = {}) {
  if (platform !== 'win32') return Promise.resolve(null)
  const script = '$sig=@"\nusing System; using System.Runtime.InteropServices; public static class I { [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref L l); public struct L { public uint cbSize; public uint dwTime; } }\n"@; Add-Type $sig; $x=New-Object I+L; $x.cbSize=[Runtime.InteropServices.Marshal]::SizeOf($x); if (![I]::GetLastInputInfo([ref]$x)) { exit 1 }; ([long][Environment]::TickCount - $x.dwTime) -band 4294967295'
  return new Promise(resolve => {
    exec(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, timeout: 1500, maxBuffer: 4096 }, (error, stdout) => {
      if (error) return resolve(null)
      const value = Number.parseInt(String(stdout).trim(), 10)
      resolve(Number.isFinite(value) && value >= 0 ? value : null)
    })
  })
}

export class BrowserKeepalive {
  /**
   * @param {{ profiles: import('./agent-browsers.js').AgentBrowsers,
   *   callKeepalive?: (browserId: string, params: object) => Promise<object>,
   *   callBrowser?: (browserId: string, params: object) => Promise<object>,
   *   now?: () => number, rng?: () => number, pollMs?: number, retryDelaySec?: number, log?: (line: string) => void }} options
   */
  constructor({ profiles, callKeepalive, callBrowser, now = Date.now, rng = Math.random, pollMs = 30_000, retryDelaySec = DEFAULT_RETRY_SEC, getInputIdleMs = windowsInputIdleMs, log = () => {} }) {
    const invoke = callKeepalive ?? callBrowser
    Object.assign(this, { profiles, callKeepalive: invoke, now, rng, pollMs, retryDelaySec, getInputIdleMs, log })
    this.nextAt = new Map() // profileId -> epoch ms
    this.seeds = new Map() // profileId -> stable scheduling seed
    this.inflight = new Set()
    this.lastResult = new Map() // profileId -> { at, ok, skipped?, reason?, action?, url?, title?, healthy?, visibilityState?, error? }
    this.timer = null
  }

  scheduleNext(profile) {
    const minSec = Math.max(60, Number(profile.keepalive?.minIntervalSec) || 600)
    const maxSec = Math.max(minSec, Number(profile.keepalive?.maxIntervalSec) || Math.max(1200, minSec))
    const minMs = minSec * 1000
    const maxMs = maxSec * 1000
    // Keep one independent seed per account. The jitter remains injectable for
    // deterministic tests and the seed is forwarded to focus rotation.
    const seed = this.seeds.get(profile.id) ?? createHash('sha256').update(profile.id).digest().readUInt32BE() / 2 ** 32
    this.seeds.set(profile.id, seed)
    const jitter = this.rng()
    // Focus rotation gets a bounded per-profile phase in addition to interval
    // jitter, preventing a fleet restored at the same time from converging.
    const focus = profile.keepalive?.activityMode === 'focus_rotate'
    const phase = focus ? seed : 0
    const fraction = focus ? (jitter + phase) % 1 : jitter
    const at = this.now() + Math.round(minMs + fraction * (maxMs - minMs || (focus ? 30_000 : 0)))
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
    for (const id of this.nextAt.keys()) if (!activeIds.has(id)) {
      this.nextAt.delete(id)
      this.seeds.delete(id)
    }
  }

  async ping(profile) {
    if (!isAgentProfile(profile?.id)) {
      return { at: this.now(), ok: false, skipped: true, reason: 'not-agent-browser', error: '保活仅允许在 Agent 浏览器运行' }
    }
    if (this.inflight.has(profile.id)) return null
    this.inflight.add(profile.id)
    const focus = profile.keepalive?.activityMode === 'focus_rotate'
    if (focus && focusInFlight) {
      this.inflight.delete(profile.id)
      const record = { at: this.now(), ok: true, skipped: true, reason: 'focus-busy' }
      this.lastResult.set(profile.id, record)
      this.scheduleRetry(profile)
      return record
    }
    if (focus) focusInFlight = true
    if (focus && profile.keepalive?.yieldToUserInput !== false) {
      const idle = await Promise.resolve().then(() => this.getInputIdleMs()).catch(() => null)
      if ((Number.isFinite(idle) && idle < 60_000) || (idle === null && process.platform === 'win32')) {
        focusInFlight = false
        this.inflight.delete(profile.id)
        const record = { at: this.now(), ok: true, skipped: true, reason: 'user-active', inputIdleMs: idle }
        this.lastResult.set(profile.id, record)
        this.scheduleRetry(profile)
        return record
      }
    }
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
        ...(profile.keepalive?.activityMode === 'focus_rotate' ? {
          focusDurationMs: Math.max(1000, Math.min(3000, Number(profile.keepalive.focusDurationMs) || 1500)),
          focusSeed: this.seeds.get(profile.id),
          yieldToUserInput: profile.keepalive.yieldToUserInput !== false,
        } : {}),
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
        ...((res?.sessionExpired || sessionExpiredUrl(res?.url)) ? { sessionExpired: true } : {}),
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
      if (focus) focusInFlight = false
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
