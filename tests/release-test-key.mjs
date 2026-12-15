// A release key made for a test (never a real one): the entry for createAutoUpdate's releaseKeys, and signing with it.
import { generateKeyPairSync, sign } from 'node:crypto'
import { canonicalJson } from '../products/linxiq-computer/release-keys.js'

export function testReleaseKey(id = 'test-release') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const signature = bytes => ({ key: id, ed25519: sign(null, Buffer.from(bytes), privateKey).toString('base64') })
  return {
    keys: [{ id, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }],
    signManifest: manifest => ({ ...manifest, signature: signature(canonicalJson(manifest)) }),
    signDetached: bytes => JSON.stringify(signature(bytes)),
  }
}
