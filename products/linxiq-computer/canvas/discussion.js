/**
 * 讨论: the person and an Agent talk on the desktop, beside what the Agent drew there, in a window at its right edge
 * (pages/src/discussion.html). One a conversation of an Agent. It begins when the person presses 回一句 on something of the
 * Agent's, or when the Agent says something (link_canvas { say }).
 *
 *   <folder>/<id>.jsonl    { discussion: { owner, conversation, from, assistant, taken? } }, the last one counts; one a line:
 *                          { n, at, who, name, owner?, text, picture?, about?, did? }      picture: the name of a file of the canvas's
 *                          { told: n, by }                                                 how far an Agent (its device ID) has heard
 *
 * who is said by this program from where a message came, never by the message: user, the person at this computer by their
 * own hand in the window; agent, through link_canvas. did: something they pressed elsewhere, which its Agent was told there.
 *
 * What the person says goes to the Agent that waits for it; else to the Agent itself where linxiq runs it (deliver); else it
 * hears it with its next call of any linxiq tool (news). The window says whether it is listening.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

/** The name by which link_canvas has the discussion: { id: "discussion", wait }. */
export const DISCUSSION = 'discussion'
export const SAY = 2_000
const KEEP_MS = 30 * 24 * 60 * 60_000, MOST = 1_000, SHOWN = 80, PICTURE = 10 * 1024 * 1024
/** It used linxiq so lately that it hears what is said now with its next step. */
const LISTENS_MS = 90_000
/** What was said to a conversation that has been quiet for this long goes to any of that Agent's: that one may be over. */
const OTHERS_MS = 10 * 60_000
/** Asked of a person, a password or a code. Words about one ("the password field stays as it is") are no question. */
const ASKS_SECRET = /(?:告诉|发给?|报|给|提供|输入?到这).{0,10}(?:密码|口令|验证码)|(?:密码|口令|验证码).{0,8}(?:是多少|是什么|发我|发给我|告诉我|给我|发一下|报一下)|(?:tell|send|give|type|what(?:'s| is)).{0,24}(?:password|passcode|verification code|\bOTP\b)/i

/**
 * @param {{ pages: object, folder?: string, pictures?: string, take?: (files: object) => Promise<object>, color: (agent: object) => string[],
 *   deliver?: (agent: object, said: string) => Promise<boolean>, log?: (line: string) => void, clock?: () => number }} options
 *   pictures: the folder of the canvas's files; take: files into it (assets.js); deliver: to the Agent itself → whether it has it
 *
 * An agent below: { owner, conversation?, from, assistant? }.
 */
export function createDiscussions({ pages, folder, pictures, take, color, deliver = async () => false, log = () => {}, clock = Date.now }) {
  /** id → { id, owner, conversation, taken?: the one it went on as, from, assistant, messages, told: owner → n, waiters, up, seenAt, reached, shownListening, timer } */
  const discussions = new Map()
  /** When each conversation last used linxiq here, before there was anything to discuss too. */
  const used = new Map()
  let read = false
  const idOf = (owner, conversation) => `g${createHash('sha256').update(JSON.stringify([owner, conversation ?? ''])).digest('hex').slice(0, 20)}`
  const windowOf = discussion => `discussion:${discussion.id}`
  const fileOf = id => join(folder, `${id}.jsonl`)
  const made = about => ({ messages: [], told: {}, waiters: new Set(), up: false, seenAt: used.get(about.id) ?? 0, reached: false, ...about })

  function load(id) {
    let lines
    try { lines = readFileSync(fileOf(id), 'utf8').split('\n').filter(Boolean) } catch { return undefined }
    const all = lines.flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }), about = all.findLast(line => line.discussion)?.discussion
    if (typeof about?.owner !== 'string' || idOf(about.owner, about.conversation) !== id) return undefined
    const discussion = made({ ...about, id, messages: all.filter(line => Number.isSafeInteger(line.n) && typeof line.text === 'string').slice(-MOST) })
    for (const line of all) if (Number.isSafeInteger(line.told)) discussion.told[line.by] = Math.max(discussion.told[line.by] ?? 0, line.told)
    if (lines.length > 2 * MOST) write(discussion)
    return discussion
  }
  const headOf = ({ owner, conversation, from, assistant, taken }) => ({ discussion: { owner, conversation, from, assistant, taken } })
  function write(discussion) {
    const { messages, told } = discussion
    writeFileAtomic(fileOf(discussion.id), [headOf(discussion), ...messages, ...Object.entries(told).map(([by, n]) => ({ told: n, by }))].map(line => `${JSON.stringify(line)}\n`).join(''), 0o600)
  }
  /** What was said and not heard before linxiq started again is still to be told. */
  function known() {
    if (read) return discussions
    read = true
    sweep()
    let names = []
    try { names = folder ? readdirSync(folder).filter(name => /^g[\da-f]{20}\.jsonl$/.test(name)) : [] } catch { /* none yet */ }
    for (const name of names) { const id = name.slice(0, -6), discussion = discussions.has(id) ? undefined : load(id); if (discussion) discussions.set(id, discussion) }
    return discussions
  }
  function keep(discussion, line) {
    if (!folder) return
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const path = fileOf(discussion.id), fresh = (() => { try { return statSync(path).size === 0 } catch { return true } })()
      if (fresh) return write(discussion)
      appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 })
    } catch (error) { log(`canvas: the discussion is not kept (${error.message})`) }
  }
  const quiet = discussion => clock() - (discussion.messages.at(-1)?.at ?? 0) > OTHERS_MS
  /** The discussion of a conversation; one that began before the Agent said which conversation it is goes on as its. */
  function there(owner, conversation) {
    const own = known().get(idOf(owner, conversation))
    if (own || !conversation) return own
    const unnamed = discussions.get(idOf(owner))
    if (!unnamed || (unnamed.taken ? unnamed.taken !== conversation : !unnamed.up && quiet(unnamed))) return undefined
    if (!unnamed.taken) { unnamed.taken = conversation; keep(unnamed, headOf(unnamed)) }
    return unnamed
  }
  /** … made when there is none. */
  function of({ owner, conversation, from, assistant }) {
    let discussion = there(owner, conversation)
    if (!discussion) { const id = idOf(owner, conversation); discussions.set(id, discussion = made({ id, owner, conversation, from, assistant })) }
    // It may have been given another name since.
    if (from) Object.assign(discussion, { from, assistant })
    return discussion
  }

  // --- What is heard -------------------------------------------------------------------------------------------------------

  const unheard = (discussion, owner) => discussion.messages.filter(one => one.n > (discussion.told[owner] ?? 0) && one.owner !== owner && !one.did)
  function heard(discussion, owner) {
    const n = discussion.messages.at(-1)?.n ?? 0
    if ((discussion.told[owner] ?? 0) >= n) return
    discussion.told[owner] = n
    keep(discussion, { told: n, by: owner })
  }
  const listening = discussion => discussion.waiters.size > 0 || discussion.reached || clock() - discussion.seenAt < LISTENS_MS
  /** The window says whether the Agent is listening, when that changes; and once it has not been heard of for a while. */
  function tellListening(discussion) {
    clearTimeout(discussion.timer); discussion.timer = undefined
    if (!discussion.up) return
    const now = listening(discussion)
    if (now !== discussion.shownListening) { discussion.shownListening = now; pages.keep(windowOf(discussion), { listening: now }); pages.send(windowOf(discussion), { listening: now }) }
    if (now && !discussion.waiters.size && !discussion.reached) { discussion.timer = setTimeout(() => tellListening(discussion), LISTENS_MS - (clock() - discussion.seenAt) + 50); discussion.timer.unref?.() }
  }
  function seen(discussion) { discussion.seenAt = clock(); tellListening(discussion) }
  /** As its Agent gets them; pictures are handed over beside (call). */
  const told = list => list.map(({ who, text, picture, about }) => ({ who, ...(text ? { text } : {}), ...(about ? { about: about.id } : {}), ...(picture ? { picture: true } : {}) }))
  const picturesOf = list => list.filter(one => one.picture && pictures).map(one => join(pictures, one.picture)).slice(-4)
  const sentence = list => `用户在讨论里对你说：${list.map(({ text, about, picture }) => `“${text || '（一张图）'}”${about ? `（说的是“${about.name}”，${about.id}）` : ''}${picture && text ? '（附了一张图）' : ''}`).join('；')}。${
    list.some(one => one.picture) ? `图用 link_canvas { "id": "${DISCUSSION}" } 看。` : ''}在讨论里回他：link_canvas { "say": "…" }`

  // --- What is said ----------------------------------------------------------------------------------------------------------

  function add(discussion, message) {
    const one = { n: (discussion.messages.at(-1)?.n ?? 0) + 1, at: clock(), ...message }
    const first = !discussion.messages.length
    discussion.messages.push(one)
    if (discussion.messages.length > MOST) discussion.messages.shift()
    keep(discussion, one)
    if (!discussion.up) return one
    const key = windowOf(discussion)
    if (one.picture) pages.give(key, filesOf([one]))
    pages.keep(key, { messages: discussion.messages.slice(-SHOWN) })
    pages.send(key, { message: one, ...(first ? { first } : {}) })
    return one
  }
  const filesOf = list => Object.fromEntries(list.filter(one => one.picture && pictures).map(one => [one.picture, join(pictures, one.picture)]))
  /** Its window: up, or told what the person is answering now (about; focus: the keyboard goes there, they asked for it). */
  function show(discussion, { about, focus } = {}) {
    const key = windowOf(discussion)
    if (discussion.up) { if (about || focus) pages.send(key, { about, focus }); return Promise.resolve() }
    discussion.up = true; discussion.shownListening = listening(discussion)
    const messages = discussion.messages.slice(-SHOWN)
    const shown = pages.open({ id: key, kind: 'discussion', name: discussion.from, color: color(discussion), messages, files: filesOf(messages), listening: discussion.shownListening, ...(about ? { about } : {}), ...(focus ? { focus } : {}),
      heard: message => void fromThem(discussion, message).catch(error => { log(`canvas: ${error.message}`); pages.send(key, { note: error.message }) }),
      closed: () => { discussion.up = false; clearTimeout(discussion.timer) } })
      .catch(error => { discussion.up = false; throw error })
    // What they were about to answer belongs to this moment: not shown again should the window program start anew.
    void shown.then(() => pages.keep(key, { about: undefined, focus: undefined }), () => {})
    tellListening(discussion)
    return shown
  }

  /** The person's own words, from the window. */
  async function fromThem(discussion, message) {
    if (message?.say === undefined) return
    const text = [...clean(message.say)].slice(0, SAY).join('')
    let picture
    if (message.picture !== undefined) {
      if (!take || typeof message.picture !== 'string' || message.picture.length > PICTURE * 4 / 3) throw new Error('这张图放不进来')
      picture = basename((await take({ 'picture.jpg': `data:image/jpeg;base64,${message.picture}` }))['picture.jpg'])
    }
    if (!text && !picture) return
    const about = typeof message.about?.id === 'string' ? { id: clean(message.about.id).slice(0, 64), name: clean(message.about.name).slice(0, 60) } : undefined
    const one = add(discussion, { who: 'user', name: '你', text, ...(picture ? { picture } : {}), ...(about ? { about } : {}) })
    const waiters = [...discussion.waiters]
    if (waiters.length) { for (const waiter of waiters) waiter.done(); return }
    discussion.reached = await Promise.resolve(deliver(discussion, sentence([one]))).catch(error => { log(`canvas: ${error.message}`); return false }) === true
    if (discussion.reached) heard(discussion, discussion.owner)
    tellListening(discussion)
  }

  /** Records nobody needs any more go after 30 days. */
  function sweep() {
    let names = []
    try { names = folder ? readdirSync(folder) : [] } catch { return }
    for (const name of names) try { if (clock() - statSync(join(folder, name)).mtimeMs > KEEP_MS) { rmSync(join(folder, name), { force: true }); const discussion = discussions.get(name.slice(0, -6)); if (discussion && !discussion.up) discussions.delete(discussion.id) } } catch (error) { log(`canvas: ${error.message}`) }
  }

  return {
    /** 回一句: the person answers something of an Agent's: { id, name }. */
    answer: (agent, about) => show(of(agent), { about: { id: about.id, name: about.name }, focus: true }),
    /** What they pressed on a card or a drawing, where the two are talking: its Agent was told there. */
    did(agent, text) { const discussion = there(agent.owner, agent.conversation); if (discussion?.up) add(discussion, { who: 'user', name: '你', text: clean(text).slice(0, 200), did: true }) },
    /** An Agent speaks. → what it had not heard yet, so that it does not talk past the person */
    async say(agent, words) {
      const text = clean(words)
      if (!text) throw new Error('say: what?')
      if ([...text].length > SAY) throw new Error(`say: at most ${SAY} characters; more belongs in a card`)
      if (ASKS_SECRET.test(text)) throw new Error('say: never ask for a password or a code; let the person sign in themselves (handoff)')
      const discussion = of(agent), missed = unheard(discussion, agent.owner)
      add(discussion, { who: 'agent', name: agent.from, owner: agent.owner, text })
      heard(discussion, agent.owner); seen(discussion)
      await show(discussion)
      return { said: told(missed), pictures: picturesOf(missed) }
    },
    /** What the person says: what this Agent has not heard yet, else the next. */
    async hear(agent, seconds, signal) {
      const discussion = there(agent.owner, agent.conversation)
      if (!discussion?.messages.length && !discussion?.up) return undefined
      const give = () => { const list = unheard(discussion, agent.owner); heard(discussion, agent.owner); seen(discussion); return { said: told(list), pictures: picturesOf(list) } }
      if (unheard(discussion, agent.owner).length || !(seconds > 0)) {
        if (unheard(discussion, agent.owner).length) return give()
        // Nothing new: how it stands, with the last picture.
        const last = discussion.messages.filter(one => !one.did).slice(-20)
        seen(discussion)
        return { said: [], before: told(last), pictures: picturesOf(last).slice(-1) }
      }
      const outcome = await new Promise(resolve => {
        const waiter = { done: how => { clearTimeout(timer); discussion.waiters.delete(waiter); signal?.removeEventListener('abort', gone); resolve(how) } }, gone = () => waiter.done({ cancelled: true })
        const timer = setTimeout(() => waiter.done({ timeout: true }), seconds * 1000)
        // One of them waits at a time: an older wait of the same Agent is over.
        for (const other of [...discussion.waiters]) other.done({ cancelled: true })
        discussion.waiters.add(waiter); signal?.addEventListener('abort', gone, { once: true })
        tellListening(discussion)
        if (signal?.aborted) gone()
      })
      if (!outcome) return give()
      seen(discussion)
      return outcome
    },
    /** A line for an Agent's next call, whatever it calls: what it has not heard. It is listening as long as it works. */
    news({ deviceId: owner, conversationId: conversation }) {
      const id = idOf(owner, conversation)
      used.delete(id); used.set(id, clock()); if (used.size > 100) used.delete(used.keys().next().value)
      const own = there(owner, conversation), here = [...known().values()].filter(one => one === own || one.owner === owner && quiet(one) && !one.waiters.size)
      const list = here.flatMap(one => unheard(one, owner))
      for (const one of here) heard(one, owner)
      if (own) seen(own)
      return list.length ? sentence(list) : undefined
    },
    /** Its windows go: the Agent may not draw here any more; with a conversation: it took that one down. */
    leave(owner, agent) { for (const one of agent ? [there(owner, agent.conversation)] : known().values()) if (one?.owner === owner) pages.close(windowOf(one)) },
    closeAll() { const up = [...discussions.values()].filter(discussion => discussion.up); for (const discussion of up) pages.close(windowOf(discussion)); return up.length },
    count: () => [...discussions.values()].filter(discussion => discussion.up).length,
    /** Names of the files the records show. */
    files: () => [...known().values()].flatMap(discussion => discussion.messages.flatMap(one => one.picture ? [one.picture] : [])),
    sweep,
    close() { for (const discussion of discussions.values()) { clearTimeout(discussion.timer); for (const waiter of [...discussion.waiters]) waiter.done({ cancelled: true }) } },
  }
}

/** Words as they may be shown: no control, direction or invisible characters but line breaks, ends trimmed. */
function clean(value) {
  const JOINER = String.fromCodePoint(0x200d)
  return String(value ?? '').replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n').replace(/\t/g, ' ').replace(/[\p{Cf}\u007f-\u009f]/gu, c => c === JOINER ? c : '').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').replace(/\n{3,}/g, '\n\n').trim()
}
