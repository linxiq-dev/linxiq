/**
 * The account's activity (操作记录) in words for linxiq's 权限 page: who did what, on which computer. The same wording as
 * the web console's (linxiq-remote products/remote-server/web/src/activity.ts); keep the two alike.
 */


const EVENTS = {
  'device.signed_in': '登录了灵栖', 'device.signed_in_again': '重新登录了灵栖', 'device.sign_in_reused': '结束了这台设备的登录：同一份登录被用了两次（多半是它恢复到了旧快照，也可能是登录被拷走了），需要重新登录',
  'device.suspended': '停用了设备', 'device.restored': '恢复了设备',
  'device.revoked': '删除了设备', 'device.added_by_agent': '把所在的电脑加进了账号', 'device.tool_permissions_changed': '改了远程命令、文件开关',
  'registration.consumed': '用短码登录了新设备', 'pairing.approved': '批准了新设备', 'pairing.rejected': '拒绝了新设备',
  'invite.created': '生成了注册邀请', 'invite.deleted': '删除了注册邀请', 'user.password_changed': '改了密码', 'user.password_reset': '重置了密码',
  'account.approvals.recovered': '恢复了本人确认', 'service.published': '发布了服务', 'service.removed': '移除了服务', 'service.target.changed': '改了服务的地址', 'feedback.sent': '给灵栖团队发了反馈',
  'service.share.link': '生成了服务的分享链接', 'service.share.code': '生成了服务的授权码', 'service.share.revoked': '撤销了服务的分享',
  'service.grant.added': '把服务分享给了一个人', 'service.grant.removed': '收回了一个人的服务权限', 'service.organization.shared': '把服务共享给了组织',
  'service.organization.revoked': '收回了组织的服务权限', 'service.publisher.retired': '清理了不在了的发布电脑', 'connector.allowed': '授权了云端连接器',
  'connector.revoked': '收回了云端连接器', 'policy.changed': '改了安全策略', 'agent.scopes_changed': '改了 Agent 的权限范围',
  'confirmation.allowed': '同意了', 'confirmation.denied': '拒绝了',
  'service.call': '调用了服务',
}
const DEVICE_EVENTS = {
  'paused-by-owner': '暂停了远程接入', 'resumed-by-owner': '恢复了远程接入', 'disconnected-by-owner': '断开了正在连接的主控', 'unblocked-by-owner': '解除了屏蔽',
  'switches-changed': '改了远程命令、文件开关', 'interrupted-by-owner': '打断了 Agent', 'terminated-by-owner': '终止了远程控制', 'terminated-by-controller': '主控结束了远程控制',
  'handed-back-by-owner': '把屏幕交还给 Agent', 'agent-signed-in': '接入了一个 Agent', 'browser-opened': '打开了浏览器', 'convention-saved': '改了使用约定',
  'convention-removed': '删除了一条使用约定', 'convention-proposed': '提议了一条使用约定', 'locked-after-remote-control': '远控结束后锁了屏', 'own-ui-input-refused': '想操作灵栖自己的界面，被拦下',
  'scope-refused': '超出了权限范围，被拦下',
  'held-command.each-allowed': '确认了一条远程命令', 'held-command.each-refused': '没让一条远程命令执行（拒绝或没确认）',
  'held-agent.new-allowed': '让新 Agent 用这台电脑', 'held-agent.new-refused': '没让新 Agent 用这台电脑',
  'held-browser.agentUse-allowed': '让 Agent 用登录过的浏览器', 'held-browser.agentUse-refused': '没让 Agent 用登录过的浏览器',
  'held-assist.invite-allowed': '让程序读协助密码或生成邀请', 'held-assist.invite-refused': '没让程序读协助密码或生成邀请', 'agent-browser-created': '建了 Agent 专用浏览器', 'agent-browser-removed-by-owner': '删除了 Agent 专用浏览器', 'notes-closed': '关掉了全部便签', 'canvas-closed': '收起了屏幕上的画和卡片', 'secure-desktop-agents-off': '关掉了 Agent 操作登录界面',
}
const TOOLS = { computer: '操作桌面', command: '执行命令', files: '读写文件', services: '管理服务', note: '在屏幕上放便签', canvas: '在屏幕上画', resources: '使用插件的内容' }

/** The step, in words: 执行命令, 操作桌面（run_steps）, 发布了服务「知识库」… */
export function activityText(entry) {
  const target = entry.target ? `「${entry.target}」` : ''
  const count = entry.count && entry.count > 1 ? ` ×${entry.count}` : ''
  if (entry.action.startsWith('tool:')) {
    const [connector = '', rest = ''] = entry.action.slice(5).split('/')
    const [tool = '', action] = rest.split('.')
    const what = connector.startsWith('browser') ? '操作浏览器' : TOOLS[tool] ?? `用了 ${tool}`
    return `${what}${action ? `（${action}）` : ''}${entry.ok === false ? '，没成功' : ''}`
  }
  if (entry.action.startsWith('event:')) {
    const event = entry.action.slice(6)
    if (event === 'flow-run') return `${entry.ok === false ? '回放已停止' : '运行了做法'}${target}`
    if (event === 'flow-step-revoked') return `收回了做法授权${target}`
    if (event === 'browser-signin-borrowed') return `借用了网站登录${target}`
    if (event === 'browser-signin-revoked') return `收回了借用登录${target}`
    if (event === 'browser-vault-fill') return `${entry.ok === false ? '保险箱代填已停止' : '使用了保险箱代填'}${target}`
    return DEVICE_EVENTS[event] ?? (event.startsWith('power-') ? `电源操作：${event.slice(6)}` : event.startsWith('assist-') ? '远程协助的操作' : event)
  }
  return `${EVENTS[entry.action] ?? entry.action}${target}${count}`
}

/** Who: 你, MacBook, Agent「Claude Code」, 连接器「claude.ai」… */
export function actorText(actor) {
  if (!actor) return '灵栖'
  const name = actor.name ? `「${actor.name}」` : ''
  switch (actor.kind) {
    case 'person': return '你'
    case 'agent': return `Agent${name}`
    case 'connector': return `连接器${name}`
    case 'member': return `${actor.name ?? '账号外的人'}（账号外）`
    case 'assist': return `协助者${name}`
    case 'browser': return '浏览器'
    case 'server': return '灵栖'
    default: return actor.name ?? '一台设备'
  }
}

/** Who called a service: 你（浏览器）for the account's own browser, else as in the activity. */
export function callerText(actor) {
  if (!actor) return '一位访客'
  return actor.kind === 'person' ? '你（浏览器）' : actorText(actor)
}

/** 刚刚, 5 分钟前, 3 小时前, 2 天前. */
export function agoText(at, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / (24 * 60))} 天前`
}

/**
 * A service's card (the Remote's workbench list gives `calls`: the last 7 days its computer reported), one line per
 * caller: { summary: '最近调用 · 7 天内 128 次请求', callers: ['你（浏览器）· 3 分钟前', 'Agent「Claude Code」· 2 小时前'] }.
 * Undefined when nobody called it.
 */
export function callsView(calls, now = Date.now()) {
  if (!calls || !Array.isArray(calls.recent) || !calls.recent.length) return undefined
  return { summary: `最近调用 · 7 天内 ${calls.total} 次请求`, callers: calls.recent.map(caller => {
    // 你（浏览器）· 3 分钟前, MacBook · 3 分钟前: no space after a full-width bracket.
    const name = callerText(caller.actor)
    return `${name}${/[）」]$/.test(name) ? '' : ' '}· ${agoText(caller.at, now)}`
  }) }
}
