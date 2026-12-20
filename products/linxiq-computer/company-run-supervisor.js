import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { bindCompanyRunSupervisor, companyRunHelperEnv } from './company-run-supervisor/protocol.js'

// Reviewed releases only, never loaded from environment, settings, plugins or Remote. Add a pin only
// after the exact signed build passes native isolation, crash/lease and persistent-fence acceptance.
// { teamId: Apple Developer Team ID, sha256: SHA-256 of the signed Mach-O }
const MAC_RELEASE = null
const MAC_ID = 'com.linxiq.company-run-supervisor'
const MAC_ROOT = '/Library/PrivilegedHelperTools'

function check(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd: '/', env: { ...companyRunHelperEnv }, timeout: 2000, maxBuffer: 8192 },
      (error, stdout) => error ? reject(error) : resolve(stdout))
  })
}

async function sealedMacHelper(pin) {
  if (!/^[A-Z0-9]{10}$/.test(pin.teamId) || !/^[0-9a-f]{64}$/.test(pin.sha256)) return
  // The installer must publish new releases in new, root-owned digest slots, never overwrite a slot.
  // The app launches an unprivileged IPC courier, not a shell; the independently running native service
  // authenticates the caller and owns the VM, journal, clocks and lease. Root is part of the trust base.
  const file = `${MAC_ROOT}/${MAC_ID}-${pin.sha256}`
  const chain = ['/', '/Library', MAC_ROOT, file]
  for (const path of chain) {
    const info = await lstat(path)
    if (info.uid !== 0 || (info.mode & 0o6022) !== 0) return
    if (path === file ? !info.isFile() || info.nlink !== 1 || (info.mode & 0o111) === 0 || info.size > 64 * 1024 * 1024 : !info.isDirectory()) return
    // POSIX mode alone misses macOS ACLs. Reject any ACL on the file or any ancestor rather than
    // guessing which identities an ACL could let replace the file between verification and launch.
    const entry = await check('/bin/ls', ['-lde', path])
    if (!/^[d-][rwxstST-]{9}[@ ] +[^\n]+\n$/.test(entry)) return
  }
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  if (digest.digest('hex') !== pin.sha256) return
  await check('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', '-R',
    `anchor apple generic and certificate leaf[subject.OU] = "${pin.teamId}" and identifier "${MAC_ID}"`, file])
  return file
}

/** Returns an executor only for a live, pinned native implementation. There is no Keeper fallback. */
export async function createCompanyRunSupervisor() {
  if (process.platform !== 'darwin' || !MAC_RELEASE) return undefined
  try {
    const file = await sealedMacHelper(MAC_RELEASE)
    if (!file) return undefined
    const supervisor = bindCompanyRunSupervisor(() => spawn(file, ['--company-run-supervisor-ipc-v1'], {
      cwd: '/', env: { ...companyRunHelperEnv }, shell: false, detached: false, stdio: ['pipe', 'pipe', 'ignore'],
    }))
    if (await supervisor.available()) return supervisor.executor
  } catch { /* Unavailable; do not surface paths, signing diagnostics or helper output. */ }
  return undefined
}
