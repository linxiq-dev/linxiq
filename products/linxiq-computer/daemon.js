import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync, statSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout } from 'node:timers/promises'

// Windows can launch this through its startup entry independently of the tray.
// On Linux systemd supervises start directly and owns the journal.
export async function supervise({ home, args }) {
  const dir = join(home, 'logs')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = join(dir, 'runtime.log')
  const lifetime = new AbortController()
  const stop = () => lifetime.abort()
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  let retry = 1000
  while (!lifetime.signal.aborted) {
    try { if (statSync(log).size > 5 * 1024 * 1024) renameSync(log, log + '.1') } catch {}
    const out = openSync(log, 'a', 0o600)
    const started = Date.now()
    const child = spawn(process.execPath, [process.argv[1], 'start', ...args], {
      stdio: ['ignore', out, out], windowsHide: true,
    })
    closeSync(out)
    const kill = () => child.kill()
    lifetime.signal.addEventListener('abort', kill, { once: true })
    const [code] = await once(child, 'exit').catch(() => [-1])
    lifetime.signal.removeEventListener('abort', kill)
    if (code === 0 || code === 73 || (code === 1 && Date.now() - started < 500 && retry >= 30_000)) break
    if (Date.now() - started > 60_000) retry = 1000
    await setTimeout(retry, undefined, { signal: lifetime.signal }).catch(() => {})
    retry = Math.min(retry * 2, 30_000)
  }
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop)
}
