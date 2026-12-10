/**
 * Pages of linxiq itself (its account, device and sign-in pages on the computer's Server) are the person's: an Agent's
 * session neither opens nor operates them, or it could allow its own sign-in. linxiq names them with each call
 * (linxiq.com/protected: { hosts, paths, allow? }); linxiq's own sites are always among them (a call that names none —
 * an older linxiq, or one that lost it on the way — is held to these), and `allow` is the one address a call may open
 * (the one-use link of a service, which linxiq put there).
 */
export const LINXIQ_SITES = Object.freeze({ hosts: ['linxiq.cn', 'www.linxiq.cn', 'linxiq.com', 'www.linxiq.com'], paths: ['/app'] })

/** The rule a call is held to: what it names, and linxiq's own sites always. */
export function ruleOf(rule) {
  const hosts = Array.isArray(rule?.hosts) ? rule.hosts.filter(host => typeof host === 'string').map(host => host.toLowerCase()) : []
  const paths = Array.isArray(rule?.paths) ? rule.paths.filter(path => typeof path === 'string') : []
  return { hosts: [...new Set([...LINXIQ_SITES.hosts, ...hosts])], paths: [...new Set([...LINXIQ_SITES.paths, ...paths])],
    ...(typeof rule?.allow === 'string' ? { allow: rule.allow } : {}) }
}

export function protectedPage(url, rule) {
  if (!rule || !Array.isArray(rule.hosts) || !Array.isArray(rule.paths)) return false
  let parsed
  try { parsed = new URL(String(url ?? '')) } catch { return false }
  return rule.hosts.includes(parsed.hostname.toLowerCase()) && rule.paths.some(path => parsed.pathname === path || parsed.pathname.startsWith(`${path}/`))
}
