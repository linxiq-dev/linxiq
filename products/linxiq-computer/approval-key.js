/**
 * This computer's approval key for the usage conventions (conventions.js): on a Mac, linxiq-approval-key (a Secure
 * Enclave key that signs only after Touch ID or the login password, macos/approval-key.swift) next to the app. Windows
 * (Windows Hello) and Linux have none yet: there the conventions are read, and changed on a Mac.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** How long the person has to confirm in the system dialog. */
const CONFIRM_MS = 120_000

export function approvalSigner({ home, scope, platform = process.platform, program = join(dirname(process.argv[1] ?? ''), '..', 'MacOS', 'linxiq-approval-key'), run = spawn }) {
  if (platform !== 'darwin' || !existsSync(program)) return null
  const keyFile = join(home, 'device-keys', `approval-${scope}.se`)
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
  const call = (method, input = '') => new Promise((resolve, reject) => {
    const child = run(program, [method, keyFile], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', bytes => { out += bytes })
    child.stderr.on('data', bytes => { err += bytes })
    const timer = setTimeout(() => child.kill(), CONFIRM_MS)
    child.on('error', error => { clearTimeout(timer); reject(Object.assign(new Error(`The approval key is unavailable: ${error.message}`), { code: 'APPROVAL_UNAVAILABLE' })) })
    child.on('close', code => {
      clearTimeout(timer)
      const hex = out.trim()
      if (code === 0 && (method === 'public' ? /^04[0-9a-f]{128}$/ : /^[0-9a-f]{128}$/).test(hex)) return resolve(hex)
      if (code === 4 || code === null) return reject(Object.assign(new Error('本人没有确认（触控 ID 或密码被取消，或超时）'), { code: 'NOT_CONFIRMED' }))
      reject(Object.assign(new Error(`The approval key is unavailable (${err.trim() || `exit ${code}`})`), { code: 'APPROVAL_UNAVAILABLE' }))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
  let key
  return { key: async () => (key ??= await call('public')), sign: text => call('sign', text) }
}
