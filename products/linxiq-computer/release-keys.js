/**
 * The keys a release must be signed with before this linxiq installs it (a Windows installer's release.json, the
 * Agent package's SHA256SUMS): a server that serves something else — taken over, or a copy of it — gets nothing
 * installed. The private keys are on the computer that publishes (scripts/sign-release.mjs), never on a server.
 * Two keys: the one releases are signed with, and a spare kept apart, so a lost key never leaves computers that can
 * no longer be updated. A Mac's update is checked by its code signature instead (self-update.js).
 *
 *   signature  { key: <id>, ed25519: <base64> } over the manifest's canonical JSON without "signature", or a
 *              detached file's bytes
 */
import { createPublicKey, verify } from 'node:crypto'

export const RELEASE_KEYS = [
  { id: 'linxiq-release-2026a', spki: 'MCowBQYDK2VwAyEAcOKdyuwoD+/eJuQcJs4ScV+uv9tcrfIPPvVXn8IkTxg=' },
  { id: 'linxiq-release-2026b', spki: 'MCowBQYDK2VwAyEADDC8DmddqaS79MCTVmzXK7nukwlwb7n8sIEKov/W0tE=' },
]

/** JSON with every object's keys in order and no spaces (undefined left out, as JSON does): the same bytes whoever wrote the file. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

const publicKeys = new Map()
function publicKey(entry) {
  if (!publicKeys.has(entry.spki)) {
    try { publicKeys.set(entry.spki, createPublicKey({ key: Buffer.from(entry.spki, 'base64'), format: 'der', type: 'spki' })) }
    catch { publicKeys.set(entry.spki, null) }
  }
  return publicKeys.get(entry.spki)
}

/** Whether bytes carry a valid signature by one of the keys. */
export function verifySigned(bytes, signature, keys = RELEASE_KEYS) {
  if (!signature || typeof signature.key !== 'string' || typeof signature.ed25519 !== 'string') return false
  const entry = keys.find(item => item.id === signature.key)
  const key = entry && publicKey(entry)
  if (!key || key.asymmetricKeyType !== 'ed25519') return false
  try { return verify(null, Buffer.from(bytes), key, Buffer.from(signature.ed25519, 'base64')) } catch { return false }
}

/** A release manifest (release.json) signed as a whole, its "signature" left out. */
export function verifyReleaseManifest(manifest, keys = RELEASE_KEYS) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false
  const { signature, ...rest } = manifest
  return verifySigned(Buffer.from(canonicalJson(rest)), signature, keys)
}

/** A file and its detached signature (<file>.sig). */
export const verifyDetached = (bytes, signature, keys = RELEASE_KEYS) => verifySigned(bytes, signature, keys)
