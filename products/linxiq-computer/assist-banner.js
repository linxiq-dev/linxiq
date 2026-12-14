/**
 * The remote assistance banner (linxiq-view banner): a small window above the others while someone asks to connect
 * (with "confirm each connection" on) or assists this computer, on every system — macOS and Linux have no HUD, and on
 * Windows it is where a request is answered. It runs only while there is something to show.
 */
import { createInterface } from 'node:readline'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { viewBinary, viewEnvironment } from './viewer.js'

/**
 * @param {{ decide: (requestId: string, allow: boolean) => Promise<unknown>, end: (grantId?: string) => Promise<unknown>,
 *           log?: (line: string) => void, spawn?: typeof desktopSpawn, binary?: () => string | undefined }} options
 */
export function createAssistBanner({ decide, end, log = () => {}, spawn = desktopSpawn, binary = viewBinary }) {
  let child, last, dismissed

  function close() {
    const current = child
    child = undefined
    if (current && !current.stdin.destroyed) current.stdin.end()
  }

  function start() {
    const file = binary()
    if (!file) { log('assist banner: linxiq-view is missing'); return undefined }
    const process = spawn(file, ['banner'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false })
    process.stdin.on('error', () => {})
    process.stderr.on('data', bytes => log(`assist banner: ${String(bytes).trim()}`))
    process.once('error', error => { log(`assist banner: ${error.message}`); if (child === process) child = undefined })
    process.once('close', () => {
      if (child !== process) return
      child = undefined
      // Closed by the person: not shown again until something new comes (a request, another assistance).
      dismissed = last
    })
    createInterface({ input: process.stdout, crlfDelay: Infinity }).on('error', () => {}).on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message?.type === 'decide' && typeof message.requestId === 'string') {
        void decide(message.requestId, message.allow === true).catch(error => log(`assist banner: ${error.message}`))
      } else if (message?.type === 'end') {
        void end(typeof message.grantId === 'string' ? message.grantId : undefined).catch(error => log(`assist banner: ${error.message}`))
      }
    })
    return process
  }

  /** Show what the assistance state calls for (assist.js status()), or nothing. */
  function show(status) {
    const request = status?.request && status.request.expiresAt > Date.now() ? status.request : undefined
    const sessions = (status?.sessions ?? []).map(({ grantId, controller, permissions, endsAt }) => ({ grantId, controller, permissions, endsAt }))
    const key = JSON.stringify([request?.id ?? null, sessions.map(session => session.grantId)])
    if (!request && !sessions.length) { last = key; dismissed = undefined; close(); return }
    if (!child && key === dismissed) return
    last = key
    child ??= start()
    if (!child) return
    child.stdin.write(JSON.stringify({ type: 'state', ...(request ? { request } : {}), sessions }) + '\n')
  }

  return { show, close }
}
