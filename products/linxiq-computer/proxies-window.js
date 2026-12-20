/**
 * The 代理池 page controller of the device panel (proxy-pool.js + mihomo-gateway.js):
 * lets the computer's owner add/remove/sync account-wide proxy sources (stored encrypted in AccountVault),
 * inspect probed node health / residential tags / exit IPs, and manage active local Mihomo leases.
 */
export function createProxiesPage({ pool, gateway, log = () => {} }) {
  let busy = null, notice, error

  function open(send) {
    let data = { sources: [], nodes: [], gateway: { running: false, leaseCount: 0, leases: [] } }
    async function publish() {
      send({ type: 'state', ...data, busy, notice, error })
    }
    async function refresh() {
      try {
        const [sources, nodes] = await Promise.all([pool.listSources(), pool.listNodes()])
        data = { sources, nodes, gateway: gateway.status() }
        await publish()
      } catch (problem) {
        log(`proxies page: ${problem.message}`)
        send({ type: 'state', ...data, error: problem.message })
      }
    }
    async function run(label, work) {
      busy = label; notice = error = undefined
      await publish()
      try { notice = await work() }
      catch (problem) { error = problem.message }
      finally { busy = null; await refresh() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(); return }
      if (busy) return
      if (m?.type === 'add-source') {
        await run('正在保存并同步代理源…', async () => {
          const saved = await pool.addSource(m.source ?? {})
          const synced = await pool.syncSource(saved.id)
          const first = synced[0]
          return first?.ok ? `已添加「${saved.name}」（导入 ${first.nodes} 个节点，连通性请看节点状态）` : `已保存「${saved.name}」，但同步失败：${first?.error ?? '未知错误'}`
        })
        return
      }
      if (m?.type === 'remove-source' && typeof m.id === 'string') {
        await run('正在删除代理源…', async () => {
          const removed = await pool.removeSource(m.id)
          return `已删除代理源「${removed.name}」`
        })
        return
      }
      if (m?.type === 'sync-source') {
        await run('正在同步代理节点…', async () => {
          const synced = await pool.syncSource(typeof m.id === 'string' && m.id ? m.id : undefined)
          const okCount = synced.filter(s => s.ok).reduce((a, b) => a + b.nodes, 0)
          const failed = synced.filter(s => !s.ok)
          return failed.length ? `同步完成（${okCount} 个节点，${failed.length} 个源失败）` : `已同步 ${okCount} 个代理节点，连通性请看节点状态。`
        })
        return
      }
      if (m?.type === 'rebind-lease' && typeof m.leaseId === 'string') {
        await run('正在热切出口 IP…', async () => {
          const next = await gateway.rebind(m.leaseId, { sameCountry: m.sameCountry !== false })
          return `已热切到 ${next.exitIp}（${next.country || '未知'}）`
        })
        return
      }
      if (m?.type === 'release-lease' && typeof m.leaseId === 'string') {
        await run('正在释放代理端口…', async () => {
          await gateway.release(m.leaseId)
          return '已释放该代理槽位'
        })
      }
    }
    void refresh()
    return { handle, refresh }
  }

  return { open }
}
