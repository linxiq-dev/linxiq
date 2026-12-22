/**
 * 共享存储 native home tab (view/src/storage.rs): browse/upload/download/pin/trash files,
 * manage multi-device storage roles & disk contribution (including Linux headless hosts),
 * issue short-lived project grants, and switch cloud storage plans.
 */
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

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
    let busy = null, notice, error, issued, grants = [], tree = null, loading = false, closed = false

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
        grants,
        ...(issued ? { issued } : {}),
        ...(busy ? { busy } : {}),
        ...(notice ? { notice } : {}),
        ...(error ? { error } : {}),
      })
    }

    async function refresh(sync = false) {
      if (closed) return
      if (!enabled()) { tree = null; grants = []; publish(); return }
      if (loading && !sync) return
      loading = true
      publish()
      try {
        tree = sync ? await storage.sync() : await storage.tree({ sync: false })
        grants = await storage.grants().catch(() => grants)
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
      if (m.type === 'hide-issued') { issued = undefined; publish(); return }
      if (m.type === 'open-folder') {
        try { await storage.openFolder() } catch (problem) { error = problem.message; publish() }
        return
      }
      if (busy) return
      if (m.type === 'upload' && typeof m.local === 'string' && typeof m.path === 'string') {
        const remote = m.path.trim()
        await run('正在上传文件…', () => storage.putFile(m.local, remote), item =>
          item.conflictOf ? `已上传冲突副本「${item.path}」（原文件：${item.conflictOf}）` : `已上传「${item.path}」`)
      } else if (m.type === 'download' && typeof m.path === 'string') {
        const name = basename(m.path)
        const dest = typeof m.out === 'string' && m.out.trim()
          ? m.out.trim()
          : join(homedir(), 'Downloads', name)
        await run('正在按需下载文件…', () => storage.getFile(m.path, dest), res => `已下载到 ${res.savedTo}（来源 ${res.source}）`)
      } else if (m.type === 'edit' && typeof m.action === 'string' && typeof m.path === 'string' && Number.isSafeInteger(m.baseRev)) {
        const labels = { pin: '正在设为常驻…', unpin: '正在取消常驻…', move: '正在移动文件…', copy: '正在复制文件…', delete: '正在移入回收站…', restore: '正在恢复文件…' }
        const doneLabels = { pin: '已设为本机常驻', unpin: '已取消本机常驻', move: '已移动文件', copy: '已复制文件', delete: '已移入回收站（保留 30 天）', restore: '已从回收站恢复' }
        await run(labels[m.action] ?? '正在处理…',
          () => storage.edit({ action: m.action, path: m.path, baseRev: m.baseRev, ...(typeof m.to === 'string' && m.to.trim() ? { to: m.to.trim() } : {}) }),
          () => doneLabels[m.action] ?? '操作已完成')
      } else if (m.type === 'configure') {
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
        await run(target && target !== tree?.device ? '正在同步到目标设备…' : '正在保存存储设置…',
          async () => { tree = await storage.configureNode(target, patch) },
          () => target && target !== tree?.device ? '已更新远端设备供盘策略' : '已保存共享存储设置')
      } else if (m.type === 'grant') {
        issued = undefined
        const workspaceId = String(m.workspaceId ?? '').trim()
        const prefix = String(m.prefix ?? '').trim().replace(/^\/+/, '')
        const name = String(m.name ?? '').trim()
        const maxBytes = Math.max(1024 * 1024, Math.trunc(Number(m.maxBytes ?? 100 * 1024 * 1024)))
        const minutes = Math.min(Math.max(Math.trunc(Number(m.minutes ?? 30)), 1), 1440)
        await run('正在生成短期项目授权…',
          async () => {
            const res = await storage.grant({
              workspaceId,
              allowedPrefixes: [prefix ? `${workspaceId}/${prefix}` : workspaceId],
              name,
              write: m.write === true,
              maxBytes,
              expiresAt: Date.now() + minutes * 60_000,
            })
            issued = { id: res.id, token: res.token, name }
            grants = await storage.grants().catch(() => grants)
            return res
          },
          () => `已为「${name}」生成短期项目授权`)
      } else if (m.type === 'revoke' && typeof m.id === 'string') {
        await run('正在撤销项目授权…',
          async () => {
            await storage.revoke(m.id)
            if (issued?.id === m.id) issued = undefined
            grants = await storage.grants().catch(() => grants)
          },
          () => '已撤销项目授权')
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
