/**
 * The remote assistance banner (linxiq-view banner): a small window above the others while someone asks to connect
 * (with "confirm each connection" on) or assists this computer, on every system — macOS and Linux have no HUD, and on
 * Windows it is where a request is answered, and what those who assist ask for more (assist-guests.js). It runs only while there is something to show.
 */
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { eachLine } from './lines.js'
import { viewBinary, viewEnvironment } from './viewer.js'

/**
 * @param {{ decide: (requestId: string, allow: boolean) => Promise<unknown>, end: (grantId?: string) => Promise<unknown>, allow?: (id: string, yes: boolean) => Promise<unknown>,
 *           log?: (line: string) => void, spawn?: typeof desktopSpawn, binary?: () => string | undefined }} options
 */
export function createAssistBanner({ decide, end, allow = async () => {}, answerVerification, log = () => {}, spawn = desktopSpawn, binary = viewBinary }) {
  let child, last, dismissed, verification, lastStatus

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
    process.stderr.on('data', bytes => { if (!verification) log(`assist banner: ${String(bytes).trim()}`) })
    process.once('error', error => { log(`assist banner: ${error.message}`); if (child === process) child = undefined })
    process.once('close', () => {
      if (child !== process) return
      child = undefined
      // Closed by the person: not shown again until something new comes (a request, another assistance).
      dismissed = last
    })
    eachLine(process.stdout, line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message?.type === 'decide' && typeof message.requestId === 'string') {
        void decide(message.requestId, message.allow === true).catch(error => log(`assist banner: ${error.message}`))
      } else if (message?.type === 'end') {
        void end(typeof message.grantId === 'string' ? message.grantId : undefined).catch(error => log(`assist banner: ${error.message}`))
      } else if (message?.type === 'allow' && typeof message.id === 'string') {
        void allow(message.id, message.allow === true).catch(error => log(`assist banner: ${error.message}`))
      } else if (message?.type === 'verification-answer' && verification?.id === message.id && answerVerification) {
        void answerVerification(message.id, message.value).catch(() => {
          if (child === process && verification?.id === message.id) {
            process.stdin.write(JSON.stringify({ type: 'verification-error', id: message.id }) + '\n')
          }
        })
      }
    })
    return process
  }

  /** Show what the assistance state calls for (assist.js status()), or nothing. */
  function show(status) {
    lastStatus = status
    const request = status?.request && status.request.expiresAt > Date.now() ? status.request : undefined
    const sessions = (status?.sessions ?? []).map(({ grantId, controller, permissions, endsAt, helpers }) => ({ grantId, controller, permissions, endsAt, ...(helpers ? { helpers } : {}) }))
    // What those who assist ask for, one at a time.
    const ask = status?.asking?.[0]
    const key = JSON.stringify([request?.id ?? null, sessions.map(session => session.grantId), verification?.id ?? null, ask?.id ?? null, ask?.note ?? null])
    if (!request && !sessions.length && !verification) { last = key; dismissed = undefined; close(); return }
    if (!child && key === dismissed) return
    last = key
    child ??= start()
    if (!child) return
    child.stdin.write(JSON.stringify({ type: 'state', ...(request ? { request } : {}), ...(ask ? { ask } : {}), sessions, verification }) + '\n')
  }

  return { show, close, verify(request) { verification = request; show(lastStatus) } }
}
