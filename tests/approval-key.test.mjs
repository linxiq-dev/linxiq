import assert from 'node:assert/strict'
import test from 'node:test'
import { constants, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalSigner } from '../products/linxiq-computer/approval-key.js'

/** A helper that answers each run with `answer(args, input)` → { code, out }; what it was given, in order. */
function helper(answer) {
  const runs = []
  const run = (file, args, options) => {
    const child = new EventEmitter(), out = new PassThrough(), err = new PassThrough()
    let input = ''
    child.stdout = out; child.stderr = err; child.kill = () => {}
    child.stdin = new Writable({ write(chunk, _encoding, done) { input += chunk; done() }, final(done) {
      done()
      const { code, out: text = '' } = answer(args, input)
      runs.push({ file, args, input, options })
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
  const signer = approvalSigner({ home, scope: 'abc123', platform: 'win32', mode: 'service', root: 'C:\\Program Files\\linxiq', run, exists: () => true })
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
  const signer = approvalSigner({ home, scope: 's', platform: 'win32', mode: 'service', root: 'C:\\linxiq', run, exists: () => true })
  await assert.rejects(signer.sign('{}'), { code: 'APPROVAL_UNAVAILABLE', message: /Windows Hello/ })
  assert.equal(approvalSigner({ home, scope: 's', platform: 'win32', mode: 'service', root: 'C:\\linxiq', exists: () => false }), null)
  assert.equal(approvalSigner({ home, scope: 's', platform: 'linux', root: '/opt/linxiq', exists: () => true }), null)
})

test('macOS: linxiq-approval-key with its key file; the signature comes with the public key', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-approval-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const key = '04' + 'ab'.repeat(64)
  const { run, runs } = helper(args => args[0] === 'public' ? { code: 0, out: key } : { code: 0, out: 'cd'.repeat(64) })
  const signer = approvalSigner({ home, scope: 's1', platform: 'darwin', mode: 'service', root: '/Applications/linxiq.app/Contents/Resources', run, exists: () => true })
  assert.deepEqual(await signer.sign('{"text":"x"}'), { key, sig: 'cd'.repeat(64) })
  assert.match(runs[0].file, /MacOS[\\/]linxiq-approval-key$/)
  assert.deepEqual(runs[0].args, ['sign', join(home, 'device-keys', 'approval-s1.se')])
})

test('Lab routes only plug-in approval to the renamed helper in the person session', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = 'rsa:' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  const scope = 'plugin-action', root = 'C:\\linxiq-lab'
  const fixture = JSON.stringify({ purpose: 'linxiq.plugin.approval', version: 1, text: '仅测试正文' })
  const { run, runs } = helper((args, input) => {
    const [flag, method] = args
    assert.equal(flag, '--lab-approval-key')
    if (method === 'public') return { code: 5 }
    assert.equal(method, 'sign')
    const sig = sign('sha256', Buffer.from(input), privateKey).toString('hex')
    return { code: 0, out: JSON.stringify({ key, sig }) }
  })
  const options = { scope, platform: 'win32', mode: 'lab', root, run }
  const lookedUp = []
  const available = path => { lookedUp.push(path); return path.endsWith('linxiq-lab.exe') }
  const signer = approvalSigner({ ...options, exists: available })
  assert.equal(await signer.key(), undefined)
  assert.equal((await signer.sign(fixture)).key, key)
  assert.deepEqual(runs.map(({ args }) => args), [['--lab-approval-key', 'public', scope], ['--lab-approval-key', 'sign', scope]])
  assert.ok(runs.every(({ file, options }) => file === join(root, 'linxiq-lab.exe') && options.person === true))
  assert.equal(runs[1].input, fixture)
  assert.deepEqual(lookedUp, [join(root, 'linxiq-lab.exe')])
  assert.equal(approvalSigner({ ...options, scope: 'held-steps', exists: () => assert.fail('unexpected lookup') }), null)
  const productionOnly = []
  assert.equal(approvalSigner({ ...options, exists: path => { productionOnly.push(path); return path.endsWith('linxiq-tray.exe') } }), null)
  assert.deepEqual(productionOnly, [join(root, 'linxiq-lab.exe')])
})

test('Lab refuses an incorrect signature, unavailable Hello and a success arriving after cancellation', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = 'rsa:' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  const text = '{"purpose":"linxiq.plugin.approval","version":1,"text":"fixture"}'
  const signed = input => sign('sha256', Buffer.from(input), { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST }).toString('hex')
  const out = input => JSON.stringify({ key, sig: signed(input) })
  const controller = new AbortController()
  const make = answer => approvalSigner({ scope: 'plugin-action', platform: 'win32', mode: 'lab',
    root: 'C:\\linxiq-lab', exists: () => true, run: helper(answer).run })
  assert.equal((await make(() => ({ code: 0, out: out(text) })).sign(text)).key, key)
  await assert.rejects(make(() => ({ code: 0, out: out(text + ' ') })).sign(text), { code: 'APPROVAL_UNAVAILABLE' })
  await assert.rejects(make(() => ({ code: 3 })).sign(text), { code: 'APPROVAL_UNAVAILABLE' })
  await assert.rejects(make(() => ({ code: 4 })).sign(text), { code: 'NOT_CONFIRMED' })
  await assert.rejects(make(() => { controller.abort(); return { code: 0, out: out(text) } }).sign(text, { signal: controller.signal }),
    { code: 'NOT_CONFIRMED' })
})
