import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkFailure, checkProblem, createJevControl, findJevKey, proxyAddress, systemProxy } from '../products/linxiq-computer/agent-jev.js'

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

test('the system\'s proxy: the environment first, then Windows\' or macOS\' settings; an address takes host and port only', () => {
  assert.equal(proxyAddress('127.0.0.1:7897'), 'http://127.0.0.1:7897')
  assert.equal(proxyAddress('https://proxy.example.test:8443/'), 'https://proxy.example.test:8443')
  for (const bad of ['http://user:pass@x:1', 'socks5://x:1', 'http://x:1/path', '', 'not a url']) assert.equal(proxyAddress(bad), undefined, bad)
  const windows = text => systemProxy({ platform: 'win32', env: {}, run: () => text })
  assert.deepEqual(windows('    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n'), { url: 'http://127.0.0.1:7897', source: 'windows' })
  assert.deepEqual(windows('    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    http=10.0.0.1:80;https=10.0.0.1:443;socks=10.0.0.1:1080\r\n'), { url: 'http://10.0.0.1:443', source: 'windows' })
  assert.equal(windows('    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n'), undefined)
  const mac = 'HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 0\n'
  assert.deepEqual(systemProxy({ platform: 'darwin', env: {}, run: () => mac }), { url: 'http://127.0.0.1:7890', source: 'macos' })
  assert.deepEqual(systemProxy({ platform: 'darwin', env: { https_proxy: 'http://127.0.0.1:9' }, run: () => mac }), { url: 'http://127.0.0.1:9', source: 'env:HTTPS_PROXY' })
  assert.equal(systemProxy({ platform: 'linux', env: {}, run: () => { throw new Error('no') } }), undefined)
  assert.equal(systemProxy({ platform: 'win32', env: {}, run: () => { throw new Error('no reg') } }), undefined)
})

test('the Jev requests follow the system\'s proxy unless the person chose none or an address; a new route is checked again', async t => {
  const dir = folder(t)
  let system = { url: 'http://127.0.0.1:7897', source: 'windows' }, clock = 0
  const routes = []
  const jev = createJevControl({ home: dir, env: { JEV_API_KEY: 'k' }, now: () => clock, findProxy: () => system,
    test: async settings => { routes.push(settings.proxy.enabled ? settings.proxy.url : 'direct'); return { ok: true } } })
  assert.deepEqual(jev.status().proxy, { mode: 'system', url: 'http://127.0.0.1:7897', source: 'windows' })
  assert.deepEqual(jev.store().read().proxy, { enabled: true, url: 'http://127.0.0.1:7897' })
  await jev.check()
  assert.equal(jev.setProxy('none').proxy.mode, 'none')
  assert.equal(jev.store().read().proxy.enabled, false)
  assert.equal(jev.status().reason, 'not-checked', 'the check through the system proxy does not count for a direct route')
  await jev.check()
  jev.setProxy('custom', '10.0.0.2:3128')
  assert.deepEqual(jev.store().read().proxy, { enabled: true, url: 'http://10.0.0.2:3128' })
  await jev.check()
  assert.deepEqual(routes, ['http://127.0.0.1:7897', 'direct', 'http://10.0.0.2:3128'])
  assert.throws(() => jev.setProxy('custom', 'http://user:secret@x:1'), /http:\/\/主机:端口/)
  assert.throws(() => jev.setProxy('sometimes'))
  assert.equal(jev.status().proxy.url, 'http://10.0.0.2:3128', 'a refused address changes nothing')

  jev.setProxy('system')
  system = undefined
  assert.equal(jev.status().proxy.url, 'http://127.0.0.1:7897', 'the system\'s settings are read again after 30 seconds')
  clock += 31_000
  assert.deepEqual(jev.status().proxy, { mode: 'system', url: null, source: null })
  assert.equal(jev.store().read().proxy.enabled, false)

  // Settings from before the modes.
  writeFileSync(join(dir, 'jev.json'), JSON.stringify({ proxy: { enabled: true, url: 'http://10.9.9.9:8080' } }))
  assert.deepEqual(jev.status().proxy, { mode: 'custom', url: 'http://10.9.9.9:8080', source: 'custom' })
  writeFileSync(join(dir, 'jev.json'), JSON.stringify({ proxy: { enabled: false, url: 'http://10.9.9.9:8080' } }))
  assert.equal(jev.status().proxy.mode, 'none')
})

test('a failed check says why: the region refused (451), the key, the network, the service', async t => {
  assert.equal(checkFailure('Jev API returned HTTP 451; no action was executed'), 'region')
  assert.equal(checkFailure('Jev API returned HTTP 401 (bad key); no action was executed'), 'key')
  assert.equal(checkFailure('Jev API returned HTTP 403; no action was executed'), 'key')
  assert.equal(checkFailure('Jev request failed; check the API address and network (ECONNREFUSED)'), 'network')
  assert.equal(checkFailure('Jev request timed out; no action was executed'), 'network')
  assert.equal(checkFailure('The proxy refused the connection (HTTP 502)'), 'network')
  assert.equal(checkFailure('Jev API returned HTTP 500; no action was executed'), 'service')
  assert.match(checkProblem({ error: 'Jev API returned HTTP 451' }).hint, /代理/)

  const dir = folder(t)
  const jev = createJevControl({ home: dir, env: { JEV_API_KEY: 'k' }, findProxy: () => undefined,
    test: async () => { throw new Error('Jev API returned HTTP 451; no action was executed') } })
  const state = await jev.check()
  assert.equal(state.reason, 'check-failed')
  assert.equal(state.check.failure, 'region')
  assert.equal(checkProblem(state.check).label, '决策服务拒绝了这个地区的请求（HTTP 451）')
})
