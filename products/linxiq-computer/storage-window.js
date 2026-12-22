/**
 * 存储 native home tab (view/src/storage.rs): disk composition & capacity,
 * local storage contribution, multi-device policy tuning, and open folder.
 */
const sortNodes = (nodes, selfId) => [...(Array.isArray(nodes) ? nodes : [])].sort((a, b) => {
  const aSelf = a?.device === selfId ? 0 : 1
  const bSelf = b?.device === selfId ? 0 : 1
  if (aSelf !== bSelf) return aSelf - bSelf
  const aOnline = a?.online ? 0 : 1
  const bOnline = b?.online ? 0 : 1
  if (aOnline !== bOnline) return aOnline - bOnline
  return String(a?.name ?? a?.device ?? '').localeCompare(String(b?.name ?? b?.device ?? ''))
})

export function createStoragePage({ storage, enabled = () => true, log = () => {} }) {
  function page(send) {
    let busy = null, notice, error, tree = null, loading = false, closed = false

    const publish = () => {
      if (closed) return
      if (!enabled()) {
        send({ type: 'state', available: false, ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
        return
      }
      const items = Array.isArray(tree?.items) ? tree.items : []
      const nodes = sortNodes(tree?.nodes, tree?.device)
      send({
        type: 'state',
        available: true,
        loading: loading && !tree,
        device: tree?.device ?? '',
        tier: tree?.tier ?? 'bridge',
        region: tree?.region ?? '',
        provider: tree?.provider ?? '',
        canOpen: tree?.canOpen === true,
        headless: tree?.headless === true,
        platform: tree?.platform ?? process.platform,
        storageError: tree?.error ?? '',
        settings: tree?.settings ?? { mode: 'cache', root: '', defaultRoot: true, storeDir: '', defaultStoreDir: true, cacheBytes: 0, lightBytes: 0, projects: [], dirSync: true },
        stats: tree?.stats ?? { usedBytes: 0, objectCount: 0 },
        plans: Array.isArray(tree?.plans) ? tree.plans : [],
        items,
        nodes,
        ...(busy ? { busy } : {}),
        ...(notice ? { notice } : {}),
        ...(error ? { error } : {}),
      })
    }

    async function refresh(sync = false) {
      if (closed) return
      if (!enabled()) { tree = null; publish(); return }
      if (loading && !sync) return
      loading = true
      publish()
      try {
        tree = sync ? await storage.sync() : await storage.tree({ sync: false })
      } catch (problem) {
        log(`storage page: ${problem.message}`)
        error = problem.message
      } finally {
        loading = false
        publish()
      }
    }

    async function run(label, work, done) {
      busy = label
      notice = error = undefined
      publish()
      try { notice = done(await work()) }
      catch (problem) { error = problem.message }
      finally { busy = null; await refresh(false) }
    }

    async function handle(m) {
      if (!m || typeof m !== 'object') return
      if (m.type === 'refresh') { error = notice = undefined; await refresh(true); return }
      if (m.type === 'open-folder') {
        try { await storage.openFolder() } catch (problem) { error = problem.message; publish() }
        return
      }
      if (busy) return
      if (m.type === 'configure') {
        const target = typeof m.device === 'string' && m.device.trim() ? m.device.trim() : undefined
        const patch = {}
        if (typeof m.mode === 'string') patch.mode = m.mode
        if (typeof m.root === 'string' && m.root.trim()) patch.root = m.root.trim()
        if (typeof m.storeDir === 'string') patch.storeDir = m.storeDir.trim()
        if (typeof m.dirSync === 'boolean') patch.dirSync = m.dirSync
        if (Number.isSafeInteger(m.cacheBytes) && m.cacheBytes >= 0) patch.cacheBytes = m.cacheBytes
        if (Number.isSafeInteger(m.lightBytes) && m.lightBytes >= 0) patch.lightBytes = m.lightBytes
        if (Array.isArray(m.projects)) patch.projects = m.projects.filter(p => typeof p === 'string' && p.trim())
        if (typeof m.tier === 'string' && m.tier) patch.tier = m.tier
        await run(target && target !== tree?.device ? '正在同步…' : '正在保存…',
          async () => { tree = await storage.configureNode(target, patch) },
          () => '已保存')
      }
    }

    const unsubscribe = storage.subscribe(() => { void refresh(false) })
    void refresh(false)
    return {
      handle,
      refresh: () => refresh(false),
      close() { closed = true; unsubscribe() },
    }
  }

  return { open: page }
}
