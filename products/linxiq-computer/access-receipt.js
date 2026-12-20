/** An operation whose authenticated device receives the result only after the mailbox approves it. */
const stopped = (message, code) => Object.assign(new Error(message), { code })
const MAX_WAIT = 10 * 60_000

export async function awaitDeviceApproval(initial, request, { signal, onPending = () => {} } = {}) {
  if (initial?.approvalRequired !== true) return initial
  const { id, expiresAt } = initial
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || !Number.isFinite(expiresAt)) {
    throw stopped('没有收到有效的邮件确认请求', 'CONFIRMATION_NOT_FOUND')
  }
  const path = `/api/v1/device/confirmations/${id}`, deadline = Math.min(expiresAt, Date.now() + MAX_WAIT)
  onPending(id)
  while (!signal?.aborted && Date.now() < deadline) {
    const result = await request('GET', `${path}?wait=${Math.min(20_000, Math.max(0, deadline - Date.now()))}`)
    if (signal?.aborted) break
    if (result?.status === 'allowed' && Object.hasOwn(result, 'result')) return result.result
    if (result?.status === 'denied') throw stopped('账号邮箱拒绝了这项操作', 'CONFIRMATION_DENIED')
    if (result?.status !== 'pending') throw stopped('这项确认已失效，请重新发起', 'CONFIRMATION_EXPIRED')
  }
  if (signal?.aborted) void request('DELETE', path).catch(() => {})
  throw stopped(signal?.aborted ? '已取消等待邮件确认' : '等待账号邮箱确认超时', signal?.aborted ? 'CANCELLED' : 'CONFIRMATION_EXPIRED')
}
