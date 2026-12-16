/**
 * A step held for the person (the policy's device items, device-policy.js; 一键确认; an Agent's change to the account
 * notebook; an SSH key deployment an Agent asks for): asked on the account, where the person allows it on the web,
 * signed in (OAuth: since 2026-12-13 no Touch ID or Windows Hello, and no approving in linxiq's own windows).
 *
 *   account  POST /api/v1/device/confirmations: the web's 权限 page shows it with 同意 / 拒绝 (linxiq-remote
 *            confirmations.ts); this computer waits for the answer
 *   here     `here({ kind, title, details })` once it is asked (optional; linxiq tells its person by email only, since
 *            2026-12-14: the Server sends the link)
 *
 * Ten minutes by default (an email may take a while) (`waitMs` for a step that can wait longer, as the Server keeps it); no answer refuses the
 * step. `asked`: one asked before (`onAsked(id)` gave it), waited for again (after a restart); gone from the Server
 * (it restarted, or the wait ran out), it throws GONE. Without the Server it cannot be asked: refused at once.
 */
const WAIT_MS = 600_000
const failure = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra })

/**
 * @param {{ server: () => string | undefined, token: () => Promise<string>, here?: (step: { kind: string, title: string, details: string[] }) => void,
 *   fetch?: typeof fetch, log?: (line: string) => void, waitMs?: number }} options
 */
export function createConfirm({ server, token, here = () => {}, fetch: request = globalThis.fetch, log = () => {}, waitMs = WAIT_MS }) {
  async function api(path, { method = 'GET', body } = {}) {
    const base = server()
    if (!base) throw failure('这台电脑没有连上灵栖服务器', 'UNAVAILABLE')
    const response = await request(new URL(path, base), { method, signal: AbortSignal.timeout(40_000),
      headers: { authorization: `Bearer ${await token()}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw failure(data?.error?.code ?? `HTTP ${response.status}`, data?.error?.code)
    return data
  }

  /**
   * Asks for one step: { kind, title, details } for the account's list, in words anybody understands (`content`: the whole
   * of what a plugin is about to write, shown as it is; `technical`: commands and code, folded away there; `shot`: what the
   * screen shows, a JPEG in base64, seen on the web only; a Server that does not know these two is asked without them). `signal`: the step went away (answered
   * another way): stop asking. Resolves { allowed: true, by } or throws NOT_CONFIRMED (`refused` when the person said
   * no, else no answer in time). `before`: the kind this was asked under before it had one of its own, for a Server that
   * does not know that one yet.
   */
  async function confirm({ kind, before, title, details = [], payment, scope, script, content, technical, shot, signal, waitMs: wait = waitMs, asked: earlier, onAsked = () => {} }) {
    if (!server()) throw failure('这一步要本人确认，但这台电脑没有连上灵栖服务器，没法把请求推给你', 'NOT_CONFIRMED')
    const items = details.map(item => String(item).slice(0, 400)).slice(0, 8)
    let asked = earlier ? { id: earlier } : undefined
    if (!asked) {
      let more = { ...(technical ? { technical: String(technical).slice(0, 16_000) } : {}), ...(shot ? { shot } : {}) }
      const ask = as => api('/api/v1/device/confirmations', { method: 'POST', body: { kind: as, title: title.slice(0, 120), details: items,
        ...(payment === true ? { payment } : {}), ...(scope ? { scope } : {}), ...(script !== undefined ? { script } : {}), ...(content !== undefined ? { content } : {}), ...more } })
      const older = async (as, error) => {
        if (error.code !== 'INVALID_MESSAGE' || !Object.keys(more).length) throw error
        more = {}
        return ask(as)
      }
      try { asked = await ask(kind).catch(error => older(kind, error)).catch(error => { if (before && error.code === 'INVALID_MESSAGE') return ask(before); throw error }) }
      catch (error) {
        log(`confirm: not asked on the account (${error.code ?? error.message})`)
        throw failure(`这一步要本人确认，但没能把请求推给你（${error.code ?? error.message}）`, 'NOT_CONFIRMED')
      }
      try { onAsked(asked.id) } catch (error) { log(`confirm: ${error.message}`) }
      try { here({ kind, title, details: items, id: asked.id, emailed: asked.emailed === true }) } catch (error) { log(`confirm: ${error.message}`) }
    }
    const deadline = Date.now() + wait
    let answer
    while (!signal?.aborted && Date.now() < deadline) {
      try {
        const reply = await api(`/api/v1/device/confirmations/${asked.id}?wait=${Math.max(1000, Math.min(25_000, deadline - Date.now()))}`)
        if (!signal?.aborted && (reply.status === 'allowed' || reply.status === 'denied')) {
          answer = { allowed: reply.status === 'allowed', by: reply.by ?? '账号',
            ...(scope && reply.receipt ? { receipt: reply.receipt, approvedAt: reply.approvedAt } : {}) }
          break
        }
        if (reply.status === 'expired' || reply.status === 'cancelled') break
      } catch (error) {
        // The Server no longer has it (it restarted): the caller asks again.
        if (error.code === 'CONFIRMATION_NOT_FOUND') throw failure('这个确认请求在服务器上已经没有了', 'GONE')
        log(`confirm: ${error.code ?? error.message}`); await new Promise(resolve => setTimeout(resolve, 3000))
      }
    }
    // Answered another way, or no answer: the account's list drops it.
    if (!answer) void api(`/api/v1/device/confirmations/${asked.id}`, { method: 'DELETE' }).catch(() => {})
    if (!answer) throw failure(signal?.aborted ? '这一步已经在别处处理了' : `本人没有在 ${Math.round(wait / 60_000)} 分钟内确认，这一步没有执行`, 'NOT_CONFIRMED', { expired: !signal?.aborted })
    if (!answer.allowed) throw failure(`本人拒绝了这一步（${answer.by}）`, 'NOT_CONFIRMED', { refused: true })
    return answer
  }
  confirm.verifyFlowReceipt = async ({ scope, receipt, approvedAt }) =>
    (await api('/api/v1/device/confirmations/flow-receipt', { method: 'POST', body: { scope, receipt, approvedAt } })).valid === true
  return confirm
}
