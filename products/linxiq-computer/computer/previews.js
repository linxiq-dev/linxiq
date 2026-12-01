/** Bounded preview sessions of this computer's screen. Capture adapters own native coordinates. */
import { randomUUID } from 'node:crypto'

export class PreviewManager {
  constructor({ resolve, clock = Date.now, interval = 450, limit = 8 } = {}) {
    this.resolve = resolve; this.clock = clock; this.interval = interval; this.limit = limit
    this.views = new Map(); this.sources = new Map(); this.closed = false; this.reasons = new Map()
    this.timer = setInterval(() => this.sweep(), 15_000); this.timer.unref()
  }
  sweep() { for (const [id, view] of this.views) if (this.clock() - view.seen > 60_000) this.close(id) }
  open({ device, source = 'desktop' } = {}) {
    if (this.closed) throw new Error('Device previews are stopped')
    this.sweep()
    if (this.views.size >= this.limit) throw new Error(`最多同时打开 ${this.limit} 个预览；请先关闭一个浮窗。`)
    const adapter = this.resolve(device, source), key = JSON.stringify([device, source])
    let stream = this.sources.get(key)
    if (!stream) { stream = { adapter, key, views: new Set(), frame: null, frames: new Map(), pending: null, error: null, failedAt: 0 }; this.sources.set(key, stream) }
    const id = randomUUID(), view = { id, seen: this.clock(), stream, device, source, busy: false }
    this.views.set(id, view); stream.views.add(id)
    return { id, device, source, kind: adapter.kind, name: adapter.name, intervalMs: this.interval, actions: adapter.actions, ...(adapter.url ? { url: adapter.url } : {}) }
  }
  view(id) {
    const view = this.views.get(id)
    if (!view) throw new Error(this.reasons.get(id) || '预览已关闭或过期，请重新打开。')
    // Revalidate durable pairing/registration on every request, including cached frames.
    const current = this.resolve(view.device, view.source)
    if (current.version !== view.stream.adapter.version) { this.close(id); throw new Error('设备配置已更新，请重新打开预览。') }
    view.seen = this.clock(); return view
  }
  async frame(id) {
    const { stream } = this.view(id), now = this.clock()
    if (stream.frame && (stream.busy || now - stream.frame.time < this.interval)) return stream.frame
    if (stream.error && now - stream.failedAt < 1500) throw stream.error
    if (!stream.pending) stream.pending = (async () => {
      try {
        const result = await stream.adapter.capture()
        if (!result || !Buffer.isBuffer(result.bytes) || result.bytes.length > 4_000_000 || !result.width || !result.height) throw new Error('驱动未返回有效画面。')
        const frame = { ...result, id: randomUUID(), time: this.clock() }
        stream.frames.set(frame.id, frame); stream.frame = frame; stream.error = null
        for (const [key, value] of stream.frames) if (this.clock() - value.time > 5000 || stream.frames.size > 4) stream.frames.delete(key)
        return frame
      } catch (error) { stream.frame = null; stream.error = error; stream.failedAt = this.clock(); throw error }
      finally { stream.pending = null }
    })()
    return stream.pending
  }
  async control({ viewId, frameId, action, ...args } = {}) {
    const view = this.view(viewId), { stream } = view, frame = stream.frames.get(frameId)
    if (view.busy || stream.busy) throw new Error('此设备有操作进行中，请等待回执。')
    if (!frame || this.clock() - frame.time > 5000 || !stream.frame || frame.width !== stream.frame.width || frame.height !== stream.frame.height || frame.rotation !== stream.frame.rotation) throw new Error('画面已过期或尺寸变化，请等待新画面后操作。')
    if (!stream.adapter.actions.includes(action)) throw new Error('此设备不支持该操作。')
    view.busy = true; stream.busy = true
    try {
      if (stream.pending) await stream.pending
      if (this.clock() - frame.time > 5000 || frame.width !== stream.frame?.width || frame.height !== stream.frame?.height || frame.rotation !== stream.frame?.rotation) throw new Error('画面已过期或尺寸变化，请等待新画面后操作。')
      return await stream.adapter.control({ ...args, action }, frame)
    }
    finally { view.busy = false; stream.busy = false; stream.frame = null; stream.frames.clear() }
  }
  /** `reason` is what the viewer is told on its next request (for example a disconnect). */
  close(id, reason) {
    const view = this.views.get(id); if (!view) return { closed: true }
    if (reason) { this.reasons.set(id, reason); while (this.reasons.size > 64) this.reasons.delete(this.reasons.keys().next().value) }
    this.views.delete(id); view.stream.views.delete(id); this.onClose?.(id)
    if (!view.stream.views.size) { this.sources.delete(view.stream.key); view.stream.adapter.close?.(); view.stream.frame = null; view.stream.frames.clear() }
    return { closed: true }
  }
  dispose() { this.closed = true; clearInterval(this.timer); for (const id of this.views.keys()) this.close(id) }
}
