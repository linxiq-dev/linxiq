/**
 * linxiq's side of the Mac's vault guard (vault-guard.js): the same vault as vault.js's AccountVault and the same
 * secrets as vault-secrets.js's VaultSecrets, with the key and the secrets' values kept by the guard. linxiq supplies the authorization for requests to the Server (this process's token and its DPoP proof).
 */
import { connect } from 'node:net'
import { changeKeys } from './company/keys.js'
import { canonical } from './vault.js'

export const GUARD_SOCKET = '/var/run/linxiq-vault-guard.sock'
const fail = (message, code) => Object.assign(new Error(message), { code })

/**
 * @param {{ socket?: string, origin: () => string, account: () => string, name: () => string, version: string,
 *   auth: (method: string, url: string) => Promise<{ authorization: string, dpop?: string }>, open: (url: string) => void,
 *   session?: () => unknown, connector?: typeof connect, log?: (line: string) => void }} options
 */
export class GuardVault {
  constructor({ socket = GUARD_SOCKET, origin, account, name, version, auth, open, session = () => undefined, connector = connect, log = () => {} }) {
    Object.assign(this, { socket, origin, account, name, version, auth, open, session, connector, log })
    this.initialAccount = this.who
    this.initialOrigin = this.origin()
    this.initialSession = session()
    this.state = { open: false, expected: false }
    /** Whether the guard said yet (isOpen and expected are what it said last). */
    this.known = false
    this.link = undefined
    this.calls = 0
    this.waiting = new Map()
    this.asked = undefined
  }
  get who() { return String(this.account() ?? '').trim().toLowerCase() }
  active() { return Boolean(this.initialAccount) && this.who === this.initialAccount && this.origin() === this.initialOrigin && this.session() === this.initialSession }
  checkScope() { if (!this.active()) throw fail('账号或服务器已经切换', 'GUARD_ACCOUNT_MISMATCH') }

  /** The guard's connection (made on first use, again after it ended), past its hello. */
  connection() {
    this.link ??= new Promise((resolve, reject) => {
      const socket = this.connector(this.socket)
      this.socketLink = socket
      let buffered = ''
      socket.setEncoding('utf8')
      socket.on('data', chunk => {
        buffered += chunk
        let at
        while ((at = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, at); buffered = buffered.slice(at + 1)
          if (line.trim()) void this.receive(socket, JSON.parse(line))
        }
      })
      const ended = error => {
        if (this.socketLink !== socket) return
        this.link = undefined
        this.socketLink = undefined
        this.known = false
        this.state = { open: false, expected: false }
        this.asked = undefined
        for (const pending of this.waiting.values()) pending.reject(error ?? fail('The vault guard went away', 'GUARD_UNAVAILABLE'))
        this.waiting.clear()
        reject(error ?? fail('The vault guard went away', 'GUARD_UNAVAILABLE'))
      }
      socket.on('error', error => ended(fail(`The vault guard is not reachable (${error.code ?? error.message})`, 'GUARD_UNAVAILABLE')))
      socket.on('close', () => ended())
      socket.on('connect', async () => {
        try {
          this.checkScope()
          const hello = await this.send(socket, 'hello', { origin: this.initialOrigin, account: this.initialAccount, name: this.name(), version: this.version })
          resolve(socket); this.log(`vault guard: connected (guard ${hello.version})`)
        } catch (error) { socket.destroy(); reject(error) }
      })
    })
    return this.link
  }
  send(socket, method, params) {
    const id = ++this.calls
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      socket.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }
  async receive(socket, message) {
    if (message.call !== undefined) {
      // The guard asks: the authorization of one of its requests, or an address to open for the person.
      try {
        this.checkScope()
        const result = message.method === 'auth' ? await this.auth(message.params.method, message.params.url)
          : message.method === 'open' ? (this.open(message.params.url), true) : undefined
        this.checkScope()
        if (result === undefined) throw fail('Not asked here', 'METHOD_NOT_FOUND')
        socket.write(`${JSON.stringify({ reply: message.call, result })}\n`)
      } catch (error) { socket.write(`${JSON.stringify({ reply: message.call, error: { code: error.code, message: error.message } })}\n`) }
      return
    }
    const pending = this.waiting.get(message.id)
    if (!pending) return
    this.waiting.delete(message.id)
    if (typeof message.open === 'boolean') { this.state = { open: message.open, expected: message.expected === true }; this.known = true }
    if (message.result && typeof message.result.open === 'boolean' && message.result.device) { this.state = { open: message.result.open, expected: message.result.expected === true }; this.known = true }
    if (!this.active()) pending.reject(fail('账号已经切换', 'GUARD_ACCOUNT_MISMATCH'))
    else if (message.error) pending.reject(fail(message.error.message, message.error.code)); else pending.resolve(message.result)
  }
  async call(method, params = {}) {
    this.checkScope()
    const socket = await this.connection()
    this.checkScope()
    return this.send(socket, method, params)
  }

  /** Asks the guard once, when it has not said yet (within 5 seconds), so isOpen and expected say what it holds. */
  async ready() {
    if (this.known) return
    await Promise.race([this.status().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000).unref?.())])
  }
  // The vault (vault.js AccountVault's methods, as main.mjs and the pages use them).
  api(method, path) {
    if (method === 'GET' && path === '/api/v1/device/vault/directory') return this.call('directory')
    return Promise.reject(fail('Not a supported vault query', 'METHOD_NOT_FOUND'))
  }
  isOpen() { return this.active() && this.state.open }
  expected() { return this.active() && this.state.expected }
  readLocal() { return this.active() && this.asked && this.asked.at + 10 * 60_000 > Date.now() ? { asked: this.asked } : undefined }
  async status() { const status = await this.call('status'); this.asked = status.asked; return status }
  async read(id) { return this.call('read', { id }) }
  async update(id, merge) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { version, value } = await this.read(id)
      const next = merge(value)
      if (next === undefined || canonical(next) === canonical(value)) return value
      try { await this.call('write', { id, baseVersion: version, value: next }); return next }
      catch (error) {
        if (error.code === 'VAULT_KEY_STALE') { await this.status(); if (!this.isOpen()) throw fail('The vault has a new key this computer was not given', 'VAULT_LOCKED'); continue }
        if (error.code !== 'VAULT_CONFLICT') throw error
      }
    }
    throw fail('Other computers kept writing this vault item; try again', 'VAULT_CONFLICT')
  }
  /** The keys of an AI company (company/keys.js): the guard gives them to the person, and takes a new one from linxiq. One
   *  installed before it knew of companies keeps them like any other item. */
  #older(asked, instead) { return asked.catch(error => { if (error.code !== 'METHOD_NOT_FOUND') throw error; return instead() }) }
  companyKeys(id, confirm) { return this.#older(this.call('company.keys', { id, ...(confirm?.openUrl ? { passkey: true } : { password: confirm?.password }) }), async () => (await this.read(id)).value) }
  companyLabel(id, label) { return this.#older(this.call('company.label', { id, label }), () => null) }
  changeCompanyKeys(id, change) { return this.#older(this.call('company.change', { id, change }), () => this.update(id, doc => changeKeys(doc, change))) }
  enable(password) { return this.call('enable', { password }) }
  unlock(password) { return this.call('unlock', { password }) }
  unlockWithRescue(code) { return this.call('unlockWithRescue', { code }) }
  relock(password) { return this.call('relock', { password }) }
  newRescueCode(password) { return this.call('newRescueCode', { password }) }
  changePassword(current, next) { return this.call('changePassword', { current, next }) }
  rotate(password) { return this.call('rotate', { password }) }
  rotationPlan() { return this.call('rotationPlan') }
  async askHandoff() { const asked = await this.call('askHandoff'); this.asked = asked; return asked }
  approveHandoff(id, confirm) { return this.call('approveHandoff', { id, password: confirm?.password }) }
  refuseHandoff(id) { return this.call('refuseHandoff', { id }) }
  close(password) { return this.call('close', { password }) }
  forgetClosed() { return this.call('forgetClosed') }
  forget() { this.state = { open: false, expected: false }; return this.call('forget').catch(error => this.log(`vault guard: ${error.code ?? error.message}`)) }
  adopt(key, keyVersion) { return this.call('adopt', { key: key.toString('base64url'), keyVersion }) }
  exportKeePass(password, accountPassword, notebook, flows) { return this.call('export', { password, accountPassword, notebook, flows }) }
}

/** The secrets through the guard (vault-secrets.js VaultSecrets's methods): never a value, but of one allowed in commands. */
export class GuardSecrets {
  constructor(vault) { this.vault = vault }
  list() { return this.vault().call('secrets.list') }
  find(name) { return this.vault().call('secrets.find', { name }) }
  save(input) { return this.vault().call('secrets.save', input) }
  saveBatch(items, options) { return this.vault().call('secrets.saveBatch', { items, options }) }
  approval() { return this.vault().call('secrets.approval') }
  setApproval(input) { return this.vault().call('secrets.setApproval', input) }
  remove(id) { return this.vault().call('secrets.remove', { id }) }
  grants() { return this.vault().call('secrets.grants') }
  revoked(secret, agent) { return this.vault().call('secrets.revoked', { secret, agent }) }
  granted(secret, agent) { return this.vault().call('secrets.granted', { secret, agent }) }
  grant(secret, agent, by, options) { return this.vault().call('secrets.grant', { secret, agent, by, ...options }) }
  revoke(secret, agent) { return this.vault().call('secrets.revoke', { secret, agent }) }
  /** The request made by the guard (only to the secret's hosts), answered masked. */
  request(secret, request) { return this.vault().call('secrets.request', { name: secret.id, revision: secret.updatedAt, request }) }
  /** The values of secrets allowed in commands, for a command's environment and to mask its output. */
  values(secrets) { return this.vault().call('secrets.values', { names: secrets.map(secret => secret.id), revisions: secrets.map(secret => secret.updatedAt) }) }
  browserField(id, field) { return this.vault().call('secrets.browserField', { id, field }) }
}
