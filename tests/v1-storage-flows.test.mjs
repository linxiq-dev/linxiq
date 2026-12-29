import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DIRECT_UPLOAD_MAX_BYTES,
  DRIVE_ANCHOR_FILENAME,
  createDriveSyncEngine,
} from '../products/linxiq-computer/storage/sync.js'
import { createR2CloudAdapter } from '../products/linxiq-computer/storage/r2-cloud.js'
import {
  createCloudFlowClient,
  resolveFlowSecrets,
  validateCloudFlow,
} from '../products/linxiq-computer/flows.js'

function createMockCloud() {
  const files = new Map() // path -> { path, rev, bytes, sha256, deletedAt, updatedAt, updatedByDevice }
  const uploads = new Map()
  const calls = { direct: 0, twoPhase: 0, deletes: 0 }

  return {
    files,
    calls,
    seed(path, buf, updatedByDevice = 'other-device') {
      const prev = files.get(path)
      const rev = (prev?.rev ?? 0) + 1
      const sha256 = createHash('sha256').update(buf).digest('hex')
      files.set(path, {
        path,
        rev,
        sizeBytes: buf.length,
        bytes: Buffer.from(buf),
        sha256,
        deletedAt: null,
        updatedAt: Date.now(),
        updatedByDevice,
      })
      return files.get(path)
    },
    async list() {
      return {
        items: [...files.values()].map(({ bytes: _b, ...meta }) => meta),
      }
    },
    async putDirect({ path, baseRev, bytes, sha256 }) {
      calls.direct++
      const prev = files.get(path)
      const curRev = prev?.rev ?? 0
      if (baseRev !== curRev) {
        throw Object.assign(new Error('409 CONFLICT'), {
          status: 409,
          code: 'CONFLICT',
          currentRev: curRev,
          sha256: prev?.sha256 ?? null,
          updatedAt: prev?.updatedAt ?? Date.now(),
          updatedByDevice: prev?.updatedByDevice ?? 'remote',
        })
      }
      const next = {
        path,
        rev: curRev + 1,
        sizeBytes: bytes.length,
        bytes: Buffer.from(bytes),
        sha256,
        deletedAt: null,
        updatedAt: Date.now(),
        updatedByDevice: 'local',
      }
      files.set(path, next)
      return { ...next, bytes: undefined }
    },
    async initUpload({ path, baseRev, sizeBytes, sha256 }) {
      const prev = files.get(path)
      const curRev = prev?.rev ?? 0
      if (baseRev !== curRev) {
        throw Object.assign(new Error('409 CONFLICT'), {
          status: 409,
          code: 'CONFLICT',
          currentRev: curRev,
          sha256: prev?.sha256 ?? null,
          updatedAt: prev?.updatedAt ?? Date.now(),
          updatedByDevice: prev?.updatedByDevice ?? 'remote',
        })
      }
      const uploadId = `up-${uploads.size + 1}`
      const checksum = Buffer.from(sha256, 'hex').toString('base64')
      uploads.set(uploadId, { path, baseRev, sizeBytes, sha256, data: null, forwardedHeaders: null })
      return {
        uploadId,
        putUrl: `https://r2.example/upload/${uploadId}`,
        headers: { 'x-amz-checksum-sha256': checksum },
        blobKey: `blob/${uploadId}`,
      }
    },
    async uploadToPresignedUrl(putUrl, filePath, opts) {
      calls.twoPhase++
      const uploadId = putUrl.split('/').pop()
      const rec = uploads.get(uploadId)
      assert.ok(opts?.headers?.['x-amz-checksum-sha256'], 'must forward x-amz-checksum-sha256 header')
      rec.forwardedHeaders = opts.headers
      rec.data = readFileSync(filePath)
    },
    async finalizeUpload(uploadId) {
      const rec = uploads.get(uploadId)
      const prev = files.get(rec.path)
      const curRev = prev?.rev ?? 0
      const next = {
        path: rec.path,
        rev: curRev + 1,
        sizeBytes: rec.data.length,
        bytes: rec.data,
        sha256: rec.sha256,
        deletedAt: null,
        updatedAt: Date.now(),
        updatedByDevice: 'local',
      }
      files.set(rec.path, next)
      return { ...next, bytes: undefined }
    },
    async download(path) {
      const entry = files.get(path)
      if (!entry) throw new Error(`Not found: ${path}`)
      return Buffer.from(entry.bytes)
    },
    async delete({ path, baseRev }) {
      calls.deletes++
      const prev = files.get(path)
      const curRev = prev?.rev ?? 0
      if (baseRev !== curRev) {
        throw Object.assign(new Error('409 CONFLICT'), {
          status: 409,
          code: 'CONFLICT',
          currentRev: curRev,
          sha256: prev?.sha256 ?? null,
          updatedAt: prev?.updatedAt ?? Date.now(),
          updatedByDevice: prev?.updatedByDevice ?? 'remote',
        })
      }
      prev.rev = curRev + 1
      prev.deletedAt = Date.now()
      return { path, rev: prev.rev, deletedAt: prev.deletedAt }
    },
  }
}

test('R2 putFile: small direct upload and large streamed two-phase upload preserve bytes and headers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-r2-put-file-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const small = join(dir, 'small.txt'), large = join(dir, 'large.bin')
  writeFileSync(small, 'small-file')
  writeFileSync(large, Buffer.alloc(DIRECT_UPLOAD_MAX_BYTES + 1, 7))
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url), body = init.body
    if (target.pathname === '/api/v1/storage/direct') {
      const data = JSON.parse(body)
      calls.push({ op: 'direct', bytes: Buffer.from(data.contentBase64, 'base64') })
      return Response.json({ object: { path: data.path, rev: 1, sizeBytes: calls.at(-1).bytes.length } })
    }
    if (target.pathname === '/api/v1/storage/uploads') {
      const data = JSON.parse(body)
      calls.push({ op: 'init', data })
      return Response.json({ uploadId: 'u1', uploadUrl: 'https://r2.example/upload/u1', headers: { 'x-amz-checksum-sha256': 'fixture' } })
    }
    if (target.pathname === '/upload/u1') {
      const bytes = Buffer.from(await new Response(body).arrayBuffer())
      assert.equal(init.duplex, 'half')
      assert.equal(init.headers['content-length'], String(DIRECT_UPLOAD_MAX_BYTES + 1))
      assert.equal(init.headers['x-amz-checksum-sha256'], 'fixture')
      calls.push({ op: 'upload', bytes })
      return new Response('', { status: 200 })
    }
    if (target.pathname === '/api/v1/storage/uploads/u1/finalize') {
      calls.push({ op: 'finalize' })
      return Response.json({ object: { path: 'large.bin', rev: 1, sizeBytes: DIRECT_UPLOAD_MAX_BYTES + 1 } })
    }
    throw new Error(`unexpected ${init.method} ${target}`)
  }
  const cloud = createR2CloudAdapter({ server: 'https://remote.example', token: 'fixture', fetchImpl })
  assert.equal((await cloud.putFile({ path: 'small.txt', baseRev: 0, filePath: small })).sizeBytes, 10)
  assert.equal(calls.find(call => call.op === 'direct').bytes.toString(), 'small-file')
  assert.equal((await cloud.putFile({ path: 'large.bin', baseRev: 0, filePath: large })).sizeBytes, DIRECT_UPLOAD_MAX_BYTES + 1)
  const uploaded = calls.find(call => call.op === 'upload')
  assert.equal(uploaded.bytes.length, DIRECT_UPLOAD_MAX_BYTES + 1)
  assert.ok(uploaded.bytes.every(byte => byte === 7))
  assert.deepEqual(calls.map(call => call.op), ['direct', 'init', 'upload', 'finalize'])
})

test('M2.3 Drive Sync: <=4MB direct + >4MB two-phase, 409 conflict-stop without conflict copies, offline replay, optional projection resilience', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-drive-'))
  const cloud = createMockCloud()
  let online = true
  const engine = await createDriveSyncEngine({
    metaDir: join(dir, 'meta'),
    driveDir: join(dir, 'LinxiqDrive'),
    cloud,
    registerSidebarShortcut: false,
    isOnline: () => online,
    // Failing optional CFAPI/FileProvider projection MUST NOT block baseline local sync
    startOptionalProjection: () => { throw new Error('CFAPI unavailable in test') },
  })
  try {
    assert.ok(engine.status().projection.startsWith('degraded:'))

    // 1. Small file (<=4MB) uses direct PUT; large file (>4MB) uses two-phase upload
    writeFileSync(join(engine.root, 'small.txt'), 'hello small')
    writeFileSync(join(engine.root, 'big.bin'), Buffer.alloc(DIRECT_UPLOAD_MAX_BYTES + 1024, 0x41))
    await engine.sync()
    assert.equal(cloud.calls.direct, 1)
    assert.equal(cloud.calls.twoPhase, 1)
    assert.equal(cloud.files.get('small.txt').rev, 1)
    assert.equal(cloud.files.get('big.bin').rev, 1)

    // 2. Selective pin / unpin
    engine.pin('small.txt')
    assert.equal(engine.isPinned('small.txt'), true)
    engine.unpin('small.txt')
    assert.equal(engine.isPinned('small.txt'), false)

    // 3. 409 CONFLICT-STOP: diverge small.txt on both cloud and local; add unrelated other.txt
    cloud.seed('small.txt', Buffer.from('cloud v2 edit'), 'laptop-2')
    writeFileSync(join(engine.root, 'small.txt'), 'local v2 edit')
    writeFileSync(join(engine.root, 'other.txt'), 'independent file')

    const syncRes = await engine.sync()
    assert.equal(syncRes.conflicts.length, 1)
    assert.equal(syncRes.conflicts[0].path, 'small.txt')
    // NO conflict copies created!
    const rootFiles = readdirSync(engine.root)
    assert.ok(!rootFiles.some(name => name.includes('conflict')), `must not create conflict copies: ${rootFiles}`)
    // Local file and cloud file BOTH remain intact!
    assert.equal(readFileSync(join(engine.root, 'small.txt'), 'utf8'), 'local v2 edit')
    assert.equal(cloud.files.get('small.txt').bytes.toString('utf8'), 'cloud v2 edit')
    // Unrelated file synced normally!
    assert.equal(cloud.files.get('other.txt').bytes.toString('utf8'), 'independent file')

    // 4. Resolve conflict: 'agent' -> marks handedToAgent without mutating; 'local' -> uploads using latest cloudRev
    const agentRes = await engine.resolveConflict('small.txt', 'agent')
    assert.equal(agentRes.resolution, 'agent')
    assert.equal(engine.listConflicts()[0].handedToAgent, true)

    const localRes = await engine.resolveConflict('small.txt', 'local')
    assert.equal(localRes.resolution, 'local')
    assert.equal(engine.listConflicts().length, 0)
    assert.equal(cloud.files.get('small.txt').bytes.toString('utf8'), 'local v2 edit')
    assert.equal(cloud.files.get('small.txt').rev, 3)

    // 5. Resolve conflict with 'cloud'
    cloud.seed('other.txt', Buffer.from('cloud wins'), 'laptop-2')
    writeFileSync(join(engine.root, 'other.txt'), 'local loses')
    await engine.sync()
    assert.equal(engine.listConflicts().length, 1)
    await engine.resolveConflict('other.txt', 'cloud')
    assert.equal(readFileSync(join(engine.root, 'other.txt'), 'utf8'), 'cloud wins')
    assert.equal(engine.listConflicts().length, 0)

    // 6. Offline edit & replay when back online
    online = false
    writeFileSync(join(engine.root, 'other.txt'), 'offline edit')
    const offRes = await engine.sync()
    assert.equal(offRes.offline, true)
    assert.equal(engine.status().offline, true)
    assert.ok(engine.status().lastSyncedAt)
    assert.ok(engine.status().items.some(item => item.path === 'other.txt'))
    assert.equal(cloud.files.get('other.txt').bytes.toString('utf8'), 'cloud wins')

    online = true
    await engine.sync()
    assert.equal(cloud.files.get('other.txt').bytes.toString('utf8'), 'offline edit')
  } finally {
    await engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DriveSync mass-delete safeguard: empty recreated directory re-hydrates instead of wiping cloud; mass delete pauses until confirmed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-drive-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const metaDir = join(dir, 'meta')
  const driveDir = join(dir, 'LinxiqDrive')
  const cloud = createMockCloud()
  for (let i = 1; i <= 6; i++) cloud.seed(`doc-${i}.md`, Buffer.from(`content-${i}`), 'peer-1')

  // 1. Initial sync materializes all 6 files + anchor file
  let engine = await createDriveSyncEngine({ metaDir, driveDir, cloud, registerSidebarShortcut: false })
  await engine.sync()
  assert.equal(cloud.calls.deletes, 0)
  assert.ok(existsSync(join(driveDir, DRIVE_ANCHOR_FILENAME)), 'anchor file must be written')
  assert.equal(readFileSync(join(driveDir, 'doc-1.md'), 'utf8'), 'content-1')
  await engine.close()

  // 2. Simulate VM rebuild / recreated empty sync directory while metaDir/drive-sync.sqlite survived
  rmSync(driveDir, { recursive: true, force: true })
  mkdirSync(driveDir, { recursive: true })
  engine = await createDriveSyncEngine({ metaDir, driveDir, cloud, registerSidebarShortcut: false })
  const rehydratedEvents = []
  engine.events.on('rehydrated', e => rehydratedEvents.push(e))
  await engine.sync()
  assert.equal(cloud.calls.deletes, 0, 'empty rebuilt dir MUST NOT upload any cloud deletes')
  assert.equal(rehydratedEvents.length, 1)
  assert.equal(readFileSync(join(driveDir, 'doc-6.md'), 'utf8'), 'content-6', 'cloud files must be re-hydrated locally')

  // 3. Even WITH anchor intact, deleting >=5 files & >=50% triggers safety pause without cloud deletes
  for (let i = 1; i <= 5; i++) rmSync(join(driveDir, `doc-${i}.md`))
  const paused = await engine.sync()
  assert.equal(paused.safetyPaused, true)
  assert.equal(paused.safetyPause.reason, 'mass_delete')
  assert.equal(cloud.calls.deletes, 0, 'mass delete must pause before deleting in cloud')
  assert.equal(engine.status().safetyPause?.paused, true)

  // 4. Resolving with 'rehydrate' brings all 5 files back locally without deleting cloud copies
  const reRes = await engine.resolveSafetyPause('rehydrate')
  assert.equal(reRes.ok, true)
  assert.equal(cloud.calls.deletes, 0)
  assert.equal(engine.status().safetyPause, null)
  assert.equal(readFileSync(join(driveDir, 'doc-3.md'), 'utf8'), 'content-3')

  // 5. Deleting all 6 files (anchor intact) trips 'empty_directory', and 'confirm-delete' explicitly commits them
  for (let i = 1; i <= 6; i++) rmSync(join(driveDir, `doc-${i}.md`))
  const emptyPaused = await engine.sync()
  assert.equal(emptyPaused.safetyPaused, true)
  assert.equal(emptyPaused.safetyPause.reason, 'empty_directory')
  assert.equal(cloud.calls.deletes, 0)

  const delRes = await engine.resolveSafetyPause('confirm-delete')
  assert.equal(delRes.ok, true)
  assert.equal(cloud.calls.deletes, 6)
  assert.equal(engine.status().safetyPause, null)
  await engine.close()
})

test('M2.4 flows.js: private/team cloud flows, rejects public, resolves {{secret:NAME}} strictly locally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-flows-'))
  try {
    // Reject public visibility (no public marketplace in 1.0)
    assert.throws(() => validateCloudFlow({
      name: 'Public Flow',
      visibility: 'public',
      steps: [{ tool: 'command', action: 'run', args: { cmd: 'echo hi' } }],
    }), { code: 'INVALID_ARGUMENT' })

    // Local secret placeholder resolution (zero plaintext stored in flow)
    const rawStep = {
      tool: 'command',
      action: 'run',
      args: { cmd: 'curl -H "Authorization: Bearer {{secret:API_TOKEN}}" https://api.example' },
    }
    const used = []
    const resolved = await resolveFlowSecrets(rawStep, async name => {
      assert.equal(name, 'API_TOKEN')
      return 'super-secret-value'
    }, used)
    assert.deepEqual(used, [{ name: 'API_TOKEN', value: 'super-secret-value' }])
    assert.ok(resolved.args.cmd.includes('super-secret-value'))
    assert.ok(!rawStep.args.cmd.includes('super-secret-value'), 'original flow definition must stay placeholder-only')

    // Cloud flow client roundtrip + baseRev conflict stop
    const serverFlows = new Map()
    const client = createCloudFlowClient({
      cacheFile: join(dir, 'flows-cache.json'),
      resolveSecret: async name => name === 'API_TOKEN' ? 'tok-xyz' : undefined,
      executeStep: async step => ({ ok: true, executed: step.args.cmd }),
      api: async (method, path, body) => {
        if (method === 'POST' && path === '/api/v1/flows') {
          // Enforce server.ts createFlowSchema.strict(): NO baseRev on POST!
          assert.equal('baseRev' in body, false, 'POST /api/v1/flows must NOT include baseRev')
          const item = { id: 'fl-1', rev: 1, ...body }
          serverFlows.set('fl-1', item)
          return { flow: item }
        }
        if (method === 'PUT' && path === '/api/v1/flows/fl-1') {
          const cur = serverFlows.get('fl-1')
          if (body.baseRev !== cur.rev) {
            throw Object.assign(new Error('409 CONFLICT'), { status: 409, code: 'CONFLICT', currentRev: cur.rev })
          }
          const updated = { ...cur, ...body, rev: cur.rev + 1 }
          serverFlows.set('fl-1', updated)
          return { flow: updated }
        }
        if (method === 'GET' && path === '/api/v1/flows/fl-1') {
          return { flow: serverFlows.get('fl-1') }
        }
        if (method === 'DELETE' && path.startsWith('/api/v1/flows/fl-1')) {
          assert.equal(path, '/api/v1/flows/fl-1?baseRev=1', 'DELETE must pass baseRev as query param')
          assert.equal(body, undefined)
          serverFlows.delete('fl-1')
          return { ok: true }
        }
        if (method === 'GET' && path === '/api/v1/flows') {
          return { items: [...serverFlows.values()] }
        }
        return {}
      },
    })

    const created = await client.save({
      name: 'Deploy Check',
      visibility: 'team',
      steps: [rawStep],
    })
    assert.equal(created.id, 'fl-1')
    assert.equal(created.rev, 1)

    // Update with wrong baseRev triggers 409 CONFLICT
    await assert.rejects(() => client.save(created, { id: 'fl-1', baseRev: 99 }), { code: 'CONFLICT' })

    // Run resolves secrets locally at execution time (unwraps { flow } from GET)
    const runResult = await client.run('fl-1')
    assert.equal(runResult.stepsExecuted, 1)
    assert.equal(runResult.results[0].ok, true)
    assert.ok(runResult.results[0].outcome.executed.includes('tok-xyz'))

    // Delete passes ?baseRev=1 query param
    const removed = await client.remove('fl-1', { baseRev: 1 })
    assert.equal(removed.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
