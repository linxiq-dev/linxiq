/**
 * A step held for the person (the policy's device items, device-policy.js; 一键确认): asked here and on the account at
 * once, whichever answers first.
 *
 *   here     the approval key's dialog (approval-key.js: Touch ID or the login password on a Mac, Windows Hello), showing
 *            the step; the person confirming it allows it, cancelling it refuses it
 *   account  POST /api/v1/device/confirmations: linxiq's 权限 on the person's other computers and the web on a phone
 *            show it with 同意 / 拒绝 (linxiq-remote confirmations.ts); this computer waits for the answer
 *
 * Two minutes at most; no answer refuses the step. Where neither can ask (no approval key here, no Server), it is refused
 * at once, saying why.
 */
const WAIT_MS = 120_000
const failure = (message, code) => Object.assign(new Error(message), { code })

/**
 * @param {{ server: () => string | undefined, token: () => Promise<string>, signer?: () => ({ sign(text: string, options?: { signal?: AbortSignal }): Promise<unknown> } | null),
 *   fetch?: typeof fetch, log?: (line: string) => void, waitMs?: number }} options
 */
export function createConfirm({ server, token, signer = () => null, fetch: request = globalThis.fetch, log = () => {}, waitMs = WAIT_MS }) {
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
   * Asks for one step: { kind, title, details } for the account's list, `text` for the dialog here.
   * Resolves { allowed: true, by } or throws NOT_CONFIRMED (refused, or no answer in time).
   */
  return async function confirm({ kind, title, details = [], text = [title, ...details].join('\n') }) {
    const local = signer()
    if (!local && !server()) throw failure('这一步要本人确认，但这台电脑既不能在本机确认，也没有连上灵栖服务器', 'NOT_CONFIRMED')
    const stop = new AbortController(), deadline = Date.now() + waitMs, never = new Promise(() => {})
    const answers = []
    // Here: the dialog (where this computer has an approval key).
    if (local) {
      answers.push(local.sign(text, { signal: stop.signal }).then(() => ({ allowed: true, by: '本机' }),
        error => error.code === 'NOT_CONFIRMED' && !stop.signal.aborted ? { allowed: false, by: '本机' } : never))
    }
    // The account: the person's other computers and phone.
    let asked
    answers.push((async () => {
      try { asked = await api('/api/v1/device/confirmations', { method: 'POST', body: { kind, title: title.slice(0, 120), details: details.map(item => String(item).slice(0, 400)).slice(0, 8) } }) }
      catch (error) { log(`confirm: not asked on the account (${error.code ?? error.message})`); return never }
      while (!stop.signal.aborted && Date.now() < deadline) {
        try {
          const answer = await api(`/api/v1/device/confirmations/${asked.id}?wait=25000`)
          if (answer.status === 'allowed' || answer.status === 'denied') return { allowed: answer.status === 'allowed', by: answer.by ?? '账号', remote: true }
          if (answer.status === 'expired' || answer.status === 'cancelled') break
        } catch (error) { log(`confirm: ${error.code ?? error.message}`); await new Promise(resolve => setTimeout(resolve, 3000)) }
      }
      return never
    })())
    let timer
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ allowed: false, by: null }), waitMs) })
    const answer = await Promise.race([...answers, timeout])
    clearTimeout(timer)
    stop.abort()
    // Answered here (or not at all): the account's list drops it.
    if (asked && !answer.remote) void api(`/api/v1/device/confirmations/${asked.id}`, { method: 'DELETE' }).catch(() => {})
    if (!answer.allowed) throw failure(answer.by === null ? '本人没有在两分钟内确认，这一步没有执行' : `本人拒绝了这一步（${answer.by}）`, 'NOT_CONFIRMED')
    return { allowed: true, by: answer.by }
  }
}
