/**
 * A step held for the person (device-policy.js items, 一键确认, secret.use, plugin.action/plugin.write, flow.step, …):
 * asked on the 1.0 account server as an Authorization (linxiq-remote auth/authorizations.ts), shown to the person on
 * the web's unified approval pages (`/a/<id>` and `/app/access`) where they allow or refuse it while signed in.
 *
 *   account  POST /api/v1/authorizations          (device Bearer token via requireUserOrDevice; no cookie/CSRF needed)
 *            GET  /api/v1/authorizations/:id      ({ authorization: { id, status, decidedAt, scope, expiresAt } })
 *   statuses pending | approved | rejected | expired (expired is also set by the server when ttlMs runs out)
 *   kinds    device_login | payment_confirm | plugin_action | vault_reset | assist_elevate — legacy client kinds such
 *            as `secret.use` or `plugin.action` are mapped onto them (`plugin_action` needs only a click; `payment_confirm`
 *            additionally asks the person for the 6-digit email code on the approval page).
 *
 * Ten minutes by default (`waitMs` for a step that can wait longer, up to 24h which the server allows); no answer refuses
 * the step. `asked`: an authorization id already created (`onAsked(id)` gave it), waited for again (after a restart); gone
 * from the Server, it throws GONE. Without the Server it cannot be asked: refused at once.
 */
import { createHash, randomUUID } from 'node:crypto'

const WAIT_MS = 600_000
const POLL_MS = 2_000
const MAX_BODY_BYTES = 180_000 // server readJsonBody default cap is 256 KiB
const failure = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra })

/** Map any internal/legacy client kind onto a valid 1.0 AuthorizationKind. */
export function authorizationKindFor(kind, payment) {
  const raw = String(kind ?? '')
  if (payment === true || /payment|pay\b/i.test(raw)) return 'payment_confirm'
  if (raw === 'vault_reset') return 'vault_reset'
  if (raw === 'assist_elevate') return 'assist_elevate'
  return 'plugin_action'
}

function firstUrlHost(items) {
  for (const item of items) {
    const match = /https?:\/\/[^\s)）]+/i.exec(String(item))
    if (match) {
      try { return new URL(match[0]).hostname } catch { /* ignore malformed */ }
    }
  }
  return undefined
}

function buildScope({ kind, authzKind, title, items, payment, amount, scope, content, technical }) {
  if (authzKind === 'payment_confirm') {
    const host = firstUrlHost(items)
    return {
      summary: [title.slice(0, 200), ...items].join('；').slice(0, 1500),
      ...(host ? { merchant: host } : {}),
      ...(amount !== undefined && amount !== null ? { amount } : {}),
    }
  }
  const out = {
    '事项': title.slice(0, 200),
    '来源': String(kind || authzKind).slice(0, 80),
    ...(items.length ? { '详情': items.join('\n').slice(0, 2000) } : {}),
    ...(content !== undefined && content !== null && content !== '' ? { '内容': String(content).slice(0, 4000) } : {}),
    ...(technical !== undefined && technical !== null && technical !== '' ? { '技术细节': String(technical).slice(0, 8000) } : {}),
    ...(scope !== undefined && scope !== null && scope !== '' ? { '校验': createHash('sha256').update(String(scope)).digest('hex').slice(0, 16) } : {}),
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_BODY_BYTES) {
    delete out['技术细节']
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_BODY_BYTES) delete out['内容']
  }
  return out
}

/**
 * @param {{ server: () => string | undefined, token: () => Promise<string>, here?: (step: { kind: string, title: string, details: string[] }) => void,
 *   fetch?: typeof fetch, log?: (line: string) => void, waitMs?: number, sleep?: (ms: number) => Promise<void>, pollMs?: number }} options
 */
export function createConfirm({ server, token, here = () => {}, fetch: request = globalThis.fetch, log = () => {}, waitMs = WAIT_MS, sleep: sleepImpl, pollMs = POLL_MS, now = () => Date.now() }) {
  const sleep = sleepImpl ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  async function api(path, { method = 'GET', body, signal } = {}) {
    const base = server()
    if (!base) throw failure('这台电脑没有连上灵栖服务器', 'UNAVAILABLE')
    const timeout = AbortSignal.timeout(20_000)
    const response = await request(new URL(path, base), {
      method,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { authorization: `Bearer ${await token()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = data?.error?.code ?? `HTTP_${response.status}`
      throw failure(data?.error?.message ?? data?.error?.message_zh ?? code, code, { status: response.status })
    }
    return data
  }

  async function confirm({ kind, title = '灵栖操作确认', details = [], payment, scope, amount, content, technical, signal, waitMs: wait = waitMs, asked: earlier, onAsked = () => {} }) {
    if (!server()) throw failure('这一步要本人确认，但这台电脑没有连上灵栖服务器，没法把请求推给你', 'NOT_CONFIRMED')
    const items = (Array.isArray(details) ? details : [details]).map(item => String(item).slice(0, 400)).filter(Boolean).slice(0, 8)
    const shownTitle = String(title || '灵栖操作确认').slice(0, 120)
    const waitBudget = Math.max(5_000, Number(wait) || waitMs)
    const authzKind = authorizationKindFor(kind, payment)
    const builtScope = buildScope({ kind, authzKind, title: shownTitle, items, payment, amount, scope, content, technical })
    signal?.throwIfAborted()

    let id = earlier
    let expiresAt
    let approveUrl
    if (!id) {
      let created
      try {
        created = await api('/api/v1/authorizations', {
          method: 'POST',
          signal,
          body: {
            kind: authzKind,
            idempotencyKey: randomUUID(),
            ttlMs: Math.min(24 * 3600_000, Math.max(30_000, waitBudget)),
            ...(authzKind !== 'payment_confirm' ? { agentLabel: String(kind || '').slice(0, 128) } : {}),
            scope: builtScope,
          },
        })
      } catch (error) {
        if (signal?.aborted) throw failure('这一步已经在别处处理了', 'NOT_CONFIRMED', { expired: false })
        log(`confirm: not asked on the account (${error.code ?? error.message})`)
        throw failure(`这一步要本人确认，但没能把请求推给你（${error.code ?? error.message}）`, 'NOT_CONFIRMED')
      }
      const authorization = created?.authorization ?? created
      if (typeof authorization?.id !== 'string' || !authorization.id) {
        throw failure('服务器没有返回有效的授权单号', 'UNAVAILABLE')
      }
      id = authorization.id
      expiresAt = authorization.expiresAt
      approveUrl = created?.approveUrl
      try { onAsked(id) } catch (error) { log(`confirm: onAsked failed: ${error.message}`) }
      try { here({ kind, title: shownTitle, details: items, id, emailed: false, approveUrl }) } catch (error) { log(`confirm: here failed: ${error.message}`) }
    }

    const deadline = Math.min(now() + waitBudget, Number.isFinite(Number(expiresAt)) ? Number(expiresAt) + 5_000 : Number.MAX_SAFE_INTEGER)
    const readOnce = async () => {
      const data = await api(`/api/v1/authorizations/${encodeURIComponent(id)}`, { signal })
      return data?.authorization ?? data
    }
    try {
      while (!signal?.aborted && now() < deadline) {
        let auth
        try {
          auth = await readOnce()
        } catch (error) {
          if (signal?.aborted) break
          if (error?.status === 404 || error?.code === 'AUTHORIZATION_NOT_FOUND' || error?.code === 'HTTP_404') {
            throw failure('这个确认请求在服务器上已经没有了', 'GONE')
          }
          log(`confirm: poll ${id}: ${error?.code ?? error.message}`)
          await sleep(3_000)
          continue
        }
        if (auth?.status === 'approved') {
          return { allowed: true, by: '本人', id: auth.id ?? id, receipt: auth.id ?? id, approvedAt: auth.decidedAt ?? Date.now() }
        }
        if (auth?.status === 'rejected') throw failure('本人拒绝了这一步', 'NOT_CONFIRMED', { refused: true })
        if (auth?.status === 'expired') throw failure('这一步的确认已过期，没有执行', 'NOT_CONFIRMED', { expired: true })
        await sleep(pollMs)
      }
    } catch (error) {
      if (signal?.aborted) throw failure('这一步已经在别处处理了', 'NOT_CONFIRMED', { expired: false })
      throw error
    }
    throw failure(signal?.aborted ? '这一步已经在别处处理了' : `本人没有在 ${Math.max(1, Math.round(waitBudget / 60_000))} 分钟内确认，这一步没有执行`,
      'NOT_CONFIRMED', { expired: !signal?.aborted })
  }

  /** Non-payment flow step approvals may be reused for the same flow revision + step while still approved on the server. */
  confirm.verifyFlowReceipt = async ({ scope, receipt, approvedAt } = {}) => {
    if (typeof receipt !== 'string' || !receipt) return false
    try {
      const data = await api(`/api/v1/authorizations/${encodeURIComponent(receipt)}`)
      const auth = data?.authorization ?? data
      if (auth?.status !== 'approved') return false
      if (scope !== undefined && scope !== null) {
        const expected = createHash('sha256').update(String(scope)).digest('hex').slice(0, 16)
        if (auth.scope?.['校验'] !== expected) return false
      }
      if (approvedAt !== undefined && approvedAt !== null && auth.decidedAt !== undefined && auth.decidedAt !== null) {
        return Number(auth.decidedAt) === Number(approvedAt)
      }
      return true
    } catch (error) {
      log(`confirm: verifyFlowReceipt ${receipt}: ${error?.code ?? error.message}`)
      return false
    }
  }
  return confirm
}
