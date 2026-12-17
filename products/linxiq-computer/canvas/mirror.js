/**
 * The discussion of an assistance on the computer that is helped: the same window as at home (pages/src/discussion.html), but
 * the discussion itself is kept by linxiq of those who help (discussion.js, assist-talks.js there). Here it is only shown, and
 * what the person here says, and presses on what an Agent drew, is handed over. Nothing of it is written to this disk, and
 * all of it goes with the assistance.
 *
 *   show   the members, messages and whether an Agent listens, as the helpers' linxiq says them
 *   next   what the person here said after the `after`th thing: { items: [{ n, say?, picture?, about?, did?, name? }], boot }
 */
import { randomUUID } from 'node:crypto'

const SHOWN = 80, TEXT = 2_000, PICTURE = 14 * 1024 * 1024, KEPT = 200
const clean = (value, most = TEXT) => [...String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\p{Cf}\u007f-\u009f]/gu, '').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').trim()].slice(0, most).join('')
const colors = value => Array.isArray(value) && value.length === 4 && value.every(one => /^#[\da-f]{6}$/i.test(one)) ? value : undefined
const base64 = value => typeof value === 'string' && value.length <= PICTURE && /^[A-Za-z\d+/]+={0,2}$/.test(value) ? value : undefined

/** @param {{ pages: object, you: () => string }} options  you: what the person here is called until they say otherwise */
export function createMirrors({ pages, you }) {
  /** grant → { id, line, up, out, n, waiters, you, away } */
  const talks = new Map()
  const boot = randomUUID()
  const talkOf = grantId => {
    let talk = talks.get(grantId)
    if (!talk) talks.set(grantId, talk = { id: `discussion:${grantId}`, line: { messages: [] }, up: false, out: [], n: 0, waiters: new Set(), you: clean(you(), 40) })
    return talk
  }
  function put(grantId, item) {
    const talk = talkOf(grantId)
    talk.out.push({ n: ++talk.n, ...item })
    if (talk.out.length > KEPT) talk.out.shift()
    for (const done of [...talk.waiters]) done()
  }
  function tell(talk, part) {
    Object.assign(talk.line, part)
    if (talk.up) { pages.keep(talk.id, part); pages.send(talk.id, part) }
  }
  /** Its window; about, focus: the person answers something an Agent drew here. */
  function open(grantId, talk, { about, focus } = {}) {
    if (talk.up) { if (about || focus) pages.send(talk.id, { about, focus }); return Promise.resolve() }
    talk.up = true
    const shown = pages.open({ id: talk.id, kind: 'discussion', me: 'other', you: talk.you, color: ['#3d6bff', '#15b8d4', '#3d6bff', '#15b8d4'], ...talk.line, messages: talk.line.messages.slice(-SHOWN), ...(about ? { about } : {}), ...(focus ? { focus } : {}),
      heard: message => said(grantId, talk, message), closed: () => { talk.up = false } }).catch(error => { talk.up = false; throw error })
    void shown.then(() => pages.keep(talk.id, { about: undefined, focus: undefined }), () => {})
    return shown
  }
  function said(grantId, talk, message) {
    if (typeof message?.name === 'string') { const name = clean(message.name, 40).replace(/\n/g, ' '); if (name) { talk.you = name; tell(talk, { you: name }); put(grantId, { name }) } return }
    if (message?.say === undefined) return
    const say = clean(message.say), picture = base64(message.picture), about = typeof message.about?.id === 'string' ? { id: clean(message.about.id, 64), name: clean(message.about.name, 60) } : undefined
    if (!say && !picture) return
    put(grantId, { say, ...(picture ? { picture } : {}), ...(about ? { about } : {}) })
    // It is there once the helpers' linxiq has it: it says the order.
    tell(talk, { sending: say || '（一张图）' })
  }

  return {
    /** From the helpers' linxiq. Whatever it says of itself is shown as theirs. */
    async show(grantId, { name, messages, message, listening, note } = {}) {
      const talk = talkOf(grantId), read = one => one && Number.isSafeInteger(one.n) && one.n > 0 && ['user', 'agent', 'other'].includes(one.who)
        ? { n: one.n, at: Number.isFinite(one.at) ? one.at : 0, who: one.who, name: clean(one.name, 60), text: clean(one.text), ...(one.who === 'agent' && colors(one.color) ? { color: one.color } : {}),
          ...(base64(one.picture) ? { picture: { data: one.picture } } : {}), ...(one.about ? { about: { id: clean(one.about.id, 64), name: clean(one.about.name, 60) } } : {}), ...(one.did === true ? { did: true } : {}) } : undefined
      const part = { away: false, ...(name !== undefined ? { name: clean(name, 120) } : {}), ...(listening !== undefined ? { listening: typeof listening === 'boolean' ? listening : undefined } : {}), ...(note !== undefined ? { note: clean(note, 200) } : {}) }
      if (Array.isArray(messages)) {
        // A picture that is here already is not sent again.
        const had = new Map(talk.line.messages.map(one => [one.n, one]))
        talk.line.messages = messages.slice(-SHOWN).map(read).filter(Boolean).map(one => had.get(one.n)?.picture && had.get(one.n).at === one.at ? { ...one, picture: had.get(one.n).picture, text: had.get(one.n).text } : one)
        Object.assign(talk.line, part, { sending: undefined })
        if (!talk.up) await open(grantId, talk); else { pages.keep(talk.id, { ...part, messages: talk.line.messages, sending: undefined }); pages.send(talk.id, { ...part, messages: talk.line.messages, sending: undefined }) }
      } else {
        tell(talk, part)
        const one = read(message)
        if (one && !(one.n <= (talk.line.messages.at(-1)?.n ?? 0))) {
          talk.line.messages = [...talk.line.messages, one].slice(-SHOWN)
          if (one.who === 'other') tell(talk, { sending: undefined })
          if (talk.up) { pages.keep(talk.id, { messages: talk.line.messages }); pages.send(talk.id, { message: one }) } else if (one.who !== 'other') await open(grantId, talk)
        }
      }
      return { name: talk.you, boot }
    },
    async next(grantId, { after = 0, boot: of } = {}, waitMs = 0, signal) {
      const talk = talkOf(grantId), from = of === boot && Number.isSafeInteger(after) ? after : 0
      talk.out = talk.out.filter(item => item.n > from)
      if (!talk.out.length && waitMs > 0) await new Promise(resolve => {
        const done = () => { clearTimeout(timer); talk.waiters.delete(done); signal?.removeEventListener('abort', done); resolve() }, timer = setTimeout(done, Math.min(waitMs, 25_000))
        talk.waiters.add(done); signal?.addEventListener('abort', done, { once: true })
      })
      // As much as one reply takes: the rest comes with the next.
      const items = []
      for (let room = 900_000; items.length < Math.min(20, talk.out.length); items.push(talk.out[items.length])) if ((room -= talk.out[items.length].picture?.length ?? 0) < 0 && items.length) break
      return { items, boot }
    },
    /** 回一句 on something an Agent drew here. */
    answer: (grantId, about) => open(grantId, talkOf(grantId), { about, focus: true }),
    /** What they pressed on a card: its Agent has it; those who help read it along. */
    did(grantId, text) { if (talks.has(grantId)) put(grantId, { did: clean(text, 200) }) },
    /** The helpers' linxiq is not connected now. */
    away(grantId) { const talk = talks.get(grantId); if (talk && !talk.line.away) tell(talk, { away: true }) },
    /** The assistance is over: nothing stays. */
    drop(grantId) { const talk = talks.get(grantId); if (!talk) return; talks.delete(grantId); for (const done of [...talk.waiters]) done(); pages.close(talk.id) },
    has: grantId => talks.has(grantId),
    count: () => [...talks.values()].filter(talk => talk.up).length,
    closeAll() { const up = [...talks.values()].filter(talk => talk.up); for (const talk of up) pages.close(talk.id); return up.length },
    close() { for (const talk of talks.values()) for (const done of [...talk.waiters]) done() },
  }
}
