/**
 * The account's usage conventions (使用约定, 2026-12-07): what the person wants Agents to know — which computer or
 * browser for which task, what each computer is for, general preferences. Every linxiq computer of the account keeps a
 * copy and they sync over the end-to-end links (the Server relays ciphertext only); an Agent reads them from any
 * online computer.
 *
 * Only the person changes them. Every change carries an approval: a signature by the approval key of the computer
 * where the person confirmed it (macOS: a Secure Enclave P-256 key that signs only after Touch ID or the login password;
 * Windows: a Windows Hello RSA key that signs only after PIN, fingerprint or face). The signed bytes are what the
 * person was shown. A computer takes an entry only with a
 * valid signature by a key it trusts; keys are learned from each computer's own description over its end-to-end link
 * (never from a synced document) and pinned by computer: a key that changes is not taken.
 *
 *   doc    { version: 1, entries: { id → entry }, proposals: { id → proposal }, decided: { proposal id → { at, outcome } } }
 *   entry  { id, scope, text, updatedAt, deleted?, proposal?, approval: { key, device, sig } }
 *   scope  general | task | computer:<computer> | browser:<computer>/<browser>
 *   proposal { id, by, from, at, reason, change: { kind: add | edit | remove, id?, scope?, text? } }   (an Agent's; unsigned)
 */
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const LIMITS = { text: 300, entries: 200, proposals: 50, decided: 500 }
const SCOPE = /^(?:general|task|computer:[^\n/]{1,64}|browser:[^\n/]{1,64}\/[^\n]{1,64})$/
export const SCOPE_NAMES = { general: '通用偏好', task: '任务去哪', computer: '电脑', browser: '浏览器' }

const invalid = (message, code = 'INVALID_ARGUMENT') => Object.assign(new Error(message), { code })

/** Content that looks like a secret: a password or code given with its label, a long key or token, a card number. */
const SECRET = [
  /(?:password|passwd|pwd|密码|口令|验证码|动态码|token|secret|api[_ -]?key|私钥|助记词)\s*(?:是|为|[:：=])\s*\S{3,}/i,
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abpr])[-_][A-Za-z0-9_-]{12,}/,
  /[A-Za-z0-9+_-]{40,}/,
  /(?<!\d)\d{4}(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,3})?(?!\d)/,
]

/** Whether a text looks like it holds a secret (SECRET): conventions and feedback (feedback-tool.js) refuse it. */
export const looksSecret = text => SECRET.some(pattern => pattern.test(text))

/** A scope and a text the person could approve: within the limits, and nothing that looks like a secret. */
export function checkEntry({ scope, text }) {
  if (typeof scope !== 'string' || !SCOPE.test(scope)) throw invalid('scope is general, task, computer:<computer> or browser:<computer>/<browser>')
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean || [...clean].length > LIMITS.text) throw invalid(`A convention is 1–${LIMITS.text} characters`)
  if (looksSecret(clean)) throw invalid('Conventions hold no passwords, codes, keys, tokens or card numbers', 'SECRET_LIKE')
  return { scope, text: clean }
}

/** The bytes an approval signs (the person was shown these): one entry as it will be. */
export const approvalText = entry => JSON.stringify({ v: 1, id: entry.id, scope: entry.scope, text: entry.text, deleted: entry.deleted === true, updatedAt: entry.updatedAt, proposal: entry.proposal ?? null })

/**
 * An approval key: a P-256 public key (X9.63, uncompressed, hex: a Mac's Secure Enclave) or an RSA one
 * (`rsa:` + SubjectPublicKeyInfo, base64url: Windows Hello).
 */
const P256 = /^04[0-9a-f]{128}$/i, RSA = /^rsa:[A-Za-z0-9_-]{200,1100}$/
export const validKey = key => typeof key === 'string' && (P256.test(key) || RSA.test(key))
const keyBytes = key => P256.test(key) ? Buffer.from(key, 'hex') : Buffer.from(key.slice(4), 'base64url')

/** An approval key's ID: the first 16 hex of the SHA-256 of its public key's bytes. */
export const keyIdOf = key => createHash('sha256').update(keyBytes(key)).digest('hex').slice(0, 16)

function publicKey(key) {
  if (RSA.test(key)) return createPublicKey({ key: keyBytes(key), format: 'der', type: 'spki' })
  const point = keyBytes(key)
  if (point.length !== 65 || point[0] !== 4) throw new Error('not an uncompressed P-256 point')
  return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' })
}

/**
 * Whether an entry's approval is a valid signature by `key` over approvalText: P-256 (IEEE P1363) or RSA PKCS#1 v1.5,
 * both over SHA-256, as hex.
 */
export function signedBy(entry, key) {
  try {
    const sig = Buffer.from(String(entry?.approval?.sig ?? ''), 'hex'), data = Buffer.from(approvalText(entry))
    if (RSA.test(key)) return sig.length >= 256 && sig.length <= 512 && verifySignature('sha256', data, publicKey(key), sig)
    return sig.length === 64 && verifySignature('sha256', data, { key: publicKey(key), dsaEncoding: 'ieee-p1363' }, sig)
  } catch { return false }
}

export const emptyDoc = () => ({ version: 1, entries: {}, proposals: {}, decided: {} })

/** A well-formed entry (signature not checked here). */
function entryShape(entry) {
  return entry && typeof entry.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(entry.id) && typeof entry.scope === 'string' && typeof entry.text === 'string'
    && Number.isSafeInteger(entry.updatedAt) && typeof entry.approval?.key === 'string' && typeof entry.approval?.sig === 'string'
}

function proposalShape(proposal) {
  const change = proposal?.change
  return proposal && typeof proposal.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(proposal.id) && Number.isSafeInteger(proposal.at)
    && change && ['add', 'edit', 'remove'].includes(change.kind)
}

/**
 * Merge `incoming` into `local`: for each entry the later change (updatedAt; a tie by signature) among those whose
 * approval is valid by a trusted key (`trusted(keyId)` → the key, or undefined); proposals by ID unless decided.
 * Returns { doc, changed, rejected (entries not taken: unsigned, signed by an unknown key, or invalid) }.
 */
export function mergeDocs(local, incoming, trusted) {
  const doc = { version: 1, entries: { ...local.entries }, proposals: { ...local.proposals }, decided: { ...local.decided } }
  let changed = false, rejected = 0
  for (const entry of Object.values(incoming?.entries ?? {})) {
    if (!entryShape(entry)) { rejected++; continue }
    const key = trusted(entry.approval.key)
    if (!key || !signedBy(entry, key)) { rejected++; continue }
    const mine = doc.entries[entry.id]
    if (!mine || entry.updatedAt > mine.updatedAt || (entry.updatedAt === mine.updatedAt && entry.approval.sig > mine.approval.sig)) {
      if (!mine || mine.approval.sig !== entry.approval.sig) { doc.entries[entry.id] = entry; changed = true }
    }
  }
  for (const [id, decision] of Object.entries(incoming?.decided ?? {})) {
    if (!doc.decided[id] && Number.isSafeInteger(decision?.at)) { doc.decided[id] = { at: decision.at, outcome: decision.outcome === 'approved' ? 'approved' : 'rejected' }; changed = true }
  }
  for (const proposal of Object.values(incoming?.proposals ?? {})) {
    if (!proposalShape(proposal) || doc.proposals[proposal.id] || doc.decided[proposal.id]) continue
    doc.proposals[proposal.id] = proposal; changed = true
  }
  for (const id of Object.keys(doc.proposals)) if (doc.decided[id]) { delete doc.proposals[id]; changed = true }
  return { doc: bounded(doc), changed, rejected }
}

/** At most LIMITS.proposals pending proposals and LIMITS.decided decisions (the newest). */
function bounded(doc) {
  const newest = (map, field, limit) => Object.fromEntries(Object.entries(map).sort(([, a], [, b]) => b[field] - a[field]).slice(0, limit))
  return { ...doc, proposals: newest(doc.proposals, 'at', LIMITS.proposals), decided: newest(doc.decided, 'at', LIMITS.decided) }
}

/** The live entries (not deleted), grouped in order: general, task, computer:…, browser:…. */
export function liveEntries(doc) {
  const order = scope => ['general', 'task'].includes(scope) ? (scope === 'general' ? 0 : 1) : scope.startsWith('computer:') ? 2 : 3
  return Object.values(doc.entries).filter(entry => !entry.deleted).sort((a, b) => order(a.scope) - order(b.scope) || a.scope.localeCompare(b.scope) || a.updatedAt - b.updatedAt)
}

/**
 * What an Agent reads first (link_devices): general preferences and which task goes where, within `limit` characters;
 * the purposes of computers and browsers go beside them in the device list (purposes()).
 */
export function summaryFor(doc, limit = 3000) {
  const lines = liveEntries(doc).filter(entry => entry.scope === 'general' || entry.scope === 'task').map(entry => `- ${entry.scope === 'general' ? '通用' : '任务'}：${entry.text}`)
  let text = '', shown = 0
  for (const line of lines) { if (text.length + line.length + 1 > limit) break; text += `${line}\n`; shown++ }
  return { text: text.trimEnd(), more: lines.length - shown }
}

/** Purposes by computer and by browser: { 'computer:HOME-PC': ['…'], 'browser:HOME-PC/Edge': ['…'] }. */
export function purposes(doc) {
  const out = {}
  for (const entry of liveEntries(doc)) if (entry.scope.startsWith('computer:') || entry.scope.startsWith('browser:')) (out[entry.scope] ??= []).push(entry.text)
  return out
}

/**
 * One computer's conventions: its copy of the document, its pinned approval keys and its own signer.
 *
 * @param {{ file: string, keysFile: string, signer?: { key: () => Promise<string | undefined>, sign: (text: string) => Promise<{ key: string, sig: string }> },
 *   device: () => string, now?: () => number, log?: (line: string) => void }} options
 *   signer: this computer's approval key (key: its public key, or none yet — Windows makes it with the first approval;
 *   sign: the public key and the signature, after the person confirmed what they were shown); none where this computer
 *   cannot approve.
 */
export class Conventions {
  constructor({ file, keysFile, signer, device, now = Date.now, log = () => {} }) {
    Object.assign(this, { file, keysFile, signer, device, now, log })
    this.listeners = new Set()
    this.doc = this.load()
  }

  readJson(file, fallback) { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback } }
  writeJson(file, value) { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileAtomic(file, JSON.stringify(value, null, 1) + '\n', 0o600) }

  /** This computer's own approval key, once it signed here (Windows makes it with the first approval). */
  ownKey() { return Object.values(this.keys()).find(item => item.device === `self:${this.device()}`)?.key }

  /** The pinned approval keys: keyId → { key, device, name, at }. */
  keys() { return this.readJson(this.keysFile, {}) }
  trusted = keyId => this.keys()[keyId]?.key

  /** Pin a computer's approval key (from its own description): the first key of a computer stays; another is refused. */
  pin({ device, name, key }) {
    if (!validKey(key) || typeof device !== 'string') return { pinned: false, reason: 'invalid' }
    const keys = this.keys(), keyId = keyIdOf(key)
    if (keys[keyId]) return { pinned: true, keyId }
    const other = Object.entries(keys).find(([, item]) => item.device === device)
    if (other) { this.log(`conventions: ${name ?? device} shows another approval key (${keyId}, pinned ${other[0]}): not taken`); return { pinned: false, reason: 'changed', keyId } }
    keys[keyId] = { key: P256.test(key) ? key.toLowerCase() : key, device, name: typeof name === 'string' ? name.slice(0, 64) : device, at: this.now() }
    this.writeJson(this.keysFile, keys)
    return { pinned: true, keyId, added: true }
  }

  /** The document on disk, keeping only entries whose approval holds (a copy changed outside linxiq loses them). */
  load() {
    const saved = this.readJson(this.file, emptyDoc())
    return mergeDocs(emptyDoc(), saved?.version === 1 ? saved : emptyDoc(), this.trusted).doc
  }

  save() { this.writeJson(this.file, this.doc); for (const listener of this.listeners) { try { listener() } catch { /* a listener must not break saving */ } } }
  onChange(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }

  /** Merge another computer's copy; true when this one changed. */
  merge(incoming) {
    const { doc, changed, rejected } = mergeDocs(this.doc, incoming, this.trusted)
    if (rejected) this.log(`conventions: ${rejected} change(s) without a valid approval were not taken`)
    if (changed) { this.doc = doc; this.save() }
    return { changed, rejected }
  }

  /** An Agent's proposal (the person decides): { kind: add, scope, text } | { kind: edit, id, scope?, text? } | { kind: remove, id }. */
  propose({ change, reason, by, from }) {
    const kind = change?.kind
    if (!['add', 'edit', 'remove'].includes(kind)) throw invalid('change.kind is add, edit or remove')
    const target = kind === 'add' ? undefined : this.doc.entries[change.id]
    if (kind !== 'add' && (!target || target.deleted)) throw invalid(`No convention ${change.id}`)
    const checked = kind === 'remove' ? { scope: target.scope, text: target.text } : checkEntry({ scope: change.scope ?? target?.scope, text: change.text ?? target?.text })
    if (Object.keys(this.doc.proposals).length >= LIMITS.proposals) throw invalid('Too many proposals wait for the person; ask them to look at 使用约定 in linxiq first', 'LIMIT_REACHED')
    const proposal = { id: randomUUID().replaceAll('-', ''), by: String(by ?? 'Agent').slice(0, 80), from: String(from ?? '').slice(0, 80), at: this.now(),
      reason: String(reason ?? '').slice(0, 300), change: { kind, ...(target ? { id: target.id } : {}), ...checked } }
    this.doc = { ...this.doc, proposals: { ...this.doc.proposals, [proposal.id]: proposal } }
    this.save()
    return proposal
  }

  /** A change made and signed here (the person in the tray, or approving a proposal): { id?, scope, text, remove? }. */
  async apply({ id, scope, text, remove = false, proposal }) {
    if (!this.signer) throw invalid('This computer cannot approve conventions (no Touch ID or Windows Hello): approve on one that can, in linxiq 使用约定', 'APPROVAL_UNAVAILABLE')
    const current = id ? this.doc.entries[id] : undefined
    if (id && !current) throw invalid(`No convention ${id}`)
    const checked = remove ? { scope: current.scope, text: current.text } : checkEntry({ scope: scope ?? current?.scope, text: text ?? current?.text })
    const entry = { id: id ?? randomUUID().replaceAll('-', '').slice(0, 24), ...checked, updatedAt: Math.max(this.now(), (current?.updatedAt ?? 0) + 1),
      ...(remove ? { deleted: true } : {}), ...(proposal ? { proposal } : {}) }
    const { key, sig } = await this.signer.sign(approvalText(entry))
    if (!validKey(key)) throw invalid('The approval key gave no valid public key', 'APPROVAL_FAILED')
    const signed = { ...entry, approval: { key: keyIdOf(key), device: this.device(), sig } }
    this.pin({ device: `self:${this.device()}`, name: this.device(), key })
    if (!signedBy(signed, key)) throw invalid('The approval key gave an invalid signature', 'APPROVAL_FAILED')
    this.doc = { ...this.doc, entries: { ...this.doc.entries, [signed.id]: signed } }
    this.save()
    return signed
  }

  /** The person decides a proposal: approve (signed here) or reject. */
  async decide(proposalId, approve) {
    const proposal = this.doc.proposals[proposalId]
    if (!proposal) throw invalid('That proposal was decided already or does not exist', 'NOT_FOUND')
    let entry
    if (approve) {
      const { kind, id, scope, text } = proposal.change
      entry = await this.apply({ ...(kind === 'add' ? {} : { id }), scope, text, remove: kind === 'remove', proposal: proposalId })
    }
    const { [proposalId]: _gone, ...proposals } = this.doc.proposals
    this.doc = { ...this.doc, proposals, decided: { ...this.doc.decided, [proposalId]: { at: this.now(), outcome: approve ? 'approved' : 'rejected' } } }
    this.save()
    return { outcome: approve ? 'approved' : 'rejected', ...(entry ? { entry } : {}) }
  }
}

/** Where a computer keeps the conventions of one account (server and account): <home>/conventions/<hash>.json. */
export function conventionsFiles(home, server, account) {
  const scope = createHash('sha256').update(JSON.stringify([server ?? '', account ?? ''])).digest('hex').slice(0, 24)
  return { file: join(home, 'conventions', `${scope}.json`), keysFile: join(home, 'conventions', `${scope}.keys.json`) }
}
