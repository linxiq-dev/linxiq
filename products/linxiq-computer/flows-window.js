/**
 * The 做法库 page of the device panel (flows.js): the flows the person allowed in, each step said in their words, the
 * site memory, and the Agents' proposals waiting. This window is the person's (an Agent cannot operate it): removing a
 * flow or a site note here takes effect at once. Proposals are answered on the web, signed in: `approvals` opens the
 * web's 权限 page in the browser.
 *
 *   view → here    { type: 'refresh' } | { type: 'remove', id } | { type: 'revoke', id, version, updatedAt, step } | { type: 'forget', host, note? } | { type: 'approvals' }
 *   here → view    { type: 'state', flows, sites, proposals, computer, busy?, notice?, error? }
 */

/**
 * @param {{ view: () => object, remove: (id: string) => object, revoke: (id: string, version: number, updatedAt: number, step: number) => void, forget: (host: string, note?: string) => object, approvals: () => Promise<string>, log?: (line: string) => void }} options
 */
export function createFlowsPage({ view, remove, revoke, restore, forget, approvals, log = () => {} }) {
  function open(send) {
    let data = {}, notice, error
    const publish = () => send({ type: 'state', ...data, ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    function refresh() {
      try { data = { ...view() } } catch (problem) { log(`flows page: ${problem.message}`); error = problem.message }
      publish()
    }
    async function handle(m) {
      notice = error = undefined
      try {
        if (m?.type === 'remove' && typeof m.id === 'string') { remove(m.id); notice = '已删除，会同步到账号里的其他电脑' }
        else if (m?.type === 'revoke' && typeof m.id === 'string' && [m.version, m.updatedAt, m.step].every(Number.isSafeInteger)) {
          revoke(m.id, m.version, m.updatedAt, m.step); notice = '已收回授权'
        }
        else if (m?.type === 'restore' && typeof m.id === 'string' && Number.isSafeInteger(m.version)) {
          const saved = restore(m.id, m.version, m.updatedAt)
          notice = '已恢复第 ' + m.version + ' 版的内容，保存为第 ' + saved.version + ' 版。'
        }
        else if (m?.type === 'forget' && typeof m.host === 'string') { forget(m.host, typeof m.note === 'string' ? m.note : undefined); notice = '已删除' }
        else if (m?.type === 'approvals') {
          await approvals()
          notice = '请在网页权限中心用同一账号登录，再同意或拒绝'
        }
      } catch (problem) { error = problem.message }
      refresh()
    }
    refresh()
    return { handle, refresh }
  }
  return { open }
}
