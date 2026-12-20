/**
 * The browsers page of the device panel: the browsers on this computer and the linxiq extension in each, and the Agent
 * browsers (agent-browsers.js), which the person creates, opens (to sign in) and removes here.
 */

import { findFingerprintKernel, KERNEL_MANIFEST } from './fingerprint-kernel.js'

/** Rendering this page only inspects prerequisites. It never downloads or launches a browser. */
export function kernelReadiness(home) {
  if (findFingerprintKernel(home)) return 'present'
  const asset = KERNEL_MANIFEST.assets[process.platform]
  return asset && asset.archive !== 'dmg' ? 'download' : 'manual'
}

/**
 * @param {{ home?: string, list: () => object, install: (request: object) => Promise<object>, log?: (line: string) => void,
 *   agents?: { create: (request: object) => object, open: (request: object) => Promise<object>, remove: (request: object) => object } }} options
 *   list: what the page shows ({ browsers, shipped, agentBrowsers }).
 */
export function createBrowsersPage({ home, list, install, agents, log = () => {} }) {
  let busy = null, notice, error

  function open(send) {
    let data
    async function publish() {
      send({ type: 'state', ...data, busy, notice, error })
    }
    async function refresh() {
      try {
        data = { ...list(), fingerprintKernel: kernelReadiness(home) }
        await publish()
      } catch (problem) {
        log(`browsers page: ${problem.message}`)
        send({ type: 'state', ...data, error: problem.message })
      }
    }
    /** An Agent browser: create one, open it (a window, to sign in), stop it (cold), or remove it (the person's confirmed second click). */
    async function agent(m) {
      busy = m.type === 'agent-open' ? '正在打开 Agent 浏览器…'
        : m.type === 'agent-stop' ? '正在关闭以释放内存…'
        : m.type === 'agent-switch-ip' ? '正在免重启热切出口 IP…'
        : m.type === 'agent-keepalive' ? '正在更新保活设置…'
        : m.type === 'agent-remove' ? '正在删除…'
        : m.brand === 'fingerprint' && data?.fingerprintKernel === 'download' ? '正在准备并校验浏览器内核…' : '正在新建…'
      notice = error = undefined
      void publish()
      try {
        if (m.type === 'agent-create') {
          const created = await agents.create({ name: m.name, brand: m.brand, display: m.display, network: m.network, keepalive: m.keepalive, idleCloseMinutes: m.idleCloseMinutes })
          notice = `已新建 Agent·${created.name}`
        } else if (m.type === 'agent-open') {
          notice = (await agents.open({ name: m.name })).connected === false ? '浏览器已打开，扩展还没连上' : undefined
        } else if (m.type === 'agent-stop' && agents.stop) {
          await agents.stop({ name: m.name })
          notice = '已关闭该浏览器释放内存（登录态与指纹已保留）'
        } else if (m.type === 'agent-switch-ip' && agents.switchIp) {
          const done = await agents.switchIp({ name: m.name, sameCountry: m.sameCountry !== false })
          notice = `已免重启热切出口 IP：${done.exit?.ip ?? ''}（${done.exit?.region ?? ''}）`
        } else if (m.type === 'agent-keepalive' && agents.keepalive) {
          await agents.keepalive({ name: m.name, keepalive: m.keepalive })
          notice = m.keepalive?.enabled ? '已开启随机间隔常驻保活' : '已关闭常驻保活'
        } else if (m.type === 'agent-remove') {
          notice = `已删除 Agent·${agents.remove({ name: m.name }).name}`
        } else throw new Error('当前客户端不支持所选操作，请更新后重试。')
      } catch (problem) {
        if (problem.code === 'KERNEL_INSTALL_MANUAL') error = '这台电脑需要先由管理员准备独立浏览器内核，完成后请刷新。也可以选择日常默认浏览器。'
        else if (problem.code === 'BROWSER_NOT_INSTALLED') error = '未找到所选浏览器，请先检查这台电脑上的安装情况。'
        else error = problem.message
      }
      finally { busy = null; void publish(); void refresh() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(); return }
      if (busy) return
      if (m?.type === 'agent-network' && typeof m.name === 'string' && agents?.network) {
        busy = '正在检查网络…'; notice = error = undefined
        await publish()
        try {
          const result = await agents.network(m.name, m.network)
          notice = result.restarted ? '已保存并重启这个浏览器' : '已保存网络设置'
        } catch (problem) { error = problem.message }
        finally { busy = null; await refresh() }
        return
      }
      if (m?.type === 'agent-revoke-signin' && typeof m.name === 'string' && typeof m.site === 'string' && agents?.revoke) {
        busy = '正在收回登录授权…'; notice = error = undefined
        await publish()
        try { await agents.revoke(m.name, m.site); notice = '已收回，Agent 浏览器里的登录已清除' }
        catch (problem) { error = problem.message }
        finally { busy = null; await refresh() }
        return
      }
      if (agents && ['agent-create', 'agent-open', 'agent-stop', 'agent-switch-ip', 'agent-keepalive', 'agent-remove'].includes(m?.type) && typeof m.name === 'string') { await agent(m); return }
      if (m?.type !== 'install') return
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
