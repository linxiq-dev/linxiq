import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync, statSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout } from 'node:timers/promises'

/** The variables a proxy is told by (Node reads them with NODE_USE_ENV_PROXY), each checked; anything else is dropped. */
const PROXY_NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy']
export function proxyVariables(input) {
  const out = {}
  for (const name of PROXY_NAMES) {
    const value = input?.[name]
    if (typeof value !== 'string' || !value || value.length > 2048 || /[\r\n\0]/.test(value)) continue
    if (!/no_proxy/i.test(name)) {
      let url
      try { url = new URL(value) } catch { continue }
      if (!['http:', 'https:'].includes(url.protocol)) continue
    }
    out[name] = value
  }
  return Object.keys(out).some(name => !/no_proxy/i.test(name)) ? out : undefined
}
/** Exit code of a runtime that was handed a proxy: started again at once, with it. */
export const RESTART_WITH_PROXY = 75

// Windows can launch this through its startup entry independently of the tray.
// On Linux systemd supervises start directly and owns the journal.
//
// A proxy the computer must go out through (a sandbox's egress proxy, with credentials) may be handed to the runtime
// over its local control pipe (`proxy`, from an Agent whose environment has it): it reaches this supervisor over the
// IPC channel and is kept here in memory only, for the runtime started again with it (never written to disk, so a
// service manager such as systemd can keep linxiq running without holding the credentials).
export async function supervise({ home, args, script = process.argv[1] }) {
  const dir = join(home, 'logs')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = join(dir, 'runtime.log')
  const lifetime = new AbortController()
  const stop = () => lifetime.abort()
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  let retry = 1000, proxy
  const useEnvProxy = process.platform === 'linux' && process.env.NODE_USE_ENV_PROXY === undefined && proxyVariables(process.env)
  while (!lifetime.signal.aborted) {
    try { if (statSync(log).size > 5 * 1024 * 1024) renameSync(log, log + '.1') } catch {}
    const out = openSync(log, 'a', 0o600)
    const started = Date.now()
    const child = spawn(process.execPath, [script, 'start', ...args], {
      stdio: ['ignore', out, out, 'ipc'], windowsHide: true,
      env: { ...process.env, ...(useEnvProxy ? { NODE_USE_ENV_PROXY: '1' } : {}), ...(proxy ? { ...proxy, NODE_USE_ENV_PROXY: '1', LINXIQ_PROXY_HANDED: '1' } : {}) },
    })
    closeSync(out)
    child.on('message', message => { if (message?.type === 'proxy') proxy = proxyVariables(message.env) ?? proxy })
    const kill = () => child.kill()
    lifetime.signal.addEventListener('abort', kill, { once: true })
    const [code] = await once(child, 'exit').catch(() => [-1])
    lifetime.signal.removeEventListener('abort', kill)
    if (code === RESTART_WITH_PROXY && proxy) continue
    if (code === 0 || code === 73 || (code === 1 && Date.now() - started < 500 && retry >= 30_000)) break
    if (Date.now() - started > 60_000) retry = 1000
    await setTimeout(retry, undefined, { signal: lifetime.signal }).catch(() => {})
    retry = Math.min(retry * 2, 30_000)
  }
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop)
}
