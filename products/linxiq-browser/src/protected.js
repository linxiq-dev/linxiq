/**
 * Hard isolation for Linxiq's own UI & domains (M3.3 / M3.6, §6.4 `LINXIQ_OWN_UI`):
 * - Agents may NEVER open or operate `/app*` or `/a/*` authorization/payment pages on Linxiq domains.
 * - Browser extension autofill (`vault-fill.js`) hard-denies filling any vault item into Linxiq's own domains.
 */
export const LINXIQ_OWN_UI_CODE = 'LINXIQ_OWN_UI'

export const LINXIQ_SITES = Object.freeze({
  hosts: [
    'linxiq.com',
    'www.linxiq.com',
    'dev.linxiq.com',
    'linxiq.cn',
    'www.linxiq.cn',
    'linxiq.local',
  ],
  paths: ['/app', '/a'],
})

/** True when `url` belongs to any Linxiq-owned web domain (including subdomains and isolated local WebView origin). */
export function isLinxiqOwnDomain(url) {
  let parsed
  try { parsed = new URL(String(url ?? '')) } catch { return false }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  return (
    host === 'linxiq.com' || host.endsWith('.linxiq.com') ||
    host === 'linxiq.cn' || host.endsWith('.linxiq.cn') ||
    host === 'linxiq.local' || parsed.protocol === 'linxiq:'
  )
}

/** The rule a call is held to: what it names, plus Linxiq's own sites & `/app`, `/a` paths always. */
export function ruleOf(rule) {
  const hosts = Array.isArray(rule?.hosts) ? rule.hosts.filter(host => typeof host === 'string').map(host => host.toLowerCase()) : []
  const paths = Array.isArray(rule?.paths) ? rule.paths.filter(path => typeof path === 'string') : []
  return {
    hosts: [...new Set([...LINXIQ_SITES.hosts, ...hosts])],
    paths: [...new Set([...LINXIQ_SITES.paths, ...paths])],
    ...(typeof rule?.allow === 'string' ? { allow: rule.allow } : {}),
  }
}

export function protectedPage(url, rule = LINXIQ_SITES) {
  let parsed
  try { parsed = new URL(String(url ?? '')) } catch { return false }
  if (parsed.protocol === 'linxiq:' || parsed.hostname.toLowerCase() === 'linxiq.local') return true
  if (!rule || !Array.isArray(rule.hosts) || !Array.isArray(rule.paths)) return false
  const host = parsed.hostname.toLowerCase()
  const hostMatch = rule.hosts.includes(host)
  return hostMatch && rule.paths.some(path => parsed.pathname === path || parsed.pathname.startsWith(`${path}/`))
}
