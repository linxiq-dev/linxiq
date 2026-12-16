/**
 * The keys of a company (docs/ai-team/plan.md 八): the company's own one, which opens everything it has written, is kept
 * twice. On the computer it lives on, sealed for the identity linxiq runs as there (vault.js localKeeper: Windows' DPAPI
 * for the service's account, the Mac's Secure Enclave), so that it starts by itself after a restart with nobody signed in.
 * And in the owner's vault, as an entry of linxiq itself (`company.<id>`): what Agents can list and use is the vault's
 * `secrets` alone (vault-secrets.js), and a note of the vault's other entries goes to nobody.
 *
 * The person's signing key (sign.js) is sealed here the same way.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'

export const newCompanyKey = () => randomBytes(32)
export const entryOf = company => `company.${company}`
const b64u = bytes => Buffer.from(bytes).toString('base64url')

/**
 * @param {{ keeper: ReturnType<typeof import('../vault.js').localKeeper>, vault: () => import('../vault.js').AccountVault }} options
 */
export function createCompanyKeys({ keeper, vault }) {
  return {
    async seal(bytes) { return keeper.keep(Buffer.from(bytes)) },
    async unseal(kept) { return keeper.take(kept) },
    /** Whether the person's vault can take a company's key here: { ready, enabled }. */
    async vault() { const { enabled = false, open = false } = await vault().status(); return { ready: enabled && open, enabled } },
    /** Into the vault, beside an older one that may still be needed for a backup made with it. */
    async save(company, { key, name, at = Date.now() }) {
      await vault().update(entryOf(company), before => {
        const text = b64u(key)
        if (before?.key === text) return { ...before, name }
        return { version: 1, company, name, key: text, at, ...(before?.key ? { before: [{ key: before.key, at: before.at }, ...(before.before ?? [])].slice(0, 5) } : {}) }
      })
    },
    /** → { key, name, before } as bytes, or undefined where the vault has none. */
    async load(company) {
      const { value } = await vault().read(entryOf(company))
      return value?.key ? { name: value.name, key: Buffer.from(value.key, 'base64url'), before: (value.before ?? []).map(one => Buffer.from(one.key, 'base64url')) } : undefined
    },
    /** The company is closed for good: emptied (the vault keeps no keys of what is gone). */
    async forget(company) { await vault().update(entryOf(company), before => before && { version: 1, company, closed: true }) },
  }
}

// --- The company's name, as the Server keeps it: sealed like a box of the vault, with a key made from the company's -----

const nameKey = key => Buffer.from(hkdfSync('sha256', key, '', 'linxiq company label v1', 32))
export function sealLabel(key, company, name) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', nameKey(key), iv).setAAD(Buffer.from(company))
  return { iv: b64u(iv), ct: b64u(Buffer.concat([cipher.update(name, 'utf8'), cipher.final(), cipher.getAuthTag()])) }
}
/** The name, or undefined with another key. */
export function openLabel(key, company, label) {
  try {
    const bytes = Buffer.from(label.ct, 'base64url'), open = createDecipheriv('aes-256-gcm', nameKey(key), Buffer.from(label.iv, 'base64url')).setAAD(Buffer.from(company)).setAuthTag(bytes.subarray(-16))
    return Buffer.concat([open.update(bytes.subarray(0, -16)), open.final()]).toString('utf8')
  } catch { return undefined }
}

/** The folder of one account's companies: which account it is does not stand in its name. */
export const accountFolder = (server, account) => createHash('sha256').update(JSON.stringify([server, String(account).trim().toLowerCase()])).digest('hex').slice(0, 20)
