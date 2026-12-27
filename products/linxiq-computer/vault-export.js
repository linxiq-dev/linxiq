/**
 * The vault as a KeePass file (account-vault 十三: “支持导出成 KeePass 文件，随时能带走”): KDBX 4 with Argon2id (64 MiB,
 * 3 passes) and AES-256, locked with a password the person chooses for the file. kdbxweb (MIT) writes it; Argon2 is
 * hash-wasm, as for the vault itself. Groups: 秘密 (each secret's value in the entry's protected password, its hosts as
 * URL and notes), 账号记事本 (each entry), 做法库 (each flow, its steps as JSON in the notes).
 */
import * as kdbxweb from 'kdbxweb'
import { argon2d, argon2id } from 'hash-wasm'
import { SECRET_KINDS } from './vault-secrets.js'

const SCOPE_NAMES = { account: '全账号', computer: '单台电脑', site: '网站' }

let ready = false
function engine() {
  if (ready) return
  kdbxweb.CryptoEngine.setArgon2Impl(async (password, salt, memory, iterations, length, parallelism, type) => {
    const derive = type === kdbxweb.CryptoEngine.Argon2TypeArgon2id ? argon2id : argon2d
    const out = await derive({ password: new Uint8Array(password), salt: new Uint8Array(salt), memorySize: memory, iterations, parallelism, hashLength: length, outputType: 'binary' })
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)
  })
  ready = true
}

/**
 * @param {{ password: string, account: string, secrets: Array<object>, notebook: Array<object>, flows: Array<object> }} vault
 * @returns {Promise<Uint8Array>} the .kdbx file
 */
export async function exportKeePass({ password, account, secrets = [], notebook = [], flows = [] }) {
  if (typeof password !== 'string' || [...password].length < 12) throw Object.assign(new Error('The file\'s password is at least 12 characters'), { code: 'INVALID_ARGUMENT' })
  engine()
  const db = kdbxweb.Kdbx.create(new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(password)), `灵栖保险箱 ${account}`)
  db.setKdf(kdbxweb.Consts.KdfId.Argon2id)
  const params = db.header.kdfParameters
  params.set('M', kdbxweb.VarDictionary.ValueType.UInt64, kdbxweb.Int64.from(64 * 1024 * 1024))
  params.set('I', kdbxweb.VarDictionary.ValueType.UInt64, kdbxweb.Int64.from(3))
  params.set('P', kdbxweb.VarDictionary.ValueType.UInt32, 4)
  const root = db.getDefaultGroup()
  const entry = (group, fields) => {
    const made = db.createEntry(group)
    for (const [name, value] of Object.entries(fields)) if (value !== undefined && value !== '') made.fields.set(name, value)
    return made
  }
  const secretGroup = db.createGroup(root, '秘密')
  for (const secret of secrets) entry(secretGroup, { Title: secret.name, UserName: '', Password: kdbxweb.ProtectedValue.fromString(secret.value), URL: secret.hosts?.[0] ? `https://${secret.hosts[0]}` : '',
    Notes: [`类别：${SECRET_KINDS[secret.kind] ?? secret.kind}`, `可以发给：${secret.hosts?.join('、') || '（没有）'}`, secret.command ? '允许在命令里用' : '', secret.note ?? ''].filter(Boolean).join('\n') })
  const notes = db.createGroup(root, '账号记事本')
  for (const item of notebook) {
    const where = SCOPE_NAMES[item.scope.split(':')[0]] ?? item.scope
    entry(notes, { Title: `${where}${item.scope.includes(':') ? ` ${item.scope.slice(item.scope.indexOf(':') + 1)}` : ''}：${[...item.text].slice(0, 30).join('')}`, Notes: item.text })
  }
  const library = db.createGroup(root, '做法库')
  for (const flow of flows) entry(library, { Title: flow.name, URL: flow.sites?.[0] ? `https://${flow.sites[0]}` : '', Notes: JSON.stringify(flow, null, 1) })
  return new Uint8Array(await db.save())
}

/** Reading one back (tests, and a check right after writing): { groups: { name → [{ title, password?, url?, notes? }] } }. */
export async function readKeePass(bytes, password) {
  engine()
  const db = await kdbxweb.Kdbx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(password)))
  const groups = {}
  for (const group of db.getDefaultGroup().groups) {
    groups[group.name] = [...group.entries].map(item => {
      const text = name => { const value = item.fields.get(name); return value instanceof kdbxweb.ProtectedValue ? value.getText() : value }
      return { title: text('Title'), ...(text('Password') ? { password: text('Password') } : {}), ...(text('URL') ? { url: text('URL') } : {}), ...(text('Notes') ? { notes: text('Notes') } : {}) }
    })
  }
  return { kdf: db.header.kdfParameters?.get('$UUID') ? 'argon2' : 'aes', groups }
}
