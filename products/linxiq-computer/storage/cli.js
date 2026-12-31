import { basename, resolve } from 'node:path'

export const STORAGE_USAGE = [
  '用法：linxiq storage <命令> [参数]',
  '  status [--json]                                  查看 R2 云盘与本机同步状态',
  '  ls [前缀] [--trash] [--json]                     列出文件（默认活跃文件）',
  '  get <云盘路径> [本机路径|-]                       下载文件（- 输出到标准输出）',
  '  put <本机文件> <云盘路径> [--base-rev N|--overwrite] 上传文件',
  '  rm <云盘路径>                                    删除文件（保留版本历史）',
  '  restore <云盘路径>                               恢复已删除文件',
  '  pin <云盘路径> | unpin <云盘路径>                常驻或取消常驻本机',
  '  sync [--json]                                    立即执行一次同步',
  '  conflicts [--json]                               列出 409 冲突',
  '  resolve <云盘路径> <local|cloud|agent>            显式处理冲突，不自动覆盖',
].join('\n')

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
  const positional = [], flags = new Map()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const eq = arg.indexOf('=')
    if (eq > 0) { flags.set(arg.slice(2, eq), arg.slice(eq + 1)); continue }
    const key = arg.slice(2)
    if (['json', 'trash', 'overwrite', 'help'].includes(key)) { flags.set(key, true); continue }
    if (i + 1 >= argv.length) throw new Error(`参数 --${key} 缺少值`)
    flags.set(key, argv[++i])
  }
  return { positional, flags }
}

const cleanPath = value => String(value ?? '').replace(/^storage:\/\/\//, '').replace(/^\/+/, '')
const sizeOf = item => item?.sizeBytes ?? item?.size ?? 0
const printOffline = (tree, out) => {
  if (tree.offline) out(`离线缓存，非实时状态 · 最后同步 ${tree.lastSyncedAt ? new Date(tree.lastSyncedAt).toISOString() : '未知'}`)
}

function printStatus(tree, out) {
  printOffline(tree, out)
  const items = (tree.items ?? []).filter(item => !item.deletedAt)
  const trash = (tree.items ?? []).filter(item => item.deletedAt)
  out(`云盘：${tree.offline ? '缓存' : tree.error || 'R2 已连接'}`)
  out(`同步目录：${tree.root || '尚未就绪'}`)
  out(`文件统计：${items.length} 个活跃文件，回收站 ${trash.length} 个；常驻 ${tree.pins?.length ?? 0} 个；冲突 ${tree.conflicts?.length ?? 0} 个`)
  if (tree.projection && tree.projection !== 'disabled') out(`系统虚拟盘投影：${typeof tree.projection === 'string' ? tree.projection : '已启用'}`)
}

export async function runStorageCli(argv, { call, stdout = line => console.log(line), writeRaw = buf => process.stdout.write(buf) }) {
  const { positional, flags } = parseFlags(argv)
  const asJson = flags.get('json') === true
  const [sub = 'status', ...rest] = positional
  if (flags.get('help') === true || sub === 'help') { stdout(STORAGE_USAGE); return }

  const ask = async (op, params = {}, timeoutMs = 60_000) => {
    let reply
    try {
      reply = await call('v1Drive', { op, ...params }, timeoutMs)
    } catch (error) {
      if (error?.code === 'CONTROL_TIMEOUT') {
        throw new Error(`云盘 ${op} 请求超时（${Math.round(timeoutMs / 1000)}s），后台灵栖仍在运行；请稍后用 linxiq storage status 查看进度`)
      }
      throw error
    }
    if (reply === null) throw new Error('灵栖没有在这台电脑上运行：请先启动灵栖（linxiq daemon 或桌面端）')
    return reply
  }
  const tree = () => ask('tree', { includeDeleted: true })

  if (sub === 'status') {
    const current = await tree()
    if (asJson) stdout(JSON.stringify(current, null, 2)); else printStatus(current, stdout)
    return
  }
  if (sub === 'sync') {
    const current = await ask('sync', {}, 120_000)
    if (asJson) stdout(JSON.stringify(current, null, 2)); else printStatus(current, stdout)
    return
  }
  if (sub === 'ls' || sub === 'list') {
    const prefix = cleanPath(rest[0] ?? ''), trash = flags.get('trash') === true
    const current = await tree()
    const items = (current.items ?? []).filter(item => Boolean(item.deletedAt) === trash &&
      (!prefix || item.path.startsWith(prefix)))
      .sort((a, b) => a.path.localeCompare(b.path))
    if (asJson) { stdout(JSON.stringify({ items, offline: current.offline === true, lastSyncedAt: current.lastSyncedAt ?? null }, null, 2)); return }
    printOffline(current, stdout)
    if (!items.length) { stdout(trash ? '回收站为空' : prefix ? `未找到匹配「${prefix}」的文件` : '云盘暂无文件'); return }
    const pins = new Set(current.pins ?? [])
    for (const item of items) stdout(`${item.path}\t${formatBytes(sizeOf(item))}\trev:${item.rev}\t${trash ? '回收站' : pins.has(item.path) ? '常驻' : '云端'}`)
    return
  }
  if (sub === 'get') {
    const remote = cleanPath(rest[0])
    if (!remote) throw new Error('用法：linxiq storage get <云盘路径> [本机路径|-]')
    const target = rest[1] ?? basename(remote)
    const result = await ask('getFile', { path: remote, ...(target === '-' ? {} : { out: resolve(target) }) }, 600_000)
    if (target === '-') { writeRaw(Buffer.from(result.dataBase64 ?? '', 'base64')); return }
    if (asJson) stdout(JSON.stringify(result, null, 2))
    else stdout(`已下载 ${result.path}（${formatBytes(sizeOf(result))}，来源 R2）→ ${result.savedTo}`)
    return
  }
  if (sub === 'put') {
    const [localFile, remoteRaw] = rest, remote = cleanPath(remoteRaw)
    if (!localFile || !remote) throw new Error('用法：linxiq storage put <本机文件> <云盘路径> [--base-rev N|--overwrite]')
    let baseRev = 0
    if (flags.has('base-rev')) {
      baseRev = Number(flags.get('base-rev'))
      if (!Number.isSafeInteger(baseRev) || baseRev < 0) throw new Error('--base-rev 必须是非负整数')
    } else if (flags.get('overwrite') === true) {
      const existing = (await tree()).items.find(item => item.path === remote && !item.deletedAt)
      if (!existing) throw new Error(`找不到要覆盖的活跃文件：${remote}`)
      baseRev = existing.rev
    }
    const item = await ask('putFile', { local: resolve(localFile), path: remote, baseRev }, 600_000)
    if (asJson) stdout(JSON.stringify(item, null, 2)); else stdout(`已上传 ${item.path}（${formatBytes(sizeOf(item))}，rev:${item.rev}）`)
    return
  }
  if (sub === 'rm' || sub === 'delete' || sub === 'restore') {
    const remote = cleanPath(rest[0])
    if (!remote) throw new Error(`用法：linxiq storage ${sub} <云盘路径>`)
    const deleted = sub === 'restore'
    const entry = (await tree()).items.find(item => item.path === remote && Boolean(item.deletedAt) === deleted)
    if (!entry) throw new Error(`找不到${deleted ? '已删除' : '活跃'}文件：${remote}`)
    const updated = await ask(deleted ? 'restore' : 'delete', { path: remote, baseRev: entry.rev })
    if (asJson) stdout(JSON.stringify(updated, null, 2)); else stdout(`已完成 ${deleted ? 'restore' : 'delete'}：${updated.path}（rev:${updated.rev}）`)
    return
  }
  if (sub === 'pin' || sub === 'unpin') {
    const target = cleanPath(rest[0])
    if (!target) throw new Error(`用法：linxiq storage ${sub} <云盘路径>`)
    const updated = await ask(sub, { path: target })
    if (asJson) stdout(JSON.stringify(updated, null, 2)); else stdout(`${sub === 'pin' ? '已常驻' : '已取消常驻'}：${updated.path}`)
    return
  }
  if (sub === 'conflicts') {
    const result = await ask('conflicts')
    if (asJson) { stdout(JSON.stringify(result, null, 2)); return }
    if (!result.conflicts?.length) { stdout('当前没有同步冲突'); return }
    for (const conflict of result.conflicts) stdout(`${conflict.path}\t本地 baseRev:${conflict.baseRev}\t云端 rev:${conflict.cloudRev}\t${conflict.handedToAgent ? '已交给 Agent' : '待处理'}`)
    return
  }
  if (sub === 'resolve') {
    const path = cleanPath(rest[0]), resolution = rest[1]
    if (!path || !['local', 'cloud', 'agent'].includes(resolution)) throw new Error('用法：linxiq storage resolve <云盘路径> <local|cloud|agent>')
    const result = await ask('resolve', { path, resolution }, 600_000)
    if (asJson) stdout(JSON.stringify(result, null, 2)); else stdout(`已处理 ${result.path}：${result.resolution}`)
    return
  }
  throw new Error(`未知命令：${sub}\n\n${STORAGE_USAGE}`)
}
