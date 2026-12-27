/**
 * Explorer (Windows Quick Access) / Finder (macOS sidebar/shortcut) / XDG bookmark helper
 * for the Linxiq Cloud Drive local sync directory (M2.3, §12.1).
 *
 * Non-fatal: failure to register an OS shortcut NEVER blocks the local sync directory itself.
 */
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export async function ensureDriveSidebarShortcut(driveDir, {
  platform = process.platform,
  home = homedir(),
  exec = execFileAsync,
  log = () => {},
} = {}) {
  const target = resolve(String(driveDir ?? ''))
  if (!target || !existsSync(target)) {
    return { ok: false, skipped: true, reason: 'driveDir does not exist' }
  }

  try {
    if (platform === 'win32') {
      const escaped = target.replaceAll("'", "''")
      const script = `$s = New-Object -ComObject Shell.Application; $f = $s.Namespace('${escaped}'); if ($f) { $f.Self.InvokeVerb('pintohome') }`
      await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 10_000,
        windowsHide: true,
      })
      return { ok: true, platform: 'win32', kind: 'explorer-quick-access', target }
    }

    if (platform === 'darwin') {
      // Non-privileged Finder Favorites symlink under ~/Favorites or ~/Desktop shortcut fallback
      const favorites = join(home, 'Library', 'Application Support', 'Linxiq', 'DriveLink')
      mkdirSync(dirname(favorites), { recursive: true })
      if (!existsSync(favorites)) symlinkSync(target, favorites, 'dir')
      return { ok: true, platform: 'darwin', kind: 'finder-shortcut', target, link: favorites }
    }

    if (platform === 'linux') {
      const bookmarks = join(home, '.config', 'gtk-3.0', 'bookmarks')
      mkdirSync(dirname(bookmarks), { recursive: true })
      const entry = `file://${encodeURI(target)} LinxiqDrive`
      const current = existsSync(bookmarks) ? readFileSync(bookmarks, 'utf8') : ''
      if (!current.split(/\r?\n/).some(line => line.startsWith(`file://${encodeURI(target)}`))) {
        appendFileSync(bookmarks, (current && !current.endsWith('\n') ? '\n' : '') + entry + '\n', 'utf8')
      }
      return { ok: true, platform: 'linux', kind: 'gtk-bookmark', target, bookmarks }
    }
  } catch (err) {
    log(`drive shortcut: ${err?.message ?? err}`)
    return { ok: false, error: err?.message ?? String(err) }
  }

  return { ok: false, skipped: true, reason: `unsupported platform ${platform}` }
}
