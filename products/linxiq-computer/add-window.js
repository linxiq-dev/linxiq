/**
 * The 添加电脑 page of the device panel: how another computer comes into the account, by what the person wants of it. A
 * computer with a desktop takes linxiq's installer and the person's sign-in; one without (a server, WSL, a cloud sandbox)
 * one command, with a code in it that lets it in without another confirmation (the Server's join codes).
 *
 *   view → here    { type: 'make', reach, control }      reach: the others connect to it; control: the AIs on it operate them
 *   here → view    { type: 'state', site, commands: { linux, agentWindows, agentMac }, made?: { command, expiresAt, reach, control }, coded, joined?: { deviceId, name }, busy?, error? }
 *
 * coded: the Server gives codes. An older one does not: the command then shows a code over there, which is allowed here.
 */
const MESSAGES = { RATE_LIMITED: '要得太频繁了，过一分钟再来', NOT_SIGNED_IN: '先登录灵栖，再添加电脑' }
const ABILITIES = ['control', 'command', 'files', 'browser', 'services', 'plugins']
/**
 * What a code lets the computer do (授权接入, the Server's join-codes.ts): the least (it signs in, works in the company,
 * no vault, no notebook), whether the person's computers connect to it (reach), and with control the AIs on it may
 * operate the person's computers as well; never the person's own sign-in.
 */
export const accessOf = ({ reach, control }) => ({ preset: 'least', reach, vault: 'none', ...(control ? { devices: '*', abilities: ABILITIES } : {}) })

/**
 * @param {{ make: (what: { access: object }) => Promise<{ code: string, expiresAt: number }>, site: () => string | undefined,
 *   computers: () => Promise<{ deviceId: string, name: string }[]>, log?: (line: string) => void }} options
 */
export function createAddPage({ make, site, computers, log = () => {} }) {
  function open(send) {
    let made, error, busy = false, coded = true, joined, before, asked = 0, closed = false
    const origin = () => String(site() ?? '').replace(/\/$/, '')
    const install = extra => `curl -fsSL ${origin()}/install/host.sh | sh${extra ? ` -s -- ${extra}` : ''}`
    const publish = () => { if (!closed) send({ type: 'state', site: origin(), coded, commands: { linux: install(), agentWindows: `irm ${origin()}/install/agent.ps1 | iex`, agentMac: `curl -fsSL ${origin()}/install/agent.sh | sh` },
      ...(made ? { made } : {}), ...(joined ? { joined } : {}), ...(busy ? { busy } : {}), ...(error ? { error } : {}) }) }
    const here = async () => { try { return (await computers()).map(({ deviceId, name }) => ({ deviceId, name })) } catch { return undefined } }

    async function handle(m) {
      if (m?.type !== 'make' || m.reach !== true && m.control !== true) return
      const turn = ++asked
      busy = true; error = joined = made = undefined
      publish()
      try {
        before = new Set((await here() ?? []).map(({ deviceId }) => deviceId))
        const { code, expiresAt } = await make({ access: accessOf({ reach: m.reach === true, control: m.control === true }) })
        if (turn !== asked) return
        made = { command: install(`--code ${code}`), expiresAt, reach: m.reach === true, control: m.control === true }
      } catch (problem) {
        if (turn !== asked) return
        if (problem.code === 'METHOD_NOT_FOUND') coded = false
        else { log(`add page: ${problem.code ?? ''} ${problem.message}`); error = MESSAGES[problem.code] ?? '没能生成命令，再试一次' }
      }
      busy = false
      publish()
    }
    /** Looks now and then whether it has come. */
    async function refresh() {
      if (joined || !before || (coded && !made?.reach)) return
      const now = await here(), fresh = now?.find(({ deviceId }) => !before.has(deviceId))
      if (fresh) { joined = fresh; made = undefined; publish() }
    }
    publish()
    return { handle, refresh: () => void refresh(), close() { closed = true } }
  }
  return { open }
}
