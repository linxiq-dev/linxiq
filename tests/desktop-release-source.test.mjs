import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAutoUpdate, newerVersion } from '../products/linxiq-computer/update.js'
import { testReleaseKey } from './release-test-key.mjs'

test('same-version stable builds supersede RCs and RC identifiers compare numerically', () => {
  assert.equal(newerVersion('0.10.21', '0.10.21-rc.16'), true)
  assert.equal(newerVersion('0.10.21-rc.10', '0.10.21-rc.2'), true)
  assert.equal(newerVersion('0.10.21-rc.16', '0.10.21'), false)
  assert.equal(newerVersion('0.10.21+build.4', '0.10.21+build.3'), false)
})

test('Windows update accepts the dev resource URL and the exact stable GitHub asset', async t => {
  const bytes = Buffer.from('test installer')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const version = '0.10.21'
  const installer = `linxiq-setup-${version}.exe`
  const remote = 'https://remote.example.test'
  const pointer = remote + '/api/v1/resources/linxiq-windows/current/release.json'
  const dev = `/api/v1/resources/linxiq-windows/${version}/${installer}`
  const github = `https://github.com/linxiq-dev/linxiq/releases/download/v${version}/${installer}`
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-release-source-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  for (const [id, url, expected] of [
    ['legacy', undefined, remote + dev], ['development', dev, remote + dev], ['stable', github, github],
    ['foreign', 'https://example.test/setup.exe', undefined],
    ['prerelease-tag', github.replace('/v0.10.21/', '/v0.10.21-rc.16/'), undefined],
  ]) {
    const paths = []
    const home = join(directory, id)
    const key = testReleaseKey()
    const updater = createAutoUpdate({ home, server: () => remote, platform: 'win32', version: '0.10.21-rc.16', releaseKeys: key.keys,
      busy: () => true, run: () => assert.fail('must not launch an installer'),
      fetch: async resource => {
        paths.push(resource.href)
        return resource.href === pointer ? Response.json(key.signManifest({ version, installer, sha256, url })) : new Response(bytes)
      },
    })
    const status = await updater.check()
    updater.stop()
    assert.deepEqual(paths, expected ? [pointer, expected] : [pointer])
    assert.equal(status.state, expected ? 'waiting' : 'error')
    if (expected) assert.deepEqual(await readFile(join(home, 'updates', installer)), bytes)
  }
})

test('a failed GitHub download falls back to the server copy, which must match the same SHA-256', async t => {
  const bytes = Buffer.from('test installer')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const version = '0.10.22'
  const installer = `linxiq-setup-${version}.exe`
  const remote = 'https://linxiq.example.test'
  const pointer = remote + '/api/v1/resources/linxiq-windows/current/release.json'
  const github = `https://github.com/linxiq-dev/linxiq/releases/download/v${version}/${installer}`
  const mirror = remote + `/api/v1/resources/linxiq-windows/${version}/${installer}?mirror=1`
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-release-mirror-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  for (const [id, githubAnswer, mirrorBytes, state] of [
    ['unreachable', () => { throw new TypeError('fetch failed') }, bytes, 'waiting'],
    ['http-error', () => new Response('busy', { status: 503 }), bytes, 'waiting'],
    ['tampered', () => new Response('not it'), Buffer.from('not it either'), 'error'],
  ]) {
    const paths = []
    const home = join(directory, id)
    const key = testReleaseKey()
    const updater = createAutoUpdate({ home, server: () => remote, platform: 'win32', version: '0.10.21', releaseKeys: key.keys,
      busy: () => true, run: () => assert.fail('must not launch an installer'),
      fetch: async resource => {
        paths.push(resource.href)
        if (resource.href === pointer) return Response.json(key.signManifest({ version, installer, sha256, url: github }))
        if (resource.href === github) return githubAnswer()
        return new Response(mirrorBytes)
      },
    })
    const status = await updater.check()
    updater.stop()
    assert.deepEqual(paths, [pointer, github, mirror])
    assert.equal(status.state, state, id)
    if (state === 'waiting') assert.deepEqual(await readFile(join(home, 'updates', installer)), bytes)
  }
})

test('Windows installs only a release.json signed with a release key: unsigned, altered or signed by another key gets nothing', async t => {
  const bytes = Buffer.from('test installer')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const version = '0.10.23', installer = `linxiq-setup-${version}.exe`, remote = 'https://remote.example.test'
  const pointer = remote + '/api/v1/resources/linxiq-windows/current/release.json'
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-release-signed-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ours = testReleaseKey('ours'), spare = testReleaseKey('spare'), theirs = testReleaseKey('ours')
  const manifest = { version, installer, sha256 }
  for (const [id, published, state] of [
    ['signed', ours.signManifest(manifest), 'waiting'],
    ['spare key', spare.signManifest(manifest), 'waiting'],
    ['unsigned', manifest, 'error'],
    ['altered', { ...ours.signManifest(manifest), version: '0.10.99' }, 'error'],
    ['another key under our name', theirs.signManifest(manifest), 'error'],
    ['a signature of no known key', testReleaseKey('unknown').signManifest(manifest), 'error'],
  ]) {
    const paths = []
    const updater = createAutoUpdate({ home: join(directory, id.replaceAll(' ', '-')), server: () => remote, platform: 'win32', version: '0.10.22',
      releaseKeys: [...ours.keys, ...spare.keys], busy: () => true, run: () => assert.fail('must not launch an installer'),
      fetch: async resource => { paths.push(resource.href); return resource.href === pointer ? Response.json(published) : new Response(bytes) } })
    const status = await updater.check()
    updater.stop()
    assert.equal(status.state, state, id)
    if (state === 'error') {
      assert.match(status.error, /签名不对/, id)
      assert.deepEqual(paths, [pointer], `${id}: nothing downloaded`)
    }
  }
  // An up-to-date computer reads an unsigned pointer of its own version without complaint.
  const current = createAutoUpdate({ home: join(directory, 'current'), server: () => remote, platform: 'win32', version, releaseKeys: ours.keys,
    fetch: async () => Response.json(manifest) })
  assert.equal((await current.check()).state, 'current')
  current.stop()
})

/** A Windows updater with a newer release published, and what was fetched and installed. */
async function asked(t, options = {}) {
  const bytes = Buffer.alloc(300_000, 7), key = testReleaseKey(), version = '0.10.24', installer = `linxiq-setup-${version}.exe`, remote = 'https://remote.example.test'
  const home = await mkdtemp(join(tmpdir(), 'linxiq-update-asked-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const paths = [], ran = [], seen = []
  const scene = { busy: false, published: version, paths, ran, seen }
  const updater = createAutoUpdate({ home, server: () => remote, platform: 'win32', version: '0.10.23', releaseKeys: key.keys, busy: () => scene.busy, run: file => ran.push(file),
    fetch: async resource => {
      paths.push(resource.pathname.split('/').at(-1))
      if (resource.pathname.endsWith('release.json')) return Response.json(key.signManifest({ version: scene.published, installer, sha256: createHash('sha256').update(bytes).digest('hex') }))
      const half = bytes.length / 2
      return new Response(new ReadableStream({ async start(stream) {
        for (const part of [bytes.subarray(0, half), bytes.subarray(half)]) { stream.enqueue(part); await new Promise(resolve => setTimeout(resolve, 20)); seen.push(updater.status()) }
        stream.close()
      } }), { headers: { 'content-length': String(bytes.length) } })
    }, ...options })
  t.after(() => updater.stop())
  return Object.assign(scene, { updater, installer })
}

test('软件更新，用户自己点：检查更新只看有没有新版本，不下载也不安装；立即更新才下载（带进度）、核对、安装', async t => {
  const scene = await asked(t)
  assert.deepEqual(await scene.updater.ask({ look: true }), { state: 'available', version: '0.10.24' })
  assert.deepEqual([scene.paths, scene.ran], [['release.json'], []])
  assert.equal((await scene.updater.ask()).state, 'installing')
  assert.deepEqual(scene.paths.slice(1), ['release.json', scene.installer])
  assert.deepEqual(scene.seen.map(item => [item.state, item.received, item.total]), [['downloading', 150_000, 300_000], ['downloading', 300_000, 300_000]])
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(scene.ran.length, 1)
  // Asked again while it installs: nothing is started twice.
  assert.equal((await scene.updater.ask({ interrupt: true })).state, 'installing')
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(scene.ran.length, 1)
})

test('软件更新：已是最新就说已是最新；有人在操作就等着，用户确认后才打断', async t => {
  const scene = await asked(t)
  scene.published = '0.10.23'
  assert.equal((await scene.updater.ask({ look: true })).state, 'current')
  scene.published = '0.10.24'; scene.busy = true
  assert.equal((await scene.updater.ask()).state, 'waiting')
  assert.equal((await scene.updater.check()).state, 'waiting', 'the automatic one goes on waiting')
  assert.equal((await scene.updater.ask({ interrupt: true })).state, 'installing')
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(scene.ran.length, 1)
})

test('软件更新：关了自动更新的电脑也能自己点；实验版（Lab）不行；签名不对照样不装', async t => {
  const manual = await asked(t, { enabled: () => false })
  assert.equal((await manual.updater.check()).state, 'off')
  assert.equal((await manual.updater.ask({ look: true })).state, 'available')
  const lab = await asked(t, { possible: () => false })
  assert.equal((await lab.updater.ask({ interrupt: true })).state, 'off')
  assert.deepEqual(lab.paths, [])
  const forged = await asked(t, { releaseKeys: testReleaseKey('someone-else').keys })
  const refused = await forged.updater.ask({ interrupt: true })
  assert.equal(refused.state, 'error'); assert.match(refused.error, /签名不对/)
  assert.deepEqual([forged.paths, forged.ran], [['release.json'], []])
})
