/**
 * Installing the Mac's vault guard (vault-guard.js) and keeping it up to date. The person installs it from the 保险箱
 * page: macOS asks for the Mac's administrator password in its own dialog (osascript "with administrator privileges"),
 * which neither linxiq nor an Agent sees. As root, the install script copies linxiq.app into the guard's own folder
 * (root's only) and checks that copy's signature there — never the app the person's account can change — then takes
 * the guard's two files from it (Node and linxiq-vault-guard.mjs) and starts it with launchd (as root, kept running).
 * The certificate that signed it is kept: an update is taken only from an app signed with the same one.
 *
 *   /Library/Application Support/linxiq/vault-guard/   bin/{node, guard.mjs}  state/ (the vaults)  cert  version
 *   /Library/LaunchDaemons/com.linxiq.vault-guard.plist
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { GUARD_SOCKET } from './vault-guard-client.js'
import { newerVersion } from './update.js'

const run = promisify(execFile)
export const GUARD_HOME = '/Library/Application Support/linxiq/vault-guard'
export const GUARD_LABEL = 'com.linxiq.vault-guard'
export const GUARD_PLIST = `/Library/LaunchDaemons/${GUARD_LABEL}.plist`
const quote = text => `'${String(text).replaceAll("'", "'\\''")}'`
const xml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** The steps (sh, as root) that copy the app's guard files after checking the copy's signature. */
function takeFromApp(app) {
  return `G=${quote(GUARD_HOME)}; S="$G/staging"
rm -rf "$S"; mkdir -m 700 "$S"
/usr/bin/ditto ${quote(app)} "$S/linxiq.app"
/usr/bin/codesign --verify --deep --strict "$S/linxiq.app"
(cd "$S" && /usr/bin/codesign -d --extract-certificates=cert linxiq.app 2>/dev/null)
LEAF=$(/usr/bin/shasum -a 1 "$S/cert0" | cut -c1-40)
if [ -f "$G/cert" ] && [ "$(cat "$G/cert")" != "$LEAF" ]; then echo 'linxiq.app is signed by another certificate than the guard was installed from' >&2; rm -rf "$S"; exit 3; fi
test -f "$S/linxiq.app/Contents/Resources/linxiq-vault-guard.mjs"
mkdir -p "$G/bin"; chown root:wheel "$G/bin"; chmod 755 "$G/bin"
cp "$S/linxiq.app/Contents/Resources/node/bin/node" "$G/bin/node.new" && mv -f "$G/bin/node.new" "$G/bin/node"
cp "$S/linxiq.app/Contents/Resources/linxiq-vault-guard.mjs" "$G/bin/guard.mjs.new" && mv -f "$G/bin/guard.mjs.new" "$G/bin/guard.mjs"
chown root:wheel "$G/bin/node" "$G/bin/guard.mjs"; chmod 755 "$G/bin/node"; chmod 644 "$G/bin/guard.mjs"
/usr/bin/plutil -extract CFBundleShortVersionString raw "$S/linxiq.app/Contents/Info.plist" > "$G/version"
echo "$LEAF" > "$G/cert"; chown root:wheel "$G/cert" "$G/version"; chmod 644 "$G/cert" "$G/version"
rm -rf "$S"`
}

/** The install script (sh, as root) for the person `uid` and their linxiq.app. */
export function installScript({ app, uid }) {
  if (!Number.isInteger(uid) || uid < 0) throw new Error('A user ID')
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${GUARD_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(GUARD_HOME)}/bin/node</string><string>${xml(GUARD_HOME)}/bin/guard.mjs</string>
    <string>--uid</string><string>${uid}</string><string>--app</string><string>${xml(app)}</string><string>--home</string><string>${xml(GUARD_HOME)}</string>
  </array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/Library/Logs/linxiq-vault-guard.log</string><key>StandardErrorPath</key><string>/Library/Logs/linxiq-vault-guard.log</string>
</dict></plist>`
  return `set -eu
umask 022
G=${quote(GUARD_HOME)}
mkdir -p "$G"; chown root:wheel "$G"; chmod 755 "$G"
mkdir -p "$G/state"; chown root:wheel "$G/state"; chmod 700 "$G/state"
${takeFromApp(app)}
cat > ${quote(GUARD_PLIST)} <<'LINXIQ_PLIST'
${plist}
LINXIQ_PLIST
chown root:wheel ${quote(GUARD_PLIST)}; chmod 644 ${quote(GUARD_PLIST)}
/bin/launchctl bootout system/${GUARD_LABEL} 2>/dev/null || true
/bin/launchctl bootstrap system ${quote(GUARD_PLIST)}
`
}

/** Removing it (sh, as root): the vaults it kept go with it (this Mac opens the vault again with the password). */
export function removeScript() {
  return `set -u
/bin/launchctl bootout system/${GUARD_LABEL} 2>/dev/null || true
rm -f ${quote(GUARD_PLIST)} ${quote(GUARD_SOCKET)}
rm -rf ${quote(GUARD_HOME)}
`
}

/** Runs `script` as root after the person typed the Mac's administrator password in macOS's own dialog. */
export async function asAdministrator(script, prompt, { exec = run } = {}) {
  // The script goes in as base64 (no quoting to get wrong), inside the AppleScript itself: no file another process could change.
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  const apple = `do shell script "echo ${encoded} | /usr/bin/base64 -D | /bin/sh" with administrator privileges with prompt "${prompt.replaceAll('"', '')}"`
  try { await exec('/usr/bin/osascript', ['-e', apple], { timeout: 10 * 60_000, maxBuffer: 1 << 20 }) }
  catch (error) {
    if (/User canceled|-128/.test(String(error.stderr ?? error.message))) throw Object.assign(new Error('The administrator password was not given'), { code: 'GUARD_CANCELLED' })
    throw Object.assign(new Error(String(error.stderr ?? error.message).trim().split('\n').pop() || 'The vault guard was not installed'), { code: 'GUARD_INSTALL_FAILED' })
  }
}

export const guardInstalled = () => existsSync(GUARD_PLIST)

/**
 * In the guard (root): when the person's linxiq.app is another version than the guard's, its files are taken again
 * from it the same way (a copy checked in root's folder, the same certificate), and the guard ends so launchd starts
 * the new one. A copy that does not check is left alone and tried again later.
 */
export async function updateFromApp({ app, home = GUARD_HOME, log = () => {}, exec = run, exit = code => process.exit(code) }) {
  const versionOf = async bundle => {
    try { return (await exec('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(bundle, 'Contents', 'Info.plist')])).stdout.trim() }
    catch { return '' }
  }
  let ours
  try { ours = readFileSync(join(home, 'version'), 'utf8').trim() } catch { ours = '' }
  let theirs = await versionOf(app)
  // A per-user install can move to Applications. Only follow a newer release and keep the same
  // certificate and full code-signature checks on the staged copy, regardless of its origin.
  if (/^\/Users\/[^/]+\/Applications\/linxiq\.app$/.test(app)) {
    const system = '/Applications/linxiq.app', version = await versionOf(system)
    if (version && (!theirs || newerVersion(version, theirs))) { app = system; theirs = version }
    if (ours && !newerVersion(theirs, ours)) return false
  }
  if (!theirs || theirs === ours) return false
  // A copy that did not check (linxiq.app being replaced just then, say) is tried again an hour later.
  try { const [version, at] = readFileSync(join(home, 'skipped'), 'utf8').trim().split(' '); if (version === theirs && Date.now() - Number(at) < 3600_000) return false } catch { /* not skipped */ }
  try {
    await exec('/bin/sh', ['-c', `set -eu\numask 022\n${takeFromApp(app)}`], { timeout: 10 * 60_000, maxBuffer: 1 << 20 })
    log(`vault guard: updated from linxiq ${theirs}; starting again`)
    exit(0)
    return true
  } catch (error) { log(`vault guard: linxiq ${theirs} not taken (${String(error.stderr ?? error.message).trim().split('\n').pop()})`); writeFileSync(join(home, 'skipped'), `${theirs} ${Date.now()}\n`); return false }
}
