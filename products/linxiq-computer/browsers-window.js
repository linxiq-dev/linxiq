/** The browsers page of the device panel: the browsers on this computer and the linxiq extension in each. */

/**
 * @param {{ list: () => object, install: (request: object) => Promise<object>, log?: (line: string) => void }} options
 */
export function createBrowsersPage({ list, install, log = () => {} }) {
  let busy = null, notice, error

  function open(send) {
    let data
    async function publish() {
      send({ type: 'state', ...data, busy, notice, error })
    }
    async function refresh() {
      try {
        data = { ...list() }
        await publish()
      } catch (problem) {
        log(`browsers page: ${problem.message}`)
        send({ type: 'state', ...data, error: problem.message })
      }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(); return }
      if (busy || m?.type !== 'install') return
      busy = `正在安装到 ${m.profileName || m.profile}…（请约半分钟内不要动鼠标键盘）`
      notice = error = undefined
      void publish()
      try {
        const done = await install({ brand: m.brand, profile: m.profile, profileName: m.profileName })
        notice = `已安装并接入（扩展 ${done.version ?? ''}）`
      } catch (problem) { error = problem.message }
      finally { busy = null; void publish(); void refresh() }
    }
    void refresh()
    return { handle, refresh }
  }

  return { open }
}
