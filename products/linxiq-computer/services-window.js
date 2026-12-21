/**
 * 服务 on the home page (services.js): the account's web services as the workbench shows them (its Remote), with the
 * ones this computer publishes; publishing one here, pausing, removing, sharing.
 *
 *   view → here    { type: 'refresh' } | { type: 'publish', name, url } | { type: 'publish', name, command } (a stdio MCP server)
 *                  | { type: 'remove', key } | { type: 'open', url }
 *                  | { type: 'pause', key, paused } (this computer's) | { type: 'remote-pause', id, paused }
 *                  | { type: 'remote-remove', id } (another computer's, through the workbench)
 *                  | { type: 'protocol', protocol } (the tunnel's: http2, quic or auto)
 *   here → view    { type: 'state', items, available, workbench?, busy?, notice?, error? }
 */
import { callsView } from './activity-text.js'

/**
 * @param {{ list: () => object, publish: (request: object) => Promise<object>, remove: (key: string) => Promise<object>, protocol: (value: string) => object,
 *   workbench: () => string | undefined, open: (url: string) => void, openLink?: (url: string) => Promise<string | undefined>, log?: (line: string) => void,
 *   sharing?: ReturnType<import('./service-sharing.js').createServiceSharing>, canShare?: () => boolean, now?: () => number }} options
 */
export function createServicesPage({ list, publish, remove, pause, protocol, workbench, open, openLink, direct, log = () => {}, sharing, canShare = () => false, now = Date.now }) {
  let busy = null, notice, error

  /** The account's services, each of mine with who called it lately in words (callsView: 3 分钟前 as of now). */
  const withCalls = services => {
    if (!Array.isArray(services?.owned)) return services
    const at = now()
    return { ...services, owned: services.owned.map(item => {
      const recentCalls = callsView(item?.calls, at)
      return recentCalls ? { ...item, recentCalls } : item
    }) }
  }

  function page(send) {
    let data = {}, accountServices, shareError, issued, loadedAt = 0, loading
    const publishState = () => send({ type: 'state', ...data, ...(accountServices ? { accountServices: withCalls(accountServices) } : {}),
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
        const routes = [...(accountServices?.items ?? []), ...(accountServices?.shared ?? []), ...(data.items ?? [])]
        if (direct && m.url !== workbench()) {
          const local = await direct(m.url).catch(() => undefined)
          if (local) { open(local); return }
        }
        const known = routes.find(item => item.url === m.url && typeof item.openUrl === 'string')
        if (known?.openUrl.startsWith('https://')) { open(known.openUrl); return }
        // A service opens through a one-use link that signs this computer's browser in to it (no web sign-in); the plain
        // address when the Server has none (an older one) or says no. The workbench page opens as it is.
        if (!openLink || m.url === workbench()) { open(m.url); return }
        const link = await openLink(m.url).catch(problem => { log(`services: open link: ${problem.message}`); return undefined })
        open(link ?? m.url); return
      }
      if (busy) return
      if (m?.type === 'publish' && typeof m.name === 'string' && typeof m.command === 'string') {
        await run('正在试运行命令并发布（第一次运行 npx 之类要下载，可能要一两分钟）…', () => publish({ name: m.name, command: m.command }),
          item => item.note ? `已发布「${item.name}」。${item.note}` : `已发布「${item.name}」，MCP 客户端填它的地址即可`)
      } else if (m?.type === 'publish' && typeof m.name === 'string' && typeof m.url === 'string') {
        await run('正在发布（第一次要建隧道、下载 Cloudflare 连接器，可能要一两分钟）…', () => publish({ name: m.name, url: m.url }), item => `已发布「${item.name}」，地址在下面的列表里`)
      } else if (m?.type === 'protocol' && typeof m.protocol === 'string') {
        await run('正在切换隧道协议…', async () => protocol(m.protocol), result => `隧道协议改为 ${result.protocol.toUpperCase()}，正在重连`)
      } else if (m?.type === 'remove' && typeof m.key === 'string') {
        await run('正在移除…', () => remove(m.key), result => `已移除「${result.removed}」`)
      } else if (m?.type === 'pause' && typeof m.key === 'string' && typeof m.paused === 'boolean' && pause) {
        await run(m.paused ? '正在暂停…' : '正在恢复…', () => pause(m.key, m.paused), item => `${m.paused ? '已暂停' : '已恢复'}「${item.name}」`)
      } else if (sharing && canShare() && ['remote-pause', 'remote-remove'].includes(m?.type) && typeof m.id === 'string') {
        if (m.type === 'remote-remove') await run('正在移除…', () => sharing.removeService(m.id), () => '已移除，发布它的电脑上也会停止')
        else if (typeof m.paused === 'boolean') await run(m.paused ? '正在暂停…' : '正在恢复…', () => sharing.updateService(m.id, { paused: m.paused }), () => m.paused ? '已暂停' : '已恢复')
      } else if (sharing && canShare()) {
        if (m?.type === 'hide-issued') { issued = undefined; publishState() }
        else if (m?.type === 'issue-personal' && typeof m.serviceId === 'string' && ['link', 'code'].includes(m.kind)) {
          issued = undefined
          await run('正在生成…', () => sharing.issuePersonal(m.serviceId, m.kind), result => { issued = result; return '已生成个人分享' })
        } else if (m?.type === 'revoke-personal' && typeof m.serviceId === 'string' && typeof m.id === 'string' && ['shares', 'grants'].includes(m.section)) {
          await run('正在撤销个人授权…', () => sharing.revokePersonal(m.serviceId, m.section, m.id), () => '已撤销个人授权')
        } else if (['share-organization', 'revoke-organization'].includes(m?.type)
          && typeof m.serviceId === 'string' && typeof m.organizationId === 'string') {
          const share = m.type === 'share-organization'
          await run(share ? '正在共享…' : '正在撤销共享…',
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
