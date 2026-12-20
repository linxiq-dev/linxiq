/** Only the computer running this company can open disk.json. Never put the doc in a vault or a company backup. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { companyError } from './service.js'

const bad = () => { throw companyError('INVALID', '请核对公司盘的账号、桶名、钥匙和地址') }
export function diskCredentials(value) {
  const { account, bucket, accessKeyId, secretAccessKey, endpoint } = value ?? {}
  if (![account, bucket, accessKeyId, secretAccessKey].every(s => typeof s === 'string' && s && s.length <= 512 && !/\s/.test(s))
    || !/^[a-f0-9]{32}$/i.test(account) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) bad()
  if (endpoint != null) {
    let url
    try { url = new URL(endpoint) } catch { bad() }
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) bad()
  }
  return { account, bucket, accessKeyId, secretAccessKey, ...(endpoint ? { endpoint: new URL(endpoint).origin } : {}) }
}

export function createDiskKeys({ home, keeper }) {
  // A software keeper only base64-encodes. Keep its random wrapping key outside the company folder.
  const local = join(home, 'device-keys', 'company-disk.json')
  async function wrap(key) {
    const doc = await keeper.keep(key)
    if (doc.via !== 'file') return doc
    if (!existsSync(local)) writeFileAtomic(local, JSON.stringify(doc), 0o600)
    return { via: 'local' }
  }
  const unwrap = doc => keeper.take(doc.via === 'local' ? JSON.parse(readFileSync(local, 'utf8')) : doc)
  return {
    async keep(folder, company, given) {
      const keys = diskCredentials(given)
      try {
        await keeper.prepare?.(folder)
        await keeper.prepare?.(join(home, 'device-keys'))
        const doc = await wrap(randomBytes(32)), iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', await unwrap(doc), iv)
        cipher.setAAD(Buffer.from(company))
        const data = Buffer.concat([cipher.update(JSON.stringify(keys)), cipher.final(), cipher.getAuthTag()])
        writeFileAtomic(join(folder, 'disk.json'), JSON.stringify({ version: 1, doc, iv: iv.toString('base64url'), data: data.toString('base64url') }), 0o600)
      } catch { throw companyError('BAD_KEY', '这台电脑没能封存公司盘钥匙，请检查本机钥匙和文件夹权限') }
    },
    async take(folder, company) {
      const file = join(folder, 'disk.json')
      if (!existsSync(file)) return undefined
      try {
        const { version, doc, iv, data } = JSON.parse(readFileSync(file, 'utf8'))
        if (version !== 1) bad()
        const bytes = Buffer.from(data, 'base64url'), cipher = createDecipheriv('aes-256-gcm', await unwrap(doc), Buffer.from(iv, 'base64url'))
        cipher.setAAD(Buffer.from(company))
        cipher.setAuthTag(bytes.subarray(-16))
        return diskCredentials(JSON.parse(Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]).toString()))
      } catch { throw companyError('BAD_KEY', '这台电脑打不开公司盘钥匙，请在公司窗口重新填写') }
    },
  }
}
