import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createJevControl, findJevKey } from '../products/linxiq-computer/agent-jev.js'

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-jev-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the Jev key: the environment first, then the file it names, linxiq\'s key file, DSH\'s settings', t => {
  const dir = folder(t), keyFile = join(dir, 'my.key'), dsh = join(dir, 'dsh.json')
  writeFileSync(keyFile, ' from-env-file \n')
  writeFileSync(join(dir, 'jev.key'), 'from-linxiq\n')
  writeFileSync(dsh, JSON.stringify({ version: 2, enabled: true, provider: 'jev', providers: { jev: { endpoint: 'https://jev.example.test/v1/systemone', model: 'jev-x', minConfidence: 0.7, apiKey: 'from-dsh' } } }))
  assert.deepEqual(findJevKey({ home: dir, env: { JEV_API_KEY: 'from-env', JEV_API_KEY_FILE: keyFile }, dshFile: dsh }), { key: 'from-env', source: 'env', detail: 'JEV_API_KEY' })
  assert.deepEqual(findJevKey({ home: dir, env: { LINXIQ_JEV_API_KEY: 'other' }, dshFile: dsh }).source, 'env')
  assert.deepEqual(findJevKey({ home: dir, env: { JEV_API_KEY_FILE: keyFile }, dshFile: dsh }), { key: 'from-env-file', source: 'env-file', detail: keyFile })
  assert.equal(findJevKey({ home: dir, env: {}, dshFile: dsh }).source, 'file')
  rmSync(join(dir, 'jev.key'))
  assert.deepEqual(findJevKey({ home: dir, env: {}, dshFile: dsh }), { key: 'from-dsh', source: 'dsh', detail: dsh })
  assert.equal(findJevKey({ home: dir, env: {}, dshFile: join(dir, 'none.json') }), undefined)
})

test('a key that works turns Jev on by itself; the person\'s off stays off; auto goes back; a key from the environment never reaches the disk', async t => {
  const dir = folder(t)
  const tested = []
  let accept = true
  const jev = createJevControl({ home: dir, env: { JEV_API_KEY: 'secret-key-123' }, test: async settings => {
    tested.push(settings.apiKey)
    if (!accept) throw new Error('401 Unauthorized')
    return { ok: true, latencyMs: 42 }
  } })
  assert.equal(jev.status().enabled, false)
  assert.equal(jev.status().reason, 'not-checked')
  assert.equal((await jev.check()).enabled, true)
  assert.deepEqual(tested, ['secret-key-123'])
  await jev.check()
  assert.equal(tested.length, 1, 'checked once within ten minutes')
  assert.equal(jev.store().read().apiKey, 'secret-key-123')
  assert.equal(jev.store().read().enabled, true)

  assert.equal(jev.setEnabled(false).enabled, false)
  assert.equal(jev.status().reason, 'off')
  assert.equal(jev.status().choice, false)
  assert.equal(jev.resetChoice().enabled, true)

  accept = false
  const failed = await jev.check({ force: true })
  assert.equal(failed.enabled, false)
  assert.equal(failed.reason, 'check-failed')
  assert.match(failed.check.error, /401/)

  assert.ok(!existsSync(join(dir, 'jev.key')))
  for (const file of ['jev.json', 'jev-check.json']) if (existsSync(join(dir, file))) assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /secret-key-123/, file)
})

test('a key saved by the person is theirs alone; without any key Jev stays off and turning it on does not help', async t => {
  const dir = folder(t)
  const jev = createJevControl({ home: dir, env: {}, test: async () => ({ ok: true }) })
  assert.equal(jev.status().reason, 'no-key')
  assert.equal(jev.setEnabled(true).enabled, false)
  assert.throws(() => jev.saveKey('two words'))
  jev.saveKey('  k-123  ')
  assert.equal(readFileSync(join(dir, 'jev.key'), 'utf8'), 'k-123\n')
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'jev.key')).mode & 0o777, 0o600)
  assert.equal(jev.status().key.source, 'file')
  assert.equal(jev.status().enabled, true, 'the person turned it on earlier')
  assert.equal(jev.clearKey().reason, 'no-key')
  mkdirSync(join(dir, 'x'))
})
