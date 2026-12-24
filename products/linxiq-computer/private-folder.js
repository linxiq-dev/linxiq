import { execFile } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

/**
 * A folder only linxiq's own account can read, made so before anything is written into it. With `person` (their
 * Windows account) it is that person's: theirs to write, and the administrators' to see.
 */
export async function privateFolder(folder, { service = false, person, icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), run = promisify(execFile) } = {}) {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const at = lstatSync(folder)
  if (!at.isDirectory()) throw new Error('The private folder is not a folder')
  if (process.platform !== 'win32') {
    if (at.uid !== process.getuid()) throw new Error('The private folder belongs to somebody else')
    chmodSync(folder, 0o700)
  }
  // The service's home is readable by everybody signed in here (installer.nsi): only SYSTEM (S-1-5-18) from here down.
  // Run as the person, it is in their own profile.
  if (service) await run(icacls, [folder, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', ...(person ? ['*S-1-5-32-544:(OI)(CI)F', `${person}:(OI)(CI)M`] : [])], { timeout: 15_000, windowsHide: true })
}
