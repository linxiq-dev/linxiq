import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

export const STORAGE_USAGE = [
  '用法：linxiq storage <命令> [参数]',
  '  status [--json]                                  查看共享存储状态、本机供盘与全账号设备节点',
  '  ls [前缀] [--trash] [--json]                     列出项目与文件（默认活跃文件）',
  '  get <项目/文件> [本机路径|-]                       按需下载文件到本机（- 输出到标准输出）',
  '  put <本机文件> <项目/文件> [--base-rev N|--overwrite] 上传本机文件到共享存储',
  '  rm <项目/文件>                                    移入回收站（保留 30 天）',
  '  restore <项目/文件>                               从回收站恢复',
  '  mv <原路径> <新路径>                              移动或重命名文件',
  '  cp <原路径> <新路径>                              复制文件',
  '  pin <项目或路径> | unpin <项目或路径>              常驻或取消常驻本机',
  '  disk [status] [--json]                           查看本机与全账号供盘状态',
  '  disk set [--device <设备ID>] [--mode on-demand|cache|projects|backup]',
  '           [--root <同步目录>] [--store <对象池目录>] [--quota <如 50G>] [--light <如 0|1M>]',
  '           [--projects <项目1,项目2>] [--dir-sync on|off] [--tier bridge|paid|byo]',
  '  disk off [--device <设备ID>]                      切换为轻量按需模式（不自动拉取）',
  '  grants [--json]                                  查看短期项目授权',
  '  grant --name <名称> --project <项目> [--prefix <子目录>] [--write] [--quota 100M] [--minutes 30]',
  '  revoke <授权ID>                                   撤销项目授权',
  '  sync [--json]                                    立即执行一次同步',
].join('\n')

const MODE_LABELS = {
  'on-demand': '按需使用',
  cache: '缓存池',
  projects: '常驻项目',
  backup: '全量备份',
}
const TIER_LABELS = {
  bridge: '免费按需中转',
  paid: '付费持久云盘',
  byo: '自带存储桶',
}

export function formatBytes(n) {
  const bytes = Number(n ?? 0)
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function parseBytes(input) {
  if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) return input
  const raw = String(input ?? '').trim()
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*([kmgt]?i?b?)?$/i)
  if (!match) throw new Error(`容量格式无效：${raw}（示例：0、512M、50G）`)
  const value = Number(match[1])
  const unit = (match[2] ?? '').toLowerCase()
  const mult = unit.startsWith('t') ? 1024 ** 4 : unit.startsWith('g') ? 1024 ** 3 : unit.startsWith('m') ? 1024 ** 2 : unit.startsWith('k') ? 1024 : 1
  const out = Math.round(value * mult)
  if (!Number.isSafeInteger(out) || out < 0) throw new Error(`容量超出范围：${raw}`)
  return out
}

function parseFlags(argv) {
  const positional = []
  const flags = new Map()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const eq = arg.indexOf('=')
    if (eq > 0) { flags.set(arg.slice(2, eq), arg.slice(eq + 1)); continue }
    const key = arg.slice(2)
    if (['json', 'trash', 'write', 'overwrite', 'help'].includes(key)) { flags.set(key, true); continue }
    if (i + 1 >= argv.length) throw new Error(`参数 --${key} 缺少值`)
    flags.set(key, argv[++i])
  }
  return { positional, flags }
}

const cleanPath = value => String(value ?? '').replace(/^storage:\/\/\//, '').replace(/^\/+/, '')

function printOffline(tree, out) {
  if (tree.offline) out(`离线缓存，非实时状态 · 最后同步 ${tree.lastSyncedAt ? new Date(tree.lastSyncedAt).toISOString() : '未知'}`)
}

function printStatus(tree, out) {
  printOffline(tree, out)
  const s = tree.settings ?? {}
  const live = (tree.items ?? []).filter(e => !e.deletedAt)
  const trash = (tree.items ?? []).filter(e => !!e.deletedAt)
  const projects = [...new Set(live.map(e => e.path.split('/')[0]))].sort()
  out(`共享存储：${tree.offline ? '缓存' : tree.error || '已连接'} · 云端方案：${TIER_LABELS[tree.tier] ?? tree.tier ?? 'bridge'}`)
  out(`本机角色：${MODE_LABELS[s.mode] ?? s.mode ?? 'cache'}${tree.headless ? '（Linux 无头）' : ''} · 已用对象池：${formatBytes(tree.stats?.usedBytes)} / ${formatBytes(s.cacheBytes)} · 自动同步小文件：${formatBytes(s.lightBytes)}`)
  const hasRoot = typeof s.root === 'string' && s.root.length > 0
  out(`同步目录：${s.dirSync === false || !hasRoot ? '未开启（按需 CLI/对象池模式）' : s.defaultRoot ? `${s.root}（默认）` : s.root}`)
  if (s.storeDir) out(`独立对象池：${s.storeDir}`)
  if (s.projects?.length) out(`常驻项目：${s.projects.join('、')}`)
  out(`文件统计：${live.length} 个活跃文件（${projects.length} 个项目），回收站 ${trash.length} 个`)
  const nodes = Array.isArray(tree.nodes) ? tree.nodes : []
  if (nodes.length) {
    out(`\n账号设备存储节点（${nodes.length}）：`)
    for (const node of nodes) {
      const selfTag = node.device === tree.device ? ' [本机]' : ''
      const online = node.online ? '在线' : '离线'
      const mode = MODE_LABELS[node.mode] ?? (node.mode || '未上报')
      const quota = node.cacheBytes !== undefined ? `${formatBytes(node.usedBytes)} / ${formatBytes(node.cacheBytes)}` : '待同步'
      const extras = [node.platform, node.headless ? '无头' : '', node.storeDir || node.root || ''].filter(Boolean).join(' · ')
      out(`  - ${node.name || node.device.slice(0, 8)}${selfTag}  [${online}]  ${mode}  ${quota}${extras ? `  (${extras})` : ''}`)
    }
  }
}

export async function runStorageCli(argv, { call, stdout = line => console.log(line), writeRaw = buf => process.stdout.write(buf) }) {
  const { positional, flags } = parseFlags(argv)
  const asJson = flags.get('json') === true
  const [sub = 'status', ...rest] = positional
  if (flags.get('help') === true || sub === 'help') { stdout(STORAGE_USAGE); return }

  const ask = async (op, params = {}, timeoutMs = 60_000) => {
    const reply = await call('storage', { op, ...params }, timeoutMs)
    if (reply === null) throw new Error('灵栖没有在这台电脑上运行：请先启动灵栖（linxiq daemon 或桌面端）')
    return reply
  }

  if (sub === 'status') {
    const tree = await ask('tree', { sync: false })
    if (asJson) stdout(JSON.stringify(tree, null, 2))
    else printStatus(tree, stdout)
    return
  }

  if (sub === 'sync') {
    const tree = await ask('sync', {}, 120_000)
    if (asJson) stdout(JSON.stringify(tree, null, 2))
    else printStatus(tree, stdout)
    return
  }

  if (sub === 'ls' || sub === 'list') {
    const prefix = cleanPath(rest[0] ?? '')
    const trash = flags.get('trash') === true
    const tree = await ask('tree', {})
    const items = (tree.items ?? [])
      .filter(e => Boolean(e.deletedAt) === trash && (!prefix || e.path === prefix || e.path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')))
      .sort((a, b) => a.path.localeCompare(b.path))
    if (asJson) { stdout(JSON.stringify({ device: tree.device, items, offline: tree.offline === true, lastSyncedAt: tree.lastSyncedAt ?? null }, null, 2)); return }
    printOffline(tree, stdout)
    if (!items.length) { stdout(trash ? '回收站为空' : prefix ? `未找到匹配「${prefix}」的文件` : '共享存储暂无文件'); return }
    for (const e of items) {
      const local = e.replicas?.includes(tree.device)
      const pinned = e.pin?.includes(tree.device)
      const state = trash ? '回收站' : pinned ? '常驻' : local ? '本机可用' : '按需'
      stdout(`${e.path}\t${formatBytes(e.size)}\trev:${e.rev}\t${state}`)
    }
    return
  }

  if (sub === 'get') {
    const remote = cleanPath(rest[0])
    if (!remote || !remote.includes('/')) throw new Error('用法：linxiq storage get <项目/文件> [本机路径|-]')
    const target = rest[1] ?? basename(remote)
    if (target === '-') {
      const res = await ask('getFile', { path: remote }, 600_000)
      writeRaw(await readFile(res.file))
      return
    }
    const res = await ask('getFile', { path: remote, out: resolve(target) }, 600_000)
    if (asJson) stdout(JSON.stringify(res, null, 2))
    else stdout(`已下载 ${res.path}（${formatBytes(res.size)}，来源 ${res.source}）→ ${res.savedTo}`)
    return
  }

  if (sub === 'put') {
    const [localFile, remoteRaw] = rest
    const remote = cleanPath(remoteRaw)
    if (!localFile || !remote || !remote.includes('/')) throw new Error('用法：linxiq storage put <本机文件> <项目/文件> [--base-rev N|--overwrite]')
    let baseRev
    if (flags.has('base-rev')) {
      baseRev = Number(flags.get('base-rev'))
      if (!Number.isSafeInteger(baseRev) || baseRev < 0) throw new Error('--base-rev 必须是非负整数')
    } else if (flags.get('overwrite') !== true) {
      baseRev = 0
    }
    const item = await ask('putFile', { local: resolve(localFile), path: remote, ...(baseRev !== undefined ? { baseRev } : {}) }, 600_000)
    if (asJson) stdout(JSON.stringify(item, null, 2))
    else stdout(`已上传 ${item.path}（${formatBytes(item.size)}，rev:${item.rev}${item.conflictOf ? `，已保存冲突副本，原文件为 ${item.conflictOf}` : ''}）`)
    return
  }

  if (['rm', 'delete', 'restore', 'mv', 'move', 'cp', 'copy'].includes(sub)) {
    const action = sub === 'rm' ? 'delete' : sub === 'mv' ? 'move' : sub === 'cp' ? 'copy' : sub
    const remote = cleanPath(rest[0]), to = rest[1] ? cleanPath(rest[1]) : undefined
    if (!remote || !remote.includes('/') || (['move', 'copy'].includes(action) && (!to || !to.includes('/')))) {
      throw new Error(`用法：linxiq storage ${sub} <项目/文件>${['move', 'copy'].includes(action) ? ' <目标路径>' : ''}`)
    }
    const tree = await ask('tree', {})
    const entry = (tree.items ?? []).find(e => e.path === remote)
    if (!entry) throw new Error(`找不到文件：${remote}`)
    const updated = await ask('edit', { action, path: remote, baseRev: entry.rev, ...(to ? { to } : {}) })
    if (asJson) stdout(JSON.stringify(updated, null, 2))
    else stdout(`已完成 ${action}：${updated.path}（rev:${updated.rev}）`)
    return
  }

  if (sub === 'pin' || sub === 'unpin') {
    const target = cleanPath(rest[0])
    if (!target) throw new Error(`用法：linxiq storage ${sub} <项目名或文件路径>`)
    const tree = await ask('tree', {})
    if (!target.includes('/')) {
      const current = new Set(tree.settings?.projects ?? [])
      if (sub === 'pin') current.add(target)
      else current.delete(target)
      const mode = sub === 'pin' && tree.settings?.mode === 'on-demand' ? 'projects' : tree.settings?.mode
      const next = await ask('configure', { projects: [...current], ...(mode ? { mode } : {}) })
      if (asJson) stdout(JSON.stringify(next.settings, null, 2))
      else stdout(`${sub === 'pin' ? '已常驻' : '已取消常驻'}项目「${target}」`)
      return
    }
    const entry = (tree.items ?? []).find(e => e.path === target && !e.deletedAt)
    if (!entry) throw new Error(`找不到活跃文件：${target}`)
    const updated = await ask('edit', { action: sub, path: target, baseRev: entry.rev })
    if (asJson) stdout(JSON.stringify(updated, null, 2))
    else stdout(`${sub === 'pin' ? '已常驻' : '已取消常驻'}：${updated.path}`)
    return
  }

  if (sub === 'disk') {
    const action = rest[0] ?? 'status'
    if (action === 'status') {
      const tree = await ask('tree', {})
      if (asJson) stdout(JSON.stringify({ device: tree.device, settings: tree.settings, stats: tree.stats, nodes: tree.nodes ?? [] }, null, 2))
      else printStatus(tree, stdout)
      return
    }
    const targetDevice = flags.get('device')
    if (action === 'off') {
      const patch = { mode: 'on-demand', lightBytes: 0, projects: [] }
      const tree = await ask(targetDevice ? 'configureNode' : 'configure', targetDevice ? { device: targetDevice, data: patch } : { data: patch })
      if (asJson) stdout(JSON.stringify(tree, null, 2))
      else stdout(`已将${targetDevice ? `设备 ${targetDevice}` : '本机'}切换为轻量按需模式（不自动拉取文件）`)
      return
    }
    if (action === 'set') {
      const patch = {}
      if (flags.has('mode')) patch.mode = String(flags.get('mode'))
      if (flags.has('quota')) patch.cacheBytes = parseBytes(flags.get('quota'))
      if (flags.has('light')) patch.lightBytes = parseBytes(flags.get('light'))
      if (flags.has('projects')) patch.projects = String(flags.get('projects')).split(',').map(s => s.trim()).filter(Boolean)
      if (flags.has('root')) patch.root = resolve(String(flags.get('root')))
      if (flags.has('store')) {
        const val = String(flags.get('store')).trim()
        patch.storeDir = val === '' || val === 'default' ? '' : resolve(val)
      }
      if (flags.has('dir-sync')) {
        const val = String(flags.get('dir-sync')).toLowerCase()
        if (!['on', 'off', 'true', 'false'].includes(val)) throw new Error('--dir-sync 只能填 on 或 off')
        patch.dirSync = val === 'on' || val === 'true'
      }
      if (flags.has('tier')) patch.tier = String(flags.get('tier'))
      if (!Object.keys(patch).length) throw new Error('请至少指定一个配置项（如 --mode、--quota、--store、--projects）')
      if (targetDevice && (patch.root !== undefined || patch.storeDir !== undefined || patch.dirSync !== undefined || patch.tier !== undefined)) {
        throw new Error('修改其他设备时仅支持策略项（--mode、--quota、--light、--projects），目录路径需在该设备本机设置')
      }
      const tree = await ask(targetDevice ? 'configureNode' : 'configure', targetDevice ? { device: targetDevice, data: patch } : { data: patch })
      if (asJson) stdout(JSON.stringify(tree, null, 2))
      else {
        stdout(`已更新${targetDevice ? `设备 ${targetDevice}` : '本机'}供盘配置`)
        if (!targetDevice) printStatus(tree, stdout)
      }
      return
    }
    throw new Error('用法：linxiq storage disk [status | set ... | off]')
  }

  if (sub === 'grants') {
    const list = await ask('grants', {})
    if (asJson) { stdout(JSON.stringify(list, null, 2)); return }
    if (!list.length) { stdout('当前没有有效的项目授权'); return }
    for (const g of list) {
      stdout(`${g.id}\t${g.name}\t${g.allowedPrefixes.join(',')}\t${g.write ? '读写' : '只读'}\t${formatBytes(g.used)}/${formatBytes(g.maxBytes)}\t到期 ${new Date(g.expiresAt).toLocaleString('zh-CN', { hour12: false })}`)
    }
    return
  }

  if (sub === 'grant') {
    const name = String(flags.get('name') ?? '').trim()
    const workspaceId = String(flags.get('project') ?? '').trim()
    if (!name || !workspaceId || workspaceId.includes('/')) throw new Error('用法：linxiq storage grant --name <名称> --project <项目> [--prefix <子目录>] [--write] [--quota 100M] [--minutes 30]')
    const subPrefix = cleanPath(flags.get('prefix') ?? '')
    const maxBytes = flags.has('quota') ? parseBytes(flags.get('quota')) : 100 * 1024 * 1024
    const minutes = Math.min(Math.max(Number(flags.get('minutes') ?? 30), 1), 1440)
    const granted = await ask('grant', {
      workspaceId,
      allowedPrefixes: [subPrefix ? `${workspaceId}/${subPrefix}` : workspaceId],
      name,
      write: flags.get('write') === true,
      maxBytes,
      expiresAt: Date.now() + minutes * 60_000,
    })
    if (asJson) stdout(JSON.stringify(granted, null, 2))
    else {
      stdout(`已生成短期授权（仅显示一次，${minutes} 分钟内有效）：`)
      stdout(`  ID:    ${granted.id}`)
      stdout(`  Token: ${granted.token}`)
    }
    return
  }

  if (sub === 'revoke') {
    const id = rest[0]
    if (!id) throw new Error('用法：linxiq storage revoke <授权ID>')
    await ask('revoke', { id })
    stdout(`已撤销授权 ${id}`)
    return
  }

  throw new Error(`未知命令：${sub}\n\n${STORAGE_USAGE}`)
}
