/**
 * The person's signature (docs/ai-team/design.md 6): what only a person may decide is signed on their own computer, with
 * a key that does nothing else. It is asked for by linxiq's own window alone (window.js) and by its notes: an Agent's
 * requests come over other ways, and its mouse does not reach these windows (own-ui.js). Agents that may do everything a
 * person can on this computer could read the key file where nothing seals it; those kept in their folder cannot.
 *
 * Also the other end: is an approval signed by one of the company's signers (the host's verify).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { canonical } from '../../../core/sdk/company/canonical.js'
import { companyError } from './service.js'

const sha256 = text => createHash('sha256').update(text).digest()
const bytes = text => { if (typeof text !== 'string' || !/^[\w-]{1,8192}$/.test(text)) throw new Error('not base64url'); return Buffer.from(text, 'base64url') }

/**
 * @param {{ file: string, seal: (bytes: Buffer) => Promise<object>, unseal: (kept: object) => Promise<Buffer>, label: () => string }} options
 *   file: where this computer keeps the account's signing key
 */
export function createSigner({ file, seal, unseal, label }) {
  let loading
  const pair = () => loading ??= (async () => {
    if (existsSync(file)) {
      const kept = JSON.parse(readFileSync(file, 'utf8'))
      return { publicKey: kept.publicKey, privateKey: createPrivateKey({ key: await unseal(kept.key), format: 'der', type: 'pkcs8' }) }
    }
    const made = generateKeyPairSync('ed25519')
    const publicKey = made.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
    writeFileAtomic(file, JSON.stringify({ version: 1, publicKey, key: await seal(made.privateKey.export({ format: 'der', type: 'pkcs8' })) }) + '\n', 0o600)
    return { publicKey, privateKey: made.privateKey }
  })().catch(error => { loading = undefined; throw error })
  return {
    async signer() { return { kind: 'device', publicKey: (await pair()).publicKey, label: String(label()).slice(0, 60) || '灵栖' } },
    /**
     * Signs what the person has just read. `signers`: the company's (company.get). Refuses where the text shown is not the
     * one the payload is about, where it is for another company than the one the person is looking at, and where this
     * computer is not registered.
     */
    async sign({ company, payload, shown }, signers) {
      const { publicKey, privateKey } = await pair()
      if (!payload || company !== undefined && payload.company !== company || payload.shown !== sha256(String(shown ?? '')).toString('hex')) throw companyError('APPROVAL_BAD', '看到的内容和要签的不一样，没有签')
      const mine = signers.find(one => one.kind === 'device' && one.publicKey === publicKey && one.state === 'active')
      if (!mine) throw companyError('NO_SIGNER', '这台电脑还没登记，不能替你签名。先在公司设置里登记它')
      return { payload, signer: mine.id, sig: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64url') }
    },
  }
}

const PRESENT_AND_VERIFIED = 0x01 | 0x04
/** origin: the web console's, where passkeys are used. → { ok, user, signer } or { ok: false, why }; never throws. */
export function verifyApproval({ approval, signers }, origin) {
  const signer = signers.find(one => one.id === approval?.signer)
  if (!signer) return { ok: false, why: 'no such signer' }
  try {
    const key = createPublicKey({ key: bytes(signer.publicKey), type: 'spki', format: 'der' }), payload = canonical(approval.payload)
    const good = signer.kind === 'passkey' ? passkey(key, payload, approval.sig, origin) : key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(payload), key, bytes(approval.sig))
    return good ? { ok: true, user: signer.user, signer: signer.id } : { ok: false, why: 'bad signature' }
  } catch (error) { return { ok: false, why: error.message } }
}
/** A WebAuthn assertion over the payload's hash, made on our page with the person there. */
function passkey(key, payload, sig, origin) {
  const client = bytes(sig.clientDataJSON), auth = bytes(sig.authenticatorData), said = JSON.parse(client.toString('utf8'))
  if (!origin || said.type !== 'webauthn.get' || said.challenge !== sha256(payload).toString('base64url') || said.origin !== origin || said.crossOrigin === true) return false
  if (auth.length < 37 || !auth.subarray(0, 32).equals(sha256(new URL(origin).hostname)) || (auth[32] & PRESENT_AND_VERIFIED) !== PRESENT_AND_VERIFIED) return false
  return ['ec', 'rsa', 'ed25519'].includes(key.asymmetricKeyType) && verify(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', Buffer.concat([auth, sha256(client)]), key, bytes(sig.signature))
}
