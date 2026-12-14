/**
 * The Mac's vault guard (vault-guard.js), as launchd starts it: root, from its own folder (vault-guard-install.js).
 *
 *   node guard.mjs --uid <the person's uid> --app <their linxiq.app> --home <the guard's folder>
 *
 * Built to linxiq.app/Contents/Resources/linxiq-vault-guard.mjs (build.mjs); checks every 10 minutes whether the
 * person's linxiq.app is another version, and takes that one's guard files when its copy checks (updateFromApp).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GUARD_SOCKET } from './vault-guard-client.js'
import { runVaultGuard } from './vault-guard.js'
import { updateFromApp } from './vault-guard-install.js'

const arg = name => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined }
const uid = Number(arg('uid')), app = arg('app'), home = arg('home')
if (!Number.isInteger(uid) || !app || !home) { console.error('Usage: guard.mjs --uid <uid> --app <linxiq.app> --home <folder>'); process.exit(2) }
const log = line => console.log(`${new Date().toISOString()} ${line}`)
let version = 'unknown'
try { version = readFileSync(join(home, 'version'), 'utf8').trim() } catch { /* first start */ }
await runVaultGuard({ state: join(home, 'state'), socket: GUARD_SOCKET, uid, version, log })
const check = () => updateFromApp({ app, home, log }).catch(error => log(`vault guard: update check failed (${error.message})`))
setTimeout(check, 60_000).unref()
setInterval(check, 10 * 60_000).unref()
