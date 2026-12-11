import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proxyVariables, supervise } from '../products/linxiq-computer/daemon.js'

test('代理变量：只收 http(s) 代理和 NO_PROXY，别的（socks、换行、只有 NO_PROXY）都不要', () => {
  assert.deepEqual(proxyVariables({ HTTPS_PROXY: 'http://u:p@proxy.test:3128', NO_PROXY: 'localhost,127.0.0.1', PATH: '/bin' }),
    { HTTPS_PROXY: 'http://u:p@proxy.test:3128', NO_PROXY: 'localhost,127.0.0.1' })
  assert.equal(proxyVariables({ HTTPS_PROXY: 'socks5://proxy.test:1080' }), undefined)
  assert.equal(proxyVariables({ HTTPS_PROXY: 'http://proxy.test:3128\nX: y' }), undefined)
  assert.equal(proxyVariables({ NO_PROXY: 'localhost' }), undefined)
  assert.equal(proxyVariables(undefined), undefined)
})

test('守护进程：运行时交来代理后，带着它马上重启；代理只在内存里，灵栖的目录里哪里都没有', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-daemon-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const seen = join(home, '..', `seen-${Date.now()}.json`)
  const script = join(home, '..', `runtime-${Date.now()}.mjs`)
  t.after(() => Promise.all([rm(seen, { force: true }), rm(script, { force: true })]))
  // A stand-in runtime: the first time it is handed a proxy (as control.js does) and exits for a restart; then it
  // reports what it was started with and stops.
  await writeFile(script, `
    import { writeFileSync } from 'node:fs'
    if (!process.env.LINXIQ_PROXY_HANDED) {
      process.send({ type: 'proxy', env: { HTTPS_PROXY: 'http://user:secret@proxy.test:3128', NO_PROXY: 'localhost', EVIL: 'x' } })
      setTimeout(() => process.exit(75), 50)
    } else {
      const pick = ['HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'EVIL'].map(name => [name, process.env[name]])
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.fromEntries(pick)))
      process.disconnect?.(); process.exit(0)
    }
  `)
  const started = Date.now()
  await supervise({ home, args: [], script })
  assert.ok(Date.now() - started < 5000, 'restarted at once, not after a back-off')
  const got = JSON.parse(await readFile(seen, 'utf8'))
  assert.equal(got.HTTPS_PROXY, 'http://user:secret@proxy.test:3128')
  assert.equal(got.NO_PROXY, 'localhost')
  assert.equal(got.NODE_USE_ENV_PROXY, '1')
  assert.equal(got.EVIL, undefined)
  for (const name of await readdir(home, { recursive: true })) {
    const text = await readFile(join(home, name), 'utf8').catch(() => '')
    assert.ok(!text.includes('secret'), `${name} holds the proxy's credentials`)
  }
})
