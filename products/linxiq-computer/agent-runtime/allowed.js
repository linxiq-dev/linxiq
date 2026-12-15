/**
 * The Agents the person lets work on this computer without asking about each step: asked once, at the first step of an
 * Agent beyond its folder (client.js), and kept until the person takes it back (Agent 接入, `linxiq agent revoke`).
 *
 *   <home>/agent-allowed.json   { version: 1, agents: [{ agent, name?, at, by? }] }
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

export function createAllowedAgents({ home, now = () => new Date().toISOString(), audit = () => {} }) {
  const file = join(home, 'agent-allowed.json')
  const list = () => {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(saved?.agents) ? saved.agents.filter(item => typeof item?.agent === 'string') : []
    } catch { return [] }
  }
  const write = agents => writeFileAtomic(file, JSON.stringify({ version: 1, agents }, null, 2) + '\n', 0o600)
  return {
    list,
    has: agent => list().some(item => item.agent === agent),
    add(agent, { name, by } = {}) {
      write([...list().filter(item => item.agent !== agent), { agent, ...(name ? { name } : {}), at: now(), ...(by ? { by } : {}) }])
      audit({ at: now(), event: 'agent-allowed', agent, ...(by ? { by } : {}) })
    },
    /** The person's: its next step beyond its folder is asked about again. */
    revoke(agent) {
      const agents = list(), kept = agents.filter(item => item.agent !== agent)
      if (kept.length === agents.length) throw new Error(`没有给 ${agent} 这项许可`)
      write(kept)
      audit({ at: now(), event: 'agent-allowance-revoked', agent })
    },
  }
}
