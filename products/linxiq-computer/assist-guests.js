/**
 * Who of an assistance may do what on this computer (peer-grant.js), and what they ask for while it goes on.
 *
 * An assistance is its helper's computer's: the person there and the Agents on it come in with the same grant, each with a
 * link of its own that says who it is. What the code allowed goes for whoever redeemed it. Another Agent does nothing here
 * until the person at this computer let it in by name: they are asked on the strip that says who assists (assist-banner.js),
 * one thing at a time, to let an Agent work here too, or to open a terminal. What they allow the Server adds to the
 * assistance (assist.js widen) and is for this one alone.
 *
 *   <file>   { grantId: { start, agents: { deviceId: name }, endsAt } }   start: Agents were allowed from the beginning
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { spaced } from './canvas/discussion.js'

const NOTHING = Object.freeze({ mode: 'view', files: false, commands: false, agents: false })
const REFUSED_MS = 10 * 60_000
const ADDS = new Set(['agents', 'commands'])
const label = (value, most = 40) => [...String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()].slice(0, most).join('')

/**
 * @param {{ file?: string, sessions: () => object[] | undefined, widen: (grantId: string, add: string[]) => Promise<unknown>,
 *   changed?: () => void, ended?: (grantId: string) => void, log?: (line: string) => void, clock?: () => number }} options
 *   sessions: the assistances there are now, as the Server says (undefined: not known); changed: there is something else to show;
 *   ended: one is over
 */
export function createAssistGuests({ file, sessions, widen, changed = () => {}, ended = () => {}, log = () => {}, clock = Date.now }) {
  const grants = new Map()
  try { for (const [id, one] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) grants.set(id, { start: one.start === true, agents: { ...one.agents }, endsAt: one.endsAt }) } catch { /* none yet */ }
  /** What is asked now: id → { id, grantId, deviceId, add, title, detail, note?, waiters }. */
  const asks = new Map()
  /** grant, device and what it wanted → when it was refused. */
  const refused = new Map()
  /** grant → what the helper is called, as their computer says. */
  const people = new Map()

  function save() {
    if (!file) return
    try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileAtomic(file, JSON.stringify(Object.fromEntries(grants)) + '\n', 0o600) } catch (error) { log(`assist: ${error.message}`) }
  }
  const sessionOf = grantId => sessions()?.find(one => one.grantId === grantId)
  function known(grantId, permissions, endsAt) {
    let one = grants.get(grantId)
    if (!one) { grants.set(grantId, one = { start: permissions.agents === true, agents: {}, endsAt }); save() }
    return one
  }
  const began = (session, controller) => session?.controller?.kind === controller.kind && session?.controller?.name === controller.name

  /** Let in here: the person who helps, the one who redeemed the code, an Agent the person here allowed. */
  function admitted({ assist: { grantId, controller, permissions, endsAt }, deviceId }) {
    if (controller.kind !== 'agent') return true
    const session = sessionOf(grantId), one = known(grantId, session?.permissions ?? permissions, endsAt)
    return one.start || Object.hasOwn(one.agents, deviceId) || began(session, controller)
  }
  /** What this peer may do now. The Server's word counts, also what was added since the link was made. */
  function permissions(peer) {
    const { grantId, controller, permissions: signed, endsAt } = peer.assist, now = sessionOf(grantId)?.permissions ?? signed, one = known(grantId, now, endsAt)
    if (controller.kind !== 'agent') return now
    if (!admitted(peer)) return NOTHING
    return { ...now, agents: now.agents && (one.start || Object.hasOwn(one.agents, peer.deviceId)) }
  }

  const has = (peer, add) => { const now = permissions(peer); return add === 'agents' ? now.agents : now.commands && (peer.assist.controller.kind !== 'agent' || admitted(peer)) }
  function words(peer, add, { agent, person }) {
    const name = person || people.get(peer.assist.grantId), who = peer.assist.controller.kind === 'agent' ? name ? `${spaced(name)}的 AI（${agent || 'Agent'}）` : agent || 'Agent' : name || peer.assist.controller.name
    return { title: add === 'agents' ? `${spaced(who)}想一起操作这台电脑` : peer.assist.controller.kind === 'agent' ? `${spaced(who)}想在这台电脑上运行命令` : `${spaced(who)}想打开这台电脑的终端`,
      detail: `${add === 'agents' ? '能看屏幕、动鼠标键盘、在屏幕上画' : '能用命令改这台电脑上的东西'}。来自 ${label(peer.assist.controller.name, 60)}，只在这次协助里有效` }
  }
  function settle(one, answer) { for (const done of [...one.waiters]) done(answer) }

  /**
   * A peer wants more: add `agents` (an Agent: to work here) or `commands` (a terminal, commands). The person here is asked;
   * waits up to `waitMs` for what they say. → { granted } | { refused } | { waiting } | { unsupported } | { view }
   */
  async function ask(peer, { add, agent, person } = {}, waitMs = 0, signal) {
    if (!ADDS.has(add)) throw Object.assign(new Error('link.assist ask takes add: agents or commands'), { code: 'INVALID_ARGUMENT' })
    const { grantId } = peer.assist
    if (person = label(person)) people.set(grantId, person)
    if (has(peer, add)) return { granted: true }
    if ((sessionOf(grantId)?.permissions ?? peer.assist.permissions).mode !== 'control') return { view: true }
    const key = JSON.stringify([grantId, peer.deviceId, add])
    // Asked again and again it would be pressed at last just to be rid of it.
    if (clock() - (refused.get(key) ?? -Infinity) < REFUSED_MS) return { refused: true }
    let one = [...asks.values()].find(item => item.key === key && !item.note)
    if (!one) {
      one = { id: randomUUID(), key, grantId, deviceId: peer.deviceId, add, agent: label(agent) || label(peer.assist.controller.name), kind: peer.assist.controller.kind, ...words(peer, add, { agent: label(agent), person }), waiters: new Set() }
      asks.set(one.id, one); changed()
    }
    if (!(waitMs > 0)) return { waiting: true }
    return new Promise(resolve => {
      const done = answer => { clearTimeout(timer); one.waiters.delete(done); signal?.removeEventListener('abort', gone); resolve(answer) }, gone = () => done({ waiting: true })
      const timer = setTimeout(gone, Math.min(waitMs, 60_000))
      one.waiters.add(done); signal?.addEventListener('abort', gone, { once: true })
    })
  }
  /** What the person here said to it, on the strip. */
  async function answer(id, allow) {
    const one = asks.get(id)
    if (!one || one.busy) return
    if (one.note || allow !== true) {
      asks.delete(id)
      if (!one.note) { refused.set(one.key, clock()); settle(one, { refused: true }) }
      return changed()
    }
    one.busy = true
    try {
      if (sessionOf(one.grantId)?.permissions?.[one.add] !== true) await widen(one.grantId, [one.add])
      if (one.add === 'agents' && one.kind === 'agent') { const grant = known(one.grantId, NOTHING); grant.agents[one.deviceId] = one.agent; save() }
      asks.delete(id); settle(one, { granted: true })
    } catch (error) {
      log(`assist: ${error.message}`)
      one.busy = false
      // A Server from before this: the way it was until then.
      const old = error.code === 'METHOD_NOT_FOUND'
      Object.assign(one, { title: '这次没能加上', detail: old ? `请打开灵栖的“远程协助”，把“${one.add === 'agents' ? 'AI 操作' : '终端'}”勾上，再把新的临时密码发给对方` : `${error.message}。让对方再试一次`, note: true })
      settle(one, old ? { unsupported: true } : { waiting: true })
    }
    changed()
  }

  /** The assistances there are now changed: those that are over leave nothing behind. */
  function follow() {
    const now = sessions()
    if (!now) return
    const ids = new Set(now.map(one => one.grantId))
    for (const one of now) known(one.grantId, one.permissions, one.endsAt)
    for (const id of [...grants.keys()]) {
      if (ids.has(id)) continue
      grants.delete(id); people.delete(id); save()
      for (const one of [...asks.values()]) if (one.grantId === id) { asks.delete(one.id); settle(one, { refused: true }) }
      for (const key of refused.keys()) if (JSON.parse(key)[0] === id) refused.delete(key)
      ended(id)
    }
  }

  return {
    permissions, admitted, ask, answer, follow,
    /** What the strip asks, the oldest first. */
    asking: () => [...asks.values()].map(({ id, title, detail, note }) => ({ id, title, detail, ...(note ? { note: true } : {}) })),
    /** Who helps here, as the strip says it: the person and the Agents let in. */
    helpers(session) { const agents = Object.values(grants.get(session.grantId)?.agents ?? {}), person = people.get(session.grantId); return person || agents.length ? [person ?? label(session.controller?.name), ...agents].join('、') : undefined },
    personOf: grantId => people.get(grantId),
    named(grantId, name) { const said = label(name); if (said && people.get(grantId) !== said) { people.set(grantId, said); changed() } },
  }
}
