/**
 * The 服务 page of the device panel (services.js): the web services this computer publishes, publishing one and
 * removing one; sharing them is on the workbench web page (opened in the default browser from here).
 *
 *   view → here    { type: 'refresh' } | { type: 'publish', name, url } | { type: 'remove', key } | { type: 'open', url }
 *                  | { type: 'protocol', protocol } (the tunnel's: http2, quic or auto)
 *   here → view    { type: 'state', items, available, workbench?, busy?, notice?, error? }
 */

/**
 * @param {{ list: () => object, publish: (request: object) => Promise<object>, remove: (key: string) => Promise<object>, protocol: (value: string) => object,
 *   workbench: () => string | undefined, open: (url: string) => void, log?: (line: string) => void }} options
 */
export function createServicesPage({ list, publish, remove, protocol, workbench, open, log = () => {} }) {
  let busy = null, notice, error

  function page(send) {
    let data = {}
    const publishState = () => send({ type: 'state', ...data, ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    function refresh() {
      try {
        const url = workbench()
        data = { ...list(), available: Boolean(url), ...(url ? { workbench: url } : {}) }
        publishState()
      } catch (problem) { log(`services page: ${problem.message}`); data = { items: [], available: false }; error = problem.message; publishState() }
    }
    async function run(text, work, done) {
      busy = text; notice = error = undefined
      publishState()
      try { notice = done(await work()) }
      catch (problem) { error = problem.message }
      finally { busy = null; refresh() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { refresh(); return }
      // Only a page of this workbench or of a published service: the view sends what it was given.
      if (m?.type === 'open' && typeof m.url === 'string' && /^https:\/\//.test(m.url)) { open(m.url); return }
      if (busy) return
      if (m?.type === 'publish' && typeof m.name === 'string' && typeof m.url === 'string') {
        await run('正在发布（第一次要建隧道、下载 Cloudflare 连接器，可能要一两分钟）…', () => publish({ name: m.name, url: m.url }), item => `已发布「${item.name}」，地址在下面的列表里`)
      } else if (m?.type === 'protocol' && typeof m.protocol === 'string') {
        await run('正在切换隧道协议…', async () => protocol(m.protocol), result => `隧道协议改为 ${result.protocol.toUpperCase()}，正在重连`)
      } else if (m?.type === 'remove' && typeof m.key === 'string') {
        await run('正在移除…', () => remove(m.key), result => `已移除「${result.removed}」`)
      }
    }
    refresh()
    return { handle, refresh }
  }

  return { open: page }
}
