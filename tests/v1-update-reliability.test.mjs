import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAutoUpdate } from '../products/linxiq-computer/update.js'
import { testReleaseKey } from './release-test-key.mjs'

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

test('rc.33 Windows auto-update: newer release (rc.32) immediately supersedes staged waiting release (rc.31) on check & ask', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-upd-supersede-win-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const key = testReleaseKey()
  const remote = 'https://dev.linxiq.test'
  const payloads = {
    '1.0.0-rc.31': Buffer.from('installer-rc31'),
    '1.0.0-rc.32': Buffer.from('installer-rc32-newer'),
  }
  let published = '1.0.0-rc.31'
  let busy = true
  const ran = []

  const updater = createAutoUpdate({
    home,
    server: () => remote,
    platform: 'win32',
    version: '1.0.0-rc.30',
    releaseKeys: key.keys,
    busy: () => busy,
    run: file => ran.push(file),
    fetch: async url => {
      if (url.pathname.endsWith('release.json')) {
        const installer = `linxiq-setup-${published}.exe`
        return Response.json(key.signManifest({ version: published, installer, sha256: sha256(payloads[published]) }))
      }
      const ver = url.pathname.includes('rc.32') ? '1.0.0-rc.32' : '1.0.0-rc.31'
      return new Response(payloads[ver])
    },
  })
  t.after(() => updater.stop())

  // 1. rc.31 is downloaded and enters waiting while computer is busy.
  const first = await updater.check()
  assert.equal(first.state, 'waiting')
  assert.equal(first.version, '1.0.0-rc.31')

  // 2. rc.32 ships while rc.31 is still waiting -> manual look immediately sees rc.32 (NOT stuck on rc.31!).
  published = '1.0.0-rc.32'
  const looked = await updater.ask({ look: true })
  assert.equal(looked.state, 'available')
  assert.equal(looked.version, '1.0.0-rc.32')

  // 3. Background check / manual install downloads rc.32 and installs rc.32 (superseding rc.31!).
  busy = false
  const installed = await updater.ask({ interrupt: true })
  assert.equal(installed.state, 'installing')
  assert.equal(installed.version, '1.0.0-rc.32')
  await new Promise(r => setTimeout(r, 950))
  assert.equal(ran.length, 1)
  assert.match(ran[0], /linxiq-setup-1\.0\.0-rc\.32\.exe$/)
})

test('rc.33 Windows auto-update: launch failure (EACCES) immediately clears installing & ready instead of freezing for 3 minutes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-upd-eacces-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const key = testReleaseKey()
  const remote = 'https://dev.linxiq.test'
  const bytes31 = Buffer.from('installer-rc31')
  const bytes32 = Buffer.from('installer-rc32')
  let published = '1.0.0-rc.31'
  let failOnce = true
  const seenOpts = []

  const updater = createAutoUpdate({
    home,
    server: () => remote,
    platform: 'win32',
    version: '1.0.0-rc.30',
    releaseKeys: key.keys,
    busy: () => false,
    run: (file, opts) => {
      seenOpts.push({ file, interactive: opts?.interactive })
      if (failOnce) {
        failOnce = false
        opts?.onError?.(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }))
      }
    },
    fetch: async url => {
      if (url.pathname.endsWith('release.json')) {
        const buf = published === '1.0.0-rc.32' ? bytes32 : bytes31
        return Response.json(key.signManifest({ version: published, installer: `linxiq-setup-${published}.exe`, sha256: sha256(buf) }))
      }
      return new Response(url.pathname.includes('rc.32') ? bytes32 : bytes31)
    },
  })
  t.after(() => updater.stop())

  const started = await updater.check()
  assert.equal(started.state, 'installing')
  await new Promise(r => setTimeout(r, 950))
  // Must have immediately transitioned out of 'installing' to 'error' (NOT stuck for 3 minutes!)
  const afterErr = updater.status()
  assert.equal(afterErr.state, 'error')
  assert.match(afterErr.error, /EACCES/)

  // Subsequent manual ask immediately picks up newly published rc.32 with interactive: true!
  published = '1.0.0-rc.32'
  const retry = await updater.ask({ interrupt: true })
  assert.equal(retry.state, 'installing')
  assert.equal(retry.version, '1.0.0-rc.32')
  await new Promise(r => setTimeout(r, 950))
  assert.equal(seenOpts.length, 2)
  assert.equal(seenOpts[1].interactive, true)
  assert.match(seenOpts[1].file, /rc\.32\.exe$/)
})

test('rc.33 Mac/Linux auto-update: newer release (rc.32) supersedes staged waiting release (rc.31)', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-upd-supersede-unix-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const key = testReleaseKey()
  const remote = 'https://dev.linxiq.test'
  const pkg31 = Buffer.from('agent-rc31')
  const pkg32 = Buffer.from('agent-rc32')
  let published = '1.0.0-rc.31'
  let busy = true
  const installed = []

  const fetch = async url => {
    const p = new URL(String(url)).pathname
    const buf = published === '1.0.0-rc.32' ? pkg32 : pkg31
    const file = `linxiq-agent-${published}.tar.gz`
    const sums = `${sha256(buf)}  ${file}\n`
    if (p === '/api/v1/site') {
      return Response.json({ downloads: { agent: [{ version: published, file, sha256: sha256(buf), url: `/api/v1/resources/linxiq-agent/${published}/${file}` }] } })
    }
    if (p.endsWith('/SHA256SUMS')) return new Response(sums)
    if (p.endsWith('/SHA256SUMS.sig')) return new Response(key.signDetached(sums))
    return new Response(buf)
  }

  const updater = createAutoUpdate({
    home,
    server: () => remote,
    platform: 'linux',
    version: '1.0.0-rc.30',
    releaseKeys: key.keys,
    busy: () => busy,
    fetch,
    updater: {
      kind: 'agent',
      blocked: () => undefined,
      prepare: async file => file,
      install: (_staged, meta) => installed.push(meta.version),
    },
  })
  t.after(() => updater.stop())

  assert.equal((await updater.check()).version, '1.0.0-rc.31')
  published = '1.0.0-rc.32'
  const look = await updater.ask({ look: true })
  assert.equal(look.state, 'available')
  assert.equal(look.version, '1.0.0-rc.32')
  busy = false
  const res = await updater.check()
  assert.equal(res.state, 'installing')
  assert.equal(res.version, '1.0.0-rc.32')
  assert.deepEqual(installed, ['1.0.0-rc.32'])
})
