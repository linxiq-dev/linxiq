/**
 * The environment of a command run on this computer for the person or their Agent (link_command): the person's own,
 * without what linxiq's processes set for themselves. A command that starts `linxiq` (an Agent's `linxiq mcp`,
 * `linxiq agent setup`) or DSH then finds the person's homes, not the runtime's: in a Windows service install the
 * runtime and its session host run with the service's home (%ProgramData%\linxiq).
 */
import { win32 } from 'node:path'

/** The session host's link to the runtime, and the person's DSH_HOME handed on (main.mjs). */
const LINK = ['LINXIQ_SESSION_ID', 'LINXIQ_SESSION_PORT', 'LINXIQ_SESSION_TOKEN', 'LINXIQ_HOST_ROLE', 'LINXIQ_PERSON_DSH_HOME']

export function personEnvironment(env = process.env) {
  const clean = { ...env }
  for (const name of LINK) delete clean[name]
  // The service's home and mode. Elsewhere LINXIQ_HOME is the person's own linxiq home, which `linxiq` should keep.
  if (env.LINXIQ_MODE === 'service') { delete clean.LINXIQ_MODE; delete clean.LINXIQ_HOME }
  // main.mjs points DSH_HOME at the runtime's home for its device tools; the person's own was handed on.
  if (env.LINXIQ_PERSON_DSH_HOME !== undefined) {
    if (env.LINXIQ_PERSON_DSH_HOME) clean.DSH_HOME = env.LINXIQ_PERSON_DSH_HOME
    else delete clean.DSH_HOME
  }
  // The UIAccess worker that main.mjs names for linxiq's own desktop driver.
  const uia = win32.join(env.ProgramFiles || 'C:\\Program Files', 'linxiq UIA', 'linxiq-uia.exe')
  if (typeof clean.DSH_CUA_UIA === 'string' && clean.DSH_CUA_UIA.toLowerCase() === uia.toLowerCase()) delete clean.DSH_CUA_UIA
  return clean
}

/**
 * What a command or a terminal starts with: the person's environment, with a language. An app started from the desktop has
 * none, and programs then take text for another encoding: pbcopy garbles Chinese, file names show as question marks.
 * Windows has no such variable (operations.js sets PowerShell's encoding).
 */
export const commandEnvironment = (env = process.env, platform = process.platform) => withLanguage(personEnvironment(env), platform)

export function withLanguage(env, platform = process.platform) {
  if (platform === 'win32' || env.LC_ALL || env.LC_CTYPE || env.LANG) return env
  return { ...env, LC_CTYPE: platform === 'darwin' ? 'UTF-8' : 'C.UTF-8' }
}
