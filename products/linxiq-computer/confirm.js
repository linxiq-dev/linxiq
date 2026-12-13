/**
 * A step held for the person (the policy's device items, device-policy.js; 一键确认; an Agent's change to the account
 * notebook; an SSH key deployment an Agent asks for): asked on the account, where the person allows it with a click
 * wherever they are signed in (since 2026-12-13: no Touch ID or Windows Hello on the computer).
 *
 *   account  POST /api/v1/device/confirmations: linxiq's 权限 on any of the person's computers, this one included, and
 *            the web (a phone) show it with 同意 / 拒绝 (linxiq-remote confirmations.ts); this computer waits for the answer
 *   here     `here({ kind, title, details })` once it is asked: this computer tells its person (a notification, and its
 *            权限 page opened where they answer)
 *
 * Two minutes at most; no answer refuses the step. Without the Server it cannot be asked: refused at once, saying why.
 */
const WAIT_MS = 120_000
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
   * Asks for one step: { kind, title, details } for the account's list. `signal`: the step went away (answered
   * another way): stop asking. Resolves { allowed: true, by } or throws NOT_CONFIRMED (`refused` when the person said
   * no, else no answer in time).
   */
  return async function confirm({ kind, title, details = [], signal }) {
    if (!server()) throw failure('这一步要本人确认，但这台电脑没有连上灵栖服务器，没法把请求推给你', 'NOT_CONFIRMED')
    const items = details.map(item => String(item).slice(0, 400)).slice(0, 8)
    let asked
    try { asked = await api('/api/v1/device/confirmations', { method: 'POST', body: { kind, title: title.slice(0, 120), details: items } }) }
    catch (error) {
      log(`confirm: not asked on the account (${error.code ?? error.message})`)
      throw failure(`这一步要本人确认，但没能把请求推给你（${error.code ?? error.message}）`, 'NOT_CONFIRMED')
    }
    try { here({ kind, title, details: items }) } catch (error) { log(`confirm: ${error.message}`) }
    const deadline = Date.now() + waitMs
    let answer
    while (!signal?.aborted && Date.now() < deadline) {
      try {
        const reply = await api(`/api/v1/device/confirmations/${asked.id}?wait=${Math.max(1000, Math.min(25_000, deadline - Date.now()))}`)
        if (reply.status === 'allowed' || reply.status === 'denied') { answer = { allowed: reply.status === 'allowed', by: reply.by ?? '账号' }; break }
        if (reply.status === 'expired' || reply.status === 'cancelled') break
      } catch (error) { log(`confirm: ${error.code ?? error.message}`); await new Promise(resolve => setTimeout(resolve, 3000)) }
    }
    // Answered another way, or no answer: the account's list drops it.
    if (!answer) void api(`/api/v1/device/confirmations/${asked.id}`, { method: 'DELETE' }).catch(() => {})
    if (!answer) throw failure(signal?.aborted ? '这一步已经在别处处理了' : '本人没有在两分钟内确认，这一步没有执行', 'NOT_CONFIRMED')
    if (!answer.allowed) throw failure(`本人拒绝了这一步（${answer.by}）`, 'NOT_CONFIRMED', { refused: true })
    return { allowed: true, by: answer.by }
  }
}
