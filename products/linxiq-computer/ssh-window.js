/**
 * The 部署公钥 page of the device panel (ssh-deploy.js): deploy one of the account's computers' SSH public key to a
 * server with the server's user name and password, typed here once. The password goes to that computer over the
 * end-to-end link (or stays here, for this one), is used for one login there and is never kept. The page also shows a
 * computer's public key, for a server that takes no password (the person adds it there themselves).
 *
 *   view → here    { type: 'refresh' } | { type: 'publicKey', device } | { type: 'deploy', device, host, port, user, password, name, request? }
 *   here → view    { type: 'state', computers: [{ deviceId, name, platform, self }], prefill?, publicKey?, result?, busy?, notice?, error? }
 *
 * `prefill`: what an Agent asked for (sshDeployRequest): which computer, which server, who asked and why.
 */

const MESSAGES = {
  SSH_AUTH_FAILED: null, SSH_UNREACHABLE: null, SSH_HOST_KEY_CHANGED: null, SSH_KEYGEN_MISSING: null, INVALID_ARGUMENT: null,
  PERMISSION_DENIED: '这台电脑只接受你本人在灵栖里发起的部署', NO_PERSON: '那台电脑上现在没有人登录 Windows，部署要在本人的会话里做',
}

/**
 * @param {{ computers: () => Promise<object[]>, deploy: (device: string, request: object) => Promise<object>, publicKey: (device: string) => Promise<object>,
 *   prefill?: () => object | null, log?: (line: string) => void }} options
 */
export function createSshPage({ computers, deploy, publicKey, prefill = () => null, log = () => {} }) {
  let busy = null, notice, error, result, key, listed = []

  function open(send) {
    const publish = () => send({ type: 'state', computers: listed, ...(prefill() ? { prefill: prefill() } : {}), ...(key ? { publicKey: key } : {}),
      ...(result ? { result } : {}), ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    async function refresh() {
      try { listed = await computers() } catch (problem) { log(`ssh page: ${problem.message}`); error = problem.message }
      publish()
    }
    async function run(text, work) {
      busy = text; notice = error = undefined
      publish()
      try { await work() }
      catch (problem) { error = MESSAGES[problem.code] ?? problem.message }
      finally { busy = null; publish() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(); return }
      if (busy) return
      const device = typeof m?.device === 'string' ? m.device : ''
      const name = listed.find(item => item.deviceId === device)?.name ?? '这台电脑'
      if (m?.type === 'publicKey' && device) {
        await run('正在取公钥…', async () => { key = { device, name, ...(await publicKey(device)) }; notice = `${name} 的公钥：复制后加到服务器的 ~/.ssh/authorized_keys 里` })
      } else if (m?.type === 'deploy' && device) {
        const request = { host: m.host, port: m.port, user: m.user, password: m.password, ...(m.name ? { name: m.name } : {}), ...(m.request ? { request: m.request } : {}) }
        await run(`正在把 ${name} 的公钥部署到 ${m.user}@${m.host}…`, async () => {
          const done = await deploy(device, request)
          result = { device, name, host: m.host, port: m.port, user: m.user, ...done }
          key = undefined
          notice = done.added ? `已把 ${name} 的公钥加到 ${m.user}@${m.host}` : `${m.user}@${m.host} 上已经有 ${name} 的公钥，没有重复加`
        })
      }
    }
    void refresh()
    return { handle, refresh: () => void refresh() }
  }

  return { open }
}
