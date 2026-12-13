/**
 * The 做法库 page of the device panel (flows.js): the flows the person allowed in, each step said in their words, the
 * site memory, and the Agents' proposals waiting. This window is the person's (an Agent cannot operate it): removing a
 * flow or a site note here takes effect at once. Proposals are answered on the web, signed in: `approvals` opens the
 * web's 权限 page in the browser.
 *
 *   view → here    { type: 'refresh' } | { type: 'remove', id } | { type: 'forget', host, note? } (no note: all of the site) | { type: 'approvals' }
 *   here → view    { type: 'state', flows, sites, proposals, computer, busy?, notice?, error? }
 */

/**
 * @param {{ view: () => object, remove: (id: string) => object, forget: (host: string, note?: string) => object, approvals: () => string | undefined, log?: (line: string) => void }} options
 */
export function createFlowsPage({ view, remove, forget, approvals, log = () => {} }) {
  function open(send) {
    let data = {}, notice, error
    const publish = () => send({ type: 'state', ...data, ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    function refresh() {
      try { data = { ...view() } } catch (problem) { log(`flows page: ${problem.message}`); error = problem.message }
      publish()
    }
    function handle(m) {
      notice = error = undefined
      try {
        if (m?.type === 'remove' && typeof m.id === 'string') { remove(m.id); notice = '已删除，会同步到账号里的其他电脑' }
        else if (m?.type === 'forget' && typeof m.host === 'string') { forget(m.host, typeof m.note === 'string' ? m.note : undefined); notice = '已删除' }
        else if (m?.type === 'approvals') {
          const url = approvals()
          if (url) notice = `已在浏览器里打开「权限」：${url}，在那里同意或拒绝`; else error = '还没登录灵栖服务器'
        }
      } catch (problem) { error = problem.message }
      refresh()
    }
    refresh()
    return { handle, refresh }
  }
  return { open }
}
