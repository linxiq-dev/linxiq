/**
 * The account's 做法库 (flow library, from 2026-12-13): flows the person allowed in (a flow: steps a browser replays
 * on its sites, products/linxiq-browser/src/flow.js), and what Agents learnt about sites (站点记忆: notes, and the pace a
 * site wants). Kept like the account notebook (conventions.js): every linxiq computer of the account keeps a copy and
 * they sync over the end-to-end links, so the Server never sees it; an Agent reads it from any online computer.
 *
 * A flow comes in only when the person allows an Agent's proposal on the web (askFlowProposal in main.mjs, kind
 * flows.change; they are shown what it does, step by step). Site notes need no one's allowing (product-direction
 * 七、15): an Agent adds them as it learns. Flows are private to the account for now; organization and public
 * flows come later.
 *
 *   doc      { version: 1, flows: { id → entry }, sites: { host → site }, proposals: { id → proposal }, decided: { id → { at, outcome } } }
 *   entry    { id, flow, version, updatedAt, by, deleted?, proposal? }
 *   site     { host, notes: [text], pace?: human | fast, updatedAt, by }
 *   proposal { id, by, from, at, reason, change: { kind: add | edit | remove, id?, flow? } }
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { checkFlow, describeStep, siteOf } from '../linxiq-browser/src/flow.js'
import { looksSecret } from './conventions.js'

export const LIMITS = { flows: 100, proposals: 50, decided: 500, sites: 300, notes: 10, note: 300 }
const ID = /^[A-Za-z0-9_-]{6,64}$/
const invalid = (message, code = 'INVALID_ARGUMENT') => Object.assign(new Error(message), { code })

/** A flow the person could allow: well formed (checkFlow), and no secret written into it (those are params). */
export function checkLibraryFlow(flow) {
  const checked = checkFlow(flow)
  const written = [checked.description, ...checked.steps.flatMap(step => [step.text, step.key, ...(step.values ?? [])])].filter(value => typeof value === 'string')
  if (written.some(looksSecret)) throw invalid('A flow holds no passwords, codes, keys or tokens: make it a param, given when it runs', 'SECRET_LIKE')
  return checked
}

export const emptyDoc = () => ({ version: 1, flows: {}, sites: {}, proposals: {}, decided: {} })

function entryShape(entry) {
  if (!entry || typeof entry.id !== 'string' || !ID.test(entry.id) || !Number.isSafeInteger(entry.updatedAt) || !Number.isSafeInteger(entry.version)) return false
  if (entry.deleted) return true
  try { checkLibraryFlow(entry.flow); return true } catch { return false }
}
function siteShape(site) {
  try { return site && siteOf(site.host) === site.host && Array.isArray(site.notes) && site.notes.length <= LIMITS.notes && site.notes.every(note => typeof note === 'string' && note.length <= LIMITS.note)
    && Number.isSafeInteger(site.updatedAt) && (site.pace === undefined || ['human', 'fast'].includes(site.pace)) } catch { return false }
}
function proposalShape(proposal) {
  return proposal && typeof proposal.id === 'string' && ID.test(proposal.id) && Number.isSafeInteger(proposal.at) && ['add', 'edit', 'remove'].includes(proposal.change?.kind)
}
/** Which of two versions with the same updatedAt wins, the same on every computer. */
const tieKey = value => JSON.stringify(value)
const later = (mine, theirs) => !mine || theirs.updatedAt > mine.updatedAt || (theirs.updatedAt === mine.updatedAt && tieKey(theirs) > tieKey(mine))

/** Merge another computer's copy: for each flow and site the later change; proposals by ID unless decided. */
export function mergeDocs(local, incoming) {
  const doc = { version: 1, flows: { ...local.flows }, sites: { ...local.sites }, proposals: { ...local.proposals }, decided: { ...local.decided } }
  let changed = false, rejected = 0
  for (const entry of Object.values(incoming?.flows ?? {})) {
    if (!entryShape(entry)) { rejected++; continue }
    if (later(doc.flows[entry.id], entry)) { doc.flows[entry.id] = entry; changed = true }
  }
  for (const site of Object.values(incoming?.sites ?? {})) {
    if (!siteShape(site)) { rejected++; continue }
    if (later(doc.sites[site.host], site)) { doc.sites[site.host] = site; changed = true }
  }
  for (const [id, decision] of Object.entries(incoming?.decided ?? {})) {
    if (!doc.decided[id] && Number.isSafeInteger(decision?.at)) { doc.decided[id] = { at: decision.at, outcome: decision.outcome === 'approved' ? 'approved' : 'rejected' }; changed = true }
  }
  for (const proposal of Object.values(incoming?.proposals ?? {})) {
    if (!proposalShape(proposal) || doc.proposals[proposal.id] || doc.decided[proposal.id]) continue
    doc.proposals[proposal.id] = proposal; changed = true
  }
  for (const id of Object.keys(doc.proposals)) if (doc.decided[id]) { delete doc.proposals[id]; changed = true }
  const newest = (map, field, limit) => Object.fromEntries(Object.entries(map).sort(([, a], [, b]) => b[field] - a[field]).slice(0, limit))
  return { doc: { ...doc, proposals: newest(doc.proposals, 'at', LIMITS.proposals), decided: newest(doc.decided, 'at', LIMITS.decided), sites: newest(doc.sites, 'updatedAt', LIMITS.sites) }, changed, rejected }
}

/** The flows in effect, by name. */
export const liveFlows = doc => Object.values(doc.flows).filter(entry => !entry.deleted).sort((a, b) => a.flow.name.localeCompare(b.flow.name))

/** What Agents see of the library first (link_devices): how many flows, their names and sites. */
export function libraryBrief(doc) {
  const flows = liveFlows(doc)
  return { count: flows.length, flows: flows.slice(0, 30).map(entry => ({ id: entry.id, name: entry.flow.name, sites: entry.flow.sites })),
    sites: Object.keys(doc.sites).length, pending: Object.keys(doc.proposals).length }
}

/** What the person is shown when asked to allow a flow (the web's 权限 page: a title and at most 8 lines). */
export function approvalLines(flow, reason) {
  const params = flow.params.map(param => param.description ? `${param.name}（${param.description}）` : param.name)
  const head = `网站：${flow.sites.join('、')}${params.length ? `；每次填的：${params.join('、')}` : ''}${flow.description ? `；${flow.description}` : ''}`
  const steps = flow.steps.map((step, index) => `${index + 1}. ${describeStep(step)}`)
  // The steps in at most six lines of at most 400 characters, several to a line.
  const lines = []
  for (const step of steps) {
    const last = lines.at(-1)
    if (last && `${last.text}；${step}`.length <= 380) { last.text += `；${step}`; last.count++ } else lines.push({ text: step.slice(0, 380), count: 1 })
  }
  const shown = lines.length > 6 ? [...lines.slice(0, 5).map(line => line.text), `……还有 ${lines.slice(5).reduce((sum, line) => sum + line.count, 0)} 步`] : lines.map(line => line.text)
  return [head.slice(0, 400), ...shown, ...(reason ? [`理由（Agent 说的）：${String(reason).slice(0, 380)}`] : [])].slice(0, 8)
}

/**
 * One computer's library: its copy of the document.
 *
 * @param {{ file: string, device: () => string, now?: () => number, log?: (line: string) => void }} options
 */
export class FlowLibrary {
  constructor({ file, device, now = Date.now, log = () => {} }) {
    Object.assign(this, { file, device, now, log })
    this.listeners = new Set()
    this.doc = this.load()
  }

  load() {
    let saved
    try { saved = JSON.parse(readFileSync(this.file, 'utf8')) } catch { saved = emptyDoc() }
    return mergeDocs(emptyDoc(), saved?.version === 1 ? saved : emptyDoc()).doc
  }
  save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    writeFileAtomic(this.file, JSON.stringify(this.doc, null, 1) + '\n', 0o600)
    for (const listener of this.listeners) { try { listener() } catch { /* a listener must not break saving */ } }
  }
  onChange(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }

  merge(incoming) {
    const { doc, changed, rejected } = mergeDocs(this.doc, incoming)
    if (rejected) this.log(`flows: ${rejected} malformed change(s) not taken`)
    if (changed) { this.doc = doc; this.save() }
    return { changed, rejected }
  }

  /** A flow in effect: by its ID, or by its name (case and spaces aside). */
  find(idOrName) {
    const key = String(idOrName ?? '').trim()
    const live = liveFlows(this.doc)
    return live.find(entry => entry.id === key) ?? live.find(entry => entry.flow.name.toLowerCase() === key.toLowerCase())
  }

  /** An Agent's proposal (the person decides): { kind: add, flow } | { kind: edit, id, flow } | { kind: remove, id }. */
  propose({ change, reason, by, from }) {
    const kind = change?.kind
    if (!['add', 'edit', 'remove'].includes(kind)) throw invalid('change.kind is add, edit or remove')
    const target = kind === 'add' ? undefined : this.find(change.id)
    if (kind !== 'add' && !target) throw invalid(`No flow ${change.id} in the library`)
    if (kind === 'add' && liveFlows(this.doc).length >= LIMITS.flows) throw invalid(`The library holds at most ${LIMITS.flows} flows`, 'LIMIT_REACHED')
    const flow = kind === 'remove' ? target.flow : checkLibraryFlow(change.flow)
    if (Object.keys(this.doc.proposals).length >= LIMITS.proposals) throw invalid('Too many proposals wait for the person; ask them to look at the 权限 page on the web first', 'LIMIT_REACHED')
    const proposal = { id: randomUUID().replaceAll('-', ''), by: String(by ?? 'Agent').slice(0, 80), from: String(from ?? '').slice(0, 80), at: this.now(),
      reason: String(reason ?? '').slice(0, 300), change: { kind, ...(target ? { id: target.id } : {}), flow } }
    this.doc = { ...this.doc, proposals: { ...this.doc.proposals, [proposal.id]: proposal } }
    this.save()
    return proposal
  }

  /** A change made here (a proposal the person allowed): { id?, flow, remove?, proposal? }. */
  apply({ id, flow, remove = false, proposal }) {
    const current = id ? this.doc.flows[id] : undefined
    if (id && !current) throw invalid(`No flow ${id}`)
    const checked = remove ? current.flow : checkLibraryFlow(flow)
    const entry = { id: id ?? randomUUID().replaceAll('-', '').slice(0, 24), flow: checked, version: (current?.version ?? 0) + 1,
      updatedAt: Math.max(this.now(), (current?.updatedAt ?? 0) + 1), ...(remove ? { deleted: true } : {}), ...(proposal ? { proposal } : {}), by: String(this.device() ?? '').slice(0, 64) }
    this.doc = { ...this.doc, flows: { ...this.doc.flows, [entry.id]: entry } }
    this.save()
    return entry
  }

  /** The person decides a proposal: allowed (applied here) or refused. */
  decide(proposalId, approve) {
    const proposal = this.doc.proposals[proposalId]
    if (!proposal) throw invalid('That proposal was decided already or does not exist', 'NOT_FOUND')
    let entry
    if (approve) {
      const { kind, id, flow } = proposal.change
      entry = this.apply({ ...(kind === 'add' ? {} : { id }), flow, remove: kind === 'remove', proposal: proposalId })
    }
    const { [proposalId]: _gone, ...proposals } = this.doc.proposals
    this.doc = { ...this.doc, proposals, decided: { ...this.doc.decided, [proposalId]: { at: this.now(), outcome: approve ? 'approved' : 'rejected' } } }
    this.save()
    return { outcome: approve ? 'approved' : 'rejected', ...(entry ? { entry } : {}) }
  }

  /**
   * What an Agent learnt about a site (站点记忆), in effect at once: a note (forget: drop the notes that contain it),
   * the pace it wants (null: no longer). { host, note?, forget?, pace? } → the site.
   */
  remember({ host, note, forget, pace }) {
    const key = siteOf(host)
    const current = this.doc.sites[key] ?? { host: key, notes: [] }
    let notes = [...current.notes]
    if (forget !== undefined) notes = notes.filter(text => !text.includes(String(forget)))
    if (note !== undefined) {
      const text = String(note).trim()
      if (!text || text.length > LIMITS.note) throw invalid(`A site note is 1–${LIMITS.note} characters`)
      if (looksSecret(text)) throw invalid('Site notes hold no passwords, codes, keys or tokens', 'SECRET_LIKE')
      notes = [...notes.filter(existing => existing !== text), text].slice(-LIMITS.notes)
    }
    if (pace !== undefined && pace !== null && !['human', 'fast'].includes(pace)) throw invalid('pace is human, fast or null')
    if (!this.doc.sites[key] && Object.keys(this.doc.sites).length >= LIMITS.sites) throw invalid(`Site memory holds at most ${LIMITS.sites} sites`, 'LIMIT_REACHED')
    const { pace: _old, ...rest } = current
    const site = { ...rest, notes, ...(pace === undefined ? (current.pace ? { pace: current.pace } : {}) : pace ? { pace } : {}), updatedAt: Math.max(this.now(), (current.updatedAt ?? 0) + 1), by: String(this.device() ?? '').slice(0, 64) }
    this.doc = { ...this.doc, sites: { ...this.doc.sites, [key]: site } }
    this.save()
    return site
  }

  /** The notes of a site and of the sites it is under (kyfw.12306.cn: 12306.cn too). */
  sitesFor(host) {
    const name = String(host ?? '').toLowerCase()
    return Object.values(this.doc.sites).filter(site => name === site.host || name.endsWith(`.${site.host}`))
  }
}

/** Where a computer keeps the library of one account (server and account): <home>/flows/<hash>.json. */
export function flowsFile(home, server, account) {
  const scope = createHash('sha256').update(JSON.stringify([server ?? '', account ?? ''])).digest('hex').slice(0, 24)
  return join(home, 'flows', `${scope}.json`)
}
