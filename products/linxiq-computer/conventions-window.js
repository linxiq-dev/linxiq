/**
 * The 账号记事本 page of the device panel (conventions.js; the usage conventions merged into it): the account notebook,
 * the Agents' proposals waiting, and the person's changes. This window is the person's (an Agent cannot operate it):
 * saving and removing here take effect at once. Proposals are answered on the web, signed in (OAuth: since 2026-12-13
 * linxiq's own windows approve nothing): `approvals` opens the web's 权限 page in the browser.
 *
 *   view → here    { type: 'refresh' } | { type: 'save', id?, scope, text } (id: change that entry) | { type: 'remove', id } | { type: 'approvals' }
 *   here → view    { type: 'state', entries, proposals, canApprove, computer, busy?, notice?, error? }
 */

/**
 * @param {{ view: () => object, save: (request: object) => Promise<object>, approvals: () => string | undefined, log?: (line: string) => void }} options
 */
export function createConventionsPage({ view, save, approvals, log = () => {} }) {
  let busy = null, notice, error

  function open(send) {
    let data
    const publish = () => send({ type: 'state', ...data, ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    function refresh() {
      try { data = { ...view() }; publish() }
      catch (problem) { log(`conventions page: ${problem.message}`); send({ type: 'state', ...data, error: problem.message }) }
    }
    async function run(text, work, done) {
      busy = text; notice = error = undefined
      publish()
      try { notice = done(await work()) }
      catch (problem) { error = problem.code === 'NOT_CONFIRMED' ? '没有确认，未做修改' : problem.message }
      finally { busy = null; refresh() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { refresh(); return }
      if (busy) return
      const confirming = '正在处理…'
      if (m?.type === 'save' && typeof m.scope === 'string' && typeof m.text === 'string') {
        const edit = typeof m.id === 'string' && m.id ? { id: m.id } : {}
        await run(confirming, () => save({ ...edit, scope: m.scope, text: m.text }), () => edit.id ? '已修改，会同步到账号里的其他电脑' : '已保存，会同步到账号里的其他电脑')
      }
      else if (m?.type === 'remove' && typeof m.id === 'string') await run(confirming, () => save({ id: m.id, remove: true }), () => '已删除')
      else if (m?.type === 'approvals') {
        const url = approvals()
        notice = url ? `已在浏览器里打开「权限」：${url}，在那里同意或拒绝` : undefined; error = url ? undefined : '还没登录灵栖服务器'
        refresh()
      }
    }
    refresh()
    return { handle, refresh }
  }

  return { open }
}
