/**
 * The security policy's items this computer enforces itself (identity-and-access.md 6; linxiq-remote policy.ts
 * DEVICE_ITEMS), read from the Server signed (GET /api/v1/device/policy, every 60 seconds) and checked here:
 *
 *   assist.invite     a program reading the assistance password or making an assistance code (not the person at the tray)
 *   agent.new         an Agent of the account using this computer for the first time
 *   browser.agentUse  an Agent on a browser the person signed in to (not an Agent browser)
 *   command.each      every remote command
 *
 * 'confirm': the step waits for the person (confirm.js). The Server's key is pinned at first sight: an answer signed by
 * another is not taken, and the last good copy is kept on disk (a restart, the Server unreachable). Before any answer,
 * each item is at its default (assist.invite confirmed, the others not).
 */
import { createPublicKey, verify } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const DEVICE_DEFAULTS = { 'assist.invite': 'confirm', 'agent.new': 'allow', 'browser.agentUse': 'allow', 'command.each': 'allow' }
const EVERY_MS = 60_000
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex')

/** Whether `view` (the Server's answer) is signed by `key` (its public key, base64url). */
export function signedBy(view, key) {
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(key, 'base64url')]), format: 'der', type: 'spki' })
    return verify(null, Buffer.from(JSON.stringify({ account: view.account, items: view.items, at: view.at })), publicKey, Buffer.from(String(view.signature), 'base64url'))
  } catch { return false }
}

/**
 * @param {{ home: string, server: () => string | undefined, token: () => Promise<string>, fetch?: typeof fetch,
 *   log?: (line: string) => void, every?: number }} options
 */
export function createDevicePolicy({ home, server, token, fetch: request = globalThis.fetch, log = () => {}, every = EVERY_MS }) {
  const file = join(home, 'device-policy.json')
  /** { [origin]: { key, view } } */
  let known = {}
  try { const saved = JSON.parse(readFileSync(file, 'utf8')); if (saved && typeof saved === 'object') known = saved } catch { /* none yet */ }
  let timer, asking
  const origin = () => { try { return new URL(server()).origin } catch { return undefined } }

  async function refresh() {
    const base = server(), at = origin()
    if (!base || !at) return
    return asking ??= (async () => {
      try {
        const response = await request(new URL('/api/v1/device/policy', base), { headers: { authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15_000) })
        if (!response.ok) { await response.body?.cancel(); return }
        const view = await response.json()
        const pinned = known[at]?.key
        if (typeof view?.key !== 'string' || (pinned && view.key !== pinned) || !signedBy(view, view.key)) { log('device policy: an answer not signed by the pinned key was not taken'); return }
        if (JSON.stringify(known[at]?.view) === JSON.stringify(view)) return
        known = { ...known, [at]: { key: view.key, view } }
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        writeFileAtomic(file, JSON.stringify(known) + '\n', 0o600)
      } catch (error) { log(`device policy: ${error.cause?.code ?? error.message}`) }
    })().finally(() => { asking = undefined })
  }

  return {
    start() { if (!timer) { timer = setInterval(() => void refresh(), every); timer.unref?.() } return refresh() },
    refresh,
    /** 'confirm' or 'allow' for one of the items. */
    value(item) {
      const value = known[origin()]?.view?.items?.[item]
      return value === 'confirm' || value === 'allow' ? value : DEVICE_DEFAULTS[item] ?? 'allow'
    },
    close() { clearInterval(timer); timer = undefined },
  }
}
