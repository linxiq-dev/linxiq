/**
 * What waits for a person, where the person is (docs/ai-team/design.md 9). Two ends:
 *
 *   createReminders   at the company: looks at which of the person's computers somebody is, has the note put up there; when
 *                     they are at none, the Server sends its notice too (an email, a push: never with what it is about)
 *   createCompanyNotes   at the computer: the note itself (notes.js), and what its buttons do: an answer goes to the
 *                     company like one from its pages, and what has to be signed is signed only when all of it fits on the note
 */
import { randomUUID } from 'node:crypto'
import { noteOf } from '../notes.js'

/** Somebody touched the computer within this time and it is not locked: they are there. */
export const HERE_MS = 3 * 60_000
/** What the Server answers where no reminder goes out, however often it is asked. */
const ENOUGH = ['COMPANY_NOTICE_LIMIT', 'COMPANY_USER_NOT_FOUND']
const KINDS = { question: 'ask', accept: 'accept', approval: 'approve' }

/**
 * @param {{ company: { id: string, name?: string, epoch: number, owner: string }, notice: (body: object) => Promise<any>,
 *   computers: () => Promise<{ id: string, ask: (params: object) => Promise<any> }[]>, log?: (line: string) => void }} options
 *   computers: the owner's that can be asked now, this one too; ask: link.company there. Other people's computers are
 *   theirs: they hear from the Server
 */
export function createReminders({ company, notice, computers, log = () => {} }) {
  /** note id → the computers it was put up on. After a restart nobody knows: all are told. */
  const shown = new Map()
  async function put(given) {
    const all = await computers(), seen = await Promise.all(all.map(computer => computer.ask({ op: 'here', company: company.id }).then(({ idle, locked, notes }) => ({ computer, idle, locked, notes }), () => undefined)))
    const able = seen.filter(one => one?.notes).sort((a, b) => Number(a.locked) - Number(b.locked) || a.idle - b.idle)
    const there = able[0] && !able[0].locked && able[0].idle < HERE_MS
    // Where they were last, also when they are not there now: it is on the screen when they come back.
    if (!able[0]) return false
    const { computer } = able[0], { id, turn, kind, level, title, text, card, task, count } = given
    const before = shown.get(id)
    await computer.ask({ op: 'note', company: company.id, name: company.name, note: { id, turn, kind, level, title, text, card, task, count } })
    shown.set(id, new Set([computer.id]))
    for (const other of all) if (other.id !== computer.id && before?.has(other.id)) other.ask({ op: 'unnote', company: company.id, id }).catch(() => {})
    return there
  }
  return {
    async notify(given) {
      const there = given.user === company.owner && await put(given).catch(error => { log(`便签没放上：${error.message}`); return false })
      if (there) return
      await notice({ company: company.id, epoch: company.epoch, id: `${given.id}:${given.turn}`.slice(0, 128), user: given.user, kind: KINDS[given.kind] ?? 'other', count: given.count ?? 1 })
        // Enough for this person today, or no longer in the company: not said again every 20 seconds.
        .catch(error => { if (!ENOUGH.includes(error.code)) throw error; log(`没有再发提醒：${error.message}`) })
    },
    async unnotify({ id }) {
      const on = shown.get(id)
      shown.delete(id)
      await Promise.all((await computers()).filter(one => !on || on.has(one.id)).map(one => one.ask({ op: 'unnote', company: company.id, id }).catch(() => {})))
    },
  }
}

const OPEN = '打开看看', YES = { accept: '通过', approval: '同意' }, MOST = 400, BUTTON = 24
/** Whether a note shows this text letter for letter (notes.js takes out what nobody sees). */
const fits = text => { try { return noteOf({ text }).text === text } catch { return false } }
const cut = (text, most) => [...text].length <= most ? text : `${[...text].slice(0, most - 1).join('')}…`

/**
 * @param {{ notes: ReturnType<typeof import('../notes.js').createNotes>, request: (company: string, request: object) => Promise<any>,
 *   sign: (company: string, look: object) => Promise<object>, open: (company: string, where: string) => unknown, busy?: () => boolean, waitMs?: number, log?: (line: string) => void }} options
 *   request, sign: as the person, from linxiq's own window; busy: the company's window is up, where most of it is being
 *   dealt with already: a note for it waits a moment and comes only if it still has to
 */
export function createCompanyNotes({ notes, request, sign, open, busy = () => false, waitMs = 15_000, log = () => {} }) {
  const up = new Map(), keyOf = (company, id) => `${company}/${id}`

  /** What the note says and what its buttons mean. */
  async function made(company, { id, turn, kind, title, text, card }) {
    const look = { text: cut([title, text].filter(Boolean).join('\n'), MOST), buttons: [OPEN], heard: ({ button }) => button === OPEN && open(company, '/inbox') }
    if (!card) return look
    if (kind === 'question') {
      const { cards } = await request(company, { action: 'card.list', params: { state: 'open', mine: true } }), body = cards.find(one => one.id === card)?.body, question = body?.question ?? '', options = body?.options ?? []
      const about = cut([title, !title.includes(question) && question].filter(Boolean).join('\n'), MOST), pressed = options.length > 0 && options.length <= 3 && options.every(option => [...option].length <= BUTTON && option !== OPEN)
      const answer = words => request(company, { id: `note:${id}:${turn}`, action: 'card.answer', params: { card, values: { answer: words } } })
      if (pressed) return { text: about, buttons: options.length < 3 ? [...options, OPEN] : options, heard: ({ button }) => button === OPEN ? open(company, '/inbox') : button && answer(button) }
      if (options.length) return { ...look, text: about }
      return { text: about, ask: '写下你的回答', heard: ({ reply }) => reply && answer(reply) }
    }
    if (!YES[kind]) return look
    // Signed is exactly what the person read: where that is longer than a note, they read it in the window.
    const params = { card, values: { ok: true } }, preview = await request(company, { action: 'card.answer', params: { ...params, preview: true } })
    if (!fits(preview.shown)) return look
    return { text: preview.shown, buttons: [YES[kind], OPEN], heard: async ({ button }) => {
      if (button !== YES[kind]) return button === OPEN && open(company, '/inbox')
      const now = await request(company, { action: 'card.answer', params: { ...params, preview: true } })
      if (now.shown !== preview.shown) return open(company, '/inbox')
      return request(company, { id: randomUUID(), action: 'card.answer', params, approval: await sign(company, now) })
    } }
  }

  async function put(company, name, note, mine) {
    const key = keyOf(company, note.id), window = ({ button }) => button === OPEN && open(company, '/inbox')
    if (up.get(key) !== mine) return
    const look = await made(company, note).catch(error => { log(`便签的内容没拿全：${error.message}`); return { text: cut(note.title, MOST), buttons: [OPEN], heard: window } })
    // Taken back, or said anew, while its content was fetched.
    if (up.get(key) !== mine) return
    const heard = async answer => {
      if (up.get(key) === mine) up.delete(key)
      try { await look.heard(answer) } catch (error) {
        log(`便签的回答没送到：${error.message}`)
        notes.put({ id: `${key}/failed`, from: name, text: cut(`没办成：${error.message}`, MOST), buttons: [OPEN], heard: window })
      }
    }
    const show = ({ text, buttons, ask }) => notes.put({ id: key, from: name, text, ...(buttons ? { buttons } : {}), ...(ask ? { ask } : {}), urgent: note.level === 'blocking', heard })
    // A question that speaks of a password has no line to type into (notes.js): it is answered in the window.
    try { mine.take = show(look) } catch { look.heard = window; mine.take = show({ text: look.text, buttons: [OPEN] }) }
  }

  return {
    async show(company, name, note) {
      const key = keyOf(company, note.id), before = up.get(key)
      if (before?.turn === note.turn) return
      const mine = { turn: note.turn }
      up.set(key, mine)
      if (!before && busy()) setTimeout(() => void put(company, name, note, mine).catch(error => log(`便签没放上：${error.message}`)), waitMs).unref?.()
      else await put(company, name, note, mine)
    },
    take(company, id) { const key = keyOf(company, id), one = up.get(key); up.delete(key); one?.take?.() },
  }
}
