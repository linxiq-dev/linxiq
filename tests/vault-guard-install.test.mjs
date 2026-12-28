import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const macOnly = { skip: process.platform !== 'darwin' && 'macOS LaunchDaemon vault-guard install only' }

test('the guard install script checks a copied app before taking its guard and keeps the certificate', macOnly, async () => {
  const { installScript, removeScript, asAdministrator } = await import('../products/linxiq-computer/vault-guard-install.js')
  const script = installScript({ app: '/Users/Alex/Applications/linxiq.app', uid: 501 })
  const copy = script.indexOf('/usr/bin/ditto'), check = script.indexOf('codesign --verify'), take = script.indexOf('cp "$S/linxiq.app/Contents/Resources/linxiq-vault-guard.mjs"')
  assert.ok(copy > 0 && check > copy && take > check, 'copied first, checked there, then taken from the copy')
  assert.match(script, /signed by another certificate/)
  assert.match(script, /launchctl bootstrap system/)
  assert.match(script, /<string>--uid<\/string><string>501<\/string>/)
  assert.throws(() => installScript({ app: '/x.app', uid: -1 }))
  assert.match(removeScript(), /launchctl bootout system\/com\.linxiq\.vault-guard/)

  let ran
  await asAdministrator('echo hi', '灵栖"要"', { exec: async (file, args) => { ran = [file, args]; return { stdout: '' } } })
  assert.equal(ran[0], '/usr/bin/osascript')
  assert.match(ran[1][1], /^do shell script "echo [A-Za-z0-9+/=]+ \| \/usr\/bin\/base64 -D \| \/bin\/sh" with administrator privileges with prompt "灵栖要"$/)
  await assert.rejects(asAdministrator('x', 'p', { exec: async () => { throw Object.assign(new Error('x'), { stderr: 'execution error: User canceled. (-128)' }) } }), { code: 'GUARD_CANCELLED' })
})

test('the guard takes a newly signed app, retries a bad copy after an hour, and never reverts', macOnly, async () => {
  const { updateFromApp } = await import('../products/linxiq-computer/vault-guard-install.js')
  const home = mkdtempSync(join(tmpdir(), 'guard-home-'))
  try {
    writeFileSync(join(home, 'version'), '1.0.0-rc.10\n')
    let copies = 0, exited = 0, ok = false
    const exec = async file => {
      if (file === '/usr/bin/plutil') return { stdout: '1.0.0-rc.11\n' }
      copies++
      if (!ok) throw Object.assign(new Error('x'), { stderr: 'code object is not signed at all' })
      return { stdout: '' }
    }
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), false)
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), false)
    assert.equal(copies, 1, 'not again right away')
    writeFileSync(join(home, 'skipped'), `1.0.0-rc.11 ${Date.now() - 3_700_000}\n`)
    ok = true
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), true)
    assert.deepEqual([copies, exited], [2, 1])
    writeFileSync(join(home, 'version'), '1.0.0-rc.11\n')
    assert.equal(await updateFromApp({ app: '/x/linxiq.app', home, exec, exit: () => exited++ }), false, 'the same version: nothing')

    const system = '/Applications/linxiq.app'
    const move = async (file, args) => {
      if (file === '/usr/bin/plutil') return { stdout: args.at(-1).startsWith(system) ? '1.0.0-rc.12' : '1.0.0-rc.11' }
      assert.ok(args.at(-1).includes(system))
      assert.ok(!args.at(-1).includes('/Users/me'))
      assert.match(args.at(-1), /codesign --verify --deep --strict/)
      return { stdout: '' }
    }
    const afterMove = { app: '/Users/me/Applications/linxiq.app', home, exec: move, exit: () => exited++ }
    assert.equal(await updateFromApp(afterMove), true)
    writeFileSync(join(home, 'version'), '1.0.0-rc.13')
    assert.equal(await updateFromApp(afterMove), false, 'never revert to an old bundle')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
