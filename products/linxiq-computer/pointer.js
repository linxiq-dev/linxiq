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
function boundsOf(frame) {
  if (!frame) return
  const { x, y } = frame, w = frame.w ?? frame.width, h = frame.h ?? frame.height
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return
  return { x: Math.round(x), y: Math.round(y), w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) }
}
const contains = (r, p) => r && p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h
const windowKey = (pid, windowId) => `${pid}:${windowId}`

/**
 * @param lookup  async (window { pid, window_id }, { role, label, index }) → frame { x, y, w, h } in screen pixels, or
 *                undefined: a read of the window by the HUD's own driver session (label '' is an element without a
 *                name, no label any of that role; index is the row number in the Agent's read, to tell alike apart)
 * @param point   (op, { x, y, kind, window }) the operator's cursor goes there (coordinator.point); window is the
 *                window_id acted in, so the HUD can tell when another window covers the spot
 */
export function createPointers({ lookup, point, refine, log = () => {} }) {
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
    for (const element of Array.isArray(data.elements) ? data.elements : []) {
      const bounds = boundsOf(element.frame)
      const index = element.element_index
      if (bounds && Number.isSafeInteger(index)) {
        const row = rows.get(index) ?? { role: element.role, label: element.label ?? '' }
        rows.set(index, { ...row, bounds })
      }
    }
    if (!rows.size) return
    s.snapshots.set(snapshot, { window: { pid, window_id: windowId }, rows })
    while (s.snapshots.size > KEPT) s.snapshots.delete(s.snapshots.keys().next().value)
  }

  function target(s, tool, args, answer, window) {
    const token = /^(s\d+):(\d+)$/.exec(args?.element_token ?? '')
    const snapshot = token && s.snapshots.get(token[1])
    const row = snapshot?.rows?.get(Number(token?.[2]))
    const win = Number.isSafeInteger(args?.pid) && Number.isSafeInteger(args?.window_id)
      ? { pid: args.pid, window_id: args.window_id } : snapshot?.window ?? window
    const key = win && windowKey(win.pid, win.window_id), placed = key && s.windows.get(key)
    const query = row ? { role: row.role, label: row.label, index: Number(token[2]) }
      : win && (args?.name || args?.role) ? { role: args.role, ...(args.name ? { label: args.name } : {}) } : undefined
    const at = CLICKS.has(tool) && [...String(answer?.text ?? '').matchAll(AT)].at(-1)
    let position
    if (at) position = { x: Number(at[1]), y: Number(at[2]) }
    else if (placed && Number.isFinite(args?.x) && Number.isFinite(args?.y)) {
      position = { x: Math.round(placed.bounds.x + args.x / placed.scale), y: Math.round(placed.bounds.y + args.y / placed.scale) }
    } else if (!query && key) {
      position = s.last.get(key)
      if (!position && placed) position = { x: Math.round(placed.bounds.x + placed.bounds.width / 2), y: Math.round(placed.bounds.y + placed.bounds.height / 2) }
    }
    const bounds = row?.bounds
    if (bounds && (!position || contains(bounds, position))) {
      position ??= { x: Math.round(bounds.x + bounds.w / 2), y: Math.round(bounds.y + bounds.h / 2) }
      return { position: { ...position, bounds }, win, key }
    }
    return { position, win, key, locate: win && query ? () => lookup(win, query).then(boundsOf) : undefined }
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
        const { position, locate, win, key } = target(s, tool, step, answer, window)
        const kind = kindOf(tool)
        const go = place => {
          if (key) s.last.set(key, place)
          return point(op, { ...place, kind, ...(win ? { window: win.window_id } : {}) })
        }
        s.pending = undefined
        const pointer = position && go(position)
        if (!locate || (position && (!refine || !pointer))) return
        // Show a reported click immediately. Fill its target bounds only if that same step still owns the cursor.
        const ticket = {}
        s.pending = ticket
        locate().then(bounds => {
          if (byOperator.get(op.key) !== s || s.pending !== ticket) return
          s.pending = undefined
          if (!bounds) return
          if (position) {
            if (contains(bounds, position)) refine(op, pointer, bounds)
          } else {
            go({ x: Math.round(bounds.x + bounds.w / 2), y: Math.round(bounds.y + bounds.h / 2), bounds })
          }
        }, error => {
          if (s.pending === ticket) s.pending = undefined
          log('pointer: ' + error.message)
        })
      } catch (error) { log(`pointer: ${error.message}`) }
    },
    /**
     * The place on the screen an operator means (link_note's arrow), named as in its desktop calls: { element_token } of a
     * read it made, { pid, window_id, x, y } pixels of that window's latest screenshot, or { pid, window_id, name, role? }.
     * → { x, y, w, h, window? } in screen pixels; a bare point has no size. Undefined when it is not found.
     */
    async locate(op, args) {
      if (!op || !aimed(args)) return undefined
      const { position, win, locate } = target(state(op), 'click', args)
      const bounds = position?.bounds ?? (position ? { x: position.x, y: position.y, w: 0, h: 0 } : await locate?.())
      return bounds && { ...bounds, ...(win ? { window: win.window_id } : {}) }
    },
    /** How an operator last saw a window: its place and its screenshot's pixels a unit of that place. */
    shot(op, { pid, window_id } = {}) {
      const placed = op && byOperator.get(op.key)?.windows.get(windowKey(pid, window_id))
      return placed && { bounds: { ...placed.bounds }, scale: placed.scale }
    },
    /** An operator is gone. */
    forget(op) { byOperator.delete(op.key) },
  }
}
