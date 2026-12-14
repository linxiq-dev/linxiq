/**
 * Deploying this computer's SSH public key to a server (2026-12-13). The person types the server's user name and
 * password once, in linxiq's window on any of their computers (it comes to this one over the end-to-end link and is
 * never kept or written down). This computer logs in once with it, adds its own public key to the server's
 * authorized_keys, records the server's host key in known_hosts and, with a name, the server in ~/.ssh/linxiq_config
 * (included from ~/.ssh/config), then forgets the password and tries its key. From then on the computer's own ssh, and
 * git, rsync and scp, reach the server without a password and without linxiq: linxiq records the servers (in the
 * account notebook) and deploys keys; it is not in the way afterwards.
 *
 *   sshOperation({ op: 'publicKey', device })     this computer's public key (made if there is none yet)
 *   sshOperation({ op: 'deploy', host, port?, user, password, name?, device })
 *
 * Runs as the person (main.mjs: the session host on a Windows service install): the key and the files under ~/.ssh are
 * theirs. The key is the computer's usual one (~/.ssh/id_ed25519, id_ecdsa or id_rsa, the first there is); with none,
 * an ed25519 key made with ssh-keygen, without a passphrase (an Agent here uses it unattended). The line added to the
 * server says `linxiq:<computer>`, so the person can tell it and remove it there; a key already in authorized_keys is not
 * added again. Servers are Linux or macOS (a POSIX shell).
 */
import { spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** ssh2, loaded when a key is deployed (not with linxiq: nothing else needs it). */
const ssh2Client = async () => { const module = await import('ssh2'); return (module.default ?? module).Client }

const KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']
const TIMEOUT_MS = 20_000
const failure = (message, code = 'SSH_DEPLOY_FAILED') => Object.assign(new Error(message), { code })

const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$|^[0-9A-Fa-f:.]{2,45}$/
const USER = /^[A-Za-z0-9._@-]{1,64}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** The request as given, checked: { host, port, user, name? }. */
export function checkTarget({ host, port = 22, user, name } = {}) {
  const bare = typeof host === 'string' ? host.trim().replace(/^\[(.*)\]$/, '$1') : ''
  if (!HOST.test(bare)) throw failure('服务器地址不对：填域名或 IP，比如 203.0.113.10', 'INVALID_ARGUMENT')
  const number = Number(port)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw failure('端口是 1 到 65535 之间的数字', 'INVALID_ARGUMENT')
  if (typeof user !== 'string' || !USER.test(user.trim())) throw failure('用户名不对（字母、数字和 . _ - @）', 'INVALID_ARGUMENT')
  if (name !== undefined && name !== '' && (typeof name !== 'string' || !NAME.test(name.trim()))) throw failure('名称只用字母、数字和 . _ -，比如 hk-relay', 'INVALID_ARGUMENT')
  return { host: bare, port: number, user: user.trim(), ...(name ? { name: name.trim() } : {}) }
}

/** How known_hosts names a server: the host, or [host]:port off port 22. */
export const hostPattern = (host, port) => port === 22 ? host : `[${host}]:${port}`

/** A host key's type, from its SSH wire form (a length-prefixed name first). */
export function keyType(key) {
  const length = key.readUInt32BE(0)
  return key.subarray(4, 4 + length).toString('latin1')
}

/** Whether a known_hosts host field (plain names, or |1|salt|hash) names `pattern`. */
function names(field, pattern) {
  return field.split(',').some(item => {
    if (item.startsWith('|1|')) {
      const [, , salt, hash] = item.split('|')
      try { return createHmac('sha1', Buffer.from(salt, 'base64')).update(pattern).digest('base64') === hash } catch { return false }
    }
    return item === pattern
  })
}

/** What known_hosts says of this server's key: 'present', 'changed' (another key of the same type), or 'unknown'. */
export function knownHostState(text, pattern, type, base64) {
  let state = 'unknown'
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    if (!fields[0] || fields[0].startsWith('#') || fields[0].startsWith('@') || fields.length < 3) continue
    if (!names(fields[0], pattern) || fields[1] !== type) continue
    if (fields[2] === base64) return 'present'
    state = 'changed'
  }
  return state
}

/** ~/.ssh/linxiq_config with `name` pointing at the server (its earlier block replaced). */
export function configWith(text, { name, host, port, user, identity }) {
  const blocks = [], lines = String(text ?? '').split(/\r?\n/)
  let current = null
  for (const line of lines) {
    const match = /^\s*Host\s+(\S+)\s*$/i.exec(line)
    if (match) { current = { name: match[1], lines: [line] }; blocks.push(current); continue }
    if (current) current.lines.push(line)
  }
  const kept = blocks.filter(block => block.name !== name).map(block => block.lines.join('\n').trimEnd())
  const block = [`Host ${name}`, `  HostName ${host}`, `  Port ${port}`, `  User ${user}`, `  IdentityFile ${identity}`].join('\n')
  return ['# 灵栖登记的服务器（部署公钥时写入）：ssh 名称 就能连。可以手改，再部署同名的会被替换。', ...kept, block].join('\n\n') + '\n'
}

/** ~/.ssh/config that includes linxiq_config, first (a Host block before it would swallow it). */
export function configIncluding(text) {
  if (/^\s*Include\s+(?:~\/\.ssh\/)?linxiq_config\s*$/im.test(String(text ?? ''))) return null
  return `# 灵栖登记的服务器名（linxiq_config）\nInclude linxiq_config\n\n${String(text ?? '')}`
}

/** The person's ~/.ssh, made private if it is new. */
function sshFolder(home) {
  const folder = join(home, '.ssh')
  if (!existsSync(folder)) { mkdirSync(folder, { recursive: true, mode: 0o700 }) }
  return folder
}

function run(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let err = ''
    child.stderr.on('data', bytes => { err += bytes })
    child.on('error', error => reject(failure(`没有找到 ssh-keygen（${error.code ?? error.message}）：先装上 OpenSSH 客户端`, 'SSH_KEYGEN_MISSING')))
    child.on('close', code => code === 0 ? resolve() : reject(failure(`ssh-keygen 没能生成钥匙（${err.trim() || `exit ${code}`}）`)))
  })
}

const keygen = () => process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe') : 'ssh-keygen'

/** This computer's key: { file (the private key), line (the public key, as in a .pub), type, base64, made }. */
export async function ensureKey({ home = homedir(), device, make = run } = {}) {
  const folder = sshFolder(home)
  let file = KEYS.map(name => join(folder, name)).find(path => existsSync(path) && existsSync(`${path}.pub`)), made = false
  if (!file) {
    file = join(folder, 'id_ed25519')
    if (existsSync(file)) throw failure(`${file} 已经存在但没有 ${file}.pub：先用 ssh-keygen -y 补出公钥`)
    await make(keygen(), ['-q', '-t', 'ed25519', '-N', '', '-C', `linxiq:${safeComment(device)}`, '-f', file])
    made = true
  }
  const [type, base64] = readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/)
  if (!type || !base64) throw failure(`${file}.pub 不是公钥`)
  return { file, type, base64, line: `${type} ${base64} linxiq:${safeComment(device)}`, made }
}

const safeComment = device => String(device ?? 'computer').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48) || 'computer'

/** The shell lines run on the server: add `line` to authorized_keys unless its key is there; says added or present. */
export function addKeyScript(line, base64) {
  if (/['\n\\]/.test(line) || !/^[A-Za-z0-9+/=]+$/.test(base64)) throw failure('公钥的格式不对')
  return ['umask 077', 'mkdir -p "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 700 "$HOME/.ssh" && chmod 600 "$HOME/.ssh/authorized_keys" || exit 3',
    `if grep -qF '${base64}' "$HOME/.ssh/authorized_keys"; then echo present; exit 0; fi`,
    // A file that does not end with a line break would join the new line to its last one.
    'if [ -s "$HOME/.ssh/authorized_keys" ] && [ -n "$(tail -c 1 "$HOME/.ssh/authorized_keys")" ]; then echo >> "$HOME/.ssh/authorized_keys"; fi',
    `printf '%s\\n' '${line}' >> "$HOME/.ssh/authorized_keys" && echo added`].join('\n')
}

/** One SSH connection: resolves the ready client and the host key it showed. */
async function connect(options, { Client, accept }) {
  Client ??= await ssh2Client()
  return new Promise((resolve, reject) => {
    const client = new Client()
    let hostKey
    const timer = setTimeout(() => { client.end(); reject(failure(`连不上 ${options.host}:${options.port}（${TIMEOUT_MS / 1000} 秒没有回应）`, 'SSH_UNREACHABLE')) }, TIMEOUT_MS + 2000)
    client.on('ready', () => { clearTimeout(timer); resolve({ client, hostKey }) })
    client.on('error', error => { clearTimeout(timer); reject(error) })
    if (options.password !== undefined) client.on('keyboard-interactive', (_name, _text, _lang, prompts, finish) => finish(prompts.map(() => options.password)))
    client.connect({ ...options, readyTimeout: TIMEOUT_MS, ...(options.password !== undefined ? { tryKeyboard: true } : {}),
      hostVerifier: key => { hostKey = Buffer.from(key); return accept(hostKey) } })
  })
}

function exec(client, command) {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error)
      let out = '', err = '', code = null
      stream.on('data', bytes => { out += bytes }).stderr.on('data', bytes => { err += bytes })
      // ssh2 gives the exit status as 'exit', before 'close'.
      stream.on('exit', status => { code = status })
      stream.on('close', () => resolve({ code, out: out.trim(), err: err.trim() }))
    })
  })
}

/** What the person reads when the connection or login fails. */
function explain(error, { host, port }) {
  if (error.code && /^SSH_|^INVALID/.test(error.code)) return error
  const text = String(error.message ?? error)
  if (error.level === 'client-authentication' || /authentication methods failed/i.test(text)) {
    return failure('用户名或密码不对，或者这台服务器不允许用密码登录。不允许的话，复制这台电脑的公钥，自己加到服务器的 ~/.ssh/authorized_keys 里', 'SSH_AUTH_FAILED')
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(error.code ?? text)) return failure(`找不到 ${host}：地址写错了，或者这台电脑解析不了它`, 'SSH_UNREACHABLE')
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|Timed out/i.test(error.code ?? text)) return failure(`连不上 ${host}:${port}：端口不对，或者这台电脑到不了它`, 'SSH_UNREACHABLE')
  return failure(`SSH 连接失败：${text}`)
}

/**
 * Deploy this computer's key to { host, port, user } with `password`; `name` also writes ~/.ssh/linxiq_config.
 * → { publicKey, keyFile, made, added (false: the key was there already), fingerprint, knownHosts: added | present, config?, verified, note? }
 */
export async function deployKey({ host, port, user, name, password, device, home = homedir(), Client, make = run } = {}) {
  const target = checkTarget({ host, port, user, name })
  if (typeof password !== 'string' || !password || password.length > 1024) throw failure('请输入这台服务器的密码', 'INVALID_ARGUMENT')
  const key = await ensureKey({ home, device, make })
  const folder = sshFolder(home), knownFile = join(folder, 'known_hosts'), pattern = hostPattern(target.host, target.port)
  const known = existsSync(knownFile) ? readFileSync(knownFile, 'utf8') : ''
  let state = 'unknown'
  const accept = hostKey => {
    state = knownHostState(known, pattern, keyType(hostKey), hostKey.toString('base64'))
    return state !== 'changed'
  }
  let session
  try { session = await connect({ host: target.host, port: target.port, username: target.user, password }, { Client, accept }) }
  catch (error) {
    if (state === 'changed') throw failure(`${pattern} 的主机指纹和这台电脑 known_hosts 里记的不一样，为了安全没有继续。服务器重装过的话，先删掉 known_hosts 里它那一行再部署`, 'SSH_HOST_KEY_CHANGED')
    throw explain(error, target)
  }
  const { client, hostKey } = session
  let added
  try {
    const result = await exec(client, addKeyScript(key.line, key.base64))
    if (result.code !== 0 || !/^(added|present)$/m.test(result.out)) throw failure(`服务器上没能加上公钥（${result.err || result.out || `exit ${result.code}`}）。目标要是 Linux 或 macOS`)
    added = /^added$/m.test(result.out)
  } finally { client.end() }
  password = undefined
  // known_hosts: this server's key, so ssh asks nothing the first time (an Agent could not answer).
  const type = keyType(hostKey), base64 = hostKey.toString('base64')
  if (state === 'unknown') {
    const head = known && !known.endsWith('\n') ? '\n' : ''
    appendFileSync(knownFile, `${head}${pattern} ${type} ${base64}\n`, { mode: 0o644 })
  }
  // ~/.ssh/linxiq_config: `ssh name` reaches it.
  let config
  if (target.name) {
    const file = join(folder, 'linxiq_config'), main = join(folder, 'config')
    writeFileSync(file, configWith(existsSync(file) ? readFileSync(file, 'utf8') : '', { ...target, identity: key.file }), { mode: 0o600 })
    const including = configIncluding(existsSync(main) ? readFileSync(main, 'utf8') : '')
    if (including !== null) { writeFileSync(main, including, { mode: 0o600 }); try { chmodSync(main, 0o600) } catch { /* Windows */ } }
    config = target.name
  }
  // Its key works: one more login, with the key and the host key just seen.
  let verified = false, note
  try {
    const { client: again } = await connect({ host: target.host, port: target.port, username: target.user, privateKey: readFileSync(key.file) },
      { Client, accept: shown => shown.equals(hostKey) })
    again.end()
    verified = true
  } catch (error) {
    note = /passphrase|encrypted/i.test(String(error.message)) ? '这台电脑的钥匙有密码保护，没能替你试连；用 ssh 连的时候会问它的密码' : `用钥匙试连没有成功：${explain(error, target).message}`
  }
  return { publicKey: key.line, keyFile: key.file, made: key.made, added, fingerprint: fingerprintOf(hostKey), knownHosts: state === 'unknown' ? 'added' : 'present',
    ...(config ? { config } : {}), verified, ...(note ? { note } : {}) }
}

/** A host key as ssh shows it: SHA256:<base64 without padding>. */
export const fingerprintOf = key => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')

/** The session host's handler (and the local one): { op: publicKey | deploy, … }. */
export async function sshOperation(request = {}) {
  if (request.op === 'publicKey') {
    const key = await ensureKey({ device: request.device })
    return { publicKey: key.line, keyFile: key.file, made: key.made }
  }
  if (request.op === 'deploy') return deployKey(request)
  throw failure('op is publicKey or deploy', 'INVALID_ARGUMENT')
}
