/**
 * Secrets in the account vault (product-direction 七、14): API keys, tokens, database passwords, private keys the
 * person puts in on linxiq's 保险箱 page. An Agent uses one without getting it (link_secrets):
 *
 *   request  an HTTP request made by this computer with the secret put into its headers or body ({{secret}}), only
 *            to the hosts the person listed for it; the Agent gets the answer, with the secret masked in it
 *   run      a command with the secret in its environment, only for a secret the person allowed in commands (a
 *            command can print it: the page says so); masked in its output
 *
 * The first use of a secret that is not default-open waits for the person on the web (secret.use, main.mjs); allowed,
 * it holds until they take it back on the page. Linxiq 1.0 stores each secret as its own encrypted item, with domains,
 * command/autofill policy and non-sensitive Agent grant receipts in `meta`. The legacy aggregate item `secrets` remains
 * readable so an existing installation does not lose its entries:
 *
 *   { version: 1, secrets: { id → secret }, grants: { "<id>|<agent>" → { secret, agent, at, by, revoked? } } }
 *   secret { id, name, kind, value, hosts: [host], command: bool, note?, createdAt, updatedAt, by }
 */
import { randomUUID } from 'node:crypto'
import { onSites, siteOf } from '../linxiq-browser/src/flow.js'

export const BROWSER_SECRET_FIELDS = {
  'website-login': ['username', 'password'], 'web_login': ['username', 'password'],
  'payment-card': ['number', 'expiry', 'holder', 'securityCode'], 'payment_card': ['number', 'expiry', 'holder', 'securityCode'],
  'payment-password': ['password'], 'payment_pin': ['password'],
  'personal-info': ['address', 'phone', 'nationalId'], 'personal_info': ['address', 'phone', 'nationalId'],
  proxy: ['username', 'password'],
}
export const SECRET_KINDS = {
  'api-key': 'API key', 'api_key': 'API key',
  token: '令牌',
  password: '密码',
  database: '数据库密码', 'db_password': '数据库密码',
  'private-key': '私钥', 'private_key': '私钥',
  other: '其它',
  'website-login': '网站登录', 'web_login': '网站登录',
  'payment-card': '支付卡', 'payment_card': '支付卡',
  'payment-password': '支付密码', 'payment_pin': '支付密码',
  'personal-info': '个人信息', 'personal_info': '个人信息',
  proxy: '代理',
  'env-var': '环境变量', 'env_var': '环境变量',
}

/** Detects whether a free-form string appears to contain raw secret/token material (used by flows & feedback). */
const SECRET_PATTERN = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"]?[A-Za-z0-9_\-./+=]{12,}|(?:密码|口令|密钥|验证码)\s*(?:是|为|[:=：])\s*['"]?[A-Za-z0-9_\-./+=]{4,})/i
export function looksSecret(text) {
  return typeof text === 'string' && SECRET_PATTERN.test(text)
}

const ITEM = 'secrets'
// Linxiq 1.0 (§6.2 & §8.4): account secrets & env vars are default-open for account Agents (auditable & revocable).
export const allowsRememberedSecretUse = (_secret, owned) => owned === true
export const allowsUnattended = (secret, defaultAllowed = true) =>
  typeof secret?.unattended === 'boolean' ? secret.unattended : defaultAllowed !== false
const invalid = (message, code = 'INVALID_ARGUMENT') => Object.assign(new Error(message), { code })
const empty = () => ({ version: 1, secrets: {}, grants: {} })
const V1 = Symbol('linxiq.vault.v1')

/** A 1.0 per-item ciphertext as the legacy secret-use primitives need it. The raw
 * revision/metadata backlink is non-enumerable so GuardSecrets cannot serialize it out. */
function fromV1Item(item) {
  const payload = item?.value
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const hasFields = payload.fields && typeof payload.fields === 'object' && !Array.isArray(payload.fields)
  if (typeof payload.value !== 'string' && !hasFields) return null
  const meta = item.meta && typeof item.meta === 'object' ? item.meta : {}
  const secret = {
    id: item.id, name: item.name, kind: item.kind, rev: item.rev,
    value: hasFields ? JSON.stringify(payload.fields) : payload.value,
    hosts: Array.isArray(meta.domains) ? meta.domains : [],
    command: meta.allowCommand !== false,
    ...(payload.note ? { note: payload.note } : {}),
    ...(typeof meta.unattended === 'boolean' ? { unattended: meta.unattended } : {}),
    createdAt: item.updatedAt ?? 0, updatedAt: item.updatedAt ?? 0, by: '',
  }
  Object.defineProperty(secret, V1, { value: { rev: item.rev, payload, meta }, enumerable: false })
  return secret
}
const v1Grants = secret => {
  const grants = secret[V1]?.meta?.grants
  return grants && typeof grants === 'object' && !Array.isArray(grants) ? grants : {}
}

/** A secret as the person typed it, checked. */
export function checkSecret({ name, kind = 'api-key', value, fields, hosts = [], command = false, note } = {}) {
  const clean = String(name ?? '').trim()
  if (!clean || [...clean].length > 64) throw invalid('A secret\'s name is 1–64 characters')
  if (!Object.hasOwn(SECRET_KINDS, kind)) throw invalid(`kind is one of ${Object.keys(SECRET_KINDS).join(', ')}`)
  const keys = Object.hasOwn(BROWSER_SECRET_FIELDS, kind) ? BROWSER_SECRET_FIELDS[kind] : undefined
  if (keys) {
    if (fields === undefined) { try { fields = JSON.parse(value) } catch { /* checked below */ } }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length ||
      Object.entries(fields).some(([key, text]) => !keys.includes(key) || typeof text !== 'string' || !text || text.length > 1000)) {
      throw invalid('请填写该类型的保险箱字段')
    }
    if (command) throw invalid('这类保险箱条目不能用于命令')
    value = JSON.stringify(fields)
  }
  if (typeof value !== 'string' || !value || value.length > 16384) throw invalid('A secret\'s value is 1–16384 characters')
  if (!Array.isArray(hosts) || hosts.length > 10) throw invalid('At most 10 hosts')
  let sites
  try { sites = [...new Set(hosts.map(host => siteOf(String(host).trim().replace(/^https?:\/\//i, '').split('/')[0])))] }
  catch { throw invalid('请填写有效的允许域名，例如 api.example.com') }
  if (!sites.length && command !== true) throw invalid('Name the hosts it may be sent to, or allow it in commands')
  return { name: clean, kind, value, hosts: sites, command: command === true, ...(note ? { note: String(note).trim().slice(0, 300) } : {}) }
}

/** Every form of a secret that could show it in an answer: as it is, base64, base64url, URL-encoded, hex. */
function forms(value) {
  const bytes = Buffer.from(value, 'utf8')
  return [...new Set([value, JSON.stringify(value).slice(1, -1), bytes.toString('base64'), bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url'), encodeURIComponent(value), bytes.toString('hex')])].filter(Boolean)
}
/** `text` with each of the secrets (and their encodings) replaced by [秘密 name]. */
export function mask(text, secrets) {
  let out = String(text ?? '')
  for (const secret of secrets) for (const form of forms(secret.value).sort((a, b) => b.length - a.length)) out = out.split(form).join(`[秘密 ${secret.name}]`)
  return out
}

/** A secret as an Agent sees it: everything but its value. */
const shown = ({ value: _value, ...rest }) => rest

export class VaultSecrets {
  /** @param {{ vault: () => import('./vault.js').AccountVault, device: () => string }} options */
  constructor({ vault, device }) { Object.assign(this, { vault, device }) }

  async doc() {
    return this.vault().read(ITEM).then(item => item.value ?? empty()).catch(error => {
      if (error?.status === 404 || ['NOT_FOUND', 'VAULT_ITEM_NOT_FOUND'].includes(error?.code)) return empty()
      throw error
    })
  }
  async v1Items() {
    const source = this.vault()
    if (typeof source.list !== 'function' || typeof source.put !== 'function') return []
    const items = await source.list({ decrypt: true })
    return items.filter(item => item?.id !== ITEM && !item?.deletedAt).map(fromV1Item).filter(Boolean)
  }
  async all() {
    const [legacy, current] = await Promise.all([this.doc(), this.v1Items()])
    return [...Object.values(legacy.secrets), ...current]
  }
  /** The secrets without their values, by name. */
  async list() { return (await this.all()).sort((a, b) => a.name.localeCompare(b.name)).map(shown) }
  /** One secret with its value (this computer's own use only), by name or ID. */
  async find(nameOrId) {
    const key = String(nameOrId ?? '').trim(), all = await this.all()
    const found = all.find(secret => secret.id === key) ?? all.find(secret => secret.name.toLowerCase() === key.toLowerCase())
    if (!found) throw invalid(`No secret ${key} in the vault (link_secrets list gives them)`, 'SECRET_NOT_FOUND')
    return found
  }
  /** The person adds or replaces one (by name). */
  async save(input) { return (await this.saveBatch([input]))[0] }

  async saveBatch(inputs, { replace = true, imported = false } = {}) {
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 40) throw invalid('每次保存 1 至 40 条配置')
    const values = inputs.map(checkSecret)
    const keys = values.map(item => item.name.toLowerCase())
    if (new Set(keys).size !== keys.length) throw invalid('名称重复，请为每条配置使用不同的名称')
    const now = Date.now(), by = String(this.device() ?? '').slice(0, 64)
    let saved
    await this.vault().update(ITEM, current => {
      const doc = current ?? empty()
      const secrets = { ...doc.secrets }
      const byName = new Map(Object.values(secrets).map(secret => [secret.name.toLowerCase(), secret]))
      const grants = { ...doc.grants }
      saved = values.map((checked, index) => {
        const existing = byName.get(keys[index])
        if (existing && !replace) throw invalid('有同名保险箱条目，请修改提案或先在保险箱处理原条目', 'SECRET_EXISTS')
        if (imported && !checked.hosts.length && !checked.command) throw invalid('请为每条导入配置指定允许的域名，或勾选允许在命令里用')
        const id = existing?.id ?? randomUUID().replaceAll('-', '').slice(0, 16)
        for (const [key, grant] of Object.entries(grants)) if (grant.secret === id && !grant.revoked) delete grants[key]
        const item = { id, ...checked, createdAt: existing?.createdAt ?? now,
          updatedAt: Math.max(now, (existing?.updatedAt ?? 0) + 1), by,
          ...(existing?.kind === checked.kind && typeof existing.unattended === 'boolean' ? { unattended: existing.unattended } : {}),
          ...(imported || existing?.imported ? { imported: true } : {}) }
        secrets[id] = item
        return shown(item)
      })
      if (Object.keys(secrets).length > 200) throw invalid('At most 200 secrets', 'LIMIT_REACHED')
      return { ...doc, secrets, grants }
    })
    return saved
  }

  async approval() { return { unattended: (await this.doc()).unattended !== false } }
  async setApproval({ id, unattended, password } = {}) {
    const source = this.vault()
    if (typeof password !== 'string' || !password) throw invalid('请输入账号密码确认变更', 'PASSWORD_REQUIRED')
    if (![true, false, null].includes(unattended) || !id && unattended === null) throw invalid('无效的审批设置')
    await source.confirmPerson({ password })
    if (id) {
      const written = await this.writeV1(id, meta => {
        const next = { ...meta }
        if (unattended === null) delete next.unattended
        else next.unattended = unattended
        return next
      })
      if (written) return { ok: true }
    }
    await source.update(ITEM, current => {
      const doc = current ?? empty()
      if (!id) return { ...doc, unattended }
      const item = Object.hasOwn(doc.secrets, id) ? doc.secrets[id] : undefined
      if (!item) throw invalid('保险箱条目不存在', 'SECRET_NOT_FOUND')
      const { unattended: _previous, ...rest } = item
      return { ...doc, secrets: { ...doc.secrets, [item.id]: { ...rest, ...(unattended !== null ? { unattended } : {}) } } }
    })
    return { ok: true }
  }
  async remove(id) {
    const current = await this.find(id).catch(error => error?.code === 'SECRET_NOT_FOUND' ? null : Promise.reject(error))
    if (current?.[V1]) {
      return this.vault().api('DELETE', `/api/v1/vault/items/${encodeURIComponent(current.id)}?baseRev=${current[V1].rev}`)
    }
    await this.vault().update(ITEM, current => {
      const doc = current ?? empty()
      const { [id]: _gone, ...secrets } = doc.secrets
      const grants = Object.fromEntries(Object.entries(doc.grants).filter(([, grant]) => grant.secret !== id))
      return { ...doc, secrets, grants }
    })
  }
  async writeV1(secretId, change, revision, baseRev) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.find(secretId)
      if (!current[V1]) return false
      if (baseRev !== undefined ? current[V1].rev !== baseRev : revision !== undefined && current.updatedAt !== revision) throw invalid('保险箱条目已更改，请重新发起。', 'SECRET_CHANGED')
      const { rev, payload, meta } = current[V1]
      const previousMeta = { ...meta, grants: { ...v1Grants(current) } }
      const nextMeta = change(previousMeta)
      if (JSON.stringify(nextMeta) === JSON.stringify(previousMeta)) return true
      try {
        await this.vault().put(secretId, rev, payload, { kind: current.kind, name: current.name, meta: nextMeta })
        return true
      } catch (error) {
        if (!['CONFLICT', 'VAULT_CONFLICT'].includes(error?.code)) throw error
      }
    }
    throw invalid('其他设备正在修改这个条目，请重试', 'CONFLICT')
  }
  /** Who may use what: the grants in effect. */
  async grants() {
    const legacy = Object.values((await this.doc()).grants).filter(grant => !grant.revoked)
    const current = (await this.v1Items()).flatMap(secret => Object.values(v1Grants(secret)).filter(grant => !grant.revoked))
    return [...legacy, ...current]
  }
  async revoked(secretId, agent) {
    const current = await this.find(secretId)
    return current[V1] ? v1Grants(current)[agent]?.revoked === true : (await this.doc()).grants[`${secretId}|${agent}`]?.revoked === true
  }
  async granted(secretId, agent) {
    const current = await this.find(secretId)
    const grant = current[V1] ? v1Grants(current)[agent] : (await this.doc()).grants[`${secretId}|${agent}`]
    return Boolean(grant && !grant.revoked)
  }
  async grant(secretId, agent, by, { label, revision, baseRev } = {}) {
    const written = await this.writeV1(secretId, meta => ({ ...meta, grants: { ...meta.grants, [agent]: {
      secret: secretId, agent, at: Date.now(), by: String(by ?? '').slice(0, 64),
      ...(typeof label === 'string' && label ? { label: label.slice(0, 160) } : {}),
    } } }), revision, baseRev)
    if (written) return
    await this.vault().update(ITEM, current => {
      const doc = current ?? empty()
      const entry = Object.hasOwn(doc.secrets, secretId) ? doc.secrets[secretId] : undefined
      if (revision !== undefined && entry?.updatedAt !== revision) throw invalid('保险箱条目已更改，请重新发起。', 'SECRET_CHANGED')
      return { ...doc, grants: { ...doc.grants, [`${secretId}|${agent}`]: { secret: secretId, agent, at: Date.now(), by: String(by ?? '').slice(0, 64),
        ...(typeof label === 'string' && label ? { label: label.slice(0, 160) } : {}) } } }
    })
  }
  /** The request with the secret (vault-guard-client.js GuardSecrets has the same, made by the guard). */
  request(secret, asked) { return requestWithSecret(secret, asked) }
  /** The values of these secrets, for a command's environment and to mask its output. */
  async values(secrets) { return secrets.map(secret => secret.value) }
  async browserField(id, field) {
    const item = await this.find(id)
    if (!Object.hasOwn(BROWSER_SECRET_FIELDS, item.kind) || !BROWSER_SECRET_FIELDS[item.kind].includes(field)) {
      throw invalid('该条目不提供这个字段')
    }
    return JSON.parse(item.value)[field]
  }
  async revoke(secretId, agent) {
    const written = await this.writeV1(secretId, meta => {
      if (!meta.grants[agent] || meta.grants[agent].revoked === true) return meta
      return { ...meta, grants: { ...meta.grants, [agent]: { ...meta.grants[agent], revoked: true, at: Date.now() } } }
    })
    if (written) return
    await this.vault().update(ITEM, current => {
      const doc = current ?? empty(), key = `${secretId}|${agent}`
      if (!doc.grants[key]) return doc
      return { ...doc, grants: { ...doc.grants, [key]: { ...doc.grants[key], revoked: true, at: Date.now() } } }
    })
  }
}

const PLACE = /\{\{\s*secret\s*\}\}/g
/**
 * An HTTP request with the secret put in: { method, url, headers, body } where {{secret}} stands for it (in a header's
 * value or the body). Only https (http for this computer only) and only to the secret's hosts; no redirect followed
 * (a redirect elsewhere would carry it there). The answer has the secret masked. → { status, headers, body, truncated? }
 */
export async function requestWithSecret(secret, { method = 'GET', url, headers = {}, body } = {}, { fetch: request = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  if (Object.hasOwn(BROWSER_SECRET_FIELDS, secret.kind)) throw invalid('这类保险箱条目不能用于 HTTP 请求')
  let target
  try { target = new URL(String(url)) } catch { throw invalid('url is an address') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && local)) throw invalid('A secret goes over https only')
  if (!secret.hosts.length || !onSites(target.href, secret.hosts)) throw invalid(`「${secret.name}」 may be sent to ${secret.hosts.join(', ') || 'no host'} only (the person set that on the 保险箱 page)`, 'SECRET_HOST_REFUSED')
  if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) throw invalid('method is GET, POST, PUT, PATCH, DELETE or HEAD')
  if (typeof headers !== 'object' || Array.isArray(headers)) throw invalid('headers is an object')
  const put = text => String(text).replace(PLACE, () => secret.value)
  const sent = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, put(value)]))
  const payload = body === undefined ? undefined : put(typeof body === 'string' ? body : JSON.stringify(body))
  if (url.match(PLACE)) throw invalid('The secret goes in a header or the body, not in the address (addresses end up in logs)')
  let response, raw
  try {
    response = await request(target, { method, headers: sent, body: payload, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    raw = Buffer.from(await response.arrayBuffer())
  } catch { throw invalid('向允许的域名发送请求失败，请检查请求和连接。', 'SECRET_REQUEST_FAILED') }
  const text = mask(raw.toString('utf8'), [secret]).slice(0, 1_048_576)
  const keep = ['content-type', 'location', 'retry-after', 'www-authenticate', 'x-request-id']
  return { status: response.status, headers: Object.fromEntries(keep.filter(name => response.headers.get(name)).map(name => [name, mask(response.headers.get(name), [secret])])),
    body: text, ...(raw.length > 1_048_576 ? { truncated: true } : {}) }
}

/**
 * Where the secrets were used, kept in the vault too (item 'secret-uses', the last 500, every computer's): which
 * Agent, which secret, how (a request to a host, a command), from which computer, and whether it went through or was
 * refused. Written a few seconds after, several at once; two computers' writes merge.
 */
const USES = 'secret-uses', KEEP = 500
export class SecretUses {
  /** @param {{ vault?: () => import('./vault.js').AccountVault, device: () => string, delayMs?: number, log?: (line: string) => void }} options */
  constructor({ vault, device, delayMs = 5_000, log = () => {} }) {
    Object.assign(this, { vault, device, delayMs, log })
    this.pending = []
    this.timer = undefined
    this.source = undefined
  }
  scope() {
    const source = this.vault?.()
    if (source !== this.source) { this.pending = []; clearTimeout(this.timer); this.source = source }
    return source
  }
  record({ agent, secret, name, mode, host, command, amount, ok, refused }) {
    this.scope()
    this.pending.push({ id: randomUUID().replaceAll('-', '').slice(0, 16), at: Date.now(), device: this.device(), agent: String(agent ?? '').slice(0, 80),
      secret, name, mode, ...(host ? { host: String(host).slice(0, 200) } : {}), ...(command ? { command: String(command).slice(0, 160) } : {}),
      ...(amount ? { amount: String(amount).slice(0, 40) } : {}), ok: ok === true, ...(refused ? { refused: String(refused).slice(0, 120) } : {}) })
    if (!this.vault) { if (this.pending.length > KEEP) this.pending.shift(); return }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush().catch(error => this.log(`vault: secret uses not written (${error.code ?? error.message})`)), this.delayMs)
    this.timer.unref?.()
  }
  async flush() {
    const source = this.scope()
    if (!source || !this.pending.length) return
    const adding = this.pending.splice(0)
    try {
      await source.update(USES, current => {
        const seen = new Set((current?.uses ?? []).map(use => use.id))
        return { version: 1, uses: [...(current?.uses ?? []), ...adding.filter(use => !seen.has(use.id))].sort((a, b) => b.at - a.at).slice(0, KEEP) }
      })
    } catch (error) { if (this.scope() === source) this.pending.unshift(...adding); throw error }
  }
  /** The most recent uses, newest first. */
  async list(limit = 30) {
    const source = this.scope(), live = [...this.pending].reverse(), saved = await source?.read(USES)
    return this.scope() === source ? live.concat(saved?.value?.uses ?? []).slice(0, limit) : []
  }
}
