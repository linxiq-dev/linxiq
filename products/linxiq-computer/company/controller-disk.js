/** Company-disk data plane of the authenticated online Agent, not of the publishing host. */
import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { onlyIn, openApprovedCompanyFile, saveApprovedCompanyFile } from '../file-copy.js'
import { createCompanyDiskDevice } from './plugin-disk.js'

const failure = (code, message) => Object.assign(new Error(message), { code })
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const runWord = /^r[0-9a-f]+\.[A-Za-z0-9_-]{27}$/

export function createControllerCompanyDisk({ home, proxyHome, crypto, identity, publisher, request }) {
  const device = createCompanyDiskDevice({ spool: join(home, 'company-plugin-disk'), home: proxyHome, crypto, identity, request })
  return async function transfer(target, action, { path, from, to, task, run }, { cwd = process.cwd(), workspace, call, signal }) {
    signal ??= new AbortController().signal
    signal.throwIfAborted()
    if (!target.site || !uuid.test(target.serviceId ?? '') || !uuid.test(target.id ?? ''))
      throw failure('HOST_CAPABILITY_MISSING', '这个公司站点未提供设备直传')
    if (!runWord.test(run ?? '') || !/^LX-[0-9]{1,14}$/.test(task ?? ''))
      throw failure('INVALID', '取文件或交文件时，请带上手上任务的 run 和任务编号')
    if (typeof path !== 'string' || !path || !['disk.get', 'disk.put'].includes(action)) throw failure('INVALID', '请写明公司盘文件路径')
    const roots = (workspace ? await workspace() : [cwd]).filter(one => typeof one === 'string' && isAbsolute(one)).map(one => resolve(one))
    const check = await onlyIn(roots)
    const get = action === 'disk.get', name = get ? to ?? join('公司盘', path) : from
    if (typeof name !== 'string' || !name || !roots.length) throw failure('NOT_ALLOWED', '请指定当前工作区里的文件')
    const root = isAbsolute(name) ? roots.find(one => name.startsWith(one + sep)) : roots[0]
    if (!root) throw failure('NOT_ALLOWED', '只能在当前工作区里取或交文件')
    const file = relative(root, resolve(root, name))
    if (!file || isAbsolute(file) || file.split(sep).some(part => part.startsWith('.') || part.includes(':')))
      throw failure('NOT_ALLOWED', '只能在当前工作区里取或交文件')
    // A root such as macOS /var is legitimately an alias. Compare canonical roots; the
    // file helpers independently check the real file or parent before opening it.
    const realRoot = await realpath(root), local = join(realRoot, file)
    check(local)
    const atStart = identity(), session = await publisher({ company: target.id, service: target.serviceId }, signal)
    if (!atStart?.device || session.deviceId !== atStart.device || session.url !== target.url || !uuid.test(session.userId ?? '') || !session.publisher?.key)
      throw failure('NOT_ALLOWED', '公司盘身份或发布地址不符')
    const current = () => {
      const current = identity()
      return !signal.aborted && current?.device === atStart.device && current.publicKey === atStart.publicKey
    }
    const binding = { companyId: target.id, serviceId: target.serviceId, taskId: task, runId: run.split('.')[0],
      actor: { kind: 'agent', user: session.userId, device: session.deviceId, identity: session.deviceId }, publisher: session.publisher, current }
    let source
    try {
      if (!get) source = await openApprovedCompanyFile(realRoot, file)
      const result = await device.transfer({ binding, operation: get ? 'get' : 'put', path, source, signal, call: (command, stop) => call({ ...command, run }, stop) })
      if (!get) return result
      const authorize = async () => {
        const [latest, live] = await Promise.all([publisher({ company: target.id, service: target.serviceId }, signal),
          call({ action: 'task.get', run, params: { task } }, signal)])
        if (latest.version !== session.version || latest.url !== session.url || latest.deviceId !== session.deviceId || latest.userId !== session.userId ||
            latest.publisher?.device !== session.publisher.device || latest.publisher?.key !== session.publisher.key ||
            !['working', 'children', 'checking'].includes(live.task?.state)) throw failure('STALE', '公司盘权限或任务已变化，未保存文件')
      }
      await authorize()
      source = await device.openDownload({ binding, ...result, signal })
      const saved = await saveApprovedCompanyFile({ source, size: result.size, sha256: result.sha256, local, name: basename(path), check, current, authorize, signal })
      return { path: saved, size: result.size, sha256: result.sha256 }
    } finally { await source?.close() }
  }
}
