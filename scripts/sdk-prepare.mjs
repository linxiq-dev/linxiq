/** Prepare the pinned Remote SDK at the workspace paths used by the product packagers. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sdk = JSON.parse(readFileSync(join(root, 'sdk-files.json'), 'utf8'))
const lock = JSON.parse(readFileSync(join(root, 'sdk-lock.json'), 'utf8'))
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--archive')) {
  throw new Error('Usage: node scripts/sdk-prepare.mjs [--archive <tgz>]')
}
const stage = mkdtempSync(join(tmpdir(), 'linxiq-remote-sdk-'))
const run = (command, argv, options = {}) => execFileSync(command, argv, { cwd: root, maxBuffer: 32 * 1024 * 1024, ...options })
try {
  if (lock.repository !== 'linxiq-dev/linxiq-remote' || sdk.name !== '@linxiq/remote-sdk' ||
      lock.tag !== `sdk-v${sdk.version}` || lock.asset !== `linxiq-remote-sdk-${sdk.version}.tgz` ||
      !/^[\da-f]{64}$/.test(lock.sha256)) throw new Error('Invalid Remote SDK lock')
  const bundled = join(root, 'vendor', lock.asset)
  const archive = args.length ? resolve(args[1]) : existsSync(bundled) ? bundled : join(stage, lock.asset)
  if (!args.length && archive !== bundled) {
    run('gh', ['release', 'download', lock.tag, '--repo', lock.repository, '--pattern', lock.asset, '--dir', stage],
      { stdio: 'inherit' })
  }
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== lock.sha256) throw new Error('Remote SDK archive checksum mismatch')
  const entries = new Set(run('tar', ['-tzf', archive], { encoding: 'utf8' }).split(/\r?\n/))
  const member = path => run('tar', ['-xOzf', archive, 'package/' + path])
  const pkg = JSON.parse(member('package.json'))
  const archiveSdk = JSON.parse(member('sdk-files.json'))
  if (pkg.name !== sdk.name || pkg.version !== sdk.version || JSON.stringify(archiveSdk) !== JSON.stringify(sdk)) {
    throw new Error(`Expected ${sdk.name}@${sdk.version} with the committed source manifest`)
  }
  const tracked = existsSync(join(root, '.git'))
    ? new Set(run('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0'))
    : new Set()
  const payload = sdk.files.map(path => {
    if (!/^core\/[a-z\d._/-]+$/i.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') || tracked.has(path)) {
      throw new Error(`Invalid or tracked SDK path ${path}`)
    }
    if (!entries.has('package/' + path)) throw new Error(`Missing SDK file ${path}`)
    const target = join(root, path)
    for (let current = target; current !== root; current = dirname(current)) {
      let stats
      try { stats = lstatSync(current) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (stats?.isSymbolicLink()) throw new Error(`Symbolic link in SDK destination: ${path}`)
    }
    return { target, data: member(path) }
  })
  for (const { target, data } of payload) {
    if (existsSync(target) && readFileSync(target).equals(data)) continue
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data)
  }
  console.log(`Prepared ${sdk.name}@${sdk.version} (${payload.length} files)`)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
