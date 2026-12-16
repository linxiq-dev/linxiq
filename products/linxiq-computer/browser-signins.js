/**
 * Account-scoped, same-computer borrowing. Keep only authorization metadata on disk; browser state travels over
 * the private extension sockets. The destination must be a dedicated Agent profile.
 */
import { asks, siteCalled } from './site-names.js'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { protectedPage } from '../linxiq-browser/src/protected.js'

export function signinOrigin(site) {
  if (typeof site !== 'string' || !site.trim() || site.length > 300) throw new Error('请指定要借用登录的网站')
  let url
  try { url = new URL(site.includes('://') ? site : `https://${site}`) } catch { throw new Error('网站地址无效') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请填写网站地址，不带页面路径')
  }
  return url.origin
}

export class BrowserSignins {
  constructor({ file, owner, profiles, connected, call, confirm, debugActive, audit = () => {} }) {
    Object.assign(this, { file, owner, profiles, connected, call, confirm, debugActive, audit })
    this.inflight = new Map()
  }

  read() {
    try { return JSON.parse(readFileSync(this.file(), 'utf8')).grants ?? [] } catch { return [] }
  }

  save(grant, remove = false) {
    const other = this.read().filter(item => item.target !== grant.target || item.site !== grant.site)
    writeFileAtomic(this.file(), JSON.stringify({ grants: remove ? other : [...other, grant] }) + '\n', 0o600)
  }

  list(target) { return this.read().filter(grant => grant.target === target) }
  has(target) { return this.list(target).length > 0 }
  busy(target) { return [...this.inflight.values()].includes(target) }

  /** trusting: a computer whose person lets Agents run commands is not asked; who: the Agent as the person knows it. */
  borrow({ target, from, site, rule, actor, actorId, who = actor, trusting = false, computer, signal, existingOnly = false }) {
    const profile = this.profiles.find(target), origin = signinOrigin(site)
    if (!profile || protectedPage(origin + '/app', rule)) throw new Error('该浏览器或网站不能借用登录')
    const key = JSON.stringify([profile.id, origin])
    if (this.inflight.has(key)) throw new Error('已在处理这个网站的登录，请稍后再试')
    const task = this.transfer({ profile, from, origin, actor, actorId, who, trusting, computer, signal, existingOnly }).finally(() => this.inflight.delete(key))
    this.inflight.set(key, profile.id)
    return task
  }

  async transfer({ profile, from, origin, actor, actorId, who, trusting, computer, signal, existingOnly }) {
    const saved = this.list(profile.id).find(item => item.site === origin)
    const owner = this.owner()
    if (!owner || (saved && saved.owner !== owner)) throw new Error('请先收回其他账号的借用记录')
    if (saved?.revoking || (existingOnly && !saved)) return { borrowed: false }
    const sources = this.connected().filter(browser => !browser.agent)
    const requested = from ?? saved?.from
    const source = requested ? sources.find(browser => [browser.id, browser.name].includes(requested)) :
      sources.find(browser => browser.brand === profile.brand) ?? sources[0]
    if (!source) throw new Error('请先打开要借用登录的本人浏览器')
    if (await this.debugActive(profile.id)) throw new Error('请关闭这个 Agent 浏览器的调试会话后重试')
    const grant = { owner, target: profile.id, site: origin, from: source.id }
    if (!saved || saved.from !== source.id) {
      if (existingOnly) return { borrowed: false }
      const { name, host } = siteCalled(origin)
      const answer = trusting ? { allowed: true } : await this.confirm({ kind: 'browser.signin', title: asks(who, `要用你在${name}的登录`), signal,
        details: [`网站：${name}（${host}）`, `你在 ${source.name} 里登录过，同意后它在自己的浏览器「${profile.title}」里也是登录状态，用你的身份操作。`, `在哪台电脑：${computer}`, '只问这一次。想收回，在灵栖的「浏览器管理」'] })
      if (!answer?.allowed) throw new Error('本人没有同意借用登录')
    }
    signal?.throwIfAborted()
    if (this.owner() !== owner) throw new Error('灵栖账号已切换')
    this.save(grant)
    if (await this.debugActive(profile.id)) throw new Error('浏览器打开了调试会话，未借用登录')
    await this.profiles.open(profile.id)
    const state = await this.call(source.id, { action: 'borrow-export', origin })
    signal?.throwIfAborted()
    if (this.owner() !== owner) throw new Error('灵栖账号已切换')
    const result = await this.call(profile.browser, { action: 'borrow-import', origin, state })
    this.audit({ event: 'browser-signin-borrowed', peer: actorId, peerName: actor,
      target: `${origin} · ${source.name} → ${profile.title} · ${result.set} 条 Cookie`.slice(0, 200), ok: result.failed === 0 })
    return { borrowed: true, cookies: result.set, failed: result.failed }
  }

  async revoke(target, site) {
    const profile = this.profiles.find(target), origin = signinOrigin(site)
    const grant = profile && this.list(profile.id).find(item => item.site === origin)
    if (!grant) throw new Error('没有这项登录授权')
    const key = JSON.stringify([profile.id, origin])
    if (this.inflight.has(key)) throw new Error('已在处理这个网站的登录，请稍后再试')
    this.save({ ...grant, revoking: true })
    const task = (async () => {
      await this.profiles.open(profile.id)
      await this.call(profile.browser, { action: 'borrow-clear', origin })
      this.save(grant, true)
      this.audit({ event: 'browser-signin-revoked', target: `${origin} · ${profile.title}`.slice(0, 200), ok: true })
    })().finally(() => this.inflight.delete(key))
    this.inflight.set(key, profile.id)
    return task
  }
}
