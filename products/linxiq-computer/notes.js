/**
 * link_note on this computer: a short note beside the window the person is looking at (便签), with up to three buttons or
 * one line of input, and an arrow or a circle at what it is about (指点). One sentence is enough; show_card (cards.js) is
 * for whole forms and task panels. The windows are linxiq-pages' (company/pages.js).
 *
 *   { text, near?, buttons?, ask?, id?, point?, wait? }   show it; the same id again: the same note, new content
 *   { point }                                             only the mark
 *   { id, wait }                                          the answer to that note, also one given while nobody waited
 *   { id, close: true }                                   take it back
 *   {}                                                    this Agent's notes: on the screen, waiting, answered
 *
 * A note is the person's: it stays when its Agent goes, and over a restart of linxiq, until the person answers or closes
 * it. The answer goes to whoever waits; with nobody waiting it is kept a week for its Agent (told once with that Agent's
 * next call here, and given again to every { id, wait }, so an answer lost on the way is not lost). At most five are on
 * the screen; the next one waits for a place. Notes belong to the Agent (its device ID) that put them up.
 *
 * linxiq itself puts notes up with put(): a piece of work waits for the person (company/); they are not kept here.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const ON_SCREEN = 5
/** Notes of one Agent that may wait for a place, and answers kept. */
const QUEUED = 5
const ANSWERS = 50
const KEEP_MS = 7 * 24 * 60 * 60_000
const WAIT_MAX_S = 600
/** How long an answered note says so before it goes. */
const DONE_MS = 2_500
const MARK_S = 8
const LIMITS = { text: 400, button: 24, ask: 60, label: 40, id: 64, near: 120 }

export const LINK_NOTE = {
  description: [
    'Put a short note (便签) on this computer\'s screen, beside the window the person is looking at: one sentence is enough, e.g. { "text": "测试都过了，可以发布了吗？", "buttons": ["发布", "先等等"] }.',
    'Use it when work is finished, when you need a choice, or when something went wrong. Not for progress or chatter: people stop reading notes that did not need them. At most 400 characters, plain words; no Markdown.',
    'buttons: up to three; ask: one line of input instead (its hint). The answer comes back with wait (seconds, at most 600): { button } or { reply }; { closed } when the person closed it. Without wait the call returns at once; the note stays until the person answers or closes it, also after you have gone, and { id, wait: 0 } gives you the answer later.',
    'The same matter: the same id, which changes the note there instead of adding one. close: true takes it back when it no longer matters.',
    'near: the app\'s name or part of the window\'s title (default: the window in front), or { pid, window_id }.',
    'point: an arrow at what you mean, for some seconds: the name of a button or field as it reads there, or { name, role } / { element_token } / { pid, window_id, x, y } as in link_computer, with shape ("arrow" or "circle"), label (a few words) and seconds (1–30). Without text only the mark is shown.',
    'Call it with nothing but the device to see your notes and the answers waiting for you. Only the person can press a note\'s buttons.',
  ].join(' '),
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      text: { type: 'string', minLength: 1, maxLength: LIMITS.text, description: 'What to tell the person: one to three short sentences.' },
      buttons: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: LIMITS.button }, description: 'Up to three answers, the likeliest first.' },
      ask: { type: 'string', maxLength: LIMITS.ask, description: 'One line of input; this is its hint. Never ask for a password or a code.' },
      near: { description: 'The window to put it beside: the app\'s name or part of its title, or { pid, window_id }.',
        anyOf: [{ type: 'string', maxLength: LIMITS.near }, { type: 'object', additionalProperties: false, properties: { pid: { type: 'integer' }, window_id: { type: 'integer' } }, required: ['window_id'] }] },
      point: { description: 'What to point at: a control\'s name, or { name, role?, element_token?, pid?, window_id?, x?, y?, shape?, label?, seconds? }.',
        anyOf: [{ type: 'string', minLength: 1, maxLength: 200 }, { type: 'object', additionalProperties: false, properties: {
          name: { type: 'string', maxLength: 200 }, role: { type: 'string', maxLength: 60 }, element_token: { type: 'string', maxLength: 80 },
          pid: { type: 'integer' }, window_id: { type: 'integer' }, x: { type: 'number' }, y: { type: 'number' },
          shape: { type: 'string', enum: ['arrow', 'circle'] }, label: { type: 'string', maxLength: LIMITS.label }, seconds: { type: 'number', minimum: 1, maximum: 30 } } }] },
      id: { type: 'string', minLength: 1, maxLength: LIMITS.id, description: 'Your name for this matter: the same id updates the same note.' },
      wait: { type: 'number', minimum: 0, maximum: WAIT_MAX_S, description: 'Seconds to wait for the person\'s answer.' },
      close: { type: 'boolean', description: 'With id: take the note back.' },
    },
  },
}

/** One plain line or text of at most `most` characters: control characters out, ends trimmed. */
const plain = (value, most, lines = false) => [...String(value ?? '').replace(lines ? /[\u0000-\u0009\u000b-\u001f\u007f‪-‮⁦-⁩]/g : /[\u0000-\u001f\u007f‪-‮⁦-⁩]+/g, lines ? '' : ' ').trim()].slice(0, most).join('')
const SECRET = /密码|口令|验证码|password|passcode|verification code|\bOTP\b/i

/** A note's content as it may be shown; throws with the reason. */
export function noteOf({ text, buttons, ask }) {
  const note = { text: plain(text, LIMITS.text + 1, true).replace(/\n{3,}/g, '\n\n') }
  if (!note.text) throw new Error('text: what should the note say?')
  if ([...note.text].length > LIMITS.text) throw new Error(`text: at most ${LIMITS.text} characters; say it shorter, or use show_card`)
  if (buttons !== undefined) {
    if (!Array.isArray(buttons) || buttons.length > 3) throw new Error('buttons: up to three')
    note.buttons = buttons.map(name => plain(name, LIMITS.button))
    if (note.buttons.some(name => !name) || new Set(note.buttons).size !== note.buttons.length) throw new Error('buttons: each needs words of its own')
    if (!note.buttons.length) delete note.buttons
  }
  if (ask !== undefined) {
    note.ask = plain(ask, LIMITS.ask)
    if (SECRET.test(note.ask)) throw new Error('ask: a note never asks for a password or a code; let the person sign in themselves (handoff)')
  }
  return note
}

/**
 * @param {{ pages: ReturnType<typeof import('./company/pages.js').createPages>, file?: string,
 *   locate?: (op: object | undefined, point: object) => Promise<object | undefined>, log?: (line: string) => void,
 *   clock?: () => number, doneMs?: number }} options  locate: pointer.js; file: where Agents' notes are kept
 */
export function createNotes({ pages, file, locate = async () => undefined, log = () => {}, clock = Date.now, doneMs = DONE_MS }) {
  /** key → { key, id, owner, operator?, from, text, buttons?, ask?, near?, keep?, at, state: waiting | open | answered, answer?, told?, waiters, heard?, urgent? } */
  const notes = new Map()
  let closing = false, marks = 0
  const keyOf = (owner, id) => JSON.stringify([owner, id])
  const listed = state => [...notes.values()].filter(note => note.state === state)
  const open = () => listed('open').length + [...notes.values()].filter(note => note.leaving).length

  try {
    for (const saved of file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []) {
      if (typeof saved?.owner !== 'string' || typeof saved.id !== 'string' || clock() - saved.at > 4 * KEEP_MS) continue
      const note = { ...saved, key: keyOf(saved.owner, saved.id), state: saved.answer ? 'answered' : 'waiting', waiters: new Set() }
      notes.set(note.key, note)
    }
  } catch (error) { log(`notes: ${error.message}`) }

  function save() {
    if (!file) return
    for (const note of listed('answered')) if (clock() - note.answeredAt > KEEP_MS) notes.delete(note.key)
    for (const note of listed('answered').sort((a, b) => b.answeredAt - a.answeredAt).slice(ANSWERS)) notes.delete(note.key)
    const kept = [...notes.values()].filter(note => !note.heard)
      .map(({ owner, id, from, text, buttons, ask, at, answer, answeredAt, told }) => ({ owner, id, from, text, buttons, ask, at, answer, answeredAt, told }))
    try { mkdirSync(dirname(file), { recursive: true }); writeFileAtomic(file, JSON.stringify(kept), 0o600) } catch (error) { log(`notes: not saved (${error.message})`) }
  }

  /** Puts a note on the screen, or its new content. */
  async function show(note) {
    note.state = 'open'
    const { key, from, text, buttons, ask, near, keep } = note
    const outcome = await pages.open({ id: key, kind: 'note', from, text, ...(buttons ? { buttons } : {}), ...(ask !== undefined ? { ask } : {}), ...(near ? { near } : {}), ...(keep ? { keep } : {}),
      heard: message => answered(note, message), closed: by => closed(note, by) })
      .catch(error => { if (notes.get(key) === note && note.state === 'open') note.state = 'waiting'; throw error })
    return outcome
  }
  /** Those waiting come up as places get free: linxiq's urgent ones first, then in their order. */
  function advance() {
    if (closing) return
    const next = listed('waiting').sort((a, b) => Number(b.urgent ?? false) - Number(a.urgent ?? false) || a.at - b.at)
    while (next.length && open() < ON_SCREEN) show(next.shift()).catch(error => log(`notes: ${error.message}`))
  }

  function settle(note, outcome) { for (const done of [...note.waiters]) done(outcome) }
  /** The person's answer: to those who wait, else kept for its Agent. */
  function finish(note, answer) {
    const waited = note.waiters.size > 0
    // Only told something, read and closed: nothing to keep.
    if (answer.closed && !waited && !note.heard && !note.buttons && note.ask === undefined) { notes.delete(note.key); save(); return false }
    Object.assign(note, { state: 'answered', answer, answeredAt: clock(), told: waited })
    if (note.heard) { notes.delete(note.key); try { note.heard(answer) } catch (error) { log(`notes: ${error.message}`) } }
    settle(note, answer)
    save()
    return waited
  }
  function answered(note, message) {
    if (notes.get(note.key) !== note || note.state !== 'open') return
    const answer = typeof message?.button === 'string' && note.buttons?.includes(message.button) ? { button: message.button }
      : typeof message?.text === 'string' && note.ask !== undefined ? { reply: plain(message.text, 500) } : undefined
    if (!answer) return
    const waited = finish(note, answer) || Boolean(note.heard)
    pages.send(note.key, { done: `已答：${answer.button ?? answer.reply}${waited ? '' : `。${note.from} 回来就会看到`}` })
    note.leaving = setTimeout(() => { pages.close(note.key); left(note) }, doneMs)
    note.leaving.unref?.()
  }
  /** Its window went after an answer: the place is free. */
  function left(note) { clearTimeout(note.leaving); note.leaving = undefined; advance() }
  function closed(note, by) {
    if (note.leaving) return left(note)
    if (notes.get(note.key) !== note || note.state !== 'open') return
    if (by === 'crash') { note.state = 'waiting'; return }
    if (by === 'person') finish(note, { closed: true })
    advance()
  }
  /** Taken back by its Agent or linxiq. */
  function withdraw(note) {
    notes.delete(note.key)
    if (note.state === 'open' || note.leaving) pages.close(note.key)
    clearTimeout(note.leaving)
    settle(note, { closed: true, by: 'agent' })
    save(); advance()
  }

  function add(content) {
    const key = keyOf(content.owner, content.id), before = notes.get(key)
    clearTimeout(before?.leaving)
    const note = { key, at: clock(), waiters: new Set(), ...content }
    // Changed while it is there: the same place on the screen, the same turn, the same ones waiting.
    if (before && before.state !== 'answered') Object.assign(note, { at: before.at, waiters: before.waiters })
    note.state = before && (before.state === 'open' || before.leaving) ? 'open' : 'waiting'
    notes.set(key, note)
    return note
  }

  function waitFor(note, seconds, signal) {
    if (note.state === 'answered') { note.told = true; save(); return Promise.resolve(note.answer) }
    if (!(seconds > 0)) return Promise.resolve({ waiting: true })
    return new Promise(resolve => {
      const done = outcome => { clearTimeout(timer); signal?.removeEventListener('abort', gone); note.waiters.delete(done); resolve(outcome) }
      const gone = () => done({ cancelled: true })
      const timer = setTimeout(() => done({ timeout: true }), Math.min(seconds, WAIT_MAX_S) * 1000)
      note.waiters.add(done)
      signal?.addEventListener('abort', gone, { once: true })
      if (signal?.aborted) gone()
    })
  }

  /** Marks what `point` names. → { at: rectangle } or { problem }. */
  async function find(point, near, op) {
    const wanted = typeof point === 'string' ? { name: point } : { ...point }
    if (!wanted.element_token && !Number.isSafeInteger(wanted.window_id)) {
      const window = await pages.find(near).catch(() => undefined)
      if (window) Object.assign(wanted, { pid: window.pid, window_id: window.window })
    } else if (Number.isSafeInteger(wanted.window_id) && !Number.isSafeInteger(wanted.pid)) {
      wanted.pid = (await pages.find({ window: wanted.window_id }).catch(() => undefined))?.pid
    }
    const place = await locate(op, wanted).catch(error => { log(`notes: ${error.message}`) })
    if (!place) return { problem: `${wanted.name ? `“${plain(wanted.name, 40)}”` : 'That place'} was not found in that window, so nothing is pointed at; read the window and point with its element_token` }
    // A bare point: something to draw around.
    const grow = place.w > 1 ? 0 : 12
    return { at: [place.x - grow, place.y - grow, place.w + 2 * grow, place.h + 2 * grow], window: place.window }
  }

  const summary = note => ({ id: note.id, text: plain(note.text, 60) })

  return {
    /** The link_note tool: caller { deviceId, name, operator } of the controller, op its operator (pointer.js). */
    async call(args = {}, { caller, signal, op } = {}) {
      const owner = caller?.deviceId ?? 'local', answer = value => ({ text: JSON.stringify(value) })
      const id = args.id === undefined ? undefined : plain(args.id, LIMITS.id)
      const mine = () => [...notes.values()].filter(note => note.owner === owner && !note.heard)
      if (args.text === undefined && args.point === undefined) {
        if (id === undefined) {
          if (args.close || args.wait !== undefined) throw new Error('close and wait need the note\'s id')
          const told = mine().filter(note => note.state === 'answered')
          const value = { onScreen: mine().filter(note => note.state === 'open').map(summary), waitingForPlace: mine().filter(note => note.state === 'waiting').map(summary),
            answers: told.map(note => ({ ...summary(note), ...note.answer })) }
          for (const note of told) note.told = true
          if (told.length) save()
          return answer(value)
        }
        const note = notes.get(keyOf(owner, id))
        if (!note) return answer({ id, unknown: true, hint: 'You have no note with this id here (answers are kept for a week).' })
        if (args.close === true) { withdraw(note); return answer({ id, closed: true }) }
        return answer({ id, ...await waitFor(note, Number(args.wait) || 0, signal) })
      }
      if (args.close === true) throw new Error('close: true goes with the id only')
      const content = args.text === undefined ? undefined : noteOf(args)
      if (!content && (args.buttons !== undefined || args.ask !== undefined)) throw new Error('buttons and ask need a text')
      let near = typeof args.near === 'string' && args.near.trim() ? { name: plain(args.near, LIMITS.near) } : Number.isSafeInteger(args.near?.window_id) ? { window: args.near.window_id } : undefined
      const result = {}
      let mark
      if (args.point !== undefined) {
        mark = await find(args.point, near, op)
        if (mark.problem) { if (!content) throw new Error(mark.problem); result.pointing = mark.problem; mark = undefined }
        else if (!near && mark.window) near = { window: mark.window }
      }
      signal?.throwIfAborted()
      let note
      if (content) {
        const noteId = id || `note-${Math.random().toString(36).slice(2, 8)}`
        if (!notes.has(keyOf(owner, noteId)) && mine().filter(note => note.state === 'waiting').length >= QUEUED) throw new Error(`${QUEUED} of your notes already wait for a place on the screen: change one of them (its id), or wait for an answer`)
        const name = plain(caller?.name, 40) || 'Agent'
        note = add({ owner, id: noteId, operator: op?.key, from: name, ...content, ...(near ? { near } : {}), ...(mark ? { keep: [mark.at] } : {}) })
        result.id = noteId
        if (note.state === 'open' || open() < ON_SCREEN) {
          try { await show(note); if (note.state === 'open') result.shown = true } catch (error) { if (notes.get(note.key) === note) notes.delete(note.key); save(); throw error }
        } else Object.assign(result, { shown: false, waitingForPlace: true, hint: `${ON_SCREEN} notes are on the screen; this one comes up when one of them goes` })
        save()
      }
      if (mark) {
        const point = typeof args.point === 'object' ? args.point : {}
        const outcome = await pages.open({ id: `mark:${owner}:${id ?? ++marks}`, kind: 'point', at: mark.at, shape: point.shape === 'circle' ? 'circle' : 'arrow',
          ...(point.label ? { label: plain(point.label, LIMITS.label) } : {}), ms: Math.min(Math.max(Number(point.seconds) || MARK_S, 1), 30) * 1000 })
          .catch(error => { if (!content) throw error; return undefined })
        result.pointing = outcome ? true : 'the mark could not be shown'
      }
      if (note && Number(args.wait) > 0) Object.assign(result, await waitFor(note, Number(args.wait), signal))
      else if (note && (note.buttons || note.ask !== undefined)) result.hint ??= `The answer: { "id": "${result.id}", "wait": 600 }, now or later`
      return answer(result)
    },
    /**
     * A note of linxiq itself: { id, from, text, buttons?, ask?, near?, urgent? }; heard({ button } | { reply } | { closed })
     * once. → take(): takes it back. The same id changes the one there.
     */
    put({ id, from = '灵栖', near, urgent = false, heard, ...content }) {
      const note = add({ owner: 'linxiq', id, from: plain(from, 40), ...noteOf(content), ...(near ? { near } : {}), urgent, heard: heard ?? (() => {}) })
      if (note.state === 'open') show(note).catch(error => log(`notes: ${error.message}`)); else advance()
      return () => { if (notes.get(note.key) === note) withdraw(note) }
    },
    /** A line for an Agent's next call here: answers to its notes nobody has told it. */
    news(op) {
      const told = op ? [...notes.values()].filter(note => note.state === 'answered' && !note.told && note.owner === op.deviceId && (!note.operator || note.operator === op.key)) : []
      if (!told.length) return undefined
      for (const note of told) note.told = true
      save()
      return told.map(note => `便签“${plain(note.text, 40)}”（${note.id}）${note.answer.closed ? '被关掉了，没有回答' : `的回答：${note.answer.button ?? note.answer.reply}`}`).join('；')
    },
    /** The person's desktop is there (linxiq started, they signed in): kept notes come back. */
    ready: advance,
    count: () => listed('open').length + listed('waiting').length,
    /** The tray's 关掉全部便签: as if the person closed each. */
    closeAll() {
      const all = [...listed('open'), ...listed('waiting')]
      for (const note of all) { const shown = note.state === 'open'; finish(note, { closed: true }); if (shown) pages.close(note.key) }
      return { closed: all.length }
    },
    close() { closing = true; for (const note of notes.values()) settle(note, { cancelled: true }) },
  }
}
