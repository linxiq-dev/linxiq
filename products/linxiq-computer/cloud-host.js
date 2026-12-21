// An Agent may resume only its own previously registered Linux host. Never borrow a
// controller credential as the host's, invent a missing identity, or log a proof.
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { ClientServerApi, IdentityStore, ServerCredentialStore, serverStorageDirectory } from 'linxiq-remote'
import * as crypto from '@local/remote-crypto'
import { AGENT_NAME } from './agent-names.js'

const endpoint = '/api/v1/devices/resume-cloud-host'
const credential = dir => join(dir, 'server-credentials.json')
const read = file => JSON.parse(readFileSync(file, 'utf8'))

export function cloudHostPaths(root, settings) {
  if (!settings?.server || typeof settings.addedBy !== 'string' || !AGENT_NAME.test(settings.addedBy)) return
  const server = new URL(settings.server).origin
  const agent = join(root, 'agents', settings.addedBy)
  return { server, agent, hostDir:serverStorageDirectory(join(root,'remote'),server,'host'),
    agentDir:serverStorageDirectory(join(agent,'remote'),server,'client') }
}

async function existingIdentity(dir) {
  if (!existsSync(join(dir,'device.json')) || !existsSync(join(dir,'device.key'))) return
  const info = read(join(dir,'device.json'))
  const actual = await new IdentityStore({ directory:dir }).loadOrCreate(info.name)
  if (actual.deviceId === info.deviceId && actual.publicKey === info.publicKey) return actual
}

// Diagnostics reveal no account data, tokens or keys. The settings file by itself
// says nothing about whether a credential is present for this endpoint.
export async function localSignIn(root, server, role) {
  if (!server) return 'unconfigured'
  try {
    const origin = new URL(server).origin
    const dir = serverStorageDirectory(join(root, 'remote'), origin, role)
    if (!existsSync(join(dir,'device.json')) || !existsSync(join(dir,'device.key'))) return 'identity-missing'
    const { deviceId } = read(join(dir,'device.json'))
    const store = new ServerCredentialStore(dir)
    const item = await store.load(origin, deviceId)
    if (item) return item.refreshTokenExpiresAt <= Date.now() ? 'expired' : 'stored'
    return await store.ended(deviceId) ?? (existsSync(credential(dir)) ? 'different-endpoint' : 'missing')
  } catch { return 'unreadable' }
}

export async function resumeCloudHost({ root, settings, current, request, expectedHost }) {
  const paths = cloudHostPaths(root, settings)
  if (!paths || settings.pendingLogout || settings.paused || !current()) return 'inactive'
  const { server, agent, hostDir, agentDir } = paths
  if (!server.startsWith('https://') && !['localhost','127.0.0.1','[::1]'].includes(new URL(server).hostname)) return 'insecure'
  if (!existsSync(join(agent,'settings.json')) || !existsSync(credential(agentDir))) return 'agent-offline'
  const profile = read(join(agent,'settings.json')).controller
  if (!profile?.server || profile.enrollTokenId || new URL(profile.server).origin !== server) return 'agent-mismatch'
  const host = await existingIdentity(hostDir)
  if (!host || host.deviceId !== expectedHost) return 'identity-missing'
  const source = await existingIdentity(agentDir)
  if (!source) return 'agent-offline'
  const state = new ServerCredentialStore(hostDir)
  const agentState = new ServerCredentialStore(agentDir)
  const auth = await agentState.load(server, source.deviceId)
  if (!auth || auth.refreshTokenExpiresAt <= Date.now()) return 'agent-offline'
  const api = new ClientServerApi(server, agentState, fetch, true)
  api.connectionSource = 'linxiq-agent'
  api.bindIdentity(source)
  try {
    // No lock inversion: the controller's own credential is refreshed before
    // entering the host transaction. Another process may already have repaired it.
    await api.authenticate()
    return await state.withRefreshLock(async () => {
      if (!current()) return 'inactive'
      const ended = await state.ended(host.deviceId)
      if (ended && ended !== 'SIGN_IN_OUTDATED') return 'ended'
      const previous = await state.load(server, host.deviceId)
      if (previous?.refreshTokenExpiresAt > Date.now()+30000) return 'stored'
      if (!previous && existsSync(credential(hostDir))) return 'different-endpoint'
      const ask = data => request({ api }, 'POST', endpoint, { ...data, host:host.deviceId }, {timeoutMs:12000})
      const { challenge } = await ask({ op:'challenge' })
      if (typeof challenge !== 'string' || !/^[\w-]{43}$/.test(challenge) || !current()) return 'inactive'
      const signature = crypto.signWithIdentity(host.privateKey, JSON.stringify(['linxiq-cloud-host-resume-v1',host.deviceId,challenge]))
      const { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt } = await ask({ op:'resume',challenge,signature })
      if (!current()) return 'inactive'
      await state.save({ serverUrl:server, deviceId:host.deviceId, authorizationMethod:'owned_device',
        accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt })
      return 'restored'
    })
  } finally { api.close() }
}
