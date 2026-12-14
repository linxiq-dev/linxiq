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

