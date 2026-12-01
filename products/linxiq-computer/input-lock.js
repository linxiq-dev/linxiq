/**
 * The input lock: the Agent's foreground input and Windows coordinate hit tests hold back the
 * person's own keyboard and mouse clicks. The tray opens its watch shield to the hit test and
 * enforces it with low-level hooks (hud.rs): physical key presses and clicks are dropped, except
 * clicks on the HUD bar, so 停止 / 终止远控 always work; pointer movement and key releases pass.
 *
 * The tray follows the lock over the control pipe (inputLock, a long poll) and confirms each
 * change (inputLockAck): a guarded step waits briefly for that confirmation, and goes ahead
 * without it when no tray watches (a command-line runtime) or the tray does not answer in time.
 * The lock lingers a moment after a step, so a run of foreground steps stays one locked stretch.
 *
 * Input sent by a person through a remote view (who holds the screen then) is never locked.
 */
const ACK_MS = 1_000
const LINGER_MS = 600
const WATCH_MS = 30_000

export class InputLock {
  /** @param {{ screens?: any }} options  the runtime's screen arbitration */
  constructor({ screens } = {}) {
    this.screens = screens
    this.version = 0
    this.held = 0
    this.locked = false
    this.acked = 0
    this.watchedAt = 0
    this.waiters = new Set()
  }

  notify() { for (const wake of [...this.waiters]) wake() }

  set(locked) {
    if (this.locked === locked) return
    this.locked = locked
    this.version++
    this.notify()
  }

  waitFor(test, ms) {
    if (test()) return Promise.resolve(true)
    return new Promise(resolve => {
      const done = value => { clearTimeout(timer); this.waiters.delete(wake); resolve(value) }
      const wake = () => { if (test()) done(true) }
      const timer = setTimeout(() => done(test()), ms)
      this.waiters.add(wake)
    })
  }

  /** Run one guarded input step with the person's input held back. */
  async hold(run) {
    // A person driving the desktop through a remote view: their input, not the Agent's.
    if (this.screens?.status('local', 'desktop')?.holder === 'human') return run()
    this.held++
    clearTimeout(this.release)
    this.set(true)
    if (Date.now() - this.watchedAt < WATCH_MS) { const version = this.version; await this.waitFor(() => this.acked >= version || !this.locked, ACK_MS) }
    try { return await run() }
    finally {
      if (--this.held === 0) this.release = setTimeout(() => { if (this.held === 0) this.set(false) }, LINGER_MS)
    }
  }

  /** The tray's long poll: returns when the lock changes after `version` (or after waitMs). */
  async watch({ version, waitMs } = {}) {
    this.watchedAt = Date.now()
    if (Number.isSafeInteger(version)) await this.waitFor(() => this.version !== version, Math.min(Math.max(Number(waitMs) || 0, 0), 25_000))
    this.watchedAt = Date.now()
    return { locked: this.locked, version: this.version }
  }

  /** The tray applied the lock state of `version`. */
  ack({ version } = {}) {
    if (Number.isSafeInteger(version) && version > this.acked) { this.acked = version; this.notify() }
    return { acked: this.acked }
  }
}
