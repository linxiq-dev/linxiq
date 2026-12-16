/**
 * The memory a program and what it started hold, for the limit of a resident plugin (runner.js). Node has no way to
 * have Windows enforce one (a job object) on a child, so linxiq looks every so often on every system.
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Bytes of a `ps` listing (pid, parent, kilobytes) that belong to a process and its descendants; undefined without it. */
export function treeBytes(listing, pid) {
  const rows = listing.split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 3 && row.every(Number.isFinite))
  if (!rows.some(([id]) => id === pid)) return undefined
  const tree = new Set([pid])
  for (let size = 0; size !== tree.size;) {
    size = tree.size
    for (const [id, parent] of rows) if (tree.has(parent)) tree.add(id)
  }
  return rows.reduce((sum, [id, , kilobytes]) => sum + (tree.has(id) ? kilobytes : 0), 0) * 1024
}

/** Bytes in a line of `tasklist /FO CSV`: its last field, written the way the system's language writes numbers. */
export function tasklistBytes(line, pid) {
  const fields = [...line.matchAll(/"([^"]*)"/g)].map(match => match[1])
  const digits = fields.at(-1)?.replace(/\D/g, '')
  return fields.length >= 5 && Number(fields[1]) === pid && digits ? Number(digits) * 1024 : undefined
}

/** On Windows the process alone, its children not counted. Undefined when it is gone or cannot be read. */
export async function memoryOf(pid) {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await run(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 10_000, windowsHide: true })
      return tasklistBytes(stdout.trim(), pid)
    }
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,rss='], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
    return treeBytes(stdout, pid)
  } catch { return undefined }
}
