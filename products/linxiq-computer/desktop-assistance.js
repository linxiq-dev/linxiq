/**
 * Arbitration for Linxiq personal desktop assistance. The underlying ScreenControl owns real
 * input. A person who takes over a visible help request owns that step until handback.
 */
import { randomUUID } from 'node:crypto'
import { ScreenControl, ControlError } from '../../core/sdk/device/control.js'

export const LOCAL_OWNER = 'owner:local'
const desktop = (target, screen) => (!target || target === 'local') && (!screen || screen === 'desktop')
const ownerKey = caller => JSON.stringify([caller?.deviceId ?? 'local', caller?.operator ?? caller?.connectionId ?? 'local'])
const message = (text, code) => Object.assign(new Error(text), { code })

export class DesktopControl extends ScreenControl {
  constructor(options) {
    super(options)
    this.help = null
    this.outcomes = new Map()
    this.writeLifetime = new AbortController()
  }

  publicHelp() {
    if (!this.help) return undefined
    const { id, revision, reason, phase, side, at, master, assistant } = this.help
    return { id, revision, reason, phase, at, master, assistant, ...(side ? { side } : {}) }
  }

  status(target, screen) {
    const state = super.status(target, screen)
    if (desktop(target, screen) && this.help) state.handoff = this.publicHelp()
    return state
  }

  requestHelp(reason, caller, callId) {
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) throw new Error('请说明需要人完成的步骤（最多 500 字）')
    reason = reason.trim()
    const owner = ownerKey(caller)
    if (callId) {
      for (const [id, saved] of this.outcomes) if (saved.owner === owner && saved.calls.has(callId)) {
        return { ...this.status('local', 'desktop'), requestId: id, result: saved.result }
      }
    }
    if (this.help) {
      if (owner !== this.help.owner) throw message('另一项任务正等待这台电脑的人工协助', 'HANDOFF_BUSY')
      if (reason === this.help.reason) {
        this.help.connectionId = caller?.connectionId
        if (callId) {
          this.help.calls.add(callId)
          if (this.help.calls.size > 32) this.help.calls.delete(this.help.calls.values().next().value)
        }
        return this.invitation()
      }
      if (this.help.phase === 'claimed') throw message('用户正在完成上一个协助步骤', 'HANDOFF_BUSY')
      this.endHelp('replaced')
    }
    this.help = { id: randomUUID(), ticket: randomUUID(), revision: 1, reason, at: this.clock(), phase: 'pending',
      owner, calls: new Set(callId ? [callId] : []), connectionId: caller?.connectionId, deviceId: caller?.deviceId, master: caller?.master || caller?.name || '主控端',
      assistant: caller?.assistant || 'AI' }
    this.screenEvent(this.state('local|desktop'), 'local', 'desktop', 'requested', { requestId: this.help.id, reason })
    return this.invitation()
  }

  invitation() {
    return { ...this.status('local', 'desktop'), requestId: this.help.id, ticket: this.help.ticket }
  }

  async claim({ id, revision, ticket }, { viewer, from, local = false }) {
    const h = this.help
    if (!h || h.id !== id || !Number.isSafeInteger(revision)) throw message('这条求助已更新或结束', 'HANDOFF_STALE')
    if (local ? viewer !== LOCAL_OWNER : !viewer || viewer === LOCAL_OWNER || h.ticket !== ticket) throw message('此查看器没有收到这条求助', 'HANDOFF_NOT_INVITED')
    const state = super.status('local', 'desktop')
    if (h.phase === 'claimed' && h.viewer === viewer && state.human?.viewer === viewer &&
        (revision === h.revision || revision === h.claimedFrom)) return this.status('local', 'desktop')
    // Two clicks on the pending revision can only claim once. Local takeover of a remote
    // helper must be a new click on the already-claimed revision.
    if (h.phase === 'claimed' && h.viewer !== viewer && revision === h.claimedFrom) throw message('这一步已在另一端接管', 'HANDOFF_CLAIMED')
    if (h.revision !== revision) throw message('这条求助已更新或结束', 'HANDOFF_STALE')
    if (state.human?.viewer === LOCAL_OWNER && !local) throw message('本机用户正在使用这台电脑', 'LOCAL_PRIORITY')
    if (h.phase === 'claimed' && !local) throw message('这一步已在另一端接管', 'HANDOFF_CLAIMED')
    if (!local && state.human && state.human.viewer !== viewer) throw message('请等待当前查看器交还', 'HANDOFF_BUSY')
    // Reserve synchronously, before take() can await a running step. Every answering surface uses the same id.
    h.claimedFrom = h.revision++
    h.phase = 'claimed'; h.viewer = viewer; h.side = local ? 'target' : 'controller'
    this.interruptWrites()
    try {
      const result = await super.take('local', 'desktop', { viewer, from })
      if (this.help !== h || h.phase !== 'claimed' || h.viewer !== viewer || result.human?.viewer !== viewer) throw message('这次接手已被本机操作取代', 'HANDOFF_STALE')
      this.changed()
      return this.status('local', 'desktop')
    } catch (error) {
      if (this.help === h && h.phase === 'claimed' && h.viewer === viewer) this.reopenHelp()
      throw error
    }
  }

  reopenHelp() {
    if (!this.help) return
    this.help.phase = 'pending'; this.help.revision++
    delete this.help.viewer; delete this.help.side; delete this.help.claimedFrom
    this.changed()
  }

  checkReturn({ id, revision }, viewer) {
    const h = this.help
    if (!h || h.id !== id || h.revision !== revision || h.phase !== 'claimed' || h.viewer !== viewer ||
        super.status('local', 'desktop').human?.viewer !== viewer) throw message('这条求助已更新或已交还', 'HANDOFF_STALE')
  }

  interruptWrites() {
    this.writeLifetime.abort(new Error('桌面控制权已变更，请在交还后重新观察目标'))
    this.writeLifetime = new AbortController()
  }

  async take(target, screen, options = {}) {
    if (!desktop(target, screen)) return super.take(target, screen, options)
    const current = super.status(target, screen).human
    if (options.paused === true) throw message('桌面支持接管和交还', 'INVALID_ARGUMENT')
    if (options.viewer !== LOCAL_OWNER && current?.viewer === LOCAL_OWNER) throw message('本机用户优先使用键鼠，请等待本机交还', 'LOCAL_PRIORITY')
    if (this.help && this.help.viewer !== options.viewer) throw message('请根据当前显示的求助接管这一步', 'HANDOFF_PENDING')
    if (current?.viewer !== options.viewer) this.interruptWrites()
    return super.take(target, screen, options)
  }

  release(target, screen, options = {}) {
    if (!desktop(target, screen)) return super.release(target, screen, options)
    const before = super.status(target, screen).human?.viewer
    if (!before || (options.viewer !== undefined && before !== options.viewer)) return this.status(target, screen)
    const h = this.help, reason = options.reason ?? 'released'
    if (reason === 'terminated' || reason === 'signed-out') this.endHelp(reason)
    const result = super.release(target, screen, options)
    if (h && this.help === h && before === h.viewer && h.phase === 'claimed') {
      if (reason === 'released') this.endHelp('completed', this.state('local|desktop').handback)
      else this.reopenHelp()
    } else if (this.help && before === LOCAL_OWNER) this.reopenHelp()
    this.changed()
    return { ...result, ...this.status(target, screen), handoff: this.publicHelp() }
  }

  endHelp(result, handback) {
    const h = this.help
    if (!h) return
    this.help = null
    this.outcomes.set(h.id, { owner: h.owner, calls: h.calls, result, ...(handback ? { handback: { ...handback, handoff: { id: h.id, reason: h.reason, requestedAt: h.at } } } : {}) })
    if (this.outcomes.size > 32) this.outcomes.delete(this.outcomes.keys().next().value)
    this.emit({ kind: 'takeover', key: 'local|desktop', title: result === 'completed' ? '人工步骤已交还给 AI' : '人工求助已结束',
      data: { phase: result, target: 'local', screen: 'desktop', requestId: h.id } })
  }

  senderClosed({ connectionId, operator, deviceId } = {}) {
    const h = this.help
    if (!h || !((connectionId && h.connectionId === connectionId) || (operator && h.owner === ownerKey({ deviceId, operator })))) return
    this.endHelp('sender-disconnected')
    if (h.side === 'controller') super.release('local', 'desktop', { viewer: h.viewer, reason: 'sender-disconnected' })
  }

  async helpState(id, waitMs, caller, signal) {
    const owner = ownerKey(caller)
    if (id == null) {
      if (this.help?.owner === owner) id = this.help.id
      else if (!super.status('local', 'desktop').human) id = [...this.outcomes].reverse().find(([, item]) => item.owner === owner && !item.delivered)?.[0]
    }
    if (!id) return this.tool('local', 'desktop', { action: 'control', waitMs })
    const until = this.clock() + Math.max(0, Math.min(Number(waitMs ?? 40000) || 0, 40000))
    while (this.help?.id === id && this.help.owner === owner && this.clock() < until && !signal?.aborted) {
      await this.wait(this.version, Math.min(until - this.clock(), 1000))
    }
    signal?.throwIfAborted()
    const done = this.outcomes.get(id)
    if (done?.owner === owner) {
      done.delivered = true
      return { ...this.status('local', 'desktop'), requestId: id, result: done.result, ...(done.handback ? { handback: done.handback } : {}) }
    }
    if (this.help?.id !== id || this.help.owner !== owner) throw message('这条求助不属于当前任务或已失效', 'HANDOFF_STALE')
    return { ...this.status('local', 'desktop'), requestId: id, result: this.help.phase }
  }

  async agent(target, screen, action, label) {
    if (desktop(target, screen) && this.help) throw new ControlError('此桌面有尚未完成的人工步骤，请等待用户交还并重新观察目标', this.status(target, screen))
    const lifetime = this.writeLifetime.signal
    return super.agent(target, screen, () => {
      if (desktop(target, screen)) lifetime.throwIfAborted()
      if (desktop(target, screen) && this.help) throw new ControlError('人工求助尚未完成，请等待交还', this.status(target, screen))
      return action()
    }, label)
  }
}
