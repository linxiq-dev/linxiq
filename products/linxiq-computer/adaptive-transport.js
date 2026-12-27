/**
 * AdaptiveRaceTransport (M3.4, cures P0-3):
 *   - Relay-instant: traffic flows immediately on relay upon connect (zero ICE stall / zero CONNECTION_FAILED hang).
 *   - Parallel LAN / P2P / embedded TURN probe race while relay stays live.
 *   - First encrypted RTT echo verification before promoting any direct candidate.
 *   - Path scoring & sticky hysteresis window to eliminate flapping.
 *   - Per-path circuit breaker with exponential backoff & background recovery probes.
 *   - Hot relay fallback: relay remains armed while direct path is active; cutting direct path falls back in <1s
 *     (typically <10ms) with zero session interruption.
 */
import { EventEmitter } from 'node:events'

export const TRANSPORT_PATHS = Object.freeze(['lan', 'p2p', 'turn', 'relay'])
const DIRECT_PATHS = Object.freeze(['lan', 'p2p', 'turn'])

const BASE_PREFERENCE = Object.freeze({
  lan: 100,
  p2p: 85,
  turn: 65,
  relay: 40,
})

/**
 * Computes a deterministic quality score (higher is better) for a candidate path.
 * Factors: path preference tier, RTT, packet loss, and estimated bandwidth.
 */
export function scoreTransportPath(path, { rttMs = 200, lossRate = 0, bandwidthKbps = 5000 } = {}) {
  const base = BASE_PREFERENCE[path] ?? 20
  const rttPenalty = Math.min(60, Math.max(0, Number(rttMs) || 0) * 0.15)
  const lossPenalty = Math.min(80, Math.max(0, Number(lossRate) || 0) * 200)
  const bwBonus = Math.min(20, Math.log2(Math.max(1, (Number(bandwidthKbps) || 256) / 256)) * 4)
  return Math.max(1, Math.round((base - rttPenalty - lossPenalty + bwBonus) * 100) / 100)
}

export class AdaptiveRaceTransport extends EventEmitter {
  /**
   * @param {{
   *   relay: { connect(): Promise<void>, send(data: Uint8Array): Promise<void>, close(): Promise<void>, onMessage(cb: (data: Uint8Array) => void): () => void, onClose?(cb: (err?: Error) => void): () => void, metrics?(): { rttMs: number, lossRate: number, bandwidthKbps: number } },
   *   probes?: Partial<Record<'lan'|'p2p'|'turn', () => Promise<{ send(data: Uint8Array): Promise<void>, verifyEcho(): Promise<{ rttMs: number, lossRate?: number, bandwidthKbps?: number }>, close(): Promise<void>, onMessage(cb: (data: Uint8Array) => void): () => void, onClose?(cb: (err?: Error) => void): () => void, metrics?(): { rttMs: number, lossRate?: number, bandwidthKbps?: number } }>>>,
   *   stickyWindowMs?: number,
   *   switchMarginRatio?: number,
   *   initialBackoffMs?: number,
   *   maxBackoffMs?: number,
   *   probeIntervalMs?: number,
   *   now?: () => number,
   *   log?: (line: string) => void,
   * }} options
   */
  constructor({
    relay,
    probes = {},
    stickyWindowMs = 3_000,
    switchMarginRatio = 0.15,
    initialBackoffMs = 2_000,
    maxBackoffMs = 60_000,
    probeIntervalMs = 5_000,
    now = Date.now,
    log = () => {},
  }) {
    super()
    if (!relay) throw new Error('AdaptiveRaceTransport requires a relay carrier')
    this.relay = relay
    this.probes = probes
    this.stickyWindowMs = stickyWindowMs
    this.switchMarginRatio = switchMarginRatio
    this.initialBackoffMs = initialBackoffMs
    this.maxBackoffMs = maxBackoffMs
    this.probeIntervalMs = probeIntervalMs
    this.now = now
    this.log = log

    this.activePath = 'relay'
    this.closed = false
    this.connected = false
    this.relayHot = false
    this.messageHandlers = new Set()
    this.carriers = new Map() // path -> { carrier, unsubMsg, unsubClose, metrics, score }
    this.breakers = new Map() // path -> { failures, openUntil, probing }
    this.challenger = null // { path, since }
    this.switches = []
    this.fallbacks = 0
    this.bytesSent = 0
    this.bytesReceived = 0
    this.probeTimer = null
  }

  onMessage(cb) {
    this.messageHandlers.add(cb)
    return () => this.messageHandlers.delete(cb)
  }

  _dispatchMessage(path, data) {
    this.bytesReceived += data?.byteLength ?? 0
    for (const cb of this.messageHandlers) cb(data, { path })
  }

  /**
   * Relay-instant connect: returns as soon as relay is open; starts parallel LAN/P2P/TURN race immediately.
   */
  async connect() {
    if (this.connected) return
    await this.relay.connect()
    this.relayHot = true
    this.connected = true
    this.activePath = 'relay'
    const unsubMsg = this.relay.onMessage(data => this._dispatchMessage('relay', data))
    const unsubClose = this.relay.onClose?.(err => {
      this.relayHot = false
      if (!this.closed && this.activePath === 'relay') {
        this.emit('disconnect', { path: 'relay', error: err })
      }
    })
    const relayMetrics = this.relay.metrics?.() ?? { rttMs: 120, lossRate: 0, bandwidthKbps: 2000 }
    this.carriers.set('relay', {
      carrier: this.relay,
      unsubMsg,
      unsubClose,
      metrics: relayMetrics,
      score: scoreTransportPath('relay', relayMetrics),
    })

    // Fire parallel LAN/P2P/TURN race without blocking connect()
    void this.raceDirectPaths()
    if (this.probeIntervalMs > 0) {
      this.probeTimer = setInterval(() => {
        if (!this.closed) void this.raceDirectPaths()
      }, this.probeIntervalMs)
      this.probeTimer.unref?.()
    }
  }

  /**
   * Launches parallel probes for all eligible (non-breaker-open, not already connected) direct paths.
   */
  async raceDirectPaths() {
    if (this.closed || !this.connected) return
    const tasks = DIRECT_PATHS.map(path => this._probePath(path))
    await Promise.allSettled(tasks)
    this.evaluateSwitch()
  }

  async _probePath(path) {
    const factory = this.probes[path]
    if (typeof factory !== 'function') return
    if (this.carriers.has(path)) {
      const entry = this.carriers.get(path)
      const latest = entry.carrier.metrics?.()
      if (latest) {
        entry.metrics = latest
        entry.score = scoreTransportPath(path, latest)
      }
      return
    }
    const br = this.breakers.get(path) ?? { failures: 0, openUntil: 0, probing: false }
    if (br.probing || this.now() < br.openUntil) return
    br.probing = true
    this.breakers.set(path, br)

    let carrier
    try {
      carrier = await factory()
      if (this.closed) {
        await carrier?.close?.().catch(() => {})
        return
      }
      // Must pass first encrypted RTT echo before being eligible!
      const echoMetrics = await carrier.verifyEcho()
      if (this.closed) {
        await carrier?.close?.().catch(() => {})
        return
      }
      const metrics = {
        rttMs: echoMetrics?.rttMs ?? 50,
        lossRate: echoMetrics?.lossRate ?? 0,
        bandwidthKbps: echoMetrics?.bandwidthKbps ?? 10_000,
      }
      const unsubMsg = carrier.onMessage(data => this._dispatchMessage(path, data))
      const unsubClose = carrier.onClose?.(err => this._onDirectCarrierLost(path, err))
      this.carriers.set(path, {
        carrier,
        unsubMsg,
        unsubClose,
        metrics,
        score: scoreTransportPath(path, metrics),
      })
      // Reset circuit breaker on successful probe
      this.breakers.set(path, { failures: 0, openUntil: 0, probing: false })
      this.evaluateSwitch()
    } catch (err) {
      await carrier?.close?.().catch(() => {})
      this._tripBreaker(path, err)
    } finally {
      const current = this.breakers.get(path)
      if (current) current.probing = false
    }
  }

  _tripBreaker(path, err) {
    const prev = this.breakers.get(path) ?? { failures: 0, openUntil: 0, probing: false }
    const failures = prev.failures + 1
    const backoff = Math.min(this.maxBackoffMs, this.initialBackoffMs * (2 ** (failures - 1)))
    this.breakers.set(path, {
      failures,
      openUntil: this.now() + backoff,
      probing: false,
    })
    this.log(`adaptive-transport: ${path} breaker tripped (#${failures}, cooldown ${backoff}ms): ${err?.message ?? err}`)
  }

  _onDirectCarrierLost(path, err) {
    const existing = this.carriers.get(path)
    if (!existing) return
    existing.unsubMsg?.()
    existing.unsubClose?.()
    this.carriers.delete(path)
    this._tripBreaker(path, err ?? new Error(`${path} carrier closed`))

    if (this.activePath === path && !this.closed) {
      // Hot fallback: pick best remaining direct path or immediately drop to hot relay
      const fallback = this._bestAvailableDirect() ?? 'relay'
      const at = this.now()
      this.activePath = fallback
      this.challenger = null
      if (fallback === 'relay') this.fallbacks += 1
      this.switches.push({ from: path, to: fallback, reason: 'hot-fallback', at })
      this.emit('switch', { from: path, to: fallback, reason: 'hot-fallback', at })
    }
  }

  _bestAvailableDirect() {
    let best = null
    for (const path of DIRECT_PATHS) {
      const entry = this.carriers.get(path)
      if (!entry) continue
      if (!best || entry.score > best.score) best = { path, score: entry.score }
    }
    return best?.path ?? null
  }

  /**
   * Evaluates whether to switch activePath based on scores and sticky hysteresis window.
   */
  evaluateSwitch() {
    if (this.closed || !this.connected) return
    const current = this.carriers.get(this.activePath)
    if (!current) return

    let bestPath = this.activePath
    let bestScore = current.score
    for (const [path, entry] of this.carriers) {
      if (entry.score > bestScore) {
        bestPath = path
        bestScore = entry.score
      }
    }

    if (bestPath === this.activePath) {
      this.challenger = null
      return
    }

    // Immediate upgrade off relay to any verified direct path!
    if (this.activePath === 'relay' && bestPath !== 'relay') {
      const from = this.activePath
      this.activePath = bestPath
      this.challenger = null
      const at = this.now()
      this.switches.push({ from, to: bestPath, reason: 'direct-upgrade', at })
      this.emit('switch', { from, to: bestPath, reason: 'direct-upgrade', at })
      return
    }

    // Between direct paths (or back to relay): enforce margin + sticky hold window
    const ratio = (bestScore - current.score) / Math.max(1, current.score)
    if (ratio < this.switchMarginRatio) {
      this.challenger = null
      return
    }

    const now = this.now()
    if (!this.challenger || this.challenger.path !== bestPath) {
      this.challenger = { path: bestPath, since: now }
      return
    }

    if (now - this.challenger.since >= this.stickyWindowMs) {
      const from = this.activePath
      this.activePath = bestPath
      this.challenger = null
      this.switches.push({ from, to: bestPath, reason: 'sticky-better', at: now })
      this.emit('switch', { from, to: bestPath, reason: 'sticky-better', at: now })
    }
  }

  /**
   * Sends encrypted ciphertext frame on the active path, falling back seamlessly to hot relay on direct send error.
   */
  async send(data) {
    if (this.closed || !this.connected) throw new Error('AdaptiveRaceTransport is not connected')
    const current = this.carriers.get(this.activePath)
    if (!current) throw new Error('No active transport carrier available')
    try {
      await current.carrier.send(data)
      this.bytesSent += data.byteLength
    } catch (err) {
      if (this.activePath !== 'relay' && this.relayHot && this.carriers.has('relay')) {
        const failedPath = this.activePath
        this._onDirectCarrierLost(failedPath, err)
        await this.relay.send(data)
        this.bytesSent += data.byteLength
        return
      }
      throw err
    }
  }

  status() {
    const candidates = {}
    for (const path of TRANSPORT_PATHS) {
      const entry = this.carriers.get(path)
      const br = this.breakers.get(path)
      candidates[path] = {
        connected: Boolean(entry),
        score: entry?.score ?? 0,
        metrics: entry?.metrics ?? null,
        breakerFailures: br?.failures ?? 0,
        breakerOpen: Boolean(br && this.now() < br.openUntil),
      }
    }
    return {
      activePath: this.activePath,
      relayHot: this.relayHot,
      connected: this.connected,
      closed: this.closed,
      fallbacks: this.fallbacks,
      switches: [...this.switches],
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
      candidates,
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.relayHot = false
    if (this.probeTimer) {
      clearInterval(this.probeTimer)
      this.probeTimer = null
    }
    const closeOps = []
    for (const [, entry] of this.carriers) {
      entry.unsubMsg?.()
      entry.unsubClose?.()
      closeOps.push(entry.carrier.close?.().catch(() => {}))
    }
    this.carriers.clear()
    await Promise.allSettled(closeOps)
  }
}
