import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createPublicKey } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalJson, RELEASE_KEYS, verifyDetached, verifyReleaseManifest } from '../products/linxiq-computer/release-keys.js'

const script = fileURLToPath(new URL('../scripts/sign-release.mjs', import.meta.url))
const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', env: {} })

test('the built-in release keys are two distinct Ed25519 keys', () => {
  assert.equal(RELEASE_KEYS.length, 2)
  assert.equal(new Set(RELEASE_KEYS.map(key => key.id)).size, 2)
  for (const key of RELEASE_KEYS) assert.equal(createPublicKey({ key: Buffer.from(key.spki, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519')
})

test('canonical JSON: the same bytes whatever the key order, nothing for undefined', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }], u: undefined }), '{"a":[{"c":"x","d":2}],"b":1}')
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }))
})

test('sign-release: a new key is never written over one, manifests and files are signed and checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sign-release-'))
  try {
    const pem = join(dir, 'release.pem')
    const { id, spki } = JSON.parse(run('keygen', pem, 'test-release'))
    assert.equal(id, 'test-release')
    if (process.platform !== 'win32') assert.equal(statSync(pem).mode & 0o777, 0o600)
    assert.throws(() => run('keygen', pem, 'test-release'), /exists/)
    const keys = [{ id, spki }]
    const manifest = join(dir, 'release-0.10.23.json')
    writeFileSync(manifest, JSON.stringify({ version: '0.10.23', sha256: 'a'.repeat(64), installer: 'linxiq-setup-0.10.23.exe' }))
    run('json', pem, id, manifest)
    const signed = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.equal(verifyReleaseManifest(signed, keys), true)
    assert.equal(verifyReleaseManifest({ ...signed, version: '0.10.24' }, keys), false)
    assert.equal(verifyReleaseManifest(signed), false, 'not one of the built-in keys')
    // Signing again replaces the signature (no signature over a signature).
    run('json', pem, id, manifest)
    assert.equal(verifyReleaseManifest(JSON.parse(readFileSync(manifest, 'utf8')), keys), true)
    const sums = join(dir, 'SHA256SUMS')
    writeFileSync(sums, `${'b'.repeat(64)}  linxiq-agent-0.10.23.tar.gz\n`)
    run('detached', pem, id, sums)
    const sig = JSON.parse(readFileSync(`${sums}.sig`, 'utf8'))
    assert.equal(verifyDetached(readFileSync(sums), sig, keys), true)
    assert.equal(verifyDetached(Buffer.from(readFileSync(sums, 'utf8').replace('b', 'c')), sig, keys), false)
    // verify uses the built-in keys: these test signatures are not theirs.
    assert.throws(() => run('verify', manifest, sums), error => error.status === 1 && /BAD .*release-0\.10\.23\.json/.test(error.stdout) && /BAD .*SHA256SUMS/.test(error.stdout))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
