/**
 * The keys of the AI companies (linxiq-remote docs/ai-team/plan.md 八): one copy here, sealed the way this computer keeps
 * its vault key, so that a company goes on by itself after a restart; one in the owner's vault, which any of their
 * computers where the vault is open brings the company back with.
 *
 *   here    <folder>/<company>/key.json   { version: 1, doc: sealed }
 *   vault   item company.<id>             the same doc
 *   doc     { version: 1, company, key, at, before?: [{ key, at, until }], next?: key }   key: the one in use; before: earlier
 *           ones, for a week more (letters and copies sealed with them may still be about); next: made for a change of
 *           key, written down in both places before anything is sealed with it
 *
 * The vault item is linxiq's own: link_secrets neither lists nor gives it, and where a vault guard keeps the vault
 * (vault-guard.js) reading it takes the person's password or passkey, because an Agent could ask the guard as well as linxiq.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openLabel } from '../../../core/sdk/company-backup/label.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

export const COMPANY_ITEM = /^company\.[0-9a-f-]{36}$/
const itemOf = id => `company.${id}`
const KEPT_MS = 7 * 86_400_000, MOST = 8
const b64u = key => Buffer.from(key).toString('base64url')

/** The doc after a change: { keep } this key is the one in use (also the end of a change), { next } is to be. */
export function changeKeys(doc, { company, keep, next }, now = Date.now()) {
  const was = doc?.version === 1 ? doc : { version: 1, company }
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
 * @param {{ folder: string, vault: () => object, keeper: object, vaultVersion: () => Promise<number | undefined> }} options
 *   vault: vault.js AccountVault or GuardVault; keeper: localKeeper
 */
export function createKeysHere({ folder, vault, keeper, vaultVersion }) {
  const known = new Map(), fileOf = id => join(folder, id, 'key.json')
  async function here(id) {
    if (known.has(id)) return known.get(id)
    if (!existsSync(fileOf(id))) return undefined
    const doc = JSON.parse((await keeper.take(JSON.parse(readFileSync(fileOf(id), 'utf8')).doc)).toString('utf8'))
    known.set(id, doc)
    return doc
  }
  async function change(id, what) {
    const open = vault()
    await open.ready?.()
    if (!open.isOpen()) throw Object.assign(new Error('先在灵栖设备窗口的「保险箱」页打开保险箱：公司的钥匙要在里面存一份，电脑坏了才找得回来'), { code: 'VAULT_LOCKED' })
    const before = await here(id)
    what = { ...what, company: id }
    // The vault first: a key that only this computer had would be lost with it.
    if (open.changeCompanyKeys) await open.changeCompanyKeys(itemOf(id), what); else await open.update(itemOf(id), doc => changeKeys(doc, what))
    const doc = changeKeys(before, what)
    if (doc !== before) {
      await keeper.prepare?.(join(folder, id))
      writeFileAtomic(fileOf(id), JSON.stringify({ version: 1, doc: await keeper.keep(Buffer.from(JSON.stringify(doc))) }), 0o600)
      known.set(id, doc)
    }
    return doc
  }
  /** What the person typed to open the guard's copy; for the restore that is under way, in memory only. */
  let confirmed
  return {
    list: async id => bytesOf(await here(id)),
    async recover(id) {
      const open = vault()
      await open.ready?.()
      if (!open.isOpen()) throw Object.assign(new Error('这台电脑上的保险箱没打开：先在灵栖设备窗口的「保险箱」页打开，公司的钥匙在里面'), { code: 'VAULT_LOCKED' })
      return bytesOf(open.companyKeys ? await open.companyKeys(itemOf(id), confirmed) : (await open.read(itemOf(id))).value)
    },
    keep: (id, key) => change(id, { keep: b64u(key) }),
    done: (id, key) => change(id, { keep: b64u(key) }),
    async next(id) { const made = (await here(id))?.next ?? b64u(randomBytes(32)); return Buffer.from((await change(id, { next: made })).next, 'base64url') },
    async forget(id) { known.delete(id); rmSync(fileOf(id), { force: true }) },
    /** A name the Server has sealed, opened with whatever of its key can be used here; null: none of it can. */
    async label(id, label) {
      const open = vault(), all = [...bytesOf(await here(id))]
      if (!open.companyLabel) all.push(...bytesOf(open.isOpen() ? (await open.read(itemOf(id)).catch(() => ({}))).value : undefined))
      for (const key of all) try { return openLabel(key, id, label) } catch { /* another key */ }
      return await open.companyLabel?.(itemOf(id), label).catch(() => null) ?? null
    },
    stamp: () => vaultVersion().catch(() => undefined),
    async confirmedWith(confirm, run) { confirmed = confirm; try { return await run() } finally { confirmed = undefined } },
  }
}
