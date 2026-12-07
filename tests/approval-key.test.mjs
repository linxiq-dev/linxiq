import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalSigner } from '../products/linxiq-computer/approval-key.js'

/** A helper that answers each run with `answer(args, input)` → { code, out }; what it was given, in order. */
function helper(answer) {
  const runs = []
  const run = (file, args) => {
    const child = new EventEmitter(), out = new PassThrough(), err = new PassThrough()
    let input = ''
    child.stdout = out; child.stderr = err; child.kill = () => {}
    child.stdin = new Writable({ write(chunk, _encoding, done) { input += chunk; done() }, final(done) {
      done()
      const { code, out: text = '' } = answer(args, input)
      runs.push({ file, args, input })
      out.end(text); err.end()
      setImmediate(() => child.emit('close', code))
    } })
    return child
  }
  return { run, runs }
}

const RSA_KEY = 'rsa:' + 'A'.repeat(392)

test('Windows: linxiq-tray --approval-key, no key until the first approval, then the key it signed with', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-approval-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let made = false
  const { run, runs } = helper((args, input) => {
    if (args[1] === 'public') return made ? { code: 0, out: RSA_KEY } : { code: 5 }
    if (input.includes('取消')) return { code: 4 }
    made = true
    return { code: 0, out: JSON.stringify({ key: RSA_KEY, sig: 'ab'.repeat(256) }) }
  })
  const signer = approvalSigner({ home, scope: 'abc123', platform: 'win32', root: 'C:\\Program Files\\linxiq', run, exists: () => true })
  assert.equal(await signer.key(), undefined)
  assert.deepEqual(runs[0].args, ['--approval-key', 'public', 'abc123'])
  assert.match(runs[0].file, /linxiq-tray\.exe$/)
  await assert.rejects(signer.sign('{"text":"取消"}'), { code: 'NOT_CONFIRMED' })
  assert.deepEqual(await signer.sign('{"scope":"general","text":"x"}'), { key: RSA_KEY, sig: 'ab'.repeat(256) })
  assert.equal(runs.at(-1).input, '{"scope":"general","text":"x"}', 'the text to sign goes on stdin')
  assert.equal(await signer.key(), RSA_KEY)
})

test('Windows without Windows Hello, and no helper at all', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-approval-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { run } = helper(() => ({ code: 3 }))
  const signer = approvalSigner({ home, scope: 's', platform: 'win32', root: 'C:\\linxiq', run, exists: () => true })
  await assert.rejects(signer.sign('{}'), { code: 'APPROVAL_UNAVAILABLE', message: /Windows Hello/ })
  assert.equal(approvalSigner({ home, scope: 's', platform: 'win32', root: 'C:\\linxiq', exists: () => false }), null)
  assert.equal(approvalSigner({ home, scope: 's', platform: 'linux', root: '/opt/linxiq', exists: () => true }), null)
})

test('macOS: linxiq-approval-key with its key file; the signature comes with the public key', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-approval-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const key = '04' + 'ab'.repeat(64)
  const { run, runs } = helper(args => args[0] === 'public' ? { code: 0, out: key } : { code: 0, out: 'cd'.repeat(64) })
  const signer = approvalSigner({ home, scope: 's1', platform: 'darwin', root: '/Applications/linxiq.app/Contents/Resources', run, exists: () => true })
  assert.deepEqual(await signer.sign('{"text":"x"}'), { key, sig: 'cd'.repeat(64) })
  assert.match(runs[0].file, /MacOS\/linxiq-approval-key$/)
  assert.deepEqual(runs[0].args, ['sign', join(home, 'device-keys', 'approval-s1.se')])
})
