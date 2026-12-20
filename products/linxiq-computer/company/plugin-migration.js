/** Remote holds sealed chunks only. Web pages and Agents never see the envelope or local keys. */
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { keyId, PIECE } from '../../../core/sdk/company-backup/files.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

const UUID = /^[0-9a-f-]{36}$/
const LIMIT = 512 << 20
const failure = (detail, code = 'COMPANY_PLUGIN_SNAPSHOT_INVALID') => Object.assign(new Error(detail), { code })
const pathOf = id => `/api/v1/companies/${id}/plugin-migration`
const pieceOf = (id, migration, offset, size) => `${pathOf(id)}/transfer?${new URLSearchParams({ migration, offset, ...(size && { size: 1 }) })}`
const headOf = (company, migration, expires) => ({ company, id: `plugin-migration:${migration}`, expires })
const check = session => { if (!session.current() || session.signal.aborted) throw failure('公司迁移会话已结束', 'ACCESS_CHANGED') }
function sizeOf(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT) throw failure('快照文件无效，未读取或覆盖')
  return stat.size
}
async function checksum(file, session) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal: session.signal })) { check(session); hash.update(chunk) }
  return hash.digest('hex')
}
const version = (m, d) => m.id === d.id && m.stage === d.stage && m.epoch === d.epoch && m.endpoint === d.endpoint && m.target === d.target && m.sourceKey === d.sourceKey && m.targetKey === d.targetKey

export function createPluginMigrationTransfer({ crypto, folder, call, source, keys, identity, log = () => {}, now = Date.now }) {
  const deliveries = new Map()
  let exporting = false
  async function upload(id, migration, session) {
    const read = () => call('GET', pathOf(id), undefined, session)
    const { migration: current, source: own } = await read(), identityOfHost = identity()
    check(session)
    if (!current || !own || !version(migration, current) || !current.targetKey || current.sourceKey !== identityOfHost.publicKey) return
    const old = await source(id)
    check(session)
    const final = await old.freezeForPlugin({ migrationId: migration.id, epoch: migration.epoch })
    check(session)
    const size = sizeOf(final.file), where = (offset, query) => pieceOf(id, migration.id, offset, query)
    if (!size) throw failure('旧宿主没有完整的快照')
    let offset = (await call('GET', where(0, true), undefined, session)).size
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw failure('服务器的暂存大小不对')
    const file = await open(final.file, 'r')
    try {
      while (offset < size) {
        check(session)
        const bytes = Buffer.alloc(Math.min(size - offset, PIECE))
        if ((await file.read(bytes, 0, bytes.length, offset)).bytesRead !== bytes.length) throw failure('源机快照在传输中发生变化')
        const reply = await call('PUT', where(offset), bytes, session)
        if (!reply.taken || reply.size !== offset + bytes.length) throw failure('暂存分片未确认，将从服务器所见位置重试')
        offset = reply.size
      }
    } finally { await file.close() }
    check(session)
    const expires = now() + 6 * 86_400_000, { digest, seq } = final
    const envelope = crypto.sealLetter(headOf(id, migration.id, expires), current.targetKey,
      { from: current.endpoint, privateKey: identityOfHost.privateKey }, { key: final.key, digest, seq, size, epoch: current.epoch, target: current.target })
    await call('POST', pathOf(id), { op: 'freeze', migrationId: migration.id, digest, seq, sealed: { envelope, size, sealedUntil: expires } }, session)
  }
  async function identityKey(id, migration, session) {
    if (!migration.size || !migration.digest || !UUID.test(id) || !UUID.test(migration.id)) throw failure('缺少源机快照摘要')
    const root = folder(session), data = metadataOf(root, migration)
    const identityOfHost = identity()
    if (identityOfHost.publicKey !== migration.targetKey) throw failure('目标机身份已变化', 'ACCESS_CHANGED')
    if (data) {
      if (data.company !== id || data.endpoint !== migration.target || data.digest !== migration.digest || data.seq !== migration.seq)
        throw failure('暂存快照不属于获准的迁移')
      const saved = (await keys.list(id)).find(k => keyId(k) === data.key)
      if (saved) return Buffer.from(saved)
    }
    if (!migration.envelope) throw failure('目标机没有收到密封钥匙', 'BAD_KEY')
    const body = crypto.openLetter(headOf(id, migration.id, migration.sealedUntil), migration.envelope,
      { publicKey: identityOfHost.publicKey, privateKey: identityOfHost.privateKey }, { from: migration.endpoint, key: migration.sourceKey }).body
    if (!body || !/^[\w-]{43}$/.test(body.key) || ['digest', 'seq', 'size', 'epoch', 'target'].some(key => body[key] !== migration[key])) throw failure('快照与密封钥匙不一致')
    const key = Buffer.from(body.key, 'base64url')
    try {
      check(session)
      await keys.keep(id, key, session)
      check(session)
      writeFileAtomic(join(root, `${migration.id}.json`), JSON.stringify({ company: id, endpoint: migration.target, digest: migration.digest, seq: migration.seq, key: keyId(key) }), 0o600)
      return key
    } catch (error) { key.fill(0); throw error }
  }
  function metadataOf(root, migration) {
    const path = join(root, `${migration.id}.json`), size = sizeOf(path)
    if (size === undefined) return null
    if (!size || size > 8192) throw failure('暂存记录无效')
    return JSON.parse(readFileSync(path, 'utf8'))
  }
  async function download(id, migration, session) {
    const size = migration.size
    if (!Number.isSafeInteger(size) || size <= 0 || size > LIMIT || !UUID.test(migration.id)) throw failure('接管快照大小无效')
    const root = folder(session), path = join(root, `${migration.id}.snapshot`), partial = `${path}.partial`
    await mkdir(root, { recursive: true, mode: 0o700 }); check(session)
    if (sizeOf(path) !== undefined) {
      if (sizeOf(path) !== size || await checksum(path, session) !== migration.digest) throw failure('目标机上已有不同的快照，不覆盖')
      return path
    }
    let offset = sizeOf(partial) ?? 0
    if (offset > size) throw failure('暂存分片超过审批范围')
    const file = await open(partial, 'a', 0o600)
    try {
      while (offset < size) {
        check(session)
        const bytes = await call('GET', pieceOf(id, migration.id, offset), undefined, session, { raw: true })
        check(session)
        if (!Buffer.isBuffer(bytes) || bytes.length !== Math.min(size - offset, PIECE)) throw failure('收到的分片长度不对')
        try { await file.writeFile(bytes); await file.sync() }
        catch (error) { await file.truncate(offset).catch(() => {}); throw error }
        offset += bytes.length
      }
    } finally { await file.close() }
    if (await checksum(partial, session) !== migration.digest) {
      await rm(partial, { force: true }); throw failure('快照摘要不一致，未打开公司')
    }
    check(session); await rename(partial, path)
    return path
  }
  return {
    async tick(session) {
      if (exporting || !session?.current()) return
      exporting = true
      try {
        const { items } = await call('GET', '/api/v1/company-plugin-migrations?source=1', undefined, session)
        for (const seen of items.filter(row => row.source && row.cancelled?.source && !row.migration)) {
          check(session)
          const latest = await call('GET', pathOf(seen.id), undefined, session), tombstone = latest.cancelled
          if (!latest.source || latest.migration || !tombstone?.source || tombstone.id !== seen.cancelled.id || tombstone.epoch !== latest.epoch) continue
          const old = await source(seen.id), local = old.pluginFreezeStatus()
          if (local && (local.id !== tombstone.id || local.epoch !== tombstone.epoch)) continue
          check(session)
          if (local) await old.releasePluginFreeze(local.id, local.epoch)
          await call('POST', pathOf(seen.id), { op: 'resumed', migrationId: tombstone.id }, session)
        }
        const next = items.find(row => row.source && row.migration?.stage === 'exporting')
        if (next) {
          const { migration } = await call('GET', pathOf(next.id), undefined, session)
          if (migration?.stage === 'exporting') await upload(next.id, migration, session)
        }
      } catch (error) { if (session.current()) log(error.code ?? '迁移分片未完成，稍后重试') }
      finally { exporting = false }
    },
    async fetch(id, migration, session) {
      const slot = deliveries.get(migration.id)
      if (!slot) {
        const next = { state: 'receiving' }
        deliveries.set(migration.id, next)
        void download(id, migration, session).then(file => Object.assign(next, { file, state: 'ready' }), () => deliveries.delete(migration.id))
        return { ...migration, receiving: true }
      }
      if (slot.state !== 'ready') return { ...migration, receiving: true }
      check(session)
      const key = await identityKey(id, migration, session)
      try { return { ...migration, file: slot.file, key: key.toString('base64url') } }
      finally { key.fill(0) }
    },
    key: identityKey,
    async done(migration, session) {
      check(session)
      deliveries.delete(migration.id)
      await rm(join(folder(session), `${migration.id}.snapshot`), { force: true })
    },
  }
}
