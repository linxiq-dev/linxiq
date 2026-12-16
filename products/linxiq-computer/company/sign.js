/**
 * The owner's signing key on this computer (linxiq-remote docs/ai-team/design.md 6): an Ed25519 key of its own, apart from
 * the device's identity key, sealed like the vault key here. A company that is brought back on this computer registers it,
 * for the old computer may have had the only one.
 */
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

/** @param {{ file: string, seal: (bytes: Buffer) => Promise<object>, label: () => string }} options */
export function createSigner({ file, seal, label }) {
  return {
    async signer() {
      if (!existsSync(file)) {
        const made = generateKeyPairSync('ed25519')
        writeFileAtomic(file, JSON.stringify({ version: 1, publicKey: made.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), key: await seal(made.privateKey.export({ format: 'der', type: 'pkcs8' })) }) + '\n', 0o600)
      }
      return { kind: 'device', publicKey: JSON.parse(readFileSync(file, 'utf8')).publicKey, label: String(label()).slice(0, 60) || '灵栖' }
    },
  }
}
