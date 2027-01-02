/** Build once from the checked-out candidate; tests can share only a verified snapshot.
 * CLI: node scripts/test-runtime-proof.mjs <new directory>
 * Without LINXIQ_TEST_RUNTIME_PROOF, each standalone test builds as before.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const entries = ['linxiq.mjs','linxiq-agent-keeper.mjs','linxiq-vault-guard.mjs','linxiq-storage-user.mjs','preview','skills','canvas','terminal','adapters']
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const fileHash = file => digest(readFileSync(file))

function identity(checkout) {
  const git = args => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim()
  git(['diff', '--quiet', 'HEAD', '--'])
  const sdk = JSON.parse(readFileSync(join(checkout, 'sdk-files.json'), 'utf8'))
  return {
    commit: git(['rev-parse', 'HEAD']),
    sdkLock: fileHash(join(checkout, 'sdk-lock.json')),
    sdk: digest(JSON.stringify(sdk.files.map(file => [file, fileHash(join(checkout, file))]))),
    lockfile: fileHash(join(checkout, 'pnpm-lock.yaml')),
    server: process.env.LINXIQ_DEFAULT_SERVER || 'http://127.0.0.1:8080',
    catalog: process.env.LINXIQ_PLUGIN_CATALOG ? fileHash(process.env.LINXIQ_PLUGIN_CATALOG) : null,
  }
}
function hashes(directory) {
  const rows = []
  function walk(file) {
    const stats = lstatSync(file)
    assert.ok(stats.isDirectory() || stats.isFile(), 'runtime fixture must not contain links or special files')
    if (stats.isDirectory()) for (const name of readdirSync(file).sort()) walk(join(file, name))
    else rows.push([relative(directory, file), fileHash(file)])
  }
  for (const name of entries) walk(join(directory, name))
  return rows
}

/** A missing proof does not change standalone test behavior; a stale/tampered proof fails closed. */
export function verifiedTestRuntime(checkout, proof = process.env.LINXIQ_TEST_RUNTIME_PROOF) {
  if (!proof) return null
  const manifest = JSON.parse(readFileSync(proof, 'utf8'))
  assert.deepEqual(manifest.identity, identity(checkout), 'runtime fixture source/SDK/target mismatch')
  const directory = join(dirname(resolve(proof)), 'artifact')
  assert.deepEqual(manifest.files, hashes(directory), 'runtime fixture artifact mismatch')
  return join(directory, 'linxiq.mjs')
}
export function prepareTestRuntime(checkout, directory) {
  const before = identity(checkout)
  mkdirSync(directory, { recursive: false })
  execFileSync(process.execPath, [join(checkout,'products/linxiq-computer/build.mjs')], { cwd: checkout, stdio: 'inherit' })
  assert.deepEqual(identity(checkout), before, 'source changed while preparing the runtime fixture')
  const artifact = join(directory, 'artifact'), source = join(checkout,'.artifacts/linxiq')
  mkdirSync(artifact)
  const files = hashes(source)
  for (const name of entries) cpSync(join(source,name), join(artifact,name), { recursive: true, force: false, errorOnExist: true })
  assert.deepEqual(hashes(artifact), files, 'runtime fixture copy changed')
  const proof = join(directory,'proof.json')
  writeFileSync(proof, JSON.stringify({ identity: before, files }, null, 2) + '\n', { flag: 'wx' })
  return proof
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/test-runtime-proof.mjs <new directory>')
  console.log(prepareTestRuntime(root, resolve(process.argv[2])))
}
