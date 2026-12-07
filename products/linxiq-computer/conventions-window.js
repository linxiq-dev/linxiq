/**
 * The 使用约定 page of the device panel (conventions.js): the account's usage conventions, the Agents' proposals
 * waiting, and the person's changes. Saving, removing and approving ask the person to confirm on this computer
 * (Touch ID on a Mac); where this computer cannot approve, the page shows the conventions and says where to change them.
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
      const confirming = !data?.canApprove ? '正在处理…' : data.platform === 'win32' ? '请在弹出的灵栖窗口里核对并确定，再用 Windows Hello（PIN、指纹或人脸）验证…' : '请在弹出的窗口里用触控 ID 或密码确认…'
      if (m?.type === 'save' && typeof m.scope === 'string' && typeof m.text === 'string') await run(confirming, () => save({ scope: m.scope, text: m.text }), () => '已保存，会同步到账号里的其他电脑')
      else if (m?.type === 'remove' && typeof m.id === 'string') await run(confirming, () => save({ id: m.id, remove: true }), () => '已删除')
      else if (m?.type === 'decide' && typeof m.id === 'string') await run(m.approve ? confirming : '正在处理…', () => decide({ id: m.id, approve: m.approve === true }), result => result.outcome === 'approved' ? '已确认，提议生效' : '已拒绝这条提议')
    }
    refresh()
    return { handle, refresh }
  }

  return { open }
}
