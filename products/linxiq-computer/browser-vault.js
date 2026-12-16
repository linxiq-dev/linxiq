import { BROWSER_SECRET_FIELDS } from './vault-secrets.js'
import { protectedPage } from '../linxiq-browser/src/protected.js'
import { asks, siteCalled } from './site-names.js'

const denied = message => Object.assign(new Error(message), { code: 'VAULT_FILL_REFUSED' })
const shownUrl = origin => {
  try { const url = new URL(origin); return ['https:', 'http:'].includes(url.protocol) && url.origin === origin ? url : null } catch { return null }
}

/** All values stay in this computer and the local extension link. A request identifies metadata only. */
export async function authorizeVaultFill({ reference, document, secrets, confirm, agent, who = agent, why, covered = () => false, agreed = () => {}, agentId, device, rules,
  signal, protectProfile, record = () => {} }) {
  const top = shownUrl(document?.top), frame = shownUrl(document?.frame)
  if (!top || !frame || [top, frame].some(url => protectedPage(url.href + 'app', rules))) throw denied('这个页面不能代填')
  const item = await secrets.find(reference.secret)
  if (!(Object.hasOwn(BROWSER_SECRET_FIELDS, item.kind) && BROWSER_SECRET_FIELDS[item.kind].includes(reference.field)) || item.kind === 'proxy') {
    throw denied('该条目不提供这个代填字段')
  }
  if (![top, frame].every(url => item.hosts.includes(url.hostname))) throw denied('页面或输入框不在保险箱条目允许的网站内')
  const payment = item.kind.startsWith('payment-') || reference.field === 'nationalId'
  const scope = `${agentId} @ ${top.origin}`
  try {
    signal?.throwIfAborted()
    await protectProfile()
    if (payment) {
      const { total, summary } = document.checkout ?? {}
      if (!/^[A-Z]{3} [0-9]{1,12}(?:\.[0-9]{1,3})?$/.test(total ?? '') ||
        typeof summary !== 'string' || !summary.trim() || summary.length > 200) throw denied('请指定页面上的订单摘要、金额及币种')
      // The other fields of the same card for the same purchase, and the payment after them, are one question.
      if (!covered(total)) {
        const id = reference.field === 'nationalId', site = siteCalled(top.origin).name
        const approved = await confirm({ kind: 'payment', title: asks(who, `要在${site}${id ? `填你的证件号（订单 ${total}）` : `付款 ${total}，用你存的「${item.name}」`}`), signal, waitMs: 600_000,
          details: [`买什么：${summary}（它自己说的）`, ...(why ? [`为什么：${String(why).slice(0, 300)}（它自己说的）`] : []), `网站：${site}（${top.hostname}）`, `保险箱里的：${item.name}`, `在哪台电脑：${device}`, '它看不到号码本身。同意只管这一笔，下一笔还会再问你'] })
        if (!approved?.allowed) throw denied('本人没有同意')
        agreed(total)
      }
    } else if (!await secrets.granted(item.id, scope)) {
      const site = siteCalled(top.origin).name
      const answer = await confirm({ kind: 'secret.use', title: asks(who, `要用你存的「${item.name}」登录${site}`), signal,
        details: [...(why ? [`为什么：${String(why).slice(0, 300)}（它自己说的）`] : []), `网站：${site}（${top.hostname}）`, `在哪台电脑：${device}`, '它看不到密码本身，由灵栖直接填进网页。', '只问这一次：同意以后，它在这个网站再用这一条不再问。想收回，在灵栖的「保险箱」'] })
      if (!answer?.allowed) throw denied('本人没有同意')
      signal?.throwIfAborted()
      await secrets.grant(item.id, scope, answer.by)
    }
    signal?.throwIfAborted()
    const current = await secrets.find(item.id)
    if (current.updatedAt !== item.updatedAt || current.kind !== item.kind) throw denied('保险箱条目已更改，请重试')
    const value = await secrets.browserField(current.id, reference.field)
    if (typeof value !== 'string' || !value) throw denied('保险箱条目尚未填写这个字段')
    signal?.throwIfAborted()
    return { value, name: item.name, use: { agent, secret: item.id, name: item.name, host: top.hostname,
      mode: payment ? 'payment' : 'fill', ...(payment ? { amount: document.checkout.total } : {}) } }
  } catch (error) {
    record({ agent, secret: item.id, name: item.name, host: top.hostname, mode: payment ? 'payment' : 'fill', ok: false })
    if (error.code === 'VAULT_FILL_REFUSED') throw error
    throw denied('保险箱代填未获允许或不可用')
  }
}
