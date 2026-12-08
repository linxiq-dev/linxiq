/**
 * The 服务 page of the device panel (services.js): the web services this computer publishes, publishing one and
 * removing one; the account's services and organization shares come from its Remote.
 *
 *   view → here    { type: 'refresh' } | { type: 'publish', name, url } | { type: 'remove', key } | { type: 'open', url }
 *                  | { type: 'protocol', protocol } (the tunnel's: http2, quic or auto)
 *   here → view    { type: 'state', items, available, workbench?, busy?, notice?, error? }
 */

/**
 * @param {{ list: () => object, publish: (request: object) => Promise<object>, remove: (key: string) => Promise<object>, protocol: (value: string) => object,
 *   workbench: () => string | undefined, open: (url: string) => void, openLink?: (url: string) => Promise<string | undefined>, log?: (line: string) => void,
 *   sharing?: ReturnType<import('./service-sharing.js').createServiceSharing>, canShare?: () => boolean }} options
 */
export function createServicesPage({ list, publish, remove, protocol, workbench, open, openLink, log = () => {}, sharing, canShare = () => false }) {
  let busy = null, notice, error

  function page(send) {
    let data = {}, accountServices, shareError, issued, loadedAt = 0, loading
    const publishState = () => send({ type: 'state', ...data, ...(accountServices ? { accountServices } : {}),
      ...(shareError ? { shareError } : {}), ...(issued ? { issued } : {}), ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    function refresh(force = false) {
      try {
        const url = workbench()
        data = { ...list(), available: Boolean(url), ...(url ? { workbench: url } : {}) }
        publishState()
      } catch (problem) { log(`services page: ${problem.message}`); data = { items: [], available: false }; error = problem.message; publishState() }
      if (!sharing || !canShare()) {
        if (accountServices || shareError || issued) { accountServices = shareError = issued = undefined; publishState() }
        return
      }
      if (loading) return force ? loading.then(() => refresh(true)) : loading
      if (!force && Date.now() - loadedAt < 15_000) return
      loading = sharing.list().then(result => { accountServices = result; shareError = undefined })
        .catch(problem => { shareError = problem.message })
        .finally(() => { loadedAt = Date.now(); loading = undefined; publishState() })
      return loading
    }
    async function run(text, work, done) {
      busy = text; notice = error = undefined
      publishState()
      try { notice = done(await work()) }
      catch (problem) { error = problem.message }
      finally { busy = null; await refresh(true) }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(true); return }
      // Only a page of this workbench or of a published service: the view sends what it was given.
      if (m?.type === 'open' && typeof m.url === 'string' && /^https:\/\//.test(m.url)) {
        // A service opens through a one-use link that signs this computer's browser in to it (no web sign-in); the plain
        // address when the Server has none (an older one) or says no. The workbench page opens as it is.
        if (!openLink || m.url === workbench()) { open(m.url); return }
        const link = await openLink(m.url).catch(problem => { log(`services: open link: ${problem.message}`); return undefined })
        open(link ?? m.url); return
      }
      if (busy) return
      if (m?.type === 'publish' && typeof m.name === 'string' && typeof m.url === 'string') {
        await run('正在发布（第一次要建隧道、下载 Cloudflare 连接器，可能要一两分钟）…', () => publish({ name: m.name, url: m.url }), item => `已发布「${item.name}」，地址在下面的列表里`)
      } else if (m?.type === 'protocol' && typeof m.protocol === 'string') {
        await run('正在切换隧道协议…', async () => protocol(m.protocol), result => `隧道协议改为 ${result.protocol.toUpperCase()}，正在重连`)
      } else if (m?.type === 'remove' && typeof m.key === 'string') {
        await run('正在移除…', () => remove(m.key), result => `已移除「${result.removed}」`)
      } else if (sharing && canShare()) {
        if (m?.type === 'hide-issued') { issued = undefined; publishState() }
        else if (m?.type === 'issue-personal' && typeof m.serviceId === 'string' && ['link', 'code'].includes(m.kind)) {
          issued = undefined
          await run('等待本人确认…', () => sharing.issuePersonal(m.serviceId, m.kind), result => { issued = result; return '已生成个人分享' })
        } else if (m?.type === 'revoke-personal' && typeof m.serviceId === 'string' && typeof m.id === 'string' && ['shares', 'grants'].includes(m.section)) {
          await run('正在撤销个人授权…', () => sharing.revokePersonal(m.serviceId, m.section, m.id), () => '已撤销个人授权')
        } else if (['share-organization', 'revoke-organization'].includes(m?.type)
          && typeof m.serviceId === 'string' && typeof m.organizationId === 'string') {
          const share = m.type === 'share-organization'
          await run(share ? '等待本人确认…' : '正在撤销共享…',
            () => share ? sharing.share(m.serviceId, m.organizationId) : sharing.revoke(m.serviceId, m.organizationId),
            () => share ? '已共享给组织' : '已撤销组织共享')
        }
      }
    }
    refresh()
    return { handle, refresh }
  }

  return { open: page }
}
