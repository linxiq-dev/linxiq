/**
 * This computer's approval key for the usage conventions (conventions.js), used only after the person confirms:
 *   macOS    linxiq-approval-key next to the app: a Secure Enclave key, Touch ID or the login password, the dialog
 *            showing the change (macos/approval-key.swift); made at once (making it asks nothing)
 *   Windows  linxiq-tray --approval-key: a Windows Hello key (PIN, fingerprint or face) after a dialog of linxiq
 *            showing the change (tray/src/approval.rs); made with the first approval. A service install runs it as
 *            the person, in their session (desktopSpawn), where Windows Hello can ask them.
 * Linux has none: there the conventions are read, and changed on a computer that can approve.
 *
 * { key(): the public key, or undefined (none yet); sign(text): { key, sig } }
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { validKey } from './conventions.js'

/** How long the person has to confirm in the dialogs. */
const CONFIRM_MS = 120_000
const failure = (message, code) => Object.assign(new Error(message), { code })

export function approvalSigner({ home, scope, platform = process.platform, root = dirname(process.argv[1] ?? ''), run, exists = existsSync }) {
  const mac = platform === 'darwin', windows = platform === 'win32'
  const program = mac ? join(root, '..', 'MacOS', 'linxiq-approval-key') : windows ? join(root, 'linxiq-tray.exe') : undefined
  if (!program || !exists(program)) return null
  const start = run ?? (windows ? desktopSpawn : spawn)
  let fixed
  if (mac) {
    const keyFile = join(home, 'device-keys', `approval-${scope}.se`)
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
    fixed = method => [method, keyFile]
  } else fixed = method => ['--approval-key', method, scope]

  /** One run of the helper: its output, or an error (4: not confirmed; 5: no key yet, as undefined). */
  const call = (method, input = '', signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure('本人没有确认（已在别处答复）', 'NOT_CONFIRMED'))
    const child = start(program, fixed(method), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false })
    // Answered elsewhere first (another computer, the web): the dialog here goes away.
    signal?.addEventListener('abort', () => { try { child.kill() } catch {} }, { once: true })
    let out = '', err = ''
    child.stdout.on('data', bytes => { out += bytes })
    child.stderr.on('data', bytes => { err += bytes })
    const timer = setTimeout(() => child.kill(), CONFIRM_MS)
    child.on('error', error => { clearTimeout(timer); reject(failure(`The approval key is unavailable: ${error.message}`, 'APPROVAL_UNAVAILABLE')) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) return resolve(out.trim())
      if (code === 5) return resolve(undefined)
      if (code === 4 || code === null) return reject(failure(windows ? '本人没有确认（取消了确认或 Windows Hello，或超时）' : '本人没有确认（触控 ID 或密码被取消，或超时）', 'NOT_CONFIRMED'))
      if (code === 3 && windows) return reject(failure('这台电脑没有设置 Windows Hello（PIN、指纹或人脸），不能确认修改', 'APPROVAL_UNAVAILABLE'))
      reject(failure(`The approval key is unavailable (${err.trim() || `exit ${code}`})`, 'APPROVAL_UNAVAILABLE'))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })

  let known
  const key = async () => {
    if (known) return known
    const value = await call('public')
    if (value !== undefined && !validKey(value)) throw failure('The approval key gave no valid public key', 'APPROVAL_UNAVAILABLE')
    return (known = value)
  }
  const sign = async (text, { signal } = {}) => {
    if (mac) {
      const sig = await call('sign', text, signal)
      if (!/^[0-9a-f]{128}$/.test(sig ?? '')) throw failure('The approval key gave no valid signature', 'APPROVAL_UNAVAILABLE')
      return { key: await key(), sig }
    }
    const out = await call('sign', text, signal)
    let reply
    try { reply = JSON.parse(out) } catch { throw failure('The approval key gave no valid signature', 'APPROVAL_UNAVAILABLE') }
    if (!validKey(reply?.key) || !/^[0-9a-f]{512,1024}$/.test(reply?.sig ?? '')) throw failure('The approval key gave no valid signature', 'APPROVAL_UNAVAILABLE')
    known = reply.key
    return reply
  }
  const prepare = async () => {
    const value = await key() ?? (windows ? await call('prepare') : undefined)
    if (!validKey(value)) throw failure('不能创建本人确认密钥', 'APPROVAL_UNAVAILABLE')
    known = value
    return value
  }
  return { platform, key, prepare, sign }
}
