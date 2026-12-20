import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindDeviceContinuity, createRefreshProver } from '../products/linxiq-computer/device-continuity.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'

/** A hardware key as deviceKey gives it, with a file where the real one keeps its wrapped key. */
function fakeKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  return { publicKey, raw: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'),
    sign: async text => sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') }
}

// The key's file is what says the key is gone; on Windows the TPM keeps the key and there is no file (the next test).
test('设备绑定时记下这台电脑给这个服务器用的密钥；凭据刷新用它签名，没绑定或密钥没了就不签', { skip: process.platform === 'win32' && 'the key is in the TPM, not in a file' }, async t => {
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

  await bindDeviceContinuity({ home, server: 'https://linxiq.cn:20443/', token: async () => 'a', signal: AbortSignal.timeout(5000), request, keyProvider })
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

test('离线设备接替使用本机签名和邮件批准；待确认、拒绝和过期不更新本机绑定', async t => {
  const server = 'https://remote.example.test', target = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f'
  const id = '7f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f', challenge = 'linxiq-device-v1.' + 'c'.repeat(43)
  const physicalDeviceId = '11111111-2222-4333-8444-555555555555'
  for (const status of ['allowed', 'denied', 'expired', 'cancelled', 'no-receipt']) await t.test(status, async t => {
    const home = await mkdtemp(join(tmpdir(), 'linxiq-replace-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const key = fakeKey(), calls = [], current = Promise.withResolvers(), decision = Promise.withResolvers()
    const recorded = join(home, 'device-keys', 'refresh-keys.json')
    const request = async (url, init) => {
      assert.equal(url.origin, server)
      const body = init.body ? JSON.parse(init.body) : undefined
      calls.push([init.method, url.pathname, body, init.headers.authorization])
      const respond = (data, code = 200) => new Response(JSON.stringify(data), { status: code })
      switch (url.pathname) {
        case '/api/v1/device-continuity/scope': return respond({ scope: 'a'.repeat(64) })
        case '/api/v1/device-continuity/challenge': return respond({ challenge })
        case '/api/v1/device-continuity/confirm': return status === 'no-receipt' ? respond({ physicalDeviceId })
          : respond({ approvalRequired: true, id, expiresAt: Date.now() + 600_000 }, 202)
        case `/api/v1/device/confirmations/${id}`:
          assert.equal(url.searchParams.get('wait'), '20000')
          current.resolve()
          return respond(await decision.promise)
        default: assert.fail(`意外请求：${url.pathname}`)
      }
    }
    const result = bindDeviceContinuity({ home, server, token: async () => 'fixture-host-token', replace: target, request,
      keyProvider: async () => ({ protection: 'software', publicKey: key.raw, sign: key.sign }) })
    if (status === 'no-receipt') {
      // A person in the desktop window replaces an old computer directly: no mailbox step.
      assert.deepEqual(await result, { physicalDeviceId, protection: 'software' })
      assert.ok(JSON.parse(await readFile(recorded, 'utf8'))[server])
      assert.equal(calls.length, 3)
    } else {
      await Promise.race([current.promise, result.then(() => assert.fail('未等到批准便返回'))])
      await assert.rejects(readFile(recorded), { code: 'ENOENT' })
      decision.resolve({ status, ...(status === 'allowed' ? { result: { physicalDeviceId } } : {}) })
      if (status === 'allowed') {
        assert.deepEqual(await result, { physicalDeviceId, protection: 'software' })
        assert.ok(JSON.parse(await readFile(recorded, 'utf8'))[server])
      } else await assert.rejects(result, { code: status === 'denied' ? 'CONFIRMATION_DENIED' : 'CONFIRMATION_EXPIRED' })
    }
    if (!['allowed', 'no-receipt'].includes(status)) await assert.rejects(readFile(recorded), { code: 'ENOENT' })
    assert.ok(calls.every(call => call[3] === 'Bearer fixture-host-token'))
    assert.deepEqual(calls[1].slice(0, 3), ['POST', '/api/v1/device-continuity/challenge', { publicKey: key.raw, replace: target }])
    assert.equal(calls[2][1], '/api/v1/device-continuity/confirm')
    const proof = calls[2][2]
    assert.deepEqual(Object.keys(proof).sort(), ['challenge', 'signature'])
    assert.equal(proof.challenge, challenge)
    assert.ok(verify('sha256', Buffer.from(challenge), { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof.signature, 'base64url')))
  })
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

test('Windows service install: the key is the service\'s, so an Agent has the running linxiq sign, which signs only a refresh for its own Server', async t => {
  const service = await mkdtemp(join(tmpdir(), 'linxiq-prover-service-')), person = await mkdtemp(join(tmpdir(), 'linxiq-prover-person-'))
  t.after(() => Promise.all([service, person].map(home => rm(home, { recursive: true, force: true }))))
  const name = 'c'.repeat(64), server = 'https://remote.example.test', key = fakeKey(), credential = { serverUrl: server, deviceId: '01a1a1a1-0000-7000-8000-000000000001', refreshToken: 'r'.repeat(43) }
  await mkdir(join(service, 'device-keys'), { recursive: true })
  await writeFile(join(service, 'device-keys', 'refresh-keys.json'), JSON.stringify({ [server]: name }))
  const keyProvider = async home => { assert.equal(home, service, 'only the service reaches the key'); return { protection: 'tpm', publicKey: key.raw, sign: key.sign } }
  const control = new OwnerControl({ home: service, settings: { server }, runtime: () => null, refreshProof: createRefreshProver(service, { keyProvider, platform: 'win32' }) })
  // Without the running linxiq (or an older one) it goes unsigned, as before.
  assert.equal(await createRefreshProver(person, { keyProvider, platform: 'win32' })(credential), undefined)
  assert.equal(await createRefreshProver(person, { keyProvider, platform: 'win32', through: async () => { throw new Error('Unknown method refreshProof') } })(credential), undefined)
  const proof = await createRefreshProver(person, { keyProvider, platform: 'win32', through: params => control.handle('refreshProof', params) })(credential)
  const message = 'linxiq-device-v1.' + createHash('sha256').update(`linxiq-refresh-v1\0${credential.deviceId}\0${credential.refreshToken}\0${proof.at}`).digest('base64url')
  assert.ok(verify('sha256', Buffer.from(message), { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof.signature, 'base64url')))
  for (const wrong of [{ serverUrl: 'https://elsewhere.example.test' }, { deviceId: 'x' }, { refreshToken: undefined }, { refreshToken: 'r'.repeat(5000) }])
    await assert.rejects(control.handle('refreshProof', { ...credential, ...wrong }), /Not a sign-in/)
})
