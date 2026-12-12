/**
 * Self-update on a Mac and on Linux (update.js createAutoUpdate runs them; Windows runs its installer). The newest
 * release is what the account's Remote offers on its homepage (/api/v1/site): the Mac's DMG, Linux's Agent package
 * (the same runtime). Each is checked against its published SHA-256 when downloaded, and then:
 *
 *   Mac    the DMG's app must carry a valid signature from the same certificate as the app running now (so a
 *          release that is not ours never replaces it, and macOS keeps the screen and accessibility permissions);
 *          it is copied beside the app, and once nobody operates the computer a small script stops linxiq, swaps
 *          the two and opens the new one.
 *   Linux  the package is unpacked beside the runtime's folder and the two swapped; the runtime then exits with
 *          RESTART_FOR_UPDATE, and what keeps it running (the linxiq daemon, systemd) starts the new one; with
 *          neither, it starts the new one itself. A folder this runtime may not write (host.sh's /opt/linxiq, owned
 *          by root) is left to the root timer host.sh installs (linxiq-update.timer).
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

/** The exit code of a runtime that swapped in a new version: whatever keeps it running starts it again. */
export const RESTART_FOR_UPDATE = 76

const run = promisify(execFile)
const defaultExec = async (file, args) => (await run(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60_000 })).stdout

/**
 * The release the Remote's homepage offers for this platform: { version, file, sha256, size, url }, or undefined. A
 * Remote that publishes GitHub Releases (the official one) names the GitHub asset as url and its own checked copy as
 * mirror: that copy is the one taken.
 */
export function siteRelease(site, base, kind) {
  const items = Array.isArray(site?.downloads?.[kind]) ? site.downloads[kind] : []
  const pattern = kind === 'macos' ? /^linxiq-[\w.-]+-macos-arm64\.dmg$/ : /^linxiq-agent-[\w.-]+\.tar\.gz$/
  const item = items.find(entry => pattern.test(String(entry?.file)))
  if (!item || typeof item.version !== 'string' || !/^[0-9a-f]{64}$/.test(String(item.sha256)) || typeof item.url !== 'string') return undefined
  const url = new URL(typeof item.mirror === 'string' ? item.mirror : item.url, base)
  // Only this Remote's own copy of that platform's release.
  if (url.origin !== new URL(base).origin || !url.pathname.startsWith(`/api/v1/resources/linxiq-${kind}/`)) throw new Error('The homepage names a download outside this server')
  return { version: item.version, file: item.file, sha256: item.sha256, size: Number(item.size) || undefined, url }
}

/** The SHA-256 of the leaf certificate an app is signed with (codesign), or undefined when it has none (ad hoc). */
async function signer(exec, app, scratch) {
  const prefix = join(mkdtempSync(join(scratch, 'cert-')), 'c')
  try {
    await exec('/usr/bin/codesign', ['-d', `--extract-certificates=${prefix}`, app]).catch(() => '')
    return existsSync(prefix + '0') ? createHash('sha256').update(readFileSync(prefix + '0')).digest('hex') : undefined
  } finally { rmSync(dirname(prefix), { recursive: true, force: true }) }
}

/**
 * @param {{ app: string, dir: string, exec?: (file: string, args: string[]) => Promise<string>,
 *   detached?: (file: string, args: string[]) => void, arch?: string }} options
 *   app: the running linxiq.app; dir: <home>/updates
 */
export function createMacUpdater({ app, dir, exec = defaultExec, detached = defaultDetached, arch = process.arch }) {
  const staging = join(dirname(app), '.linxiq-update')
  return {
    kind: 'macos',
    /** Why this app cannot update itself, or undefined. */
    blocked() {
      if (arch !== 'arm64') return 'The published Mac release is for Apple silicon'
      if (!app.endsWith('.app')) return 'linxiq is not running from its app'
      try { accessSync(dirname(app), constants.W_OK); accessSync(app, constants.W_OK) } catch { return `${dirname(app)} is not writable here: install the update from the homepage` }
      return undefined
    },
    /** Checks the downloaded DMG's app and copies it beside the running one: the staged app. */
    async prepare(dmg) {
      mkdirSync(dir, { recursive: true })
      const ours = await signer(exec, app, dir)
      if (!ours) throw new Error('The running app is not signed with a certificate (a development build): it does not update itself')
      const mount = mkdtempSync(join(dir, 'mount-'))
      await exec('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg])
      try {
        const offered = join(mount, 'linxiq.app')
        if (!existsSync(offered)) throw new Error('The DMG holds no linxiq.app')
        await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', offered])
        if (await signer(exec, offered, dir) !== ours) throw new Error('The new app is not signed with the same certificate as this one')
        rmSync(staging, { recursive: true, force: true })
        mkdirSync(staging, { recursive: true, mode: 0o700 })
        await exec('/usr/bin/ditto', [offered, join(staging, 'linxiq.app')])
      } finally {
        await exec('/usr/bin/hdiutil', ['detach', mount, '-force']).catch(() => '')
        rmSync(mount, { recursive: true, force: true })
      }
      const staged = join(staging, 'linxiq.app')
      await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged])
      return staged
    },
    /** Stops linxiq, swaps the apps and opens the new one (a script outside these processes does it). */
    install(staged) {
      const script = join(dir, 'install-mac.sh')
      mkdirSync(dir, { recursive: true })
      writeFileSync(script, MAC_SCRIPT, { mode: 0o700 })
      detached('/bin/sh', [script, app, staged, join(staging, 'linxiq.app.old')])
    },
  }
}

const MAC_SCRIPT = `#!/bin/sh
# linxiq self-update (self-update.js): stop linxiq, put the new app in place of the old one, open it.
app=$1 staged=$2 old=$3
sleep 1
/usr/bin/pkill -TERM -f "$app/Contents/Resources/linxiq.mjs daemon"
/usr/bin/pkill -TERM -f "$app/Contents/MacOS/linxiq-"
i=0
while /usr/bin/pgrep -f "$app/Contents/Resources/linxiq.mjs (daemon|start)" >/dev/null && [ $i -lt 40 ]; do sleep 0.5; i=$((i+1)); done
rm -rf "$old"
if mv "$app" "$old"; then
  if mv "$staged" "$app"; then rm -rf "$old"; else mv "$old" "$app"; fi
fi
\${LINXIQ_UPDATE_OPEN:-/usr/bin/open} "$app"
`

/**
 * @param {{ runtime: string, dir: string, exec?: (file: string, args: string[]) => Promise<string> }} options
 *   runtime: the folder of the running linxiq.mjs; dir: <home>/updates
 */
export function createLinuxUpdater({ runtime, dir, exec = defaultExec }) {
  const next = join(dirname(runtime), `.${basename(runtime)}.next`), old = join(dirname(runtime), `.${basename(runtime)}.old`)
  return {
    kind: 'agent',
    blocked() {
      if (!existsSync(join(runtime, 'linxiq.mjs'))) return 'linxiq is not running from its package'
      try { accessSync(runtime, constants.W_OK); accessSync(dirname(runtime), constants.W_OK) }
      catch { return 'managed' }
      return undefined
    },
    /** Unpacks the package beside the runtime's folder: the staged folder. */
    async prepare(archive) {
      rmSync(next, { recursive: true, force: true })
      mkdirSync(next, { recursive: true, mode: 0o755 })
      await exec('tar', ['-xzf', archive, '-C', next])
      // The package is one folder (linxiq-agent/) with linxiq.mjs in it.
      const top = readdirSync(next).map(name => join(next, name)).filter(path => statSync(path).isDirectory())
      const folder = existsSync(join(next, 'linxiq.mjs')) ? next : top.find(path => existsSync(join(path, 'linxiq.mjs')))
      if (!folder) { rmSync(next, { recursive: true, force: true }); throw new Error('The package holds no linxiq.mjs') }
      return folder
    },
    /** Swaps the folders; the caller then restarts the runtime. */
    install(staged) {
      rmSync(old, { recursive: true, force: true })
      const moved = join(dirname(runtime), `.${basename(runtime)}.incoming`)
      rmSync(moved, { recursive: true, force: true })
      renameSync(staged, moved)
      renameSync(runtime, old)
      try { renameSync(moved, runtime) } catch (error) { renameSync(old, runtime); throw error }
      rmSync(next, { recursive: true, force: true })
      rmSync(old, { recursive: true, force: true })
    },
  }
}

/**
 * How a Linux runtime that swapped itself starts again: the exit code its keeper (the daemon over IPC, systemd)
 * restarts on, or, with no keeper, a new runtime started a moment after this one is gone.
 */
export function relaunchPlan({ env = process.env, supervised = typeof process.send === 'function', node = process.execPath, script = process.argv[1], args = process.argv.slice(2) } = {}) {
  if (supervised || env.INVOCATION_ID) return { code: RESTART_FOR_UPDATE }
  return { code: 0, then: ['/bin/sh', ['-c', 'sleep 3; exec "$0" "$@"', node, resolve(script), ...args]] }
}

function defaultDetached(file, args) {
  spawn(file, args, { detached: true, stdio: 'ignore' }).unref()
}
export { defaultDetached as startDetached }
