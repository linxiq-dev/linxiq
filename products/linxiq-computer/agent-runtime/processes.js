/** The processes of this computer, as far as Agents need them: who started whom, and ending all one has started. */
import { execFile } from 'node:child_process'

/** Every process here as [its ID, its parent's, when it began (Windows: a parent's ID may since be another program's)]. */
export function processes() {
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.Ticks } else { 0 }) }"]]
    : ['/bin/ps', ['-axo', 'pid=,ppid=']]
  return new Promise(resolve => execFile(file, args, { maxBuffer: 4 * 1024 * 1024, windowsHide: true, timeout: 20_000 }, (error, stdout) =>
    resolve(error ? [] : stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number)))))
}

/** A process and those it was started by, nearest first. An Agent does not hand its variables on to its tools (Codex). */
export async function ancestors(pid, list = processes) {
  if (!Number.isInteger(pid) || pid <= 1) return []
  const known = new Map((await list()).map(([id, parent, began = 0]) => [id, { parent, began }]))
  const line = [pid]
  for (let at = known.get(pid); at && at.parent > 1 && !line.includes(at.parent); at = known.get(at.parent)) {
    if (at.began && known.get(at.parent)?.began > at.began) break
    line.push(at.parent)
  }
  return line
}

/** All a process has started, and what those have. */
export async function descendants(pid, list = processes) {
  const rows = await list(), began = new Map(rows.map(([id, , at = 0]) => [id, at])), found = new Set([pid])
  for (let size = 0; size !== found.size;) {
    size = found.size
    for (const [id, parent, at = 0] of rows) if (found.has(parent) && at >= (began.get(parent) ?? 0)) found.add(id)
  }
  found.delete(pid)
  return [...found]
}

/** Ends these, those that are still there; Windows knows only the hard way. */
export function end(pids, { force = false } = {}) {
  if (!pids.length) return
  if (process.platform === 'win32') execFile('taskkill', ['/F', ...pids.flatMap(pid => ['/pid', String(pid)])], { windowsHide: true }, () => {})
  else for (const pid of pids) try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM') } catch { /* gone */ }
}
