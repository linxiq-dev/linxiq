/**
 * One scheduler per computer (docs/device-connectors.md 7.4, 2026-11-27): several Agents operate this computer and its
 * browsers at once, on their own, and the person here sees who does what.
 *
 * Operators. Every call names who makes it: the controller (peer), its session (a process of an Agent plugin, a DSH
 * conversation) and what it is for (task), sent as _meta 'linxiq.com/operator' { session, task, assistant }, plus the
 * step ('linxiq.com/step' { label }). One operator = one controller session; it gets a colour, a desktop driver
 * session of its own (so element tokens and screenshots of one never replace another's) and a line on the screen.
 *
 * What operators share, and how:
 *   foreground   the keyboard focus and real input: one operator at a time; it keeps it after its last foreground
 *                step (a sequence across calls, such as a file dialog, is not cut by another): LINGER_MS, or
 *                LINGER_BUSY_MS while others wait; others wait their turn in order of arrival, at most WAIT_MS
 *   a window     the operator that acts on a window has it until LEASE_MS after its last action there; another one
 *                waits, at most WAIT_MS, then is told who has it (reads are never held)
 *   a browser    a session name (one tab) is the operator's that used it first, while that operator is here; another
 *   session      operator naming it is refused at once, with a name of its own to use. In the browser each operator
 *                has its own tab group (its name and colour) and cannot switch onto another one's tab
 *
 * Waiting is not failing: a call waits for its turn and runs; only after WAIT_MS it is refused, saying who holds what
 * and what they are doing. Each result tells an operator about the others on this computer when that changes.
 */
import { agentLook } from './look.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { appLabel } from './application-activity.js'

const LINGER_MS = 2_500
/** The hold after a step while other operators wait their turn: short, so turns go round quickly. */
const LINGER_BUSY_MS = 800
const LEASE_MS = 45_000
const WAIT_MS = 60_000
const ACTIVE_MS = 60_000
const FORGET_MS = 10 * 60_000
const POLL_MS = 200
/** An operator's driver session ends in "-<slot + 1>": so many slots, then they begin again. */
const SLOTS = 9

const short = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 8)
const labelText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const stableId = value => typeof value === 'string' && /^[\w.:-]{1,96}$/.test(value) ? value : undefined

export class CoordinationError extends Error {
  constructor(message, details) { super(message); this.code = 'BUSY_ELSEWHERE'; this.details = details }
}

export class Coordinator {
  constructor({ clock = Date.now, onChange = () => {}, waitMs = WAIT_MS } = {}) {
    this.clock = clock
    this.onChange = onChange
    this.waitMs = waitMs
    this.operators = new Map() // key → operator
    this.windows = new Map() // window_id → { key, at, title }
    this.sessions = new Map() // `${browser}:${session}` → { key, at }
    this.foregroundHolder = null // { key, until, running }
    this.foregroundQueue = []
    this.als = new AsyncLocalStorage()
    this.seq = 0
    this.waiters = new Set() // calls waiting for their turn, woken by any change
  }

  // ── Operators ─────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The operator of a call: peer { deviceId, connectionId }, controller (its name on the account), meta the call's
   * 'linxiq.com/operator'. Created on its first call; its task and assistant follow the latest call.
   */
  operator(peer, controller, meta = {}) {
    // Without a session (the command line, an older plugin) all calls of one controller are one operator: each
    // connection of its own made every command-line call another operator.
    const session = typeof meta.session === 'string' && /^[\w.:-]{1,64}$/.test(meta.session) ? meta.session : 'default'
    const key = `${peer?.deviceId ?? 'local'}:${session}`
    let op = this.operators.get(key)
    if (!op) {
      const used = new Set([...this.operators.values()].map(item => item.slot))
      const slot = Array.from({ length: SLOTS }, (_, index) => index).find(index => !used.has(index))
      const at = slot ?? this.operators.size % SLOTS
      op = { key, id: short(key), deviceId: peer?.deviceId, connectionId: peer?.connectionId, controller: controller ?? 'Agent',
        slot: at, since: this.clock(), at: this.clock(),
        calls: 0, status: 'idle', recent: [], toldOthers: '' }
      this.operators.set(key, op)
    }
    op.connectionId = peer?.connectionId ?? op.connectionId
    if (typeof meta.assistant === 'string' && meta.assistant.trim()) op.assistant = meta.assistant.trim().slice(0, 40)
    if (typeof meta.task === 'string' && meta.task.trim()) op.task = meta.task.trim().slice(0, 80)
    op.master = labelText(meta.master, 80) || op.master
    op.masterId = stableId(meta.masterId) ?? op.masterId
    if (stableId(meta.conversation?.id)) {
      if (op.conversationId !== meta.conversation.id) {
        op.conversationTitle = undefined
        op.conversationGoal = undefined
      }
      op.conversationId = meta.conversation.id
      op.conversationTitle = labelText(meta.conversation.title, 80) || op.conversationTitle
      op.conversationGoal = labelText(meta.conversation.goal, 80) || op.conversationGoal
    }
    if (Array.isArray(meta.plannedApps)) op.plannedApps = [...new Set(meta.plannedApps.slice(0, 8).map(appLabel).filter(Boolean))]
    return op
  }

  /**
   * The desktop driver session of an operator: its element tokens and screenshots are its own. It ends in the
   * operator's palette number (COLORS), so a driver that draws session cursors draws this one in the same colour.
   */
  driverSession(op) { return `op-${op.id}-${op.slot + 1}` }

  /** "Claude Code · 上传第 3 期", for the screen and for other operators. */
  label(op) {
    const who = op.assistant || op.controller
    return op.task ? `${who} · ${op.task}` : who
  }

  /** Run `work` as `op`: what it does inside (foreground, windows) is counted as this operator's. */
  run(op, work) { return this.als.run(op, work) }
  current() { return this.als.getStore() }

  /** Record an actual dispatch, after any window/foreground queue. No activity survives the dispatch. */
  async usingApp(app, mode, work) {
    const op = this.current()
    if (!op) return work()
    const keyboard = mode === 'desktop' && this.foregroundHolder?.key === op.key && this.foregroundHolder.running
    const activity = { app, mode: keyboard ? 'keyboard' : 'background' }
    if (keyboard) this.foregroundHolder.app = app
    const activities = op.appActivities ??= new Set()
    activities.add(activity)
    try { return await work() }
    finally { activities.delete(activity) }
  }

  /** The passive HUD groups on conversation metadata, independent of the input leases and cursors. */
  conversations({ human = false, keyboardLocked = false } = {}) {
    const rows = new Map()
    for (const op of this.active()) {
      if (!op.hudAdmitted || op.hudEnded || op.connectionId === null || !(op.task || op.conversationTitle || op.conversationGoal || op.appActivities?.size)) continue
      const master = op.master || op.controller
      const deviceId = op.masterId || op.deviceId || op.key
      const agent = op.assistant || 'Agent'
      const key = JSON.stringify([deviceId, agent, op.conversationId || op.key])
      let row = rows.get(key)
      if (!row) {
        row = { id: short(key), deviceId, master, agent, title: '', goal: '', activities: [], plannedApps: [], at: -1 }
        rows.set(key, row)
      }
      if (op.at >= row.at) {
        row.title = op.conversationTitle || row.title
        row.goal = op.conversationGoal || row.conversationGoal || op.task || row.goal
        row.at = op.at
        if (op.plannedApps) row.plannedApps = op.plannedApps
      }
      if (op.conversationGoal) {
        row.conversationGoal = op.conversationGoal
        row.goal = op.conversationGoal
      }
      for (const activity of op.appActivities ?? []) {
        // A keyboard step losing ownership must never be labelled as background.
        if (human && activity.mode === 'keyboard') continue
        if (!row.activities.some(item => item.app === activity.app && item.mode === activity.mode)) row.activities.push(activity)
      }
      const holder = this.foregroundHolder
      if (!human && keyboardLocked && holder?.key === op.key && !row.activities.some(item => item.mode === 'keyboard')) {
        row.activities.push({ app: holder.app, mode: 'keyboard' })
      }
    }
    return [...rows.values()].map(({ conversationGoal: _goal, at: _at, ...row }) => row)
  }

  /** One call of an operator begins: what it is doing and where. */
  begin(op, { label, target } = {}) {
    op.hudEnded = false
    if (target?.kind === 'browser' || target?.kind === 'window' && op.pointer?.window !== target.window_id) op.pointer = undefined
    op.at = this.clock(); op.calls++; op.status = 'running'
    if (label) op.step = String(label).slice(0, 120)
    if (target) op.target = target
    this.changed()
  }

  end(op, ok) {
    op.at = this.clock(); op.status = 'idle'
    if (op.step) { op.recent.push({ label: op.step, ok: ok !== false, at: op.at }); if (op.recent.length > 4) op.recent.shift() }
    this.changed()
  }

  /** A controller's connection closed: its operators let go of what they hold. */
  connectionClosed(connectionId) {
    for (const op of this.operators.values()) if (op.connectionId === connectionId) {
      op.connectionId = null
      op.pointer = undefined
      this.release(op)
    }
  }

  endDesktopIndicators() {
    for (const op of this.operators.values()) if (op.target?.kind !== 'browser') {
      op.hudEnded = true
      op.pointer = undefined
    }
    this.changed()
  }

  release(op) {
    for (const [id, lease] of this.windows) if (lease.key === op.key) this.windows.delete(id)
    for (const [id, lease] of this.sessions) if (lease.key === op.key) this.sessions.delete(id)
    if (this.foregroundHolder?.key === op.key) this.foregroundHolder = null
    op.status = 'idle'
    this.changed()
  }

  /** Where an operator acts now on the screen (pointer.js), for its cursor on the HUD: { x, y, kind: click | input, window }. */
  point(op, { x, y, kind, window, bounds }) {
    if (!op || op.hudEnded || op.connectionId === null || !Number.isFinite(x) || !Number.isFinite(y)) return
    op.pointer = { x: Math.round(x), y: Math.round(y), kind: kind === 'click' ? 'click' : 'input',
      ...(Number.isSafeInteger(window) ? { window } : {}), ...(bounds ? { bounds } : {}), at: this.clock(), seq: (op.pointer?.seq ?? 0) + 1 }
    op.at = this.clock()
    this.changed()
    return op.pointer
  }

  /** A late accessibility lookup may add corners to an existing point, without replaying its click. */
  pointerBounds(op, pointer, bounds) {
    if (!pointer || op.pointer !== pointer || !bounds) return
    pointer.bounds = bounds
    this.changed()
  }

  /** An operator is done (its Agent's plugin closed, link.operator end): it lets go of everything and leaves the screen. */
  forget(op) {
    if (!op) return false
    this.release(op)
    this.operators.delete(op.key)
    this.changed()
    return true
  }

  /** The operator of `session` from controller device `deviceId`, if it is here. */
  find(deviceId, session) { return this.operators.get(`${deviceId ?? 'local'}:${session}`) }

  /** Operators active lately (the screen shows them; the others are told about them). */
  active() {
    const now = this.clock()
    for (const [key, op] of this.operators) if (now - op.at > FORGET_MS) this.operators.delete(key)
    return [...this.operators.values()].filter(op => op.status === 'running' || op.status === 'waiting' || now - op.at < ACTIVE_MS)
  }

  /** Each kind of Agent has its colour wherever it shows (look.js). */
  color(op) { return agentLook(op.controller, op.assistant).dot[0] }

  /** For the screen (tray, overlay) and status: who operates, what, where, waiting for what. */
  snapshot() {
    return this.active().filter(op => !op.hudEnded && op.connectionId !== null).map(op => ({ id: op.id, label: this.label(op), assistant: op.assistant, controller: op.controller, task: op.task, color: this.color(op),
      status: op.status, ...(op.waitingFor ? { waitingFor: op.waitingFor } : {}), step: op.step, recent: op.recent.map(item => ({ ...item })), target: op.target, at: op.at, since: op.since, calls: op.calls, ...(op.pointer ? { pointer: { ...op.pointer } } : {}) }))
  }

  /**
   * A note for `op` about the others on this computer, when the set changed since it was last told (else empty):
   * "同一台电脑上还有：Antigravity · 上传视频（桌面，正在：点击「打开」）".
   */
  othersNote(op) {
    const now = this.clock(), busy = other => other.status === 'running' || other.status === 'waiting'
    // An earlier connection of the same controller that does nothing now is this Agent's own past, not somebody else.
    const others = this.active().filter(other => other.key !== op.key && (busy(other) || other.deviceId !== op.deviceId))
    const when = other => busy(other) ? (other.status === 'running' ? '正在' : '等着') : `${Math.max(1, Math.round((now - other.at) / 1000))} 秒前`
    const who = other => other.deviceId === op.deviceId ? `${this.label(other)}（你这台主控端的另一个连接` : `${this.label(other)}（来自 ${other.controller}`
    const text = [...new Set(others.map(other => `${who(other)}，${other.target?.kind === 'browser' ? `浏览器 ${other.target.name ?? other.target.browser}` : '桌面'}，${when(other)}${other.step ? `：${other.step}` : '有过操作'}）`))].join('；')
    const signature = others.map(other => other.key).sort().join(',')
    if (signature === op.toldOthers) return ''
    op.toldOthers = signature
    return text ? `同一台电脑上还有其他操作者：${text}。键盘鼠标和别人正在用的窗口会排队轮流用；浏览器会话各用各的名字和标签页。` : '这台电脑上现在只有你在操作。'
  }

  changed() {
    this.seq++
    // Whoever waits for a turn looks again now, not at its next poll.
    const waiting = [...this.waiters]; this.waiters.clear()
    for (const wake of waiting) wake()
    try { this.onChange() } catch { /* the screen must not break a call */ }
  }

  /** Until the next change of what operators hold, at most `ms` (time-based ends wake by their own timer). */
  nextChange(ms) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve() }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  // ── Leases ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Wait until `free()` says yes (polling), at most waitMs; `op` shows as waiting for `what` meanwhile. */
  async waitUntil(op, what, free, holder, waitMs = this.waitMs) {
    const deadline = this.clock() + waitMs
    let waited = false
    while (!free()) {
      if (this.clock() >= deadline) {
        if (op) { op.status = 'running'; delete op.waitingFor; this.changed() }
        const by = holder()
        throw new CoordinationError(`${what}正被 ${by ? this.label(by) : '另一个操作者'} 使用${by?.step ? `（最近一步：${by.step}）` : ''}，等了 ${Math.round(waitMs / 1000)} 秒还没轮到；没有执行。稍后再试，或换一个窗口、浏览器会话。`, { holder: by ? this.label(by) : undefined })
      }
      if (op && !waited) { waited = true; op.status = 'waiting'; op.waitingFor = what; this.changed() }
      await this.nextChange(POLL_MS)
    }
    if (op && waited) { op.status = 'running'; delete op.waitingFor; this.changed() }
  }

  /** An operator's write on a window (pid, window_id): it has the window until LEASE_MS after its last action there. */
  async window(target, run) {
    const op = this.current()
    const id = target?.window_id
    if (!op || !Number.isSafeInteger(id)) return run()
    const held = () => { const lease = this.windows.get(id); return lease && lease.key !== op.key && this.clock() - lease.at < LEASE_MS && this.operators.has(lease.key) ? lease : null }
    await this.waitUntil(op, `窗口${target.title ? `「${target.title}」` : ''}`, () => !held(), () => this.operators.get(held()?.key))
    this.windows.set(id, { key: op.key, at: this.clock(), title: target.title })
    try { return await run() }
    finally { const lease = this.windows.get(id); if (lease?.key === op.key) lease.at = this.clock() }
  }

  /** The other operator holding window `id` (its lease), if any: input that landed there was not the caller's. */
  holderOf(id) {
    const op = this.current(), lease = this.windows.get(id)
    return lease && lease.key !== op?.key && this.clock() - lease.at < LEASE_MS ? this.operators.get(lease.key) : undefined
  }

  /**
   * Real (foreground) input: one operator at a time. The holder keeps it after its step (LINGER_MS, LINGER_BUSY_MS
   * while others wait); the others wait in order of arrival.
   */
  async foreground(run) {
    const op = this.current()
    if (!op) return run()
    const mine = () => this.foregroundHolder?.key === op.key
    // The holder keeps its turn LINGER_MS after its step, or LINGER_BUSY_MS when others wait (this call waits too).
    const free = () => !this.foregroundHolder || mine() || (!this.foregroundHolder.running && this.clock() >= Math.min(this.foregroundHolder.until, this.foregroundHolder.ended + LINGER_BUSY_MS))
    if (!mine()) {
      const ticket = {}
      this.foregroundQueue.push(ticket)
      try { await this.waitUntil(op, '前台（键盘和鼠标）', () => free() && this.foregroundQueue[0] === ticket, () => this.operators.get(this.foregroundHolder?.key)) }
      finally { this.foregroundQueue.splice(this.foregroundQueue.indexOf(ticket), 1) }
    }
    this.foregroundHolder = { key: op.key, until: Infinity, running: true }
    this.changed()
    try { return await run() }
    finally {
      if (this.foregroundHolder?.key === op.key) {
        const ended = this.clock()
        this.foregroundHolder = { ...this.foregroundHolder, until: ended + LINGER_MS, ended, running: false }
        this.changed()
        // The turn passes the moment the short hold ends, when others wait: they are woken then.
        setTimeout(() => { if (this.foregroundHolder?.ended === ended && this.waiters.size) this.changed() }, LINGER_BUSY_MS + 1).unref?.()
      }
    }
  }

  /**
   * A browser session (a name, one tab) is the operator's that uses it first, as long as that operator is here
   * (FORGET_MS after its last call) or until it closes the session. Another operator naming it is refused at once
   * with a name of its own to use: waiting would not help, the first one keeps the tab.
   * If the previous holder already disconnected or is idle and the tab is no longer open (`isSessionOpen() === false`),
   * the stale lease is cleared so the session name can be cleanly reused.
   */
  async browserSession(browser, session, run, { closing = false, isSessionOpen } = {}) {
    const op = this.current()
    if (!op || typeof session !== 'string' || !session) return run()
    const id = `${browser}:${session}`
    const lease = this.sessions.get(id)
    if (lease && lease.key !== op.key && this.operators.has(lease.key)) {
      const by = this.operators.get(lease.key)
      let stale = by.connectionId === null
      if (!stale && by.status === 'idle' && typeof isSessionOpen === 'function') {
        try {
          if (await isSessionOpen() === false) stale = true
        } catch { /* keep lease on probe failure */ }
      }
      if (stale) {
        this.sessions.delete(id)
      } else {
        const own = `${session.slice(0, 58)}-${op.id.slice(0, 4)}`
        throw new CoordinationError(`浏览器会话「${session}」是 ${this.label(by)} 的（它的标签页），没有执行。换一个你自己的会话名，例如「${own}」，用 open 打开你的标签页。`, { holder: this.label(by), suggestion: own })
      }
    }
    this.sessions.set(id, { key: op.key, at: this.clock() })
    try { return await run() }
    finally { if (closing) this.sessions.delete(id); else { const held = this.sessions.get(id); if (held?.key === op.key) held.at = this.clock() } }
  }

  /** What a browser is told about the operator of a call (its tab group and toolbar badge): id, name, colour. */
  browserMeta(op, meta = {}) {
    return { ...meta, id: op.id, label: this.label(op), color: this.color(op), controller: op.controller, ...(op.assistant ? { assistant: op.assistant } : {}), ...(op.task ? { task: op.task } : {}) }
  }
}
