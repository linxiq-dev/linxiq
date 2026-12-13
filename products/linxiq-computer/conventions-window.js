/**
 * The 账号记事本 page of the device panel (conventions.js; the usage conventions merged into it): the account notebook,
 * the Agents' proposals waiting, and the person's changes. This window is the person's (an Agent cannot operate it):
 * saving, removing and approving here take effect at once, with no Touch ID or Windows Hello (since 2026-12-13).
 *
 *   view → here    { type: 'refresh' } | { type: 'save', scope, text } | { type: 'remove', id } | { type: 'decide', id, approve }
 *   here → view    { type: 'state', entries, proposals, canApprove, computer, busy?, notice?, error? }
 */

/**
 * @param {{ view: () => object, save: (request: object) => Promise<object>, decide: (request: object) => Promise<object>, log?: (line: string) => void }} options
 */
export function createConventionsPage({ view, save, decide, log = () => {} }) {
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
      if (m?.type === 'save' && typeof m.scope === 'string' && typeof m.text === 'string') await run(confirming, () => save({ scope: m.scope, text: m.text }), () => '已保存，会同步到账号里的其他电脑')
      else if (m?.type === 'remove' && typeof m.id === 'string') await run(confirming, () => save({ id: m.id, remove: true }), () => '已删除')
      else if (m?.type === 'decide' && typeof m.id === 'string') await run(m.approve ? confirming : '正在处理…', () => decide({ id: m.id, approve: m.approve === true }), result => result.outcome === 'approved' ? '已确认，提议生效' : '已拒绝这条提议')
    }
    refresh()
    return { handle, refresh }
  }

  return { open }
}
