/**
 * The 保险箱 page of the device panel (vault.js): open the account's vault, open it on this computer, lock it again
 * after the password changed elsewhere, a new rescue code. The person's own window (an Agent cannot operate it):
 * the password typed here goes to vault.js and is not kept. A rescue code is shown once, until the person says they
 * saved it.
 *
 *   view → here  { type: 'refresh' } | { type: 'enable' | 'unlock' | 'relock' | 'rescueNew' | 'rotate', password } | { type: 'rescue', code } | { type: 'saved' }
 *                | { type: 'secretSave', name, kind, value, hosts, command, note } | { type: 'secretRemove', id } | { type: 'grantRevoke', secret, agent }
 *                | { type: 'export', password, account } | { type: 'close', password } | { type: 'forgetClosed' }
 *                | { type: 'handoffAsk' } | { type: 'handoffApprove', id, password } | { type: 'handoffRefuse', id } | { type: 'deviceConfirm', id }
 *   here → view  { type: 'state', state: unavailable | off | locked | open, canEnable?, passwordLock?, items?, rotation?, legacyPasskey?, rescueCode?, busy?, notice?, error? }
 */
const TEXT = {
  PASSWORD_INVALID: '密码不正确', VAULT_TAMPERED: '打不开：密码或救援码不对', VAULT_PASSWORD_LOCK_MISSING: '密码在别处改过，这台电脑现在只能用救援码打开，或在已经打开保险箱的电脑上输一次新密码重新上锁',
  VAULT_EXISTS: '这个账号已经开通了保险箱', ADMIN_PASSWORD_MANAGED: '管理员账号的密码由服务器配置管理，不能开通保险箱', RATE_LIMITED: '操作太频繁，请稍后再试',
  VAULT_INVALID: '救援码是 26 个字母和数字', UNAVAILABLE: '灵栖还没连上服务器', VAULT_LOCKED: '保险箱还没在这台电脑上打开',
  VAULT_CONFLICT: '另一台电脑正在改保险箱，稍后再试', VAULT_KEY_STALE: '另一台电脑刚换了钥匙，刷新后再试',
  NO_PERSON: '这台电脑上还没有人登录，没法存进“下载”文件夹',
  PASSWORD_REQUIRED: '请输入账号密码', VAULT_HANDOFF_NOT_FOUND: '那台电脑已经不再请求了（10 分钟内有效），让它再点一次',
  VAULT_OPEN: '保险箱已经在这台电脑打开了', DEVICE_NOT_FOUND: '这台设备已经不在账号里了',
  GUARD_CANCELLED: '没有输管理员密码，没有改动', GUARD_INSTALL_FAILED: '小帮手没装上', GUARD_UNAVAILABLE: '连不上保险箱小帮手：重启这台 Mac 上的灵栖试试', SECRET_WITHHELD: '秘密只在小帮手里',
  VAULT_BINDING_UNAVAILABLE: '没有核对到保险箱的数据归属。旧密文和本机文件未更改。', VAULT_ACCOUNT_MISMATCH: '设备凭据与保险箱所属账号不符，请核对当前登录。', VAULT_CLIENT_UPGRADE: '请更新客户端后再打开保险箱。',
  VAULT_DOWNGRADE: '服务器说这个账号没有保险箱，但这台电脑打开过它：为安全起见没有发出密码。到「保险箱」页看看',
}

/**
 * @param {{ vault: () => import('./vault.js').AccountVault, secrets: import('./vault-secrets.js').VaultSecrets, exportVault: (password: string) => Promise<{ path: string, secrets: number }>,
 *   synced?: () => void, log?: (line: string) => void }} options
 */
export function createVaultPage({ vault, secrets, uses, devices, exportVault, guard, ownCode = async () => undefined, synced = () => {}, log = () => {} }) {
  let rescueCode, codeOwner
  function open(send) {
    let data = { state: 'unavailable' }, busy, notice, error, shownFor
    const publish = () => send({ type: 'state', ...(shownFor === vault() ? data : { state: 'unavailable' }), ...(rescueCode && codeOwner === vault() ? { rescueCode } : {}), ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) })
    async function refresh() {
      const source = vault()
      shownFor = source
      try {
        const status = await source.status()
        if (vault() !== source) return publish()
        data = !status.enabled ? { state: 'off', canEnable: status.canEnable, ...(status.closed === 'unverified' ? { closedUnverified: true } : {}) } : { state: status.open ? 'open' : 'locked', passwordLock: status.passwordLock, items: status.items,
          ...(status.asked ? { asked: status.asked } : {}), handoffs: status.handoffs ?? [],
          ...(status.rotation ? { rotation: { removed: status.rotation.devices.length, since: status.rotation.requestedAt } } : {}),
          legacyPasskey: status.legacyPasskey === true }
        if (data.state === 'open' && data.rotation) {
          // Who the new key would go to (endorsed by the vault key) and who not: the person sees it before typing the password.
          const plan = await source.rotationPlan().catch(() => null)
          if (plan) Object.assign(data.rotation, { recipients: plan.recipients.map(item => item.name), refused: plan.refused.map(item => ({ name: item.name ?? (item.why === 'removed' ? '已移除的那台电脑' : `未知电脑 ${item.id.slice(0, 8)}`), why: item.why })) })
        }
        if (data.state === 'locked') data.myCode = await ownCode().catch(() => undefined)
        if (guard && (data.state === 'open' || data.state === 'locked')) data.guard = { installed: guard.installed() }
        if (data.state === 'open') {
          const [list, grants, recent, review] = await Promise.all([secrets.list(), secrets.grants(), uses?.list(20).catch(() => []) ?? [], devices?.review().catch(() => null)])
          if (vault() !== source) return publish()
          data.uses = (recent ?? []).map(use => ({ at: use.at, agent: use.agent, name: use.name, mode: use.mode, amount: use.amount, ...(use.host ? { host: use.host } : {}), ...(use.command ? { command: use.command } : {}),
            device: use.device, ok: use.ok, ...(use.refused ? { refused: use.refused } : {}) }))
          if (review) data.devices = { confirmed: review.confirmed.length, pending: review.pending }
          const names = Object.fromEntries(list.map(item => [item.id, item.name]))
          data.secrets = list.map(({ id, name, kind, hosts, command, note }) => ({ id, name, kind, hosts, command, ...(note ? { note } : {}) }))
          data.grants = grants.filter(grant => names[grant.secret]).map(grant => ({ secret: grant.secret, name: names[grant.secret], agent: grant.agent, at: grant.at }))
        }
      } catch (problem) { data = { state: 'unavailable', reason: problem.code === 'METHOD_NOT_FOUND' ? '这个灵栖服务器还不支持保险箱' : TEXT[problem.code] ?? problem.message } }
      publish()
    }
    async function run(text, work, done) {
      const source = vault()
      busy = text; notice = error = undefined; publish()
      try { const result = await work(source); if (vault() === source) notice = done(result) }
      catch (problem) { if (vault() === source) error = TEXT[problem.code] ?? problem.message; log(`vault page: ${problem.code ?? problem.message}`) }
      finally { busy = undefined; await refresh() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') return refresh()
      if (busy) return
      const source = vault()
      if (shownFor !== source) return refresh()
      const saveCode = code => { if (vault() === source) { rescueCode = code; codeOwner = source } }
      const password = typeof m?.password === 'string' ? m.password : ''
      if (m?.type === 'saved') { rescueCode = undefined; notice = '好的。救援码只在开通和更换时显示'; return refresh() }
      if (['enable', 'unlock', 'relock', 'rescueNew', 'rotate'].includes(m?.type) && !password) { error = '请输入账号密码'; return publish() }
      if (m?.type === 'rotate') return run('正在换新钥匙…', async () => { const done = await source.rotate(password); saveCode(done.rescueCode); synced(); return done },
        done => `换好了：新钥匙交给了 ${done.recipients.join('、')}，它们会自己拿到；别的电脑拿不到。先把新的救援码存好`)
      if (m?.type === 'close') {
        if (!password) { error = '请输入账号密码'; return publish() }
        return run('正在关闭…', async () => { await vault().close(password); devices?.forget(); synced() }, () => '保险箱关了：登录换回账号密码。账号记事本和做法库还在各台电脑上')
      }
      if (m?.type === 'guardInstall' && guard) return run('等你在 macOS 的窗口里输管理员密码…', () => guard.install(), () => '小帮手装好了：保险箱钥匙交给它保管，这台 Mac 上的 Agent 只能用、拿不到')
      if (m?.type === 'guardRemove' && guard) return run('等你在 macOS 的窗口里输管理员密码…', () => guard.remove(), () => '小帮手卸了。在这台 Mac 上再输一次账号密码打开保险箱')
      if (m?.type === 'forgetClosed') return run('正在处理…', async () => vault().forgetClosed(), () => '好的，这台电脑不再记着这个保险箱')
      if (m?.type === 'handoffAsk') return run('正在请求…', () => vault().askHandoff(), asked => `已请求。到一台开着保险箱的电脑上，核对数字 ${asked.code} 后允许`)
      if (m?.type === 'handoffApprove' && typeof m.id === 'string') {
        if (!password) { error = '请输入账号密码核对本机钥匙；随后还需账号邮箱批准'; return publish() }
        return run('等账号邮箱批准移交…', async () => { const ask = await source.approveHandoff(m.id, { password }); if (vault() === source) await devices?.confirm(m.id).catch(() => {}); return ask },
          ask => `已交给 ${ask.name}：它几秒内就会打开保险箱`)
      }
      if (m?.type === 'handoffRefuse' && typeof m.id === 'string') return run('正在拒绝…', () => vault().refuseHandoff(m.id), () => '已拒绝')
      if (m?.type === 'deviceConfirm' && typeof m.id === 'string') return run('正在确认…', () => devices.confirm(m.id), item => `已确认 ${item.name}：它可以连你开着保险箱的电脑了`)
      if (m?.type === 'passkeyRemove' && typeof m.id === 'string') return run('正在移除…', () => vault().removePasskey(m.id), () => '已移除，这个通行密钥不能再开保险箱')
      if (m?.type === 'secretSave') return run('正在保存…', () => secrets.save({ name: m.name, kind: m.kind, value: m.value, fields: m.fields, note: m.note, command: m.command === true,
        hosts: String(m.hosts ?? '').split(/[\s,，、]+/).filter(Boolean) }), saved => `已保存「${saved.name}」：Agent 第一次用它时会在网页上问你`)
      if (m?.type === 'secretRemove' && typeof m.id === 'string') return run('正在删除…', () => secrets.remove(m.id), () => '已删除，谁都不能再用它')
      if (m?.type === 'grantRevoke' && typeof m.secret === 'string' && typeof m.agent === 'string') return run('正在收回…', () => secrets.revoke(m.secret, m.agent), () => `已收回：${m.agent} 下次用它要重新问你`)
      if (m?.type === 'export') {
        if (typeof m.password !== 'string' || [...m.password].length < 12) { error = '文件密码至少 12 个字符'; return publish() }
        if (typeof m.account !== 'string' || !m.account) { error = '请输入账号密码：导出的文件里有秘密的原文，要确认是你本人'; return publish() }
        return run('等账号邮箱批准导出…', async () => {
          // The guard approves internally, before releasing even the encrypted export.
          if (!guard?.installed()) await source.confirmExport(m.account)
          if (vault() !== source) throw new Error('账号已切换，请重新发起。')
          return exportVault(m.password, m.account)
        }, saved => `已导出到 ${saved.path}（${saved.secrets} 个秘密，还有账号记事本和做法库）。用 KeePass、KeePassXC 或别的支持 KDBX 4 的软件，输入刚设的文件密码打开`)
      }
      if (m?.type === 'enable') return run('正在开通…', async () => { saveCode((await source.enable(password)).rescueCode); synced() }, () => '保险箱开通了。先把下面的救援码存好')
      if (m?.type === 'unlock') return run('正在打开…', async () => { await vault().unlock(password); synced() }, () => '已在这台电脑打开')
      if (m?.type === 'rescue') return run('正在打开…', async () => { await vault().unlockWithRescue(String(m.code ?? '')); synced() }, () => '已用救援码在这台电脑打开')
      if (m?.type === 'relock') return run('正在上锁…', () => vault().relock(password), () => '已用现在的密码重新上锁，新电脑登录后会自动打开')
      if (m?.type === 'rescueNew') return run('正在更换…', async () => { saveCode((await source.newRescueCode(password)).rescueCode) }, () => '换好了，旧的救援码不能再用。先把新的存好')
    }
    void refresh()
    return { handle, refresh }
  }
  return { open }
}
