/**
 * Linxiq 1.0 Cloud Drive Local Sync Engine (M2.3, §12.1–§12.5).
 *
 * Baseline across Windows / macOS / Linux:
 *   - Customizable local sync directory (`driveDir`, default `~/LinxiqDrive`, resolved via `paths.js`).
 *   - R2 is the sole cloud object store (`<= 4MB` direct PUT; `> 4MB` two-phase `storage_uploads` + finalize;
 *     `302` direct download). Disk-pool / BYO / personal capacity nodes removed.
 *   - Selective pin (`pin` / `unpin`) + Explorer/Finder sidebar shortcut (`ensureDriveSidebarShortcut`).
 *   - §12.3 Conditional write + 409 CONFLICT-STOP:
 *       * Every write/delete sends `baseRev`.
 *       * On `409 CONFLICT` (`{ currentRev, sha256, updatedAt, updatedByDevice }`), NEVER creates conflict copies,
 *         NEVER overwrites local or cloud content; pauses ONLY that file in `conflicts` table while all other
 *         files continue syncing normally.
 *       * Exposes `listConflicts()` and `resolveConflict(path, 'local' | 'cloud' | 'agent')`.
 *   - §12.5 Offline edits & deletes:
 *       * Edits/deletes while offline keep their baseline `rev` in SQLite; upon reconnect, replay with original
 *         `baseRev` (succeeds cleanly when cloud unchanged, triggers conflict-stop when remote diverged).
 *   - Existing Windows CFAPI / macOS FileProvider (`native.js`) kept strictly as non-blocking optional projection.
 */
import { DatabaseSync } from 'node:sqlite'
import { createReadStream, constants, existsSync, watch } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { ensureDriveSidebarShortcut } from './shortcut.js'

export const DIRECT_UPLOAD_MAX_BYTES = 4 * 1024 * 1024 // 4 MiB (§M2.2)
export const DRIVE_ANCHOR_FILENAME = '.linxiq-drive-anchor'
const DEFAULT_EMPTY_DIR_MIN_COUNT = 3
const DEFAULT_MASS_DELETE_MIN_COUNT = 5
const DEFAULT_MASS_DELETE_RATIO = 0.5

const inspect = async file => lstat(file, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e })
const stamp = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')

async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

export function normalizeDrivePath(raw) {
  const key = String(raw ?? '').replace(/^storage:\/\/\//, '').replaceAll('\\', '/').replace(/^\/+/, '').normalize('NFC')
  if (!key || Buffer.byteLength(key) > 1024 || /[\\:*?"<>|\p{Cc}]/u.test(key)) {
    throw Object.assign(new Error(`无效的云盘路径: ${raw}`), { code: 'INVALID_PATH' })
  }
  const parts = key.split('/')
  if (parts.some(s => !s || s === '.' || s === '..' || s.startsWith('.linxiq-') || s === '.DS_Store' || /[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) || Buffer.byteLength(s) > 240)) {
    throw Object.assign(new Error(`路径包含不支持跨平台同步的片段: ${raw}`), { code: 'INVALID_PATH' })
  }
  return key
}

export const keyOf = normalizeDrivePath

/**
 * Create a Linxiq 1.0 Cloud Drive local sync engine.
 *
 * `cloud` adapter interface (matches Control Plane `/api/v1/storage/*` routes):
 *   - `list()`: Promise<{ items: Array<{ path, rev, sizeBytes, sha256, deletedAt, updatedAt, updatedByDevice }> }>
 *   - `putDirect({ path, baseRev, bytes, sha256 })`: Promise<{ path, rev, sizeBytes, sha256, updatedAt, updatedByDevice }>
 *   - `initUpload({ path, baseRev, sizeBytes, sha256 })`: Promise<{ uploadId, uploadUrl, blobKey }>
 *   - `uploadToPresignedUrl(uploadUrl, filePath, { sizeBytes, sha256 })`: Promise<void>
 *   - `finalizeUpload(uploadId)`: Promise<{ path, rev, sizeBytes, sha256, updatedAt, updatedByDevice }>
 *   - `download(path)`: Promise<Buffer>
 *   - `delete({ path, baseRev })`: Promise<{ path, rev, deletedAt }>
 *   - `restore({ path, rev })`: Promise<{ path, rev, sizeBytes, sha256 }>
 */
export async function createDriveSyncEngine({
  metaDir,
  driveDir,
  cloud,
  deviceId = 'local',
  startOptionalProjection = null,
  registerSidebarShortcut = true,
  isOnline = () => true,
  massDeleteEmptyMinCount = DEFAULT_EMPTY_DIR_MIN_COUNT,
  massDeleteMinCount = DEFAULT_MASS_DELETE_MIN_COUNT,
  massDeleteRatio = DEFAULT_MASS_DELETE_RATIO,
  log = () => {},
}) {
  if (!metaDir || !driveDir) throw new Error('metaDir and driveDir are required')
  await mkdir(metaDir, { recursive: true, mode: 0o700 })
  await mkdir(driveDir, { recursive: true, mode: 0o700 })
  const root = await realpath(driveDir)

  const db = new DatabaseSync(join(metaDir, 'drive-sync.sqlite'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS cloud_entries (
      path TEXT PRIMARY KEY,
      rev INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      deleted_at INTEGER,
      updated_at INTEGER NOT NULL,
      updated_by_device TEXT
    );
    CREATE TABLE IF NOT EXISTS local_state (
      path TEXT PRIMARY KEY,
      stamp TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      base_rev INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pins (
      path TEXT PRIMARY KEY,
      pinned_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conflicts (
      path TEXT PRIMARY KEY,
      base_rev INTEGER NOT NULL,
      local_sha256 TEXT NOT NULL,
      cloud_rev INTEGER NOT NULL,
      cloud_sha256 TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by_device TEXT,
      handed_to_agent INTEGER NOT NULL DEFAULT 0,
      detected_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_offline (
      path TEXT PRIMARY KEY,
      op TEXT NOT NULL,
      base_rev INTEGER NOT NULL,
      local_sha256 TEXT,
      recorded_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  const events = new EventEmitter().setMaxListeners(0)
  let closed = false
  let watcher = null
  let projectionHandle = null
  let projectionError = null
  let shortcutResult = null
  let lastSyncedAt = 0

  const stmts = {
    upsertCloud: db.prepare(`INSERT OR REPLACE INTO cloud_entries (path, rev, size_bytes, sha256, deleted_at, updated_at, updated_by_device) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    getCloud: db.prepare(`SELECT * FROM cloud_entries WHERE path = ?`),
    allCloud: db.prepare(`SELECT * FROM cloud_entries`),
    upsertLocal: db.prepare(`INSERT OR REPLACE INTO local_state (path, stamp, sha256, base_rev) VALUES (?, ?, ?, ?)`),
    getLocal: db.prepare(`SELECT * FROM local_state WHERE path = ?`),
    allLocal: db.prepare(`SELECT * FROM local_state`),
    delLocal: db.prepare(`DELETE FROM local_state WHERE path = ?`),
    upsertPin: db.prepare(`INSERT OR REPLACE INTO pins (path, pinned_at) VALUES (?, ?)`),
    delPin: db.prepare(`DELETE FROM pins WHERE path = ?`),
    allPins: db.prepare(`SELECT path FROM pins`),
    isPinned: db.prepare(`SELECT 1 FROM pins WHERE path = ?`),
    upsertConflict: db.prepare(`INSERT OR REPLACE INTO conflicts (path, base_rev, local_sha256, cloud_rev, cloud_sha256, updated_at, updated_by_device, handed_to_agent, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getConflict: db.prepare(`SELECT * FROM conflicts WHERE path = ?`),
    allConflicts: db.prepare(`SELECT * FROM conflicts ORDER BY detected_at DESC`),
    delConflict: db.prepare(`DELETE FROM conflicts WHERE path = ?`),
    markConflictAgent: db.prepare(`UPDATE conflicts SET handed_to_agent = 1 WHERE path = ?`),
    upsertOffline: db.prepare(`INSERT OR REPLACE INTO pending_offline (path, op, base_rev, local_sha256, recorded_at) VALUES (?, ?, ?, ?, ?)`),
    allOffline: db.prepare(`SELECT * FROM pending_offline ORDER BY recorded_at ASC`),
    delOffline: db.prepare(`DELETE FROM pending_offline WHERE path = ?`),
    delOfflineDeletes: db.prepare(`DELETE FROM pending_offline WHERE op = 'delete'`),
    clearLocal: db.prepare(`DELETE FROM local_state`),
    getMeta: db.prepare(`SELECT value FROM sync_meta WHERE key = ?`),
    setMeta: db.prepare(`INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)`),
    delMeta: db.prepare(`DELETE FROM sync_meta WHERE key = ?`),
  }

  const anchorPath = join(root, DRIVE_ANCHOR_FILENAME)
  let confirmedDeletePaths = null

  function getMetaValue(key) {
    const row = stmts.getMeta.get(key)
    return typeof row?.value === 'string' ? row.value : null
  }

  function getSafetyPause() {
    const raw = getMetaValue('safety_pause')
    if (!raw) return null
    try { return JSON.parse(raw) } catch { return null }
  }

  function setSafetyPause(info) {
    if (!info) stmts.delMeta.run('safety_pause')
    else stmts.setMeta.run('safety_pause', JSON.stringify(info))
  }

  async function readAnchorId() {
    try {
      const raw = (await readFile(anchorPath, 'utf8')).trim()
      return raw || null
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
  }

  async function ensureAnchorFile(anchorId) {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const id = anchorId || randomUUID()
    stmts.setMeta.run('anchor_id', id)
    await writeFile(anchorPath, `${id}\n`, 'utf8')
    return id
  }

  // Initialize directory anchor for brand-new or intact directories.
  // Never blindly write an anchor into an already-tracked-but-empty directory (preserve empty-dir detection!).
  {
    const existingAnchor = getMetaValue('anchor_id')
    const trackedCount = stmts.allLocal.all().length
    if (!existingAnchor) {
      const diskAnchor = await readAnchorId()
      const currentEntries = (await readdir(root).catch(() => [])).filter(name => !name.startsWith('.linxiq-') && name !== '.DS_Store')
      if (trackedCount === 0 || currentEntries.length > 0) {
        await ensureAnchorFile(diskAnchor || randomUUID())
      }
    }
  }

  function localAbs(relPath) {
    const clean = normalizeDrivePath(relPath)
    const target = resolve(root, clean)
    const rel = relative(root, target)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
      throw Object.assign(new Error('路径超出云盘同步目录'), { code: 'INVALID_PATH' })
    }
    return target
  }

  async function writeLocalAtomic(relPath, bytes) {
    const dest = localAbs(relPath)
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    const tmp = join(dirname(dest), `.linxiq-tmp-${randomUUID()}`)
    await writeFile(tmp, bytes)
    await rename(tmp, dest)
    const st = await inspect(dest)
    return st
  }

  function recordConflict(path, { baseRev, localSha256, detail }) {
    const conflict = {
      path,
      baseRev,
      localSha256,
      cloudRev: Number(detail?.currentRev ?? detail?.rev ?? baseRev),
      cloudSha256: String(detail?.sha256 ?? ''),
      updatedAt: Number(detail?.updatedAt ?? Date.now()),
      updatedByDevice: detail?.updatedByDevice ?? null,
      handedToAgent: false,
      detectedAt: Date.now(),
    }
    stmts.upsertConflict.run(
      conflict.path,
      conflict.baseRev,
      conflict.localSha256,
      conflict.cloudRev,
      conflict.cloudSha256,
      conflict.updatedAt,
      conflict.updatedByDevice,
      0,
      conflict.detectedAt,
    )
    // Pause syncing ONLY this file; never touch local or cloud copy.
    events.emit('conflict', conflict)
    log(`drive sync: 409 CONFLICT on ${path} (baseRev=${baseRev}, cloudRev=${conflict.cloudRev}) — paused file only`)
    return conflict
  }

  function isConflictError(err) {
    return err?.status === 409 || err?.code === 'CONFLICT'
  }

  async function uploadFile(relPath, absPath, baseRev) {
    const st = await inspect(absPath)
    if (!st?.isFile()) throw new Error(`File missing: ${relPath}`)
    const sizeBytes = Number(st.size)
    const sha256 = await sha256File(absPath)

    let committed
    if (sizeBytes <= DIRECT_UPLOAD_MAX_BYTES) {
      const bytes = await readFile(absPath)
      committed = await cloud.putDirect({ path: relPath, baseRev, bytes, sha256 })
    } else {
      const intent = await cloud.initUpload({ path: relPath, baseRev, sizeBytes, sha256 })
      const putUrl = intent.putUrl ?? intent.uploadUrl
      await cloud.uploadToPresignedUrl(putUrl, absPath, {
        sizeBytes,
        sha256,
        headers: intent.headers ?? {},
      })
      committed = await cloud.finalizeUpload(intent.uploadId)
    }

    stmts.upsertCloud.run(
      relPath,
      committed.rev,
      committed.sizeBytes ?? sizeBytes,
      committed.sha256 ?? sha256,
      null,
      committed.updatedAt ?? Date.now(),
      committed.updatedByDevice ?? deviceId,
    )
    stmts.upsertLocal.run(relPath, stamp(st), sha256, committed.rev)
    stmts.delOffline.run(relPath)
    return committed
  }

  async function scanLocalFiles() {
    const found = new Map() // relPath -> { absPath, st }
    async function walk(dir, prefix) {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.linxiq-') || entry.name === '.DS_Store') continue
        const abs = join(dir, entry.name)
        if (entry.isSymbolicLink()) continue
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          await walk(abs, rel)
          continue
        }
        if (!entry.isFile()) continue
        let clean
        try { clean = normalizeDrivePath(rel) } catch { continue }
        const st = await inspect(abs)
        if (st?.isFile()) found.set(clean, { absPath: abs, st })
      }
    }
    await walk(root, '')
    return found
  }

  /**
   * Perform one full sync cycle:
   *   - If offline: capture local edits/deletes into `pending_offline` with their baseline `baseRev` (no data loss!).
   *   - If online: pull cloud tree, push local/offline changes with `baseRev` (stopping ONLY conflicting files),
   *     and materialize updated/pinned non-conflicting cloud files to local directory.
   */
  async function sync() {
    if (closed) return { skipped: true }
    const localFiles = await scanLocalFiles()
    let prevLocals = new Map(stmts.allLocal.all().map(r => [r.path, r]))
    const activeConflicts = new Set(stmts.allConflicts.all().map(r => r.path))

    // Safeguard Layer 1: Directory anchor verification (prevents VM rebuild / recreated empty dir from wiping cloud!)
    const savedAnchor = getMetaValue('anchor_id')
    const diskAnchor = await readAnchorId()
    const anchorMismatch = Boolean(savedAnchor && diskAnchor !== savedAnchor)
    if (prevLocals.size > 0 && anchorMismatch) {
      if (localFiles.size === 0) {
        // Directory lost its anchor and is completely empty (e.g. VM reinstall / remount / new empty folder).
        // Treat as fresh directory and re-hydrate from cloud instead of uploading mass deletes!
        const previousLocalCount = prevLocals.size
        stmts.clearLocal.run()
        stmts.delOfflineDeletes.run()
        setSafetyPause(null)
        await ensureAnchorFile(savedAnchor)
        prevLocals = new Map()
        log(`drive sync: anchor missing in empty directory (previously tracked ${previousLocalCount} files); re-hydrating from cloud instead of deleting`)
        events.emit('rehydrated', { reason: 'anchor_missing_empty_dir', previousLocalCount })
      } else {
        const missingPaths = [...prevLocals.keys()].filter(p => !activeConflicts.has(p) && !localFiles.has(p))
        if (missingPaths.length > 0) {
          const pauseInfo = {
            paused: true,
            reason: 'anchor_missing',
            detectedAt: Date.now(),
            previousLocalCount: prevLocals.size,
            currentLocalCount: localFiles.size,
            pendingDeleteCount: missingPaths.length,
            samplePaths: missingPaths.slice(0, 10),
          }
          setSafetyPause(pauseInfo)
          log(`drive sync: SAFETY PAUSE (anchor_missing) — blocked ${missingPaths.length} deletes; call resolveSafetyPause('rehydrate' | 'confirm-delete')`)
          events.emit('safety-pause', pauseInfo)
          return { offline: !isOnline(), safetyPaused: true, safetyPause: pauseInfo, synced: [], conflicts: listConflicts() }
        }
        await ensureAnchorFile(savedAnchor)
      }
    } else if (!savedAnchor && prevLocals.size > 0 && localFiles.size === 0) {
      // Upgraded client whose local directory is already empty before first anchor was written: never mass-delete!
      const missingPaths = [...prevLocals.keys()].filter(p => !activeConflicts.has(p))
      if (missingPaths.length > 0) {
        const pauseInfo = {
          paused: true,
          reason: 'empty_directory',
          detectedAt: Date.now(),
          previousLocalCount: prevLocals.size,
          currentLocalCount: 0,
          pendingDeleteCount: missingPaths.length,
          samplePaths: missingPaths.slice(0, 10),
        }
        setSafetyPause(pauseInfo)
        log(`drive sync: SAFETY PAUSE (empty_directory) — blocked ${missingPaths.length} deletes`)
        events.emit('safety-pause', pauseInfo)
        return { offline: !isOnline(), safetyPaused: true, safetyPause: pauseInfo, synced: [], conflicts: listConflicts() }
      }
    }

    // 1. Detect local edits & deletes
    const localEdits = []
    const localDeletes = []

    for (const [relPath, { absPath, st }] of localFiles) {
      if (activeConflicts.has(relPath)) continue // Paused due to unresolved conflict!
      const prev = prevLocals.get(relPath)
      const currentStamp = stamp(st)
      if (prev && prev.stamp === currentStamp) continue
      const sha256 = await sha256File(absPath)
      if (prev && prev.sha256 === sha256) {
        stmts.upsertLocal.run(relPath, currentStamp, sha256, prev.base_rev)
        continue
      }
      const baseRev = prev ? prev.base_rev : 0
      localEdits.push({ relPath, absPath, st, sha256, baseRev })
    }

    for (const [relPath, prev] of prevLocals) {
      if (activeConflicts.has(relPath)) continue
      if (!localFiles.has(relPath)) {
        localDeletes.push({ relPath, baseRev: prev.base_rev })
      }
    }

    // Safeguard Layer 2: Mass-delete / sudden-empty-directory circuit breaker (even when anchor file exists).
    const confirmedSet = confirmedDeletePaths
    const unconfirmedDeletes = confirmedSet
      ? localDeletes.filter(d => !confirmedSet.has(d.relPath))
      : localDeletes
    const emptyWipe = prevLocals.size >= massDeleteEmptyMinCount && localFiles.size === 0 && unconfirmedDeletes.length > 0
    const massDrop = prevLocals.size > 0
      && unconfirmedDeletes.length >= massDeleteMinCount
      && (unconfirmedDeletes.length / prevLocals.size) >= massDeleteRatio
    if (emptyWipe || massDrop) {
      const pauseInfo = {
        paused: true,
        reason: emptyWipe ? 'empty_directory' : 'mass_delete',
        detectedAt: Date.now(),
        previousLocalCount: prevLocals.size,
        currentLocalCount: localFiles.size,
        pendingDeleteCount: unconfirmedDeletes.length,
        samplePaths: unconfirmedDeletes.slice(0, 10).map(d => d.relPath),
      }
      setSafetyPause(pauseInfo)
      log(`drive sync: SAFETY PAUSE (${pauseInfo.reason}) — blocked ${unconfirmedDeletes.length}/${prevLocals.size} local deletes`)
      events.emit('safety-pause', pauseInfo)
      return { offline: !isOnline(), safetyPaused: true, safetyPause: pauseInfo, synced: [], conflicts: listConflicts() }
    }
    if (getSafetyPause() && !confirmedSet) {
      // Remain paused until explicitly resolved or until all missing files return locally.
      if (localDeletes.length > 0) {
        const existing = getSafetyPause()
        return { offline: !isOnline(), safetyPaused: true, safetyPause: existing, synced: [], conflicts: listConflicts() }
      }
      setSafetyPause(null)
    }

    // Offline path (§12.5): queue edits/deletes with their baseline rev and return cleanly
    if (!isOnline()) {
      const now = Date.now()
      for (const edit of localEdits) {
        stmts.upsertOffline.run(edit.relPath, 'put', edit.baseRev, edit.sha256, now)
      }
      for (const del of localDeletes) {
        stmts.upsertOffline.run(del.relPath, 'delete', del.baseRev, null, now)
      }
      return { offline: true, queuedEdits: localEdits.length, queuedDeletes: localDeletes.length, conflicts: listConflicts() }
    }

    // Online: pull cloud index first
    const tree = await cloud.list()
    lastSyncedAt = Date.now()
    const cloudMap = new Map()
    for (const item of tree?.items ?? []) {
      const p = normalizeDrivePath(item.path)
      cloudMap.set(p, item)
      stmts.upsertCloud.run(p, item.rev, item.sizeBytes ?? 0, item.sha256 ?? '', item.deletedAt ?? null, item.updatedAt ?? Date.now(), item.updatedByDevice ?? null)
    }

    // Merge pending_offline entries into edits/deletes preserving their recorded offline baseRev!
    const editByPath = new Map(localEdits.map(e => [e.relPath, e]))
    const delByPath = new Map(localDeletes.map(d => [d.relPath, d]))
    for (const queued of stmts.allOffline.all()) {
      if (activeConflicts.has(queued.path)) continue
      if (queued.op === 'put') {
        const present = localFiles.get(queued.path)
        if (present && !editByPath.has(queued.path)) {
          const sha256 = await sha256File(present.absPath)
          editByPath.set(queued.path, { relPath: queued.path, absPath: present.absPath, st: present.st, sha256, baseRev: queued.base_rev })
        }
      } else if (queued.op === 'delete' && !localFiles.has(queued.path) && !delByPath.has(queued.path)) {
        delByPath.set(queued.path, { relPath: queued.path, baseRev: queued.base_rev })
      }
    }

    // Also guard merged offline deletes against mass deletion before uploading tombstones!
    const unconfirmedMergedDeletes = confirmedSet
      ? [...delByPath.values()].filter(d => !confirmedSet.has(d.relPath))
      : [...delByPath.values()]
    const mergedEmptyWipe = prevLocals.size >= massDeleteEmptyMinCount && localFiles.size === 0 && unconfirmedMergedDeletes.length > 0
    const mergedMassDrop = prevLocals.size > 0
      && unconfirmedMergedDeletes.length >= massDeleteMinCount
      && (unconfirmedMergedDeletes.length / prevLocals.size) >= massDeleteRatio
    if (mergedEmptyWipe || mergedMassDrop) {
      const pauseInfo = {
        paused: true,
        reason: mergedEmptyWipe ? 'empty_directory' : 'mass_delete',
        detectedAt: Date.now(),
        previousLocalCount: prevLocals.size,
        currentLocalCount: localFiles.size,
        pendingDeleteCount: unconfirmedMergedDeletes.length,
        samplePaths: unconfirmedMergedDeletes.slice(0, 10).map(d => d.relPath),
      }
      setSafetyPause(pauseInfo)
      log(`drive sync: SAFETY PAUSE (${pauseInfo.reason}) — blocked ${unconfirmedMergedDeletes.length}/${prevLocals.size} queued deletes`)
      events.emit('safety-pause', pauseInfo)
      return { offline: false, safetyPaused: true, safetyPause: pauseInfo, synced: [], conflicts: listConflicts() }
    }
    confirmedDeletePaths = null
    if (!getMetaValue('anchor_id')) await ensureAnchorFile(randomUUID())

    const synced = []
    const conflictsFound = []

    // 2. Push local edits with baseRev — conflict stops ONLY that file!
    for (const edit of editByPath.values()) {
      const remote = cloudMap.get(edit.relPath)
      if (remote && !remote.deletedAt && remote.sha256 === edit.sha256) {
        stmts.upsertLocal.run(edit.relPath, stamp(edit.st), edit.sha256, remote.rev)
        stmts.delOffline.run(edit.relPath)
        continue
      }
      try {
        await uploadFile(edit.relPath, edit.absPath, edit.baseRev)
        synced.push({ path: edit.relPath, op: 'upload' })
      } catch (err) {
        if (isConflictError(err)) {
          const detail = err.details ?? err.conflict ?? {
            currentRev: remote?.rev ?? edit.baseRev,
            sha256: remote?.sha256 ?? '',
            updatedAt: remote?.updatedAt ?? Date.now(),
            updatedByDevice: remote?.updatedByDevice ?? null,
          }
          const c = recordConflict(edit.relPath, { baseRev: edit.baseRev, localSha256: edit.sha256, detail })
          stmts.delOffline.run(edit.relPath)
          activeConflicts.add(edit.relPath)
          conflictsFound.push(c)
        } else {
          throw err
        }
      }
    }

    // 3. Push local deletes with baseRev — conflict stops ONLY that file!
    for (const del of delByPath.values()) {
      const remote = cloudMap.get(del.relPath)
      if (!remote || remote.deletedAt) {
        stmts.delLocal.run(del.relPath)
        stmts.delOffline.run(del.relPath)
        continue
      }
      try {
        const res = await cloud.delete({ path: del.relPath, baseRev: del.baseRev })
        stmts.upsertCloud.run(del.relPath, res.rev ?? remote.rev + 1, 0, '', res.deletedAt ?? Date.now(), Date.now(), deviceId)
        stmts.delLocal.run(del.relPath)
        stmts.delOffline.run(del.relPath)
        synced.push({ path: del.relPath, op: 'delete' })
      } catch (err) {
        if (isConflictError(err)) {
          const detail = err.details ?? err.conflict ?? {
            currentRev: remote.rev,
            sha256: remote.sha256,
            updatedAt: remote.updatedAt,
            updatedByDevice: remote.updatedByDevice,
          }
          const c = recordConflict(del.relPath, { baseRev: del.baseRev, localSha256: '', detail })
          stmts.delOffline.run(del.relPath)
          activeConflicts.add(del.relPath)
          conflictsFound.push(c)
        } else {
          throw err
        }
      }
    }

    // 4. Materialize updated cloud files to local directory (skipping conflicted files & dirty locals!)
    for (const [relPath, remote] of cloudMap) {
      if (activeConflicts.has(relPath) || editByPath.has(relPath) || delByPath.has(relPath)) continue
      const prev = stmts.getLocal.get(relPath)
      if (remote.deletedAt) {
        if (prev && localFiles.has(relPath)) {
          await rm(localAbs(relPath), { force: true })
          stmts.delLocal.run(relPath)
          synced.push({ path: relPath, op: 'remote-delete' })
        }
        continue
      }
      if (prev && prev.base_rev === remote.rev && prev.sha256 === remote.sha256 && localFiles.has(relPath)) continue
      // Pull new or updated file (always materialize pinned files and all files in baseline local sync dir)
      const bytes = await cloud.download(relPath, { rev: remote.rev })
      const dlSha = createHash('sha256').update(bytes).digest('hex')
      if (remote.sha256 && dlSha !== remote.sha256) {
        throw Object.assign(new Error(`Downloaded SHA-256 mismatch for ${relPath}`), { code: 'STORAGE_CHECKSUM_MISMATCH' })
      }
      const st = await writeLocalAtomic(relPath, bytes)
      stmts.upsertLocal.run(relPath, stamp(st), dlSha, remote.rev)
      synced.push({ path: relPath, op: 'download', rev: remote.rev })
    }

    events.emit('synced', { synced, conflicts: conflictsFound })
    return { offline: false, synced, conflicts: listConflicts() }
  }

  function listConflicts() {
    return stmts.allConflicts.all().map(row => ({
      path: row.path,
      baseRev: row.base_rev,
      localSha256: row.local_sha256,
      cloudRev: row.cloud_rev,
      cloudSha256: row.cloud_sha256,
      updatedAt: row.updated_at,
      updatedByDevice: row.updated_by_device,
      handedToAgent: row.handed_to_agent === 1,
      detectedAt: row.detected_at,
    }))
  }

  /**
   * Resolve a 409 conflict explicitly (§12.3):
   *   - 'local': upload local file using latest cloudRev as baseRev (previous cloud revision remains in history!)
   *   - 'cloud': overwrite local file with latest cloud revision
   *   - 'agent': mark conflict for Agent inspection without mutating local or cloud copy
   */
  async function resolveConflict(rawPath, resolution) {
    const relPath = normalizeDrivePath(rawPath)
    const row = stmts.getConflict.get(relPath)
    if (!row) throw Object.assign(new Error(`No active conflict for ${relPath}`), { code: 'CONFLICT_NOT_FOUND' })
    if (!['local', 'cloud', 'agent'].includes(resolution)) {
      throw Object.assign(new Error('resolution must be local, cloud, or agent'), { code: 'INVALID_ARGUMENT' })
    }

    if (resolution === 'agent') {
      stmts.markConflictAgent.run(relPath)
      return {
        ok: true,
        resolution: 'agent',
        path: relPath,
        localPath: localAbs(relPath),
        cloudRev: row.cloud_rev,
        cloudSha256: row.cloud_sha256,
      }
    }

    if (resolution === 'local') {
      const absPath = localAbs(relPath)
      if (!existsSync(absPath)) {
        const res = await cloud.delete({ path: relPath, baseRev: row.cloud_rev })
        stmts.delLocal.run(relPath)
        stmts.delConflict.run(relPath)
        return { ok: true, resolution: 'local', path: relPath, rev: res.rev }
      }
      const committed = await uploadFile(relPath, absPath, row.cloud_rev)
      stmts.delConflict.run(relPath)
      return { ok: true, resolution: 'local', path: relPath, rev: committed.rev }
    }

    // resolution === 'cloud'
    const bytes = await cloud.download(relPath, { rev: row.cloud_rev })
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const st = await writeLocalAtomic(relPath, bytes)
    stmts.upsertLocal.run(relPath, stamp(st), sha256, row.cloud_rev)
    stmts.delConflict.run(relPath)
    return { ok: true, resolution: 'cloud', path: relPath, rev: row.cloud_rev }
  }

  function pin(rawPath) {
    const p = normalizeDrivePath(rawPath)
    stmts.upsertPin.run(p, Date.now())
    return { pinned: true, path: p }
  }

  function unpin(rawPath) {
    const p = normalizeDrivePath(rawPath)
    stmts.delPin.run(p)
    return { pinned: false, path: p }
  }

  function listPins() {
    return stmts.allPins.all().map(r => r.path)
  }

  // Non-blocking optional CFAPI / FileProvider projection layer (§12.1)
  if (typeof startOptionalProjection === 'function') {
    try {
      projectionHandle = startOptionalProjection({ root, events, log })
    } catch (err) {
      projectionError = err?.message ?? String(err)
      log(`drive sync: optional virtual-drive projection unavailable (${projectionError}); baseline local sync unaffected`)
    }
  }

  // Non-blocking Explorer / Finder sidebar shortcut
  if (registerSidebarShortcut) {
    shortcutResult = await ensureDriveSidebarShortcut(root, { log }).catch(err => ({ ok: false, error: String(err) }))
  }

  try {
    watcher = watch(root, { recursive: true }, () => { events.emit('local-change') })
    watcher.on('error', () => {})
  } catch { /* periodic sync covers systems without recursive watch */ }

  /**
   * Resolve a mass-delete / empty-directory safety pause explicitly:
   *   - 'rehydrate': drop stale local delete tracking and download cloud files back to driveDir
   *   - 'confirm-delete': allow the paused local deletions to propagate to cloud once
   */
  async function resolveSafetyPause(action) {
    if (!['rehydrate', 'confirm-delete'].includes(action)) {
      throw Object.assign(new Error('action must be rehydrate or confirm-delete'), { code: 'INVALID_ARGUMENT' })
    }
    const localFiles = await scanLocalFiles()
    const prevLocals = stmts.allLocal.all()
    if (action === 'rehydrate') {
      for (const row of prevLocals) {
        if (!localFiles.has(row.path)) stmts.delLocal.run(row.path)
      }
      stmts.delOfflineDeletes.run()
      setSafetyPause(null)
      await ensureAnchorFile(getMetaValue('anchor_id') || randomUUID())
      const result = await sync()
      return { ok: true, action, ...result }
    }
    const missing = prevLocals.filter(row => !localFiles.has(row.path)).map(row => row.path)
    confirmedDeletePaths = new Set(missing)
    setSafetyPause(null)
    await ensureAnchorFile(getMetaValue('anchor_id') || randomUUID())
    const result = await sync()
    return { ok: true, action, ...result }
  }

  return {
    root,
    events,
    sync,
    getSafetyPause,
    resolveSafetyPause,
    listConflicts,
    resolveConflict,
    pin,
    unpin,
    listPins,
    isPinned: rawPath => Boolean(stmts.isPinned.get(normalizeDrivePath(rawPath))),
    status: () => ({
      root,
      offline: !isOnline(),
      lastSyncedAt: lastSyncedAt || null,
      safetyPause: getSafetyPause(),
      items: stmts.allCloud.all().map(row => ({
        path: row.path, rev: row.rev, sizeBytes: row.size_bytes, sha256: row.sha256,
        deletedAt: row.deleted_at, updatedAt: row.updated_at, updatedByDevice: row.updated_by_device,
      })),
      conflicts: listConflicts(),
      pins: listPins(),
      projection: projectionHandle ? (projectionHandle.status?.() ?? 'active') : (projectionError ? `degraded: ${projectionError}` : 'disabled'),
      shortcut: shortcutResult,
    }),
    async close() {
      closed = true
      if (watcher) { try { watcher.close() } catch { /* ignore */ } watcher = null }
      events.removeAllListeners()
      try { await projectionHandle?.close?.() } catch { /* ignore */ }
      try { db.close() } catch { /* ignore */ }
    },
  }
}

// Keep legacy export name alias for callers importing storageEngine
export const STORAGE_MODES = ['local-sync', 'pinned']
export const isHeadlessEnv = () => process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
export const storageEngine = createDriveSyncEngine
