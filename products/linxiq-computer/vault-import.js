import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseEnv } from 'node:util'
import { randomUUID } from 'node:crypto'
import { checkSecret } from './vault-secrets.js'

const MAX_BYTES = 512 * 1024
export const IMPORT_LIMIT = 40
const VAR = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/
const PROPOSAL_KINDS = new Set(['api-key', 'token', 'database', 'other'])
const PROVIDERS = {
  MIMO_API_KEY: ['mimo', 'token-plan-cn.xiaomimimo.com'],
  FISH_API_KEY: ['fish', 'api.fish.audio'],
  ZHUQUE_API_KEY: ['zhuque', 'ai-gateway.edgeone.link'],
  WECHAT_APP_ID: ['微信 AppID', 'api.weixin.qq.com'],
  WECHAT_APP_SECRET: ['微信 AppSecret', 'api.weixin.qq.com'],
  OPENAI_API_KEY: ['openai', 'api.openai.com'],
  GEMINI_API_KEY: ['gemini', 'generativelanguage.googleapis.com'],
}
const error = (message, code = 'VAULT_IMPORT_INVALID') => Object.assign(new Error(message), { code })
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key))

function parseDocument(text, json) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > MAX_BYTES) throw error('请输入非空配置，大小最多 512 KB。')
  let doc
  try {
    doc = json ? JSON.parse(text) : parseEnv(text)
  } catch { throw error('配置格式无效，请检查 JSON 或 .env 的写法。') }
  if (!object(doc)) throw error('JSON 需要是一个包含配置项的对象。')
  return doc
}

function envFile(path) {
  const name = basename(path).toLowerCase()
  return name === '.env' || /^\.env\.[a-z0-9_-]+$/.test(name) || extname(name) === '.env'
}

/** The chosen file is read only in the person's session. Bound reads even if it grows. */
export async function readImportFile(path, { root } = {}) {
  const abs = await realpath(path)
  if (root) {
    const sub = relative(root, abs)
    const canonical = text => process.platform === 'win32' ? text.normalize('NFC').toLowerCase() : text.normalize('NFC')
    if (!sub || sub === '..' || sub.startsWith('..' + sep) || isAbsolute(sub) || canonical(abs) !== canonical(path)) {
      throw error('提案路径必须位于本机用户目录内，不能使用链接。')
    }
  }
  const before = await lstat(abs, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n) throw error('请选择普通配置文件。')
  const file = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1n ||
        stat.size > BigInt(MAX_BYTES) || (root && await realpath(abs) !== abs)) throw error('请选择不超过 512 KB 的普通配置文件。')
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let count = 0
    while (count < buffer.length) {
      const { bytesRead } = await file.read(buffer, count, buffer.length - count)
      if (!bytesRead) break
      count += bytesRead
    }
    if (count > MAX_BYTES) throw error('配置文件大小不能超过 512 KB。')
    return buffer.subarray(0, count).toString('utf8').replace(/^\uFEFF/, '')
  } finally { await file.close() }
}

export function parseImport(text, format) {
  const doc = parseDocument(text.replace(/^\uFEFF/, ''), format === 'json' || (format !== 'env' && /^[\s]*[{[]/.test(text)))
  const entries = Object.entries(doc)
  if (!entries.length || entries.length > IMPORT_LIMIT) throw error(`每次导入 1 至 ${IMPORT_LIMIT} 条配置。`)
  return entries.map(([key, value]) => {
    if (!VAR.test(key) || typeof value !== 'string' || !value.trim() || value.length > 16384) {
      throw error('配置项需使用变量名和非空文本值。JSON 请使用一层名称与文本值。')
    }
    const [name, host] = PROVIDERS[key] ?? [key.slice(0, 64), '']
    return { name, kind: 'api-key', hosts: host ? [host] : [], command: true, value }
  })
}

/** Agent input is a closed schema. Values and arbitrary file formats have no place in it. */
export function importSource(source) {
  if (source?.kind === 'env' && only(source, ['kind', 'var']) && typeof source.var === 'string' && VAR.test(source.var)) return { kind: 'env', var: source.var }
  const json = source?.kind === 'json_file'
  const field = json ? 'field' : 'key'
  if ((json || source?.kind === 'dotenv_file') && only(source, ['kind', 'path', field]) &&
    typeof source[field] === 'string' && VAR.test(source[field]) &&
    typeof source.path === 'string' && source.path.length <= 1024 && !/[\p{Cc}\p{Cf}]/u.test(source.path) &&
    !/^[\\/]{2}/.test(source.path) && !source.path.split(/[\\/]/).some(part => part === '..') &&
    (json ? extname(source.path).toLowerCase() === '.json' : envFile(source.path))) {
    return { kind: source.kind, path: source.path, [field]: source[field] }
  }
  throw error('请指定有效的环境变量或用户目录内的 .env、JSON 配置项。')
}

async function sourceValue(source, userHome, env) {
  if (source.kind === 'env') return env[source.var]
  const home = await realpath(userHome)
  const path = resolve(home, source.path.replace(/^~[/\\]/, ''))
  const json = source.kind === 'json_file'
  const doc = parseDocument(await readImportFile(path, { root: home }), json)
  const key = json ? source.field : source.key
  if (Object.hasOwn(doc, key)) return doc[key]
}

/** Windows service invokes this from the signed-in user's session, through the private session link. */
export async function readImportSources({ sources, check = false }, { userHome = homedir(), env = process.env } = {}) {
  if (!Array.isArray(sources) || !sources.length || sources.length > IMPORT_LIMIT) throw error('配置来源数量无效。')
  return Promise.all(sources.map(async input => {
    const source = importSource(input)
    let value
    try { value = await sourceValue(source, userHome, env) } catch { /* No filesystem, parser or environment details leave here. */ }
    if (typeof value !== 'string' || !value.trim() || value.length > 16384) return check ? false : null
    return check ? true : value
  }))
}

export function vaultImportProposals({ vault, read, notify = () => {}, now = Date.now }) {
  let owner, pending = new Map()
  const deciding = new Set()
  function current() {
    const source = vault()
    if (source !== owner) { owner = source; pending = new Map() }
    for (const [id, proposal] of pending) if (proposal.until <= now()) pending.delete(id)
    return source
  }
  return {
    async propose({ items }, agent) {
      const scope = current()
      if (!Array.isArray(items) || !items.length || items.length > IMPORT_LIMIT || pending.size >= 12) throw error('导入提案数量超出范围。')
      const list = items.map(item => {
        if (!only(item, ['name', 'kind', 'hosts', 'command', 'note', 'source']) ||
          !PROPOSAL_KINDS.has(item.kind ?? 'api-key') || typeof item.name !== 'string' ||
          (item.hosts !== undefined && (!Array.isArray(item.hosts) || item.hosts.some(host => typeof host !== 'string'))) ||
          (item.command !== undefined && typeof item.command !== 'boolean') || (item.note !== undefined && typeof item.note !== 'string')) {
          throw error('提案只接收名称、用途和来源指针。')
        }
        const source = importSource(item.source)
        const host = PROVIDERS[source.var ?? source.key ?? source.field]?.[1]
        const hosts = item.hosts ?? (host ? [host] : [])
        if (!hosts.length && item.command !== true) throw error('请为提案中的每条配置指定允许的域名，或申请用于命令。')
        const { value: _placeholder, ...meta } = checkSecret({ ...item, hosts, value: 'placeholder' })
        return { ...meta, source }
      })
      const available = await read({ sources: list.map(item => item.source), check: true })
      if (current() !== scope || pending.size >= 12) throw error('导入提案已失效，请重试。')
      const id = randomUUID()
      pending.set(id, { id, agent, until: now() + 15 * 60_000, items: list.map((item, index) => ({ ...item, ready: available[index] === true })) })
      try { notify() } catch {}
      return { outcome: 'pending', count: list.length, message: '已提交。请机主在来源电脑的灵栖保险箱内查看并确认。' }
    },
    list() { current(); return [...pending.values()] },
    async decide(id, approve, save) {
      const scope = current(), proposal = pending.get(id)
      if (!proposal || deciding.has(proposal)) throw error('这份导入提案已结束或正在处理。')
      if (!approve) { pending.delete(id); return 0 }
      deciding.add(proposal)
      try {
        const values = await read({ sources: proposal.items.map(item => item.source) })
        if (scope !== current() || pending.get(id) !== proposal) throw error('导入提案已失效，请重试。')
        if (!Array.isArray(values) || values.length !== proposal.items.length || values.some(value => !value)) throw error('至少一项来源目前不可读或没有值，请在这台电脑核对。')
        await save(proposal.items.map(({ source: _source, ready: _ready, ...item }, index) => ({ ...item, value: values[index] })), { replace: false })
        pending.delete(id)
        return values.length
      } finally { deciding.delete(proposal) }
    },
  }
}
