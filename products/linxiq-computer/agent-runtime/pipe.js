/** The keeper's pipe (keeper-main.mjs): where it is, and one request over it. */
import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export const keeperPath = home => process.platform === 'win32'
  ? `\\\\.\\pipe\\linxiq-agents-${createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 16)}`
  : join(home, 'agents.sock')

/** Resolves its result; errors keep their code; KEEPER_GONE when nobody is there (or it went away before answering). */
export function askKeeper(home, method, params = {}, signal) {
  return new Promise((resolve, reject) => {
    const socket = connect(keeperPath(home))
    const finish = (settle, value) => { signal?.removeEventListener('abort', abort); socket.destroy(); settle(value) }
    const gone = () => finish(reject, Object.assign(new Error('linxiq is not keeping Agents here'), { code: 'KEEPER_GONE' }))
    const abort = () => finish(reject, Object.assign(new Error('The request was cancelled'), { code: 'CANCELLED' }))
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('error', gone)
    socket.once('close', gone)
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    createInterface({ input: socket }).on('error', () => {}).once('line', line => {
      let reply
      try { reply = JSON.parse(line) } catch { return gone() }
      if (reply.error) finish(reject, Object.assign(new Error(reply.error), { code: reply.code }))
      else finish(resolve, reply.result)
    })
  })
}
