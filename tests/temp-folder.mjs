/**
 * A folder for one test, removed when its file has ended. Not in a t.after of the test: those run in the order they were
 * set, so the folder would go before what still runs in it was closed, which Windows refuses (EPERM), and then nothing
 * after it is closed at all.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

const folders = []
after(() => {
  // What was just ended may hold its folder a moment longer. A folder that stays is in the system's temporary files.
  for (const folder of folders) try { rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* Left there. */ }
})

export function tempFolder(prefix) {
  const folder = mkdtempSync(join(tmpdir(), prefix))
  folders.push(folder)
  return folder
}
