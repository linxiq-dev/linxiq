/** Check source syntax and reject common accidental credential or machine-path commits. */
import { readdirSync, readFileSync } from 'node:fs'
import { join, extname, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))

// target: Cargo's build output (ignored by git; it names this machine's paths).
const skipped = new Set(['.git', '.local', 'node_modules', '.artifacts', 'coverage', 'target'])
const files = []
function walk(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (skipped.has(item.name) || item.name === '.env' || item.name.startsWith('.env.') && item.name !== '.env.example') continue
    const file = join(directory, item.name)
    if (relative(repositoryRoot, file) === 'products/linxiq-android/.gradle' || relative(repositoryRoot, file) === 'products/linxiq-android/app/build') continue
    if (item.isDirectory()) walk(file)
    else if (item.isFile()) files.push(file)
  }
}
walk(repositoryRoot)
let modules = 0
for (const file of files) {
  const extension = extname(file)
  if (extension === '.mjs' || extension === '.js') {
    const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
    if (result.status !== 0) throw new Error(`Invalid JavaScript: ${relative(repositoryRoot, file)}`)
    modules++
  }
  if (!['.mjs', '.js', '.json', '.md', '.yml', '.yaml', '.example'].includes(extension)) continue
  const text = readFileSync(file, 'utf8')
  if (/\bsk-[A-Za-z0-9_-]{24,}|\bgh[pousr]_[A-Za-z0-9_]{24,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)
    || /(?:Bearer\s+|\btoken:\s+)[A-Za-z0-9_-]{32,}/.test(text)) {
    throw new Error(`Possible committed credential: ${relative(repositoryRoot, file)} (value withheld)`)
  }
  // A person's own home folder (this repository is public): examples use /Users/me, /home/me or /home/u.
  for (const [, user] of text.matchAll(/\/(?:home|Users)\/([a-z][a-z0-9_.-]*)\//g)) {
    if (!['me', 'u'].includes(user)) throw new Error(`Machine-specific path: ${relative(repositoryRoot, file)}`)
  }
}
console.log(`Checked ${modules} JavaScript modules and ${files.length} repository files.`)
