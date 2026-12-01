/**
 * Sign-ins of sites in this browser, for linxiq's 登录同步 (its tray's 浏览器 page): which of the sites the person
 * lists have cookies here, and copying a site's cookies from one browser on this computer to another. Answered only to
 * the computer's linxiq over the local connection (link.js); controllers have no method that reaches it, and the
 * values never leave the computer.
 *
 *   { action: 'summary', domains }   → { [domain]: number of cookies }
 *   { action: 'export', domain }     → { cookies: [...] }   (chrome.cookies shape)
 *   { action: 'import', cookies }    → { set, failed }
 */
const domainOf = value => String(value ?? '').trim().toLowerCase().replace(/^\.+/, '')

async function all(domain) {
  return chrome.cookies.getAll({ domain: domainOf(domain) })
}

export async function cookies(params = {}) {
  if (params.action === 'summary') {
    const domains = (Array.isArray(params.domains) ? params.domains : []).map(domainOf).filter(Boolean).slice(0, 100)
    return Object.fromEntries(await Promise.all(domains.map(async domain => [domain, (await all(domain)).length])))
  }
  if (params.action === 'export') {
    const list = await all(params.domain)
    return { cookies: list.map(({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate, hostOnly, session }) => ({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate, hostOnly, session })) }
  }
  if (params.action === 'import') {
    let set = 0, failed = 0
    for (const cookie of Array.isArray(params.cookies) ? params.cookies.slice(0, 2000) : []) {
      const host = domainOf(cookie.domain)
      const details = { url: `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`, name: cookie.name, value: cookie.value, path: cookie.path || '/',
        secure: !!cookie.secure, httpOnly: !!cookie.httpOnly, ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
        ...(cookie.sameSite && cookie.sameSite !== 'unspecified' ? { sameSite: cookie.sameSite } : {}),
        ...(!cookie.session && cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}) }
      try { (await chrome.cookies.set(details)) ? set++ : failed++ } catch { failed++ }
    }
    return { set, failed }
  }
  throw new Error('Unknown cookies action')
}
