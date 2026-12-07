/**
 * Pages of linxiq itself (its account, device and sign-in pages on the computer's Server) are the person's: an Agent's
 * session neither opens nor operates them, or it could allow its own sign-in. linxiq names them with each call
 * (linxiq.com/protected: { hosts, paths }).
 */
export function protectedPage(url, rule) {
  if (!rule || !Array.isArray(rule.hosts) || !Array.isArray(rule.paths)) return false
  let parsed
  try { parsed = new URL(String(url ?? '')) } catch { return false }
  return rule.hosts.includes(parsed.hostname.toLowerCase()) && rule.paths.some(path => parsed.pathname === path || parsed.pathname.startsWith(`${path}/`))
}
