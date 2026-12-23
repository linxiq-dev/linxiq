/**
 * linxiq's web windows on this computer, drawn by one small program, linxiq-pages (pages/): desktop web windows
 * (the terminal) and the canvas Agents draw on (cards, marks, free drawings, the discussion). This side starts it
 * when there is something to show, passes messages (one JSON a line, see pages/src/main.rs), and starts it again
 * after a crash with what was open. It ends by itself a minute after its last window, so nothing runs while
 * nothing is shown.
 *
 *   open(spec)     { id, kind: window | card | marks | free | discussion, …, heard?(message), closed?(by), touched?({ scrolled }), erred?(errors), reported?(report), frozen?() }
 *                  → { rect, window? } once it is on the screen; the same id again shows the new content in the same window
 *   send(id, message), move(id, near), sure(id), close(id)
 *   give(id, files) more files for a window's page: { name: path }
 *   keep(id, part) what the window is opened with again after a crash, where that has changed since
 *   picture(id)    what it shows, as a PNG file of the caller's to delete, or undefined
 *   find(near)     the window that is: { window, pid, app, rect }, or undefined when it is not on the screen
 *   displays()     the displays, the primary first: [{ rect, pixels: [w, h], scale }] (pixels as a screenshot of it has them);
 *                  its pointer: the display the pointer is on (from 1)
 *   idle()         how long nobody has touched this computer: { idle: ms, locked }, or undefined where that is not known
 *   unseen(run)    runs a screenshot with marks and drawings out of the picture
 *   deaf(run)      runs an Agent's real mouse and keyboard input with the canvas taking none of it
 *   owns(pid), canvas(windowId)   which programs and windows are these (own-ui.js); aside in a window's spec: it may stay
 *                  open beside an Agent's work and steps aside by itself (the terminal: terminal/window.js deaf)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pngjs from 'pngjs'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { eachLine } from './lines.js'
import { BRAND } from './look.js'

const EXE = process.platform === 'win32' ? 'linxiq-pages.exe' : 'linxiq-pages'
const START_MS = 10_000
const SHOW_MS = 8_000
/** How long a screenshot or an input step waits for the windows to step aside: they answer within a few ms. */
const ASIDE_MS = { hide: 400, deaf: 3_000 }
/** Input still on its way to the screen when the driver answers: the canvas stays deaf a little longer. */
const AFTER_MS = { hide: 0, deaf: 150 }
/** After the answer, until the display has really changed. */
const FRAME_MS = 34
const RESTARTS = 3
const RESTART_WINDOW_MS = 10 * 60_000

export function pagesBinary(env = process.env) {
  if (env.LINXIQ_PAGES_BIN && existsSync(env.LINXIQ_PAGES_BIN)) return env.LINXIQ_PAGES_BIN
  const program = process.argv[1] ? dirname(process.argv[1]) : process.cwd()
  // In linxiq.app it is a helper app of its own (Contents/Helpers/linxiq-pages.app), like the remote window.
  return [join(program, EXE), join(program, '..', 'Helpers', 'linxiq-pages.app', 'Contents', 'MacOS', EXE), join(program, '..', 'MacOS', EXE),
    join(program, '..', '..', 'products', 'linxiq-computer', 'pages', 'target', 'release', EXE)].find(existsSync)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Of a PNG file, the part [x, y, w, h] (shares of its width and height), written over it. */
export function cropped(file, [x, y, w, h]) {
  const { PNG } = pngjs, whole = PNG.sync.read(readFileSync(file))
  const left = Math.max(0, Math.round(x * whole.width)), top = Math.max(0, Math.round(y * whole.height))
  const width = Math.min(whole.width - left, Math.round(w * whole.width)), height = Math.min(whole.height - top, Math.round(h * whole.height))
  if (width < 1 || height < 1) throw new Error('crop: outside the picture')
  if (left === 0 && top === 0 && width === whole.width && height === whole.height) return
  const part = new PNG({ width, height })
  PNG.bitblt(whole, part, left, top, width, height, 0, 0)
  writeFileSync(file, PNG.sync.write(part))
}

/**
 * @param {{ data: () => string, openUrl?: (url: string) => void, log?: (line: string) => void,
 *   binary?: () => string | undefined, spawn?: typeof desktopSpawn }} options  data: a folder of the person's own
 */
export function createPages({ data, openUrl = () => {}, log = () => {}, binary = pagesBinary, spawn = desktopSpawn }) {
  /** id → { line, heard, closed, touched, erred, ready?: { rect, window }, waiting: Set } */
  const windows = new Map()
  /** Searches under way (find): id → what takes the answer. */
  const searches = new Map()
  let child = null, starting = null, stopped = false, crashes = [], found = 0
  /** What a hide or deaf line is answered by: name → resolve functions, and how many runs want it now. */
  const aside = { hide: { answer: 'hidden', runs: 0, waits: new Set() }, deaf: { answer: 'deaf', runs: 0, waits: new Set() } }

  const write = (to, line) => { try { to?.stdin.write(`${JSON.stringify(line)}\n`) } catch { /* it ends: exit says so */ } }

  function settle(entry, outcome, error) {
    for (const wait of [...entry.waiting]) { entry.waiting.delete(wait); clearTimeout(wait.timer); error ? wait.reject(error) : wait.resolve(outcome) }
  }
  function gone(id, by) {
    const entry = windows.get(id)
    if (!entry) return
    windows.delete(id)
    settle(entry, { closed: by })
    entry.closed?.(by)
  }

  function start() {
    if (stopped) return Promise.reject(new Error('灵栖正在退出'))
    if (child) return Promise.resolve(child)
    return starting ??= new Promise((resolve, reject) => {
      const file = binary()
      if (!file) return reject(new Error('这台电脑上的灵栖没有带窗口程序（linxiq-pages）'))
      const made = spawn(file, ['--data', data()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false })
      let up = false
      const timer = setTimeout(() => { failed(new Error('窗口程序没有启动起来')); made.kill?.() }, START_MS)
      const failed = error => { clearTimeout(timer); if (!up) reject(error) }
      made.stdin.on('error', () => {})
      made.stderr?.on('data', bytes => log(`pages: ${bytes.toString('utf8').trim().slice(0, 300)}`))
      made.once('error', failed)
      made.once('exit', code => {
        failed(new Error(`窗口程序退出了（${code}）`))
        if (child !== made) return
        child = null
        for (const kind of Object.values(aside)) for (const done of [...kind.waits]) done()
        if (!stopped && windows.size) again(code)
      })
      eachLine(made.stdout, text => {
        let line; try { line = JSON.parse(text) } catch { return }
        if (line.ready === true && line.id === undefined) {
          if (stopped) { made.stdin.end(); return failed(new Error('灵栖正在退出')) }
          up = true; clearTimeout(timer); child = made
          for (const [name, kind] of Object.entries(aside)) if (kind.runs) write(made, { [name]: true })
          resolve(made)
        } else if (child === made) hear(line)
      })
    }).finally(() => { starting = null })
  }

  /** It went with windows open: up again with them, unless it keeps going. */
  function again(code) {
    const now = Date.now()
    crashes = [...crashes.filter(at => now - at < RESTART_WINDOW_MS), now]
    log(`pages: linxiq-pages ended (${code}) with ${windows.size} windows open`)
    // Marks belong to their moment, and a program that keeps ending is not started for ever.
    for (const [id, entry] of [...windows]) if (entry.line.kind === 'marks' || crashes.length > RESTARTS) gone(id, 'crash')
    if (!windows.size) return
    start().then(made => { for (const entry of windows.values()) { entry.ready = undefined; write(made, entry.line) } },
      error => { log(`pages: ${error.message}`); for (const id of [...windows.keys()]) gone(id, 'crash') })
  }

  function hear(line) {
    if ('found' in line || 'idle' in line || 'displays' in line) { searches.get(line.id)?.(line); return }
    if ('picture' in line) { searches.get(line.file)?.(line); return }
    for (const kind of Object.values(aside)) if (kind.answer in line) { if (line[kind.answer]) for (const done of [...kind.waits]) done(); return }
    const entry = windows.get(line.id)
    if (line.error) {
      log(`pages: ${line.text}`)
      if (entry && !entry.ready) { windows.delete(line.id); settle(entry, undefined, new Error(String(line.text))) }
    } else if (line.link) { if (entry && /^https?:\/\//.test(line.url)) openUrl(line.url) }
    else if (!entry) return
    else if (line.ready) { entry.ready = { rect: line.rect, ...(line.window ? { window: line.window } : {}), ...(line.boxes ? { boxes: line.boxes } : {}) }; settle(entry, entry.ready) }
    else if (line.from) entry.heard?.(line.message)
    else if (line.touched) entry.touched ? entry.touched(line) : write(child, { sure: true, id: line.id })
    else if (line.errors) entry.erred?.(line.errors)
    else if (line.report) entry.reported?.(line.report)
    else if (line.frozen) entry.frozen?.()
    else if (line.closed) gone(line.id, line.by)
  }

  /**
   * Runs `run` with the windows told to step aside (`name`), several at once counted as one. Told also when there is none
   * of them yet: a note that comes up in the middle of an Agent's input takes none of it either (start() tells a program
   * that comes up meanwhile).
   */
  async function stepAside(name, concerned, run) {
    const kind = aside[name], to = child
    kind.runs++
    try {
      if (to) {
        const wait = [...windows.values()].some(concerned) && new Promise(resolve => {
          const done = () => { clearTimeout(timer); kind.waits.delete(done); resolve(true) }
          const timer = setTimeout(() => { kind.waits.delete(done); resolve(false) }, ASIDE_MS[name])
          kind.waits.add(done)
        })
        write(to, { [name]: true })
        if (wait) {
          // A program that does not answer would take the clicks later: it starts again, with its windows.
          if (!await wait && name === 'deaf') { log('pages: linxiq-pages does not answer'); to.kill?.('SIGKILL') }
          await sleep(FRAME_MS)
        }
      }
      return await run()
    } finally {
      const back = () => { if (--kind.runs === 0) write(child, { [name]: false }) }
      if (AFTER_MS[name] && child) setTimeout(back, AFTER_MS[name]).unref?.(); else back()
    }
  }

  /** A question about the screen, answered under its id. */
  async function ask(question) {
    const made = await start(), id = `find-${++found}`
    return new Promise(resolve => {
      const timer = setTimeout(resolve, SHOW_MS)
      searches.set(id, answer => { clearTimeout(timer); resolve(answer) })
      write(made, { ...question, id })
    }).finally(() => searches.delete(id))
  }

  return {
    available: () => Boolean(binary()),
    async open({ heard, closed, touched, erred, reported, frozen, ...spec }) {
      const line = { open: true, ...spec }
      // card.html applies its tint before it reports its height. A local prompt has no Agent colours.
      if (line.kind === 'card' && !line.color) line.color = BRAND
      const known = windows.get(spec.id)
      const entry = known ?? { waiting: new Set() }
      // What came for it while the program starts (keep, give) is in its line by then.
      const turn = {}
      Object.assign(entry, { line, turn, heard, closed, touched, erred, reported, frozen, ready: undefined })
      windows.set(spec.id, entry)
      const shown = new Promise((resolve, reject) => {
        const wait = { resolve, reject, timer: setTimeout(() => {
          entry.waiting.delete(wait); reject(new Error('窗口没有显示出来'))
          // Nothing that hangs while it loads stays behind, unseen and using the processor.
          if (spec.kind !== 'window' && windows.get(spec.id) === entry && !entry.ready) { write(child, { close: true, id: spec.id }); gone(spec.id, 'stuck') }
        }, START_MS + SHOW_MS) }
        entry.waiting.add(wait)
      })
      const running = Boolean(child)
      start().then(made => { if (windows.get(spec.id) === entry && entry.turn === turn) write(made, entry.line) },
        error => { if (windows.get(spec.id) === entry) windows.delete(spec.id); settle(entry, undefined, error) })
      if (!running) log(`pages: starting for ${spec.kind}`)
      return shown
    },
    send(id, message) { if (windows.has(id)) start().then(made => write(made, { send: true, id, message }), () => {}) },
    move(id, near) {
      const entry = windows.get(id)
      if (entry) { entry.line = { ...entry.line, near }; write(child, { move: true, id, near }) }
    },
    give(id, files) { const entry = windows.get(id); if (entry && Object.keys(files).length) { entry.line = { ...entry.line, files: { ...entry.line.files, ...files } }; write(child, { files, id }) } },
    sure(id) { if (windows.has(id)) write(child, { sure: true, id }) },
    keep(id, part) { const entry = windows.get(id); if (entry) entry.line = { ...entry.line, ...part } },
    close(id) { if (windows.has(id)) { write(child, { close: true, id }); gone(id, 'host') } },
    async find(near) {
      const line = await ask({ find: true, near })
      return line?.found ? { window: line.window, pid: line.pid, app: line.app, rect: line.rect } : undefined
    },
    async picture(id) {
      if (!windows.has(id) || !child) return undefined
      const file = join(tmpdir(), `linxiq-canvas-${process.pid}-${++found}.png`)
      const line = await new Promise(resolve => {
        const timer = setTimeout(resolve, SHOW_MS)
        searches.set(file, answer => { clearTimeout(timer); resolve(answer) })
        write(child, { picture: file, id })
      }).finally(() => searches.delete(file))
      if (!line?.picture) return undefined
      // Marks and boards are drawn in one window over their display: their part of its picture.
      if (Array.isArray(line.crop)) try { cropped(file, line.crop) } catch (error) { log(`pages: ${error.message}`) }
      return file
    },
    async displays() { const line = await ask({ displays: true }); return Object.assign(Array.isArray(line?.displays) ? line.displays : [], { pointer: line?.pointer }) },
    async idle() { const line = await ask({ idle: true }); return line && { idle: line.idle, locked: line.locked === true } },
    isOpen: id => windows.has(id),
    unseen: run => stepAside('hide', entry => ['marks', 'ink', 'free'].includes(entry.line.kind), run),
    deaf: run => stepAside('deaf', entry => ['card', 'free', 'discussion'].includes(entry.line.kind), run),
    owns: pid => Boolean(child?.pid) && child.pid === pid,
    canvas: id => [...windows.values()].some(entry => (entry.line.kind !== 'window' || entry.line.aside === true) && entry.ready?.window === id),
    stop() {
      stopped = true
      for (const entry of windows.values()) settle(entry, { closed: 'host' })
      windows.clear()
      try { child?.stdin.end() } catch { /* gone */ }
    },
  }
}
