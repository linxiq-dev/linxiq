#!/usr/bin/env node
/**
 * Release signatures (products/linxiq-computer/release-keys.js checks them before an update is installed). The private
 * keys live on the computer that publishes, never in a repository or on a server.
 *
 *   node scripts/sign-release.mjs keygen <private.pem> <id>        a new Ed25519 key (0600); prints its id and public key
 *   node scripts/sign-release.mjs json <private.pem> <id> <file>…   signs each JSON manifest in place (its "signature")
 *   node scripts/sign-release.mjs detached <private.pem> <id> <file>…   writes <file>.sig for each file's bytes
 *   node scripts/sign-release.mjs verify <file>…                    checks manifests (.json) and files with a .sig beside
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { canonicalJson, verifyDetached, verifyReleaseManifest } from '../products/linxiq-computer/release-keys.js'

const [mode, ...rest] = process.argv.slice(2)
const fail = message => { console.error(message); process.exit(1) }
const ID = /^[a-z0-9][a-z0-9-]{2,40}$/

function privateKey(path) {
  const key = createPrivateKey(readFileSync(path))
  if (key.asymmetricKeyType !== 'ed25519') fail(`${path} is not an Ed25519 key`)
  return key
}
const signature = (key, id, bytes) => ({ key: id, ed25519: sign(null, bytes, key).toString('base64') })

if (mode === 'keygen') {
  const [path, id] = rest
  if (!path || !ID.test(id ?? '')) fail('Usage: sign-release.mjs keygen <private.pem> <id>')
  if (existsSync(path)) fail(`${path} exists: a release key is never overwritten`)
  const { privateKey: secret, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(path, secret.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' })
  console.log(JSON.stringify({ id, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }))
} else if (mode === 'json' || mode === 'detached') {
  const [path, id, ...files] = rest
  if (!path || !ID.test(id ?? '') || !files.length) fail(`Usage: sign-release.mjs ${mode} <private.pem> <id> <file>…`)
  const key = privateKey(path)
  for (const file of files) {
    if (mode === 'json') {
      const { signature: old, ...manifest } = JSON.parse(readFileSync(file, 'utf8'))
      writeFileSync(file, JSON.stringify({ ...manifest, signature: signature(key, id, Buffer.from(canonicalJson(manifest))) }, null, 2) + '\n')
    } else {
      writeFileSync(`${file}.sig`, JSON.stringify(signature(key, id, readFileSync(file))) + '\n')
    }
    console.log(`signed ${file}${mode === 'detached' ? '.sig' : ''} with ${id}`)
  }
} else if (mode === 'verify') {
  let bad = 0
  for (const file of rest) {
    const ok = file.endsWith('.json') ? verifyReleaseManifest(JSON.parse(readFileSync(file, 'utf8')))
      : existsSync(`${file}.sig`) && verifyDetached(readFileSync(file), JSON.parse(readFileSync(`${file}.sig`, 'utf8')))
    console.log(`${ok ? 'ok ' : 'BAD'} ${file}`)
    if (!ok) bad++
  }
  process.exit(bad ? 1 : 0)
} else fail('Usage: sign-release.mjs keygen | json | detached | verify (see the comment at the top)')
