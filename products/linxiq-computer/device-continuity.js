import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const idFormat = /^[a-f\d-]{36}$/i
const digest = value => createHash('sha256').update(value).digest('hex')

function softwareKey(directory, scope) {
  const path = join(directory, scope + '.pk8')
  if (!existsSync(path)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    try { writeFileSync(path, privateKey.export({ format: 'der', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const key = createPrivateKey({ key: readFileSync(path), format: 'der', type: 'pkcs8' })
  const { x, y } = createPublicKey(key).export({ format: 'jwk' })
  return {
    protection: 'software',
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'),
    sign: async challenge => sign('sha256', Buffer.from(challenge), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

async function deviceKey(home, scope, signal) {
  const directory = join(home, 'device-keys')
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const wrapped = join(directory, scope + '.se')
  if (existsSync(join(directory, scope + '.pk8'))) return softwareKey(directory, scope)
  const root = dirname(process.argv[1])
  const mac = process.platform === 'darwin'
  const windows = process.platform === 'win32'
  if (!mac && !windows) return softwareKey(directory, scope)

  const program = mac ? join(root, '..', 'MacOS', 'linxiq-device-key') : join(root, 'linxiq-service.exe')
  const invoke = async (method, challenge) => {
    const fixed = mac ? [method, wrapped] : ['--device-key', scope, method]
    const args = challenge ? [...fixed, mac ? challenge : digest(challenge)] : fixed
    const { stdout } = await run(program, args, { windowsHide: true, timeout: 5000, maxBuffer: 4096, signal })
    const hex = stdout.trim()
    if (!(method === 'public' ? /^04[a-f0-9]{128}$/ : /^[a-f0-9]{128}$/).test(hex)) {
      throw new Error('Local device-key helper returned invalid data')
    }
    return Buffer.from(hex, 'hex').toString('base64url')
  }
  try {
    const publicKey = await invoke('public')
    return { protection: mac ? 'secure-enclave' : 'tpm', publicKey, sign: challenge => invoke('sign', challenge) }
  } catch (error) {
    if (error.code !== 3 || existsSync(wrapped)) throw error
    return softwareKey(directory, scope)
  }
}

/** Authenticate with the host's existing token. The proof only binds a directory entry. */
export async function bindDeviceContinuity({ home, server, accessToken, signal, replace, password, approveReplacement, request = fetch, keyProvider = deviceKey }) {
  async function api(route, body) {
    const response = await request(new URL('/api/v1/device-continuity/' + route, server), {
      headers: { authorization: 'Bearer ' + accessToken, ...(body ? { 'content-type': 'application/json' } : {}) },
      method: body ? 'POST' : 'GET',
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw Object.assign(new Error(data.error?.code ?? 'DEVICE_CONTINUITY_UNAVAILABLE'), { code: data.error?.code, status: response.status })
    return data
  }
  const { scope } = await api('scope')
  if (typeof scope !== 'string' || !/^[a-f\d]{64}$/.test(scope)) throw new Error('Remote returned an invalid device scope')
  const key = await keyProvider(home, digest(server + '\0' + scope), signal)
  const challengeBody = { publicKey: key.publicKey, ...(replace ? { replace } : {}) }
  const { challenge } = await (replace && approveReplacement ? approveReplacement(challengeBody) : api('challenge', challengeBody))
  if (typeof challenge !== 'string' || !/^linxiq-device-v1\.[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error('Remote returned an invalid device challenge')
  const signature = await key.sign(challenge)
  const { physicalDeviceId } = await api('confirm', { challenge, signature, ...(replace ? { password } : {}) })
  if (typeof physicalDeviceId !== 'string' || !idFormat.test(physicalDeviceId)) throw new Error('Remote returned an invalid physical device ID')
  return { physicalDeviceId, protection: key.protection }
}
