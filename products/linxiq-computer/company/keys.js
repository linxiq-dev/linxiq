/**
 * The keys of the AI companies (linxiq-remote docs/ai-team/plan.md 八): one copy here, sealed for the identity linxiq runs
 * as on this computer (vault.js localKeeper: Windows' DPAPI for the service's account, the Mac's Secure Enclave), so that a
 * company goes on by itself after a restart with nobody signed in; one in the owner's vault, which any of their computers
 * where the vault is open brings the company back with.
 *
 *   here    <folder>/<company>/key.json   { version: 1, doc: sealed }
 *   vault   item company.<id>             the same doc; { version: 1, company, closed: true } once the company is gone
 *   doc     { version: 1, company, key, at, before?: [{ key, at, until }], next?: key }   key: the one in use; before: earlier
 *           ones, for a week more (letters and copies sealed with them may still be about); next: made for a change of
 *           key, written down in both places before anything is sealed with it
 *
 * The vault item is linxiq's own: link_secrets neither lists nor gives it, and where a vault guard keeps the vault
 * (vault-guard.js) reading it takes the person's password or passkey, because an Agent could ask the guard as well as linxiq.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openLabel } from '../../../core/sdk/company-backup/label.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

export const COMPANY_ITEM = /^company\.[0-9a-f-]{36}$/
const itemOf = id => `company.${id}`
const KEPT_MS = 7 * 86_400_000, MOST = 8
const b64u = key => Buffer.from(key).toString('base64url')
const locked = message => Object.assign(new Error(message), { code: 'VAULT_LOCKED' })

/** The folder of one account's companies: which account it is does not stand in its name. */
export const accountFolder = (server, account) => createHash('sha256').update(JSON.stringify([server, String(account).trim().toLowerCase()])).digest('hex').slice(0, 20)
export const newCompanyKey = () => randomBytes(32)

/** The doc after a change: { keep } this key is the one in use (also the end of a change), { next } is to be, { closed } there are none. */
export function changeKeys(doc, { company, keep, next, closed }, now = Date.now()) {
  if (closed) return { version: 1, company, closed: true }
  const was = doc?.version === 1 && !doc.closed ? doc : { version: 1, company }
  // The computer the company is on says which: one left over from a change that was never written down there goes.
  if (next) return was.next === next ? was : { ...was, next }
  if (was.key === keep && was.next === undefined) return was
  // The one just replaced counts from now.
  const before = [...(was.key && was.key !== keep ? [{ key: was.key, at: was.at, until: now + KEPT_MS }] : []), ...(was.before ?? [])].filter(one => one.key !== keep && !(one.until <= now)).slice(0, MOST)
  const { next: pending, before: _before, ...rest } = was
  return { ...rest, key: keep, at: was.key === keep ? was.at : now, ...(before.length ? { before } : {}), ...(pending && pending !== keep ? { next: pending } : {}) }
}
/** The doc's keys as bytes, in the order they are to be tried. */
export const bytesOf = doc => doc ? [doc.key, doc.next, ...(doc.before ?? []).map(one => one.key)].filter(Boolean).map(key => Buffer.from(key, 'base64url')) : []

/**
 * @param {{ folder: () => string, vault: () => object, keeper: object, vaultVersion: () => Promise<number | undefined> }} options
 *   folder: of the companies of the account signed in now; vault: vault.js AccountVault or GuardVault; keeper: localKeeper
 */
export function createCompanyKeys({ folder, vault, keeper, vaultVersion }) {
  const known = new Map(), fileOf = id => join(folder(), id, 'key.json')
  async function here(id) {
    const file = fileOf(id)
    if (known.has(file)) return known.get(file)
    if (!existsSync(file)) return undefined
    let doc
    // Sealed for an identity this computer no longer has, or spoilt: as good as none, and the vault has the same (home.js).
    try { doc = JSON.parse((await keeper.take(JSON.parse(readFileSync(file, 'utf8')).doc)).toString('utf8')) } catch { return undefined }
    known.set(file, doc)
    return doc
  }
  async function openVault(why) {
    const open = vault()
    await open.ready?.()
    if (!open.isOpen()) throw locked(why)
    return open
  }
  async function inVault(id, what) {
    const open = await openVault('先在灵栖设备窗口的「保险箱」页打开保险箱：公司的钥匙要在里面存一份，电脑坏了才找得回来')
    if (open.changeCompanyKeys) await open.changeCompanyKeys(itemOf(id), what); else await open.update(itemOf(id), doc => changeKeys(doc, what))
  }
  async function change(id, what, { given = false } = {}) {
    const file = fileOf(id), before = await here(id)
    what = { ...what, company: id }
    // The vault first: a key that only this computer had would be lost with it.
    if (!given) await inVault(id, what)
    const doc = changeKeys(before, what)
    if (doc !== before) {
      await keeper.prepare?.(join(folder(), id))
      writeFileAtomic(file, JSON.stringify({ version: 1, doc: await keeper.keep(Buffer.from(JSON.stringify(doc))) }), 0o600)
      known.set(file, doc)
    }
    return doc
  }
  /** What the person typed to open the guard's copy, by company; while that one is being brought here, in memory only. */
  const confirmed = new Map()
  return {
    list: async id => bytesOf(await here(id)),
    async recover(id) {
      const open = await openVault('这台电脑上的保险箱没打开：先在灵栖设备窗口的「保险箱」页打开，公司的钥匙在里面')
      return bytesOf(open.companyKeys ? await open.companyKeys(itemOf(id), confirmed.get(id)) : (await open.read(itemOf(id))).value)
    },
    /** given: the computer where the person is has put it into the vault; here it may not be open. */
    keep: (id, key, options) => change(id, { keep: b64u(key) }, options),
    done: (id, key) => change(id, { keep: b64u(key) }),
    async next(id) { const made = (await here(id))?.next ?? b64u(randomBytes(32)); return Buffer.from((await change(id, { next: made })).next, 'base64url') },
    async forget(id) { const file = fileOf(id); known.delete(file); rmSync(file, { force: true }) },
    /** In the vault alone: the key of a company that is about to be opened on one of the person's computers; and none any more. */
    give: (id, key) => inVault(id, { company: id, keep: b64u(key) }),
    erase: id => inVault(id, { company: id, closed: true }),
    /** A name the Server has sealed, opened with whatever of its key can be used here; null: none of it can. */
    async label(id, label) {
      const open = vault(), all = [...bytesOf(await here(id).catch(() => undefined))]
      if (!open.companyLabel && open.isOpen?.() !== false) all.push(...bytesOf((await open.read(itemOf(id)).catch(() => ({})))?.value))
      for (const key of all) try { return openLabel(key, id, label) } catch { /* another key */ }
      return await open.companyLabel?.(itemOf(id), label).catch(() => null) ?? null
    },
    /** Whether the person's vault can take a company's key here: { ready, enabled }. */
    async state() { const { enabled = false, open = false } = await vault().status(); return { ready: enabled && open, enabled } },
    /** Reading the keys out of the vault takes the person themselves here (the Mac's vault guard). */
    guarded: () => Boolean(vault().companyKeys),
    stamp: () => vaultVersion().catch(() => undefined),
    async confirmedWith(id, confirm, run) { if (confirm) confirmed.set(id, confirm); try { return await run() } finally { if (confirmed.get(id) === confirm) confirmed.delete(id) } },
  }
}
