/**
 * The environment an Agent run by linxiq gets: what the person's own terminal has (their PATH, proxies, the variables
 * their Agents read), as if they had started it themselves. A desktop app's environment has none of it, and linxiq may
 * itself have been started from another Agent's shell, whose variables must not reach this one: so it is read from the
 * person's login shell, started from an almost empty environment. On Windows the user's environment is every process's.
 *
 * Held in memory only, never logged.
 */
import { execFile } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { personEnvironment, withLanguage } from '../person-env.js'

const BARE = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY']
const MARK = '__linxiq_environment__'
const SHELL_MS = 15_000

export function shellEnvironment({ env = process.env, shell = env.SHELL || userInfo().shell || '/bin/sh', run = execFile } = {}) {
  const bare = Object.fromEntries(BARE.flatMap(name => env[name] ? [[name, env[name]]] : []))
  return new Promise(resolve => {
    const child = run(shell, ['-ilc', `printf %s ${MARK}; /usr/bin/env -0; printf %s ${MARK}`],
      { env: { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: homedir(), TERM: 'dumb', ...bare }, timeout: SHELL_MS, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (_error, stdout) => {
        // A shell's own start-up may print around it (and fail at its end): only what is between the marks counts.
        const list = String(stdout ?? '').split(MARK)[1]
        if (!list) return resolve(undefined)
        const found = Object.fromEntries(list.split('\0').flatMap(line => { const at = line.indexOf('='); return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [] }))
        for (const name of ['_', 'SHLVL', 'PWD', 'OLDPWD', 'TERM']) delete found[name]
        resolve(found)
      })
    child.stdin?.end()
  })
}

/** Reads it once and keeps it for ten minutes (a change in the person's shell settings is there for the next Agent). */
export function createEnvironment({ platform = process.platform, env = process.env, read = shellEnvironment, now = Date.now } = {}) {
  let kept, at = 0
  return async () => {
    if (platform === 'win32') return personEnvironment(env)
    if (!kept || now() - at > 10 * 60_000) {
      at = now()
      // A Terminal window sets the language itself; the login shell read here does not.
      kept = read({ env }).then(found => withLanguage(found ?? personEnvironment(env), platform))
    }
    return { ...await kept }
  }
}
