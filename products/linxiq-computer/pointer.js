/**
 * Where each operator acts on the desktop, for the HUD's cursor of that operator (tray/src/ops.rs): a screen point
 * after every desktop input, background input included (it moves no real pointer, so without this nothing on the
 * screen shows where an Agent clicks or types).
 *
 * The point of a step comes from, in order:
 *   the result     a click often says where it went: "at (x,y)" or "at screen (x,y)", screen pixels (the last
 *                  one in a batch's result)
 *   x, y           pixels of the window's latest screenshot: the window's place plus x, y over its screenshot scale
 *   an element     element_token "<snapshot>:<N>" (the row N of a read this operator made) or { role, name }: the
 *                  element's frame, looked up after the call (the Agent's answer does not wait) by a read of the
 *                  window in a session of the HUD's own, so the Agent's element tokens stay valid
 *   the window     input without a target (typing, keys) stays where the operator last was in that window, or goes
 *                  to the window's middle
 *
 * Driver results are JSON text { ok, tool, text, data }; reads carry "snapshot_id=s…" and rows "[N] Role "Label"".
 */

const ROW = /\[(\d+)\] ([A-Za-z]+)(?: "((?:[^"\\]|\\.)*)"| \(([^)]*)\))?/g
const SNAPSHOT = /window_id=(\d+) pid=(\d+)[^\n]*?snapshot_id=(s\d+)/
// "at (x,y)" or "at screen (x,y)": screen pixels, in the driver's click results (real input and UIA Invoke alike).
const AT = /\bat (?:screen )?\((-?\d+),\s*(-?\d+)\)/g
const CLICKS = new Set(['click', 'double_click', 'right_click', 'drag'])
const INPUT = new Set([...CLICKS, 'scroll', 'set_value', 'type_text', 'press_key', 'hotkey', 'move_cursor'])
const KEPT = 12

/** A tool result's driver answer: { ok, tool, text, data } or undefined. */
export function driverAnswer(reply) {
  const text = reply?.message?.result?.content?.find?.(item => item.type === 'text')?.text
  if (typeof text !== 'string') return undefined
  try { const value = JSON.parse(text); return value && typeof value === 'object' ? value : undefined } catch { return undefined }
}

/** The kind of cursor move a step makes: click (a pulse) or input (it moves only). */
const kindOf = tool => CLICKS.has(tool) ? 'click' : 'input'
/** A step that says where it acts (a point, an element), unlike typing or keys that go where the focus is. */
const aimed = args => !!args && ((Number.isFinite(args.x) && Number.isFinite(args.y)) || typeof args.element_token === 'string' || (typeof args.name === 'string' && args.name !== '') || (typeof args.role === 'string' && args.role !== ''))
const center = frame => frame && Number.isFinite(frame.x) && Number.isFinite(frame.w) ? { x: Math.round(frame.x + frame.w / 2), y: Math.round(frame.y + frame.h / 2) } : undefined
const windowKey = (pid, windowId) => `${pid}:${windowId}`

/**
 * @param lookup  async (window { pid, window_id }, { role, label, index }) → frame { x, y, w, h } in screen pixels, or
 *                undefined: a read of the window by the HUD's own driver session (label '' is an element without a
 *                name, no label any of that role; index is the row number in the Agent's read, to tell alike apart)
 * @param point   (op, { x, y, kind, window }) the operator's cursor goes there (coordinator.point); window is the
 *                window_id acted in, so the HUD can tell when another window covers the spot
 */
export function createPointers({ lookup, point, log = () => {} }) {
  const byOperator = new Map() // op.key → { snapshots: Map(id → { window, rows: Map(N → {role,label}) }), windows: Map(key → { bounds, scale }), last: Map(windowKey → {x,y}), pending }

  const state = op => {
    let s = byOperator.get(op.key)
    if (!s) byOperator.set(op.key, s = { snapshots: new Map(), windows: new Map(), last: new Map(), pending: undefined })
    return s
  }

  /** What a read (or a batch's observation) shows: its rows by number, the window's place and screenshot scale. */
  function remember(s, answer) {
    const text = typeof answer?.text === 'string' ? answer.text : ''
    const data = answer?.data ?? {}
    const head = SNAPSHOT.exec(text)
    const pid = Number(head?.[2] ?? data.pid), windowId = Number(head?.[1] ?? data.window_id)
    const bounds = data.window_bounds
    if (Number.isSafeInteger(pid) && Number.isSafeInteger(windowId) && bounds && Number.isFinite(bounds.x)) {
      const shot = Number(data.screenshot_width), scale = Number(data.screenshot_scale)
      const ratio = Number.isFinite(scale) && scale > 0 ? scale : Number.isFinite(shot) && shot > 0 && bounds.width > 0 ? shot / bounds.width : s.windows.get(windowKey(pid, windowId))?.scale ?? 1
      s.windows.set(windowKey(pid, windowId), { bounds, scale: ratio })
    }
    const snapshot = head?.[3] ?? data.snapshot_id
    if (!snapshot || !Number.isSafeInteger(pid)) return
    const rows = new Map()
    for (const match of text.matchAll(ROW)) rows.set(Number(match[1]), { role: match[2], label: (match[3] ?? match[4] ?? '').replace(/\\(.)/g, '$1') })
    if (!rows.size) return
    s.snapshots.set(snapshot, { window: { pid, window_id: windowId }, rows })
    while (s.snapshots.size > KEPT) s.snapshots.delete(s.snapshots.keys().next().value)
  }

  /** The point of one step, or a promise of it (an element looked up), or undefined. */
  function target(s, tool, args, answer, window) {
    const at = [...String(answer?.text ?? '').matchAll(AT)].at(-1)
    if (at && CLICKS.has(tool)) return { x: Number(at[1]), y: Number(at[2]) }
    const win = Number.isSafeInteger(args?.pid) && Number.isSafeInteger(args?.window_id) ? { pid: args.pid, window_id: args.window_id } : window
    const placed = win ? s.windows.get(windowKey(win.pid, win.window_id)) : undefined
    if (Number.isFinite(args?.x) && Number.isFinite(args?.y) && placed) {
      return { x: Math.round(placed.bounds.x + args.x / placed.scale), y: Math.round(placed.bounds.y + args.y / placed.scale) }
    }
    const token = typeof args?.element_token === 'string' ? /^(s\d+):(\d+)$/.exec(args.element_token) : null
    if (token) {
      const snap = s.snapshots.get(token[1]), row = snap?.rows.get(Number(token[2]))
      if (row) return lookup(snap.window, { ...row, index: Number(token[2]) }).then(center)
    }
    // By name (and role), or the first element of a role, as the driver picks it.
    if (win && aimed(args) && (args.name || args.role)) return lookup(win, { role: args.role, ...(args.name ? { label: args.name } : {}) }).then(center)
    if (win) {
      const last = s.last.get(windowKey(win.pid, win.window_id))
      if (last) return last
      if (placed) return { x: Math.round(placed.bounds.x + placed.bounds.width / 2), y: Math.round(placed.bounds.y + placed.bounds.height / 2) }
    }
    return undefined
  }

  return {
    /**
     * After a call of the computer tool by `op`: what it read is remembered; an input step moves the operator's
     * cursor (now, or once its element is looked up; a newer step replaces a lookup still running).
     */
    seen(op, args, reply) {
      try {
        const answer = driverAnswer(reply)
        // A failed call did nothing on the screen (driver errors come as { error } without ok: false).
        if (!op || !args || !answer || reply?.message?.result?.isError || answer.ok === false || answer.error !== undefined) return
        const s = state(op)
        remember(s, answer)
        if (answer.data?.observation) remember(s, { text: answer.data.observation.text ?? answer.text, data: answer.data.observation })
        const action = args.action, inner = args.args ?? {}
        let tool = action, step = inner, window = Number.isSafeInteger(inner.pid) && Number.isSafeInteger(inner.window_id) ? { pid: inner.pid, window_id: inner.window_id } : undefined
        if (action === 'run_steps' && Array.isArray(inner.steps)) {
          // The batch's last step that says where it acts (click the field → type: the field), else its last input.
          const inputs = inner.steps.filter(item => INPUT.has(item?.tool))
          const last = [...inputs].reverse().find(item => aimed(item.args)) ?? inputs.at(-1)
          if (!last) return
          tool = last.tool; step = { ...last.args }
        } else if (action === 'call' && typeof inner.tool === 'string') { tool = inner.tool; step = inner.args ?? {} }
        if (!INPUT.has(tool)) return
        // Typing or keys right after a click whose element is still being looked up: that lookup places the cursor.
        if (!aimed(step) && !String(answer.text ?? '').match(AT) && s.pending) return
        const found = target(s, tool, step, answer, window)
        if (!found) return
        const where = window ?? (Number.isSafeInteger(step?.pid) && Number.isSafeInteger(step?.window_id) ? { pid: step.pid, window_id: step.window_id } : undefined)
        const kind = kindOf(tool), key = where ? windowKey(where.pid, where.window_id) : undefined
        const go = place => {
          if (!place || !Number.isFinite(place.x)) return
          if (key) s.last.set(key, place)
          point(op, { x: place.x, y: place.y, kind, ...(where ? { window: where.window_id } : {}) })
        }
        if (typeof found.then !== 'function') { s.pending = undefined; go(found); return }
        const ticket = {}
        s.pending = ticket
        found.then(place => { if (s.pending === ticket) { s.pending = undefined; go(place) } }, error => log(`pointer: ${error.message}`))
      } catch (error) { log(`pointer: ${error.message}`) }
    },
    /** An operator is gone. */
    forget(op) { byOperator.delete(op.key) },
  }
}
