/**
 * Script grants of this computer (browser.script): an Agent the person allowed to run page scripts on a site in one of
 * their own browsers (evaluate, and a flow's page scripts) runs them there again without asking. The person sees them
 * on the tray's 浏览器管理 page and revokes any; a revoked one is asked again next time.
 *
 *   <home>/script-grants.json   { version: 1, grants: [{ agent, host, at, by? }] }
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

const MAX = 500

export function createScriptGrants({ home, now = () => new Date().toISOString(), audit = () => {} }) {
  const file = join(home, 'script-grants.json')
  const read = () => {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(saved?.grants) ? saved.grants.filter(grant => typeof grant?.agent === 'string' && typeof grant?.host === 'string') : []
    } catch { return [] }
  }
  const write = grants => writeFileAtomic(file, JSON.stringify({ version: 1, grants: grants.slice(-MAX) }, null, 2) + '\n', 0o600)
  return {
    file,
    list: read,
    has: (agent, host) => read().some(grant => grant.agent === agent && grant.host === host),
    add(agent, host, by) {
      write([...read().filter(grant => grant.agent !== agent || grant.host !== host), { agent, host, at: now(), ...(by ? { by } : {}) }])
      audit({ at: now(), event: 'script-granted', agent, host, ...(by ? { by } : {}) })
    },
    /** The person's: the Agent is asked again before its next script on that site. */
    revoke(agent, host) {
      const grants = read(), kept = grants.filter(grant => grant.agent !== agent || grant.host !== host)
      if (kept.length === grants.length) throw new Error('没有这项脚本授权')
      write(kept)
      audit({ at: now(), event: 'script-revoked', agent, host })
    },
  }
}
