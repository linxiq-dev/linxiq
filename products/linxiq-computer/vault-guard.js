/**
 * The vault guard of a Mac (linxiq-remote docs/account-vault-2026-12-13.md 五 and 十、3): on a Mac linxiq runs as the
 * person, and so does an Agent working there — one with commands could take the vault key from where linxiq keeps it.
 * The guard is a small service the person installs once with the Mac's administrator password (vault-guard-install.js):
 * it runs as root, keeps the vault key and does everything that needs it, so the key and the secrets never reach a
 * process of the person's. linxiq (and so an Agent) asks it over a socket only the person's account opens, and gets
 * what link_secrets gives: the notebook and the 做法库, a request made with a secret, a secret's value only for one the
 * person allowed in commands.
 *
 * What it does not take from the asking process:
 *   - the Server's answers: it reaches the Server itself (TLS, the origin it was given first), and asks the process only
 *     for the authorization of each request (its token and DPoP proof);
 *   - which vault: it asks the Server which device the token is (GET /api/v1/me) and keeps one vault per Server and
 *     device, so a token of another device or account opens another vault, never this computer's;
 *   - a key: one handed to it (adopt) is taken only when it opens the vault's items;
 *   - the person: exporting, closing, or handing over the vault requires a local password check against the
 *     vault key it holds. Only those dedicated window operations use the signed-in desktop channel.
 *
 *   socket   newline JSON: → { id, method, params }  ← { id, result } | { id, error: { code, message } }
 *            ← { call, method: 'auth' | 'open', params }  → { reply, result } | { reply, error }
 *            first: hello { origin, account, name, version } → { device, open, expected, version }
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { AccountVault, localKeeper, vaultFile } from './vault.js'
import { fromB64u, openItem } from './vault-crypto.js'
import { exportKeePass, readKeePass } from './vault-export.js'
import { requestWithSecret, VaultSecrets } from './vault-secrets.js'

const fail = (message, code) => Object.assign(new Error(message), { code })
const SECRETS_ITEM = 'secrets'
/** What may never leave the guard directly: personal secrets. */
const withheld = id => id === SECRETS_ITEM

/**
 * @param {{ state: string, socket: string, uid?: number, version: string, log?: (line: string) => void, request?: typeof fetch }} options
 * uid: the person's account, which alone opens the socket (root's own process is not asked).
 */
export async function runVaultGuard({ state, socket, uid, version, log = () => {}, request = globalThis.fetch }) {
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const pins = join(state, 'devices.json')
  const pinned = () => { try { return JSON.parse(readFileSync(pins, 'utf8')) } catch { return {} } }
  const engines = new Map()
  const context = new AsyncLocalStorage()
  const ownerActions = new Set(['initVault', 'requestHandoff', 'fulfillPendingHandoffs', 'receiveHandoff', 'adopt', 'export', 'forget'])

  /** The vault of one Server and device: kept in the guard's own folder (root only). */
  function engine(origin, deviceId, ownerId, account, name) {
    const key = createHash('sha256').update(JSON.stringify([origin, deviceId])).digest('hex').slice(0, 24)
    const scope = JSON.stringify([origin, deviceId, ownerId, account])
    let found = engines.get(scope)
    if (!found) {
      const home = join(state, 'vaults', key)
      const api = async (method, path, body) => {
        const session = context.getStore()
        if (!session) throw fail('No session', 'UNAVAILABLE')
        const url = new URL(path, origin)
        if (url.origin !== origin) throw fail('Another Server', 'INVALID_ARGUMENT')
        const auth = await session.call('auth', { method, url: url.href })
        const response = await request(url, { method, signal: AbortSignal.timeout(30_000), headers: { authorization: String(auth?.authorization ?? ''),
          ...(session.windowAction ? { 'x-linxiq-ui': '1' } : {}),
          ...(auth?.dpop ? { dpop: String(auth.dpop) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw fail(data?.error?.code ?? `HTTP ${response.status}`, data?.error?.code ?? (response.status === 404 ? 'METHOD_NOT_FOUND' : `HTTP_${response.status}`))
        return data
      }
      const vault = new AccountVault({ file: vaultFile(home, origin, account), account: () => account, userId: () => ownerId, deviceId: () => deviceId,
        server: () => origin, name: () => context.getStore()?.name ?? name, api,
        keeper: localKeeper({ home, platform: 'linux' }), log })
      found = { vault, secrets: new VaultSecrets({ vault: () => vault, device: () => context.getStore()?.name ?? name }), account, origin, deviceId }
      engines.set(scope, found)
    }
    return found
  }

  /** The methods a session may call, on its own vault. */
  const methods = {
    status: ({ vault }) => vault.syncStatus(),
    directory: ({ vault }) => vault.api('GET', '/api/v1/devices'),
    read: ({ vault }, { id }) => { if (withheld(id)) throw fail('The secrets stay in the guard', 'SECRET_WITHHELD'); return vault.read(id) },
    write: async ({ vault }, { id, baseVersion, baseRev, value, kind, name, meta }) => {
      if (withheld(id)) throw fail('The secrets stay in the guard', 'SECRET_WITHHELD')
      return vault.put(id, baseRev ?? baseVersion ?? 0, value, { kind, name, meta })
    },
    initVault: ({ vault }) => vault.initVault(),
    adopt: async ({ vault }, { key }) => {
      const masterKey = Buffer.from(String(key ?? ''), 'base64')
      if (masterKey.length !== 32 || masterKey.toString('base64') !== key) throw fail('Invalid vault key', 'INVALID_ARGUMENT')
      const status = await vault.syncStatus()
      if (status.vaultEpoch < 1) throw fail('Vault is not initialized', 'VAULT_NOT_INITIALIZED')
      const raw = await vault.api('GET', '/api/v1/vault/items')
      const items = Array.isArray(raw?.items) ? raw.items : []
      try {
        for (const item of items) {
          if (item.deletedAt) continue
          const box = typeof item.ciphertextB64 === 'string' ? JSON.parse(Buffer.from(item.ciphertextB64, 'base64').toString('utf8')) : item.box
          openItem(masterKey, { id: box?.aadId ?? item.id, epoch: status.vaultEpoch }, box)
        }
      } catch { throw fail('The key does not open this vault', 'VAULT_TAMPERED') }
      await vault.storeMasterKey(masterKey, status.vaultEpoch)
      return { adopted: true }
    },
    requestHandoff: ({ vault }) => vault.requestHandoff(),
    receiveHandoff: ({ vault }, { handoffId }) => vault.receiveHandoff(handoffId),
    fulfillPendingHandoffs: ({ vault }) => vault.fulfillPendingHandoffs(),
    forget: ({ vault }) => vault.forget(),
    'secrets.list': ({ secrets }) => secrets.list(),
    'secrets.find': async ({ secrets }, { name }) => { const { value: _value, ...shown } = await secrets.find(name); return shown },
    'secrets.save': ({ secrets }, input) => secrets.save(input),
    'secrets.saveBatch': ({ secrets }, { items, options }) => secrets.saveBatch(items, options),
    'secrets.approval': ({ secrets }) => secrets.approval(),
    'secrets.setApproval': ({ secrets }, input) => secrets.setApproval(input),
    'secrets.remove': ({ secrets }, { id }) => secrets.remove(id),
    'secrets.grants': ({ secrets }) => secrets.grants(),
    'secrets.revoked': ({ secrets }, { secret, agent }) => secrets.revoked(secret, agent),
    'secrets.granted': ({ secrets }, { secret, agent }) => secrets.granted(secret, agent),
    'secrets.grant': ({ secrets }, { secret, agent, by, label, revision, baseRev }) => secrets.grant(secret, agent, by, { label, revision, baseRev }),
    'secrets.browserField': ({ secrets }, { id, field }) => secrets.browserField(id, field),
    'secrets.revoke': ({ secrets }, { secret, agent }) => secrets.revoke(secret, agent),
    /** The request made here, with the secret where {{secret}} is; only to its hosts; the answer masked. */
    'secrets.request': async ({ secrets }, { name, revision, baseRev, request: asked }) => {
      const secret = await secrets.find(name)
      if (baseRev !== undefined ? baseRev !== secret.rev : revision !== undefined && revision !== secret.updatedAt) throw fail('保险箱条目已更改，请重试', 'SECRET_CHANGED')
      return requestWithSecret(secret, asked ?? {})
    },
    /** Values only of secrets the person allowed in commands (a command can show them anyway: the page says so). */
    'secrets.values': async ({ secrets }, { names, revisions, baseRevs }) => {
      const found = await Promise.all((Array.isArray(names) ? names : []).slice(0, 8).map(name => secrets.find(name)))
      if (baseRevs !== undefined) {
        if (!Array.isArray(baseRevs) || found.some((secret, index) => baseRevs[index] === 0 ? secret.rev !== undefined : secret.rev !== baseRevs[index])) throw fail('保险箱条目已更改，请重试', 'SECRET_CHANGED')
      } else if (revisions !== undefined && (!Array.isArray(revisions) || found.some((secret, index) => secret.updatedAt !== revisions[index]))) {
        throw fail('保险箱条目已更改，请重试', 'SECRET_CHANGED')
      }
      const refused = found.find(secret => !secret.command)
      if (refused) throw fail(`「${refused.name}」 is not allowed in commands`, 'SECRET_COMMAND_REFUSED')
      return found.map(secret => secret.value)
    },
    /** The KeePass file, made here (the account password says it is the person), handed back sealed by its own password. */
    export: async ({ vault, secrets, account }, { password, accountPassword, notebook = [], flows = [] }) => {
      await vault.confirmExport(accountPassword)
      const all = Object.values((await secrets.doc()).secrets)
      const bytes = await exportKeePass({ password, account, secrets: all, notebook, flows })
      const back = await readKeePass(bytes, password)
      if ((back.groups['秘密']?.length ?? 0) !== all.length) throw fail('The KeePass file did not read back the same', 'EXPORT_FAILED')
      return { data: Buffer.from(bytes).toString('base64'), secrets: all.length }
    },
  }

  const open = new Set()
  const server = createServer(connection => {
    open.add(connection); connection.on('close', () => open.delete(connection))
    let session, opening = false, buffered = '', calls = 0
    const waiting = new Map()
    const send = value => { try { connection.write(`${JSON.stringify(value)}\n`) } catch { /* gone */ } }
    const call = (method, params) => new Promise((resolve, reject) => {
      const id = ++calls
      waiting.set(id, { resolve, reject })
      send({ call: id, method, params })
      setTimeout(() => { if (waiting.delete(id)) reject(fail(`${method} not answered`, 'UNAVAILABLE')) }, method === 'open' ? 10_000 : 30_000).unref?.()
    })
    async function handle(message) {
      if (message.reply !== undefined) {
        const pending = waiting.get(message.reply)
        if (!pending) return
        waiting.delete(message.reply)
        if (message.error) pending.reject(fail(message.error.message ?? 'refused', message.error.code)); else pending.resolve(message.result)
        return
      }
      const { id, method, params = {} } = message
      try {
        if (method === 'hello') {
          if (opening || session) throw fail('A vault guard connection is already bound', 'INVALID_MESSAGE')
          opening = true
          const origin = new URL(String(params.origin)).origin, account = String(params.account ?? '').trim().toLowerCase()
          if (!account) throw fail('No account', 'INVALID_ARGUMENT')
          const probe = { call, name: String(params.name ?? 'linxiq').slice(0, 128) }
          // The authenticated 1.0 status endpoint binds this socket to the token's user and device.
          // The claimed email is only the legacy local-key migration scope, never the server identity.
          const url = new URL('/api/v1/vault/status', origin)
          const auth = await call('auth', { method: 'GET', url: url.href })
          const response = await request(url, { signal: AbortSignal.timeout(30_000), headers: { authorization: String(auth?.authorization ?? ''), ...(auth?.dpop ? { dpop: String(auth.dpop) } : {}) } })
          if (!response.ok) throw fail('The Server did not identify this vault', 'VAULT_BINDING_UNAVAILABLE')
          const me = await response.json()
          const deviceId = String(me?.deviceId ?? ''), ownerId = String(me?.userId ?? '')
          if (!deviceId || !ownerId) throw fail('The Server did not identify this vault', 'VAULT_BINDING_UNAVAILABLE')
          const pins_ = pinned(), pinKey = `${origin} ${deviceId}`, prior = pins_[pinKey]
          if (prior?.ownerId && prior.ownerId !== ownerId) throw fail('This device belongs to another account here', 'GUARD_ACCOUNT_MISMATCH')
          const selected = { ...probe, engine: engine(origin, deviceId, ownerId, account, probe.name) }
          const { vault } = selected.engine
          await context.run(selected, () => vault.syncStatus())
          if (vault.identity?.userId !== ownerId || vault.identity?.deviceId !== deviceId) throw fail('The vault changed during connection', 'GUARD_ACCOUNT_MISMATCH')
          if (prior?.ownerId !== ownerId) writeFileAtomic(pins, JSON.stringify({ ...pins_, [pinKey]: { ownerId } }) + '\n', 0o600)
          session = selected
          return send({ id, result: { device: deviceId, open: vault.isOpen(), expected: vault.state === 'awaiting_handoff', version } })
        }
        if (!session) throw fail('Say hello first', 'INVALID_MESSAGE')
        const run = Object.hasOwn(methods, method) ? methods[method] : undefined
        if (!run) throw fail(`No method ${method}`, 'METHOD_NOT_FOUND')
        const { vault } = session.engine
        const result = await context.run({ ...session, windowAction: ownerActions.has(method) }, async () => {
          await vault.api('GET', '/api/v1/vault/status')
          return run(session.engine, params, session)
        })
        send({ id, result: result === undefined ? null : result, open: vault.isOpen(), expected: vault.state === 'awaiting_handoff' })
      } catch (error) { send({ id, error: { code: error.code ?? 'FAILED', message: String(error.message ?? error).slice(0, 500) } }) }
    }
    connection.setEncoding('utf8')
    connection.on('data', chunk => {
      buffered += chunk
      if (buffered.length > 4 << 20) { connection.destroy(); return }
      let at
      while ((at = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, at); buffered = buffered.slice(at + 1)
        if (!line.trim()) continue
        let message
        try { message = JSON.parse(line) } catch { connection.destroy(); return }
        void handle(message)
      }
    })
    connection.on('error', () => {})
    connection.on('close', () => { for (const pending of waiting.values()) pending.reject(fail('The session ended', 'UNAVAILABLE')); waiting.clear() })
  })
  if (existsSync(socket)) rmSync(socket, { force: true })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
  // Only the person's account (and root) opens it.
  if (uid !== undefined) chownSync(socket, uid, 0)
  chmodSync(socket, 0o600)
  log(`vault guard ${version}: listening`)
  return { close: () => new Promise(resolve => { server.close(() => resolve()); for (const connection of open) connection.destroy() }), server }
}
