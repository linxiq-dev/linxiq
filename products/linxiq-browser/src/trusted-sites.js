/** User-managed exact hosts where an Agent may fill one-time verification codes. */
export const TRUSTED_SITES_KEY = 'trustedSites'
function hostOf(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw || raw.includes('*') || raw.includes(':') && !/^https?:\/\//i.test(raw) || (raw.includes('/') && !/^https?:\/\//i.test(raw))) return ''
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.port) return ''
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
    return host && !host.includes('..') && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ? host : ''
  } catch { return '' }
}
export function normalizeTrustedSites(value) {
  if (!Array.isArray(value)) throw new TypeError('trustedSites must be an array of exact host names')
  if (value.some(item => typeof item !== 'string' || !hostOf(item))) throw new TypeError('trustedSites contains an invalid host')
  return [...new Set(value.map(hostOf))].sort()
}
export async function getTrustedSites(storage = chrome.storage.local) {
  const value = (await storage.get(TRUSTED_SITES_KEY))[TRUSTED_SITES_KEY]
  try { return normalizeTrustedSites(Array.isArray(value) ? value : []) } catch { return [] }
}
export async function setTrustedSites(value, storage = chrome.storage.local) {
  const sites = normalizeTrustedSites(value); await storage.set({ [TRUSTED_SITES_KEY]: sites }); return sites
}
export function trustedSiteFor(url, sites) {
  let host
  try { const origin = new URL(String(url ?? '')); if (origin.protocol !== 'https:' || origin.port || origin.username || origin.password) return false; host = origin.hostname.toLowerCase().replace(/\.$/, '') } catch { return false }
  return normalizeTrustedSites(Array.isArray(sites) ? sites : []).includes(host)
}
