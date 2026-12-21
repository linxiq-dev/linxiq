import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { awaitDeviceApproval } from './access-receipt.js'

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

/** Use the running host's own sign-in for the device proof and its email approval result. */
export async function bindDeviceContinuity({ home, server, token, signal, replace, desktop = false, request = fetch, keyProvider = deviceKey }) {
  async function api(method, path, body) {
    const accessToken = await token()
    const timeout = AbortSignal.timeout(method === 'GET' && path.startsWith('/api/v1/device/confirmations/') ? 30_000 : 8000)
    const response = await request(new URL(path, server), {
      headers: { authorization: 'Bearer ' + accessToken, ...(desktop ? { 'x-linxiq-ui': '1' } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      method, ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw Object.assign(new Error(data.error?.code ?? 'DEVICE_CONTINUITY_UNAVAILABLE'), { code: data.error?.code ?? (response.status === 404 ? 'METHOD_NOT_FOUND' : undefined), status: response.status })
    return data
  }
  const { scope } = await api('GET', '/api/v1/device-continuity/scope')
  if (typeof scope !== 'string' || !/^[a-f\d]{64}$/.test(scope)) throw new Error('Remote returned an invalid device scope')
  const key = await keyProvider(home, digest(server + '\0' + scope), signal)
  const challengeBody = { publicKey: key.publicKey, ...(replace ? { replace } : {}) }
  const { challenge } = await api('POST', '/api/v1/device-continuity/challenge', challengeBody)
  if (typeof challenge !== 'string' || !/^linxiq-device-v1\.[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error('Remote returned an invalid device challenge')
  const signature = await key.sign(challenge)
  const initial = await api('POST', '/api/v1/device-continuity/confirm', { challenge, signature })
  if (replace && initial?.approvalRequired !== true && typeof initial?.physicalDeviceId !== 'string') throw new Error('Remote 没有确认这次替换，请更新 Remote')
  const { physicalDeviceId } = await awaitDeviceApproval(initial, api, { signal }) ?? {}
  signal?.throwIfAborted()
  if (typeof physicalDeviceId !== 'string' || !idFormat.test(physicalDeviceId)) throw new Error('Remote returned an invalid physical device ID')
  rememberRefreshKey(home, server, digest(server + '\0' + scope))
  return { physicalDeviceId, protection: key.protection }
}

/** Which key of this computer each Server bound (device-keys/refresh-keys.json): its credentials' refreshes sign with it. */
const REFRESH_KEYS = 'refresh-keys.json'
function rememberRefreshKey(home, server, name) {
  mkdirSync(join(home, 'device-keys'), { mode: 0o700, recursive: true })
  const path = join(home, 'device-keys', REFRESH_KEYS)
  let names = {}
  try { names = JSON.parse(readFileSync(path, 'utf8')) } catch { names = {} }
  names = { ...(names && typeof names === 'object' ? names : {}), [new URL(server).origin]: name }
  writeFileSync(path, JSON.stringify(names, null, 2) + '\n', { mode: 0o600 })
}

/**
 * The runtime's refresh prover (linxiq-remote setRefreshProver): signs a credential's refresh with the key the Server
 * bound for this computer, so a credential copied off it does not refresh elsewhere (the Server keeps that key for it
 * after its first signed refresh). Undefined where this computer has no key bound for that Server, or the key is gone.
 * `home` is the computer's own (an Agent's runtime under agents/<name> signs with it too). In a Windows service install the
 * key is the service's and out of an Agent's reach: `through` has the linxiq that runs here sign.
 */
export function createRefreshProver(home, { keyProvider = deviceKey, platform = process.platform, through } = {}) {
  return async ({ serverUrl, deviceId, refreshToken }) => {
    let origin, names
    try { origin = new URL(serverUrl).origin; names = JSON.parse(readFileSync(join(home, 'device-keys', REFRESH_KEYS), 'utf8')) } catch { /* none bound here */ }
    const signed = origin && await through?.({ serverUrl: origin, deviceId, refreshToken }).catch(() => undefined)
    if (signed) return signed
    const name = typeof names?.[origin] === 'string' && /^[a-f\d]{64}$/.test(names[origin]) ? names[origin] : undefined
    // A Mac's key is a file (its Secure Enclave key, wrapped: .se) or a software one (.pk8); a Windows computer's lives
    // in its TPM (linxiq-service.exe --device-key), with no file here unless it fell back to a software key.
    if (!name || (platform !== 'win32' && !['.se', '.pk8'].some(suffix => existsSync(join(home, 'device-keys', name + suffix))))) return undefined
    const at = Date.now()
    const message = 'linxiq-device-v1.' + createHash('sha256').update(`linxiq-refresh-v1\0${deviceId}\0${refreshToken}\0${at}`).digest('base64url')
    // The TPM may be busy or out of reach for a moment: there the refresh goes unsigned rather than not at all. The
    // Server takes it while this credential is not bound yet, and refuses it once bound without spending it (the next
    // refresh signs again). A Mac's failure keeps the refresh back, as before (its key is the Secure Enclave's).
    if (platform === 'win32') {
      try { return { at, signature: await (await keyProvider(home, name)).sign(message) } } catch { return undefined }
    }
    const key = await keyProvider(home, name)
    return { at, signature: await key.sign(message) }
  }
}
