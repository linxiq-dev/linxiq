/** Local import for a company on this computer. The control pipe may offer a bucket but it cannot
 * confirm it, pick another endpoint, obtain the stored keys, or grant permission to spend. */
import { randomUUID } from 'node:crypto'
import { diskCredentials } from './disk-keys.js'
import { bucketClient, measureDisk } from './disk-host.js'
import { companyError } from './service.js'

const invalid = () => { throw companyError('INVALID', '请核对 R2 钥匙文件的账号、桶名、有效期和访问钥匙') }
export function importKeys(input) {
  if (!input || typeof input !== 'object' || input.expires != null && !(Date.parse(input.expires) > Date.now())) invalid()
  const fromUrl = typeof input.endpoint === 'string' && /^https:\/\/([a-f0-9]{32})\.r2\.cloudflarestorage\.com\/?$/i.exec(input.endpoint)?.[1]
  if (input.endpoint != null && (!fromUrl || input.account && fromUrl !== input.account)) invalid()
  const { bucket, accessKeyId, secretAccessKey } = input
  return diskCredentials({ account: input.account ?? fromUrl, bucket, accessKeyId, secretAccessKey })
}

function askHere(pages, text) {
  const id = 'company-disk-' + randomUUID(), buttons = ['取消', '接入并开启']
  return new Promise((resolve, reject) => {
    let done = false
    function finish(yes) {
      if (done) return
      done = true
      clearTimeout(timer)
      pages.close(id)
      if (yes) resolve()
      else reject(companyError('CANCELLED', '没有确认，未接入公司盘'))
    }
    const timer = setTimeout(() => finish(false), 5 * 60_000)
    void pages.open({ id, kind: 'card', from: '本机灵栖 · 公司盘', text, wide: true, turn: 1, buttons,
      heard: m => { if (m?.turn === 1 && buttons.includes(m.button)) finish(m.button === buttons[1]) },
      closed: () => finish(false) }).catch(() => finish(false))
  })
}

export function diskImport({ pages, home, here, me }) {
  let busy = false
  return async ({ which, keys: input }) => {
    if (!pages?.available()) throw companyError('ELSEWHERE', '请在放公司的电脑上使用桌面版接入')
    if (busy) throw companyError('BUSY', '本机正在确认接入公司盘')
    busy = true
    try {
      const keys = importKeys(input), owner = await me()
      const choices = here.list(owner).filter(one => here.runs(one.id) && (!which || one.id === which || one.name === which))
      if (choices.length !== 1) throw companyError('NOT_FOUND', '请指定唯一一家正在本机运行的公司')
      const company = choices[0].id, service = here.service(company)
      const request = (action, params = {}) => here.call({ op: 'request', company, action, params }, owner)
      const before = await request('company.get')
      if (before.me?.access !== 'owner' || before.state !== 'open') throw companyError('NOT_ALLOWED', '只有在本机开公司的老板能接入')
      if (before.settings.disk.charge !== 'ask') throw companyError('INVALID', '当前已有收费授权，请先在公司盘设置里核对')
      if (here.diskConfigured(company)) throw companyError('TAKEN', '公司已有钥匙，请在公司盘设置里管理')
      const name = before.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      await askHere(pages, ['把 R2 存储桶接到「' + name + '」？', '桶名：' + keys.bucket, '账号尾号：' + keys.account.slice(-6),
        '按现有成员权限开放读写。钥匙只封存在本机，不批准收费。'].join('\n'))
      let inventory
      await measureDisk(bucketClient(keys, { home, signal: AbortSignal.timeout(30_000) }), async (_, data) => { inventory = data })
      const current = await me()
      if (current.user !== owner.user || current.identity !== owner.identity || !here.runs(company) || here.service(company) !== service ||
          (await request('company.get')).version !== before.version) throw companyError('STALE', '公司或账号已经变化，请重新确认')
      await here.connectDisk(company, current, keys, { onlyNew: true })
      if (!before.settings.disk.on) await request('company.update', { version: before.version, settings: { disk: { on: true } } })
      const confirm = await request('company.get')
      if (!confirm.settings.disk.on || confirm.settings.disk.charge !== 'ask') throw companyError('STALE', '请检查公司盘开关')
      await here.call({ op: 'disk', company, act: 'list', path: '临时/' }, current)
      return { connected: true, enabled: true, listed: true, objects: inventory.objects, bytes: inventory.bytes }
    } finally { busy = false }
  }
}
