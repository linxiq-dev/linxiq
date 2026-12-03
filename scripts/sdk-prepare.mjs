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
const [option, argument, ...extra] = process.argv.slice(2)
if (option && (!['--checkout', '--archive'].includes(option) || !argument || extra.length)) {
  throw new Error('Usage: node scripts/sdk-prepare.mjs [--checkout <linxiq-remote> | --archive <tgz>]')
}
if (lock.repository !== 'linxiq-dev/linxiq-remote' || sdk.name !== '@linxiq/remote-sdk' ||
    !/^[a-f0-9]{40}$/.test(lock.commit)) {
  throw new Error('Invalid Remote SDK source lock')
}

const stage = mkdtempSync(join(tmpdir(), 'linxiq-remote-sdk-'))
const run = (command, argv, options = {}) => execFileSync(command, argv, { cwd: root, maxBuffer: 32 * 1024 * 1024, ...options })
const git = (dir, args, options) => run('git', ['-C', dir, ...args], options)
const sameManifest = data => {
  if (JSON.stringify(JSON.parse(data)) !== JSON.stringify(sdk)) {
    throw new Error(`Expected the committed source manifest for ${sdk.name}@${sdk.version}`)
  }
}

function archiveSource(path) {
  if (lock.tag !== `sdk-v${sdk.version}` || lock.asset !== `linxiq-remote-sdk-${sdk.version}.tgz` ||
      !/^[a-f0-9]{64}$/.test(lock.sha256)) throw new Error('This lock does not describe a verified offline archive')
  const archive = resolve(path)
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== lock.sha256) {
    throw new Error('Remote SDK archive checksum mismatch')
  }
  const entries = new Set(run('tar', ['-tzf', archive], { encoding: 'utf8' }).trimEnd().split(/\r?\n/))
  const member = path => {
    if (!entries.has('package/' + path)) throw new Error(`Missing SDK file ${path}`)
    return run('tar', ['-xOzf', archive, 'package/' + path])
  }
  const pkg = JSON.parse(member('package.json'))
  if (pkg.name !== sdk.name || pkg.version !== sdk.version) throw new Error('Unexpected Remote SDK package')
  sameManifest(member('sdk-files.json'))
  return member
}

function gitSource(checkout) {
  const dir = checkout ? resolve(checkout) : stage
  if (!checkout) {
    git(dir, ['init', '-q'])
    // Use GitHub's scoped HTTPS credential helper only when a CI token was provided.
    // Public checkouts and developer Git credentials use the ordinary Git path.
    const auth = process.env.GH_TOKEN ? [
      '-c', 'credential.https://github.com.helper=',
      '-c', 'credential.https://github.com.helper=!gh auth git-credential',
    ] : []
    git(dir, [...auth, 'fetch', '--quiet', '--no-tags', '--depth=1',
      `https://github.com/${lock.repository}.git`, lock.commit], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: 'inherit',
    })
  }
  const ref = checkout ? lock.commit : 'FETCH_HEAD'
  const actual = git(dir, ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' }).trim()
  if (actual !== lock.commit) throw new Error('Fetched Remote source does not match the locked commit')
  const paths = ['sdk-files.json', ...sdk.files]
  const tree = git(dir, ['ls-tree', '-r', '-z', '--full-tree', actual, '--', ...paths], { encoding: 'utf8' })
  const files = new Set(tree.split('\0').flatMap(line => {
    const match = /^100(?:644|755) blob [a-f0-9]{40}\t(.+)$/.exec(line)
    return match ? [match[1]] : []
  }))
  const member = path => {
    if (!files.has(path)) throw new Error(`Missing or non-regular SDK file ${path} at ${actual}`)
    return git(dir, ['show', `${actual}:${path}`])
  }
  sameManifest(member('sdk-files.json'))
  return member
}

try {
  const member = option === '--archive' ? archiveSource(argument) : gitSource(argument)
  const tracked = existsSync(join(root, '.git'))
    ? new Set(run('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0'))
    : new Set()
  const payload = sdk.files.map(path => {
    if (!/^core\/[a-z\d._/-]+$/i.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') || tracked.has(path)) {
      throw new Error(`Invalid or tracked SDK path ${path}`)
    }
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
  console.log(`Prepared ${sdk.name}@${sdk.version} (${payload.length} files, ${option === '--archive' ? 'verified archive' : lock.commit})`)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
