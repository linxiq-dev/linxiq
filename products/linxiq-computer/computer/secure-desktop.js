/**
 * The Agent on the sign-in screen, the lock screen and UAC prompts (owner, 2026-11-21: link_computer works there too,
 * when the computer's owner allows it). Those are another desktop (Winlogon) that the desktop driver, running as the
 * person, cannot see or reach; nobody signed in means no driver at all. In a Windows service install the screen host
 * (SYSTEM in the session on the screen) runs `dsh-screen --desktop`, which tells which desktop has the screen, takes a
 * screenshot of it and puts keyboard and mouse input there. There is no window tree: the Agent acts by the pixels of a
 * screenshot.
 *
 * The owner allows it in the tray, confirmed by UAC (an Agent could otherwise switch it on itself and then answer UAC
 * prompts as an administrator); `<home>/service/secure-desktop-agent.json` (administrators only) records it. Turning
 * it off needs no confirmation.
 */
import { desktopSession, desktopSpawn } from '../../../core/sdk/desktop/spawn.js'
import { screenEngineBinary, screenEnvironment } from './screen-engine.js'
import { sendSas } from './sas.js'
import { randomUUID } from 'node:crypto'
import readline from 'node:readline'

const WHERE = 'the sign-in screen, the lock screen or a UAC prompt'
export const SECURE_DESKTOP_NOT_ALLOWED = `This computer shows ${WHERE} now. Its owner has not allowed Agents to operate it (灵栖窗口的 设置 → 本机接入 → 允许 AI 操作登录界面和 UAC 提示); a person can, through the remote desktop window.`
const GUIDE = `This computer shows ${WHERE} (the secure desktop). Its windows cannot be read there: get_desktop_state gives a screenshot; click, double_click and right_click {x, y} take pixels of the latest screenshot; type_text {text} types into the focused field; press_key {key} and hotkey {keys} press keys ("enter", "tab", "escape", "backspace", arrows, letters, "ctrl"…; hotkey ["ctrl","alt","delete"] sends Ctrl+Alt+Del); scroll {x, y, direction, amount}; run_steps {steps} runs these in order. Take a screenshot again to see the result. Typing a password needs one from your user: never guess it.`
const SUPPORTED = ['get_desktop_state', 'screenshot', 'get_window_state', 'zoom', 'list_windows', 'list_apps', 'click', 'double_click', 'right_click', 'type_text', 'press_key', 'hotkey', 'scroll', 'run_steps', 'get_guide', 'describe', 'tools', 'status']

const NAMED = { enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', delete: 'Delete', del: 'Delete', space: 'Space',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert', capslock: 'CapsLock',
  ctrl: 'ControlLeft', control: 'ControlLeft', alt: 'AltLeft', shift: 'ShiftLeft', '-': 'Minus', '=': 'Equal', ',': 'Comma', '.': 'Period', '/': 'Slash', ';': 'Semicolon' }

/** A key name as the desktop driver takes it ("enter", "a", "f5", "ctrl") as KeyboardEvent.code; the Windows key is refused. */
export function keyCode(name) {
  const key = String(name ?? '').trim().toLowerCase()
  if (['win', 'windows', 'meta', 'cmd', 'command', 'super'].includes(key)) throw new Error('The Windows key is not sent')
  if (NAMED[key]) return NAMED[key]
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return `Digit${key}`
  if (/^f([1-9]|1[0-2])$/.test(key)) return key.toUpperCase()
  throw new Error(`Unknown key ${name}`)
}

/** hotkey ctrl+alt+delete (any order, "del" too). */
export function isSas(tool, args) {
  if (tool !== 'hotkey' || !Array.isArray(args?.keys) || args.keys.length !== 3) return false
  const keys = new Set(args.keys.map(key => String(key).trim().toLowerCase().replace(/^del$/, 'delete').replace(/^control$/, 'ctrl')))
  return keys.has('ctrl') && keys.has('alt') && keys.has('delete')
}

export function createSecureDesktop({ allowed = () => false, log = () => {} } = {}) {
  let helper = null, last = null
  const pending = new Map()

  /** The screen host runs this install's screen (a Windows service install). */
  const available = () => desktopSession({ screen: true })?.role === 'screen' && Boolean(screenEngineBinary())

  function start() {
    if (helper && helper.exitCode === null && helper.signalCode === null) return helper
    const binary = screenEngineBinary()
    const child = desktopSpawn(binary, ['--desktop'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, screen: true, env: { ...process.env, ...screenEnvironment(binary) } })
    child.stdin.on('error', () => {})
    child.stderr.on('data', () => {})
    const fail = error => { for (const { reject } of pending.values()) reject(error); pending.clear() }
    child.on('error', fail)
    child.once('exit', code => { if (helper === child) helper = null; fail(new Error(`dsh-screen --desktop exited (${code})`)) })
    readline.createInterface({ input: child.stdout }).on('line', line => {
      let answer; try { answer = JSON.parse(line) } catch { return }
      const waiting = pending.get(answer.id); if (!waiting) return
      pending.delete(answer.id)
      answer.error ? waiting.reject(new Error(answer.error)) : waiting.resolve(answer)
    })
    helper = child
    return child
  }

  function ask(op, params = {}, timeoutMs = 15_000) {
    const child = start(), id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`dsh-screen --desktop did not answer ${op}`)) }, timeoutMs)
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      child.stdin.write(JSON.stringify({ id, op, ...params }) + '\n')
    })
  }

  /** Which desktop has the screen now: { desktop, secure }; secure also when nobody is signed in. */
  async function state() {
    const now = await ask('state', {}, 5000)
    const desktop = String(now.desktop ?? '')
    return { desktop, secure: !desktopSession() || (desktop !== '' && desktop.toLowerCase() !== 'default') }
  }

  async function shot(args) {
    const max = Number.isSafeInteger(args.max_image_dimension) ? args.max_image_dimension : 1600
    const taken = await ask('shot', { maxDimension: max })
    last = { width: taken.width, height: taken.height }
    return { ok: true, text: `${WHERE} (secure desktop ${taken.desktop || 'unknown'}): screenshot ${taken.width}x${taken.height} px (screen ${taken.screenWidth}x${taken.screenHeight} px). ${GUIDE}`,
      data: { secure_desktop: taken.desktop || null, capture_id: `secure-${randomUUID()}`, screenshot_width: taken.width, screenshot_height: taken.height, screen_width: taken.screenWidth, screen_height: taken.screenHeight },
      images: [{ mimeType: 'image/png', dataBase64: taken.png }] }
  }

  const point = args => {
    if (args.element_token || args.element_index !== undefined) throw new Error(`No window tree on ${WHERE}: click by x and y of the latest screenshot`)
    if (!last) throw new Error('Take a screenshot first (get_desktop_state): x and y are its pixels')
    const { x, y } = args
    if (typeof x !== 'number' || typeof y !== 'number' || x < 0 || y < 0 || x >= last.width || y >= last.height) throw new Error(`x and y must be pixels of the latest screenshot (${last.width}x${last.height})`)
    return { x: x / Math.max(1, last.width - 1), y: y / Math.max(1, last.height - 1) }
  }

  function events(tool, args) {
    if (tool === 'click' || tool === 'double_click' || tool === 'right_click') {
      const at = point(args), button = tool === 'right_click' ? 'r' : 'l'
      const press = [{ t: 'b', b: button, d: 1, ...at }, { t: 'b', b: button, d: 0, ...at }]
      return [{ t: 'm', ...at }, ...press, ...(tool === 'double_click' ? press : [])]
    }
    if (tool === 'type_text') {
      if (typeof args.text !== 'string' || !args.text || args.text.length > 4096) throw new Error('type_text needs text (at most 4096 characters)')
      return [{ t: 'x', s: args.text }]
    }
    if (tool === 'press_key') { const code = keyCode(args.key); return [{ t: 'k', c: code, d: 1 }, { t: 'k', c: code, d: 0 }] }
    if (tool === 'hotkey') {
      if (!Array.isArray(args.keys) || !args.keys.length || args.keys.length > 5) throw new Error('hotkey needs keys, such as ["ctrl", "a"]')
      const codes = args.keys.map(keyCode)
      return [...codes.map(c => ({ t: 'k', c, d: 1 })), ...[...codes].reverse().map(c => ({ t: 'k', c, d: 0 }))]
    }
    if (tool === 'scroll') {
      const notches = Math.max(1, Math.min(20, Number(args.amount) || 3)) * 120, direction = String(args.direction ?? 'down')
      const at = args.x !== undefined ? [{ t: 'm', ...point(args) }] : []
      const wheel = { up: { dy: -notches }, down: { dy: notches }, left: { dx: -notches }, right: { dx: notches } }[direction]
      if (!wheel) throw new Error('direction is up, down, left or right')
      return [...at, { t: 'w', dx: 0, dy: 0, ...wheel }]
    }
    return null
  }

  async function act(tool, args = {}) {
    if (['get_desktop_state', 'screenshot', 'get_window_state', 'zoom'].includes(tool)) return shot(args)
    if (['list_windows', 'list_apps'].includes(tool)) return { ok: true, text: GUIDE, data: { secure_desktop: true, windows: [] } }
    if (['get_guide', 'describe', 'tools', 'status'].includes(tool)) return { ok: true, text: GUIDE, data: { secure_desktop: true, tools: SUPPORTED } }
    if (tool === 'run_steps') {
      const steps = Array.isArray(args.steps) ? args.steps.slice(0, 50) : []
      const done = []
      for (const [index, step] of steps.entries()) {
        const result = await act(step?.tool, step?.args ?? {}).catch(error => ({ ok: false, text: error.message }))
        done.push({ index, tool: step?.tool, ok: result.ok !== false, ...(result.ok === false ? { error: result.text } : {}) })
        if (result.ok === false) return { ok: false, text: `Step ${index + 1} (${step?.tool}) failed: ${result.text}`, data: { steps: done } }
      }
      const observed = args.observe ? await shot({}) : null
      return { ok: true, text: `${done.length} steps done on ${WHERE}.${observed ? ` ${observed.text}` : ' Take a screenshot to see the result.'}`, data: { steps: done, ...(observed ? observed.data : {}) }, ...(observed ? { images: observed.images } : {}) }
    }
    const input = events(tool, args)
    if (!input) return { ok: false, text: `${tool} does not work on ${WHERE}. ${GUIDE}` }
    await ask('input', { events: input })
    return { ok: true, text: `${tool} done on ${WHERE}; take a screenshot to see the result.` }
  }

  return {
    /**
     * The desktop driver's action, or this when the screen shows the secure desktop: `normal` is the driver's own
     * desktopAction, given the same request.
     */
    async desktopAction(request, normal) {
      if (!available()) return normal(request)
      let tool = request.tool ?? request.action, args = request.args ?? {}
      if (tool === 'call') { tool = request.driverTool; args = request.driverArgs ?? {} }
      // Ctrl+Alt+Del opens the secure desktop (Windows' security options, or the sign-in where policy asks for it):
      // no injected key makes it, the screen host sends it, under the same switch of the owner's.
      if (isSas(tool, args)) {
        if (!allowed()) return { ok: false, text: SECURE_DESKTOP_NOT_ALLOWED, errorCode: 'SECURE_DESKTOP_NOT_ALLOWED' }
        try { await sendSas() } catch (error) { return { ok: false, text: error.message } }
        return { ok: true, text: 'Ctrl+Alt+Del sent: the secure desktop shows now (security options or the sign-in). Take a screenshot (get_desktop_state).' }
      }
      let now
      try { now = await state() } catch (error) { log(`secure desktop: ${error.message}`); return normal(request) }
      if (!now.secure) return normal(request)
      // The owner's switch covers looking too: a sign-in screen or a UAC prompt can show what they would rather not share.
      if (!allowed() && !['get_guide', 'describe', 'tools', 'status'].includes(tool)) return { ok: false, text: SECURE_DESKTOP_NOT_ALLOWED, errorCode: 'SECURE_DESKTOP_NOT_ALLOWED' }
      try { return await act(tool, args) } catch (error) { return { ok: false, text: error.message } }
    },
    close() { try { helper?.stdin.end() } catch { /* gone */ } },
  }
}
