import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindDeviceContinuity, createRefreshProver } from '../products/linxiq-computer/device-continuity.js'

/** A hardware key as deviceKey gives it, with a file where the real one keeps its wrapped key. */
function fakeKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  return { publicKey, raw: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'),
    sign: async text => sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') }
}

test('设备绑定时记下这台电脑给这个服务器用的密钥；凭据刷新用它签名，没绑定或密钥没了就不签', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-refresh-prover-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const key = fakeKey(), names = []
  const keyProvider = async (_home, name) => { names.push(name); await mkdir(join(home, 'device-keys'), { recursive: true }); await writeFile(join(home, 'device-keys', name + '.se'), 'wrapped'); return { protection: 'secure-enclave', publicKey: key.raw, sign: key.sign } }
  const request = async (url, init = {}) => {
    const route = new URL(url).pathname.split('/').pop()
    const body = route === 'scope' ? { scope: 'a'.repeat(64) } : route === 'challenge' ? { challenge: 'linxiq-device-v1.' + 'c'.repeat(43) } : { physicalDeviceId: '11111111-2222-4333-8444-555555555555' }
    return new Response(JSON.stringify(body), { status: 200 })
  }
  const prove = createRefreshProver(home, { keyProvider })
  assert.equal(await prove({ serverUrl: 'https://linxiq.cn:20443', deviceId: 'd1', refreshToken: 'r'.repeat(43) }), undefined, 'nothing bound yet')

  await bindDeviceContinuity({ home, server: 'https://linxiq.cn:20443/', accessToken: 'a', signal: AbortSignal.timeout(5000), request, keyProvider })
  const recorded = JSON.parse(await readFile(join(home, 'device-keys', 'refresh-keys.json'), 'utf8'))
  assert.deepEqual(Object.keys(recorded), ['https://linxiq.cn:20443'])
  assert.equal(recorded['https://linxiq.cn:20443'], names[0])

  // The Server's own check (refresh-proof.ts): the signed message, from this key, made just now.
  const proof = await prove({ serverUrl: 'https://linxiq.cn:20443', deviceId: 'd1', refreshToken: 'r'.repeat(43) })
  assert.ok(Math.abs(proof.at - Date.now()) < 5000)
  assert.match(proof.signature, /^[A-Za-z0-9_-]{86}$/)
  const message = 'linxiq-device-v1.' + createHash('sha256').update(`linxiq-refresh-v1\0d1\0${'r'.repeat(43)}\0${proof.at}`).digest('base64url')
  assert.ok(verify('sha256', Buffer.from(message), { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof.signature, 'base64url')))
  assert.equal(await prove({ serverUrl: 'https://other.example', deviceId: 'd1', refreshToken: 'r'.repeat(43) }), undefined, 'another Server: no key of its own')

  // The key gone (its wrapped file deleted): no signature, rather than one of a new key the Server never bound.
  await rm(join(home, 'device-keys', names[0] + '.se'))
  assert.equal(await prove({ serverUrl: 'https://linxiq.cn:20443', deviceId: 'd1', refreshToken: 'r'.repeat(43) }), undefined)
})

test('Windows：钥匙在 TPM 里、这里没有文件，也用它签刷新；TPM 一时签不了就不签（凭据还没绑定时服务器照收）', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-refresh-prover-win-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'device-keys'), { recursive: true })
  const name = 'b'.repeat(64)
  await writeFile(join(home, 'device-keys', 'refresh-keys.json'), JSON.stringify({ 'https://linxiq.cn:20443': name }))
  const key = fakeKey()
  let broken = false
  const keyProvider = async (_home, asked) => { assert.equal(asked, name); if (broken) throw new Error('TPM busy'); return { protection: 'tpm', publicKey: key.raw, sign: key.sign } }
  const prove = createRefreshProver(home, { keyProvider, platform: 'win32' })
  const proof = await prove({ serverUrl: 'https://linxiq.cn:20443', deviceId: 'd1', refreshToken: 'r'.repeat(43) })
  const message = 'linxiq-device-v1.' + createHash('sha256').update(`linxiq-refresh-v1\0d1\0${'r'.repeat(43)}\0${proof.at}`).digest('base64url')
  assert.ok(verify('sha256', Buffer.from(message), { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof.signature, 'base64url')))
  broken = true
  assert.equal(await prove({ serverUrl: 'https://linxiq.cn:20443', deviceId: 'd1', refreshToken: 'r'.repeat(43) }), undefined)
  // The same files on a Mac: no wrapped key file, no signature (as before).
  assert.equal(await createRefreshProver(home, { keyProvider, platform: 'darwin' })({ serverUrl: 'https://linxiq.cn:20443', deviceId: 'd1', refreshToken: 'r'.repeat(43) }), undefined)
})
