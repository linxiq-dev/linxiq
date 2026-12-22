import test from 'node:test'
import assert from 'node:assert/strict'
import { createVaultPage } from '../products/linxiq-computer/vault-window.js'

/** A vault, secrets, devices and uses that record what the page asked of them. */
function fakes({ status }) {
  const calls = []
  const record = (name, result) => async (...args) => { calls.push([name, ...args]); if (result instanceof Error) throw result; return typeof result === 'function' ? result(...args) : result }
  const vault = {
    status: async () => status(), rotationPlan: async () => ({ recipients: [], refused: [] }),
    approveHandoff: record('approveHandoff', id => ({ id, name: 'TOWER-PC' })), refuseHandoff: record('refuseHandoff'), askHandoff: record('askHandoff', { code: '482 913', at: Date.now() }),
    close: record('close'), forgetClosed: record('forgetClosed'),
  }
  const secrets = { list: async () => [{ id: 's1', name: 'openai', kind: 'api-key', hosts: ['api.openai.com'], command: false }], grants: async () => [] }
  const devices = { review: async () => ({ confirmed: [{ id: 'd' }], pending: [{ id: 'evil', name: 'LAB-PC', platform: 'linux', role: 'client', agent: true, code: '305 117', changed: false }] }),
    confirm: record('confirm', id => ({ id, name: 'LAB-PC' })), forget: () => calls.push(['devicesForget']) }
  const uses = { list: async () => [{ at: 1, agent: 'MacBook · Claude Code', name: 'openai', mode: 'request', host: 'api.openai.com', device: 'DESK-PC', ok: true }] }
  return { calls, vault, secrets, devices, uses }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('the 保险箱 page: what an open vault shows, and what each new button asks for', async () => {
  const f = fakes({ status: () => ({ enabled: true, open: true, passwordLock: true, items: 3, legacyPasskey: true, handoffs: [{ id: 'tower', name: 'TOWER-PC', at: 1, code: '482 913' }] }) })
  const exported = [], installs = [], requests = []
  let approveExport = false
  const guard = { installed: () => false, install: async () => { installs.push('install') }, remove: async () => { installs.push('remove') } }
  const states = []
  f.vault.confirmExport = async password => { requests.push(password); if (!approveExport) throw new Error('邮箱拒绝') }
  const page = createVaultPage({ vault: () => f.vault, secrets: f.secrets, uses: f.uses, devices: f.devices, guard,
    exportVault: async (password, account) => { exported.push([password, account]); return { path: '/Users/Alex/Downloads/x.kdbx', secrets: 1 } } }).open(message => states.push(message))
  await settle()
  const shown = states.at(-1)
  assert.equal(shown.state, 'open')
  assert.deepEqual(shown.handoffs.map(item => [item.name, item.code]), [['TOWER-PC', '482 913']])
  assert.deepEqual([shown.devices.confirmed, shown.devices.pending.map(item => item.name)], [1, ['LAB-PC']])
  assert.equal(shown.uses[0].host, 'api.openai.com')
  assert.deepEqual(shown.guard, { installed: false })
  const last = () => states.at(-1)
  // Handing over: not without the person; with the password, then the device is on the list too.
  await page.handle({ type: 'handoffApprove', id: 'tower' }); assert.match(last().error, /账号密码|通行密钥/)
  await page.handle({ type: 'handoffApprove', id: 'tower', password: 'pw' }); await settle()
  assert.deepEqual(f.calls.filter(call => call[0] === 'approveHandoff').at(-1), ['approveHandoff', 'tower', { password: 'pw' }])
  assert.deepEqual(f.calls.filter(call => call[0] === 'confirm').at(-1), ['confirm', 'tower'])
  assert.match(last().notice, /已交给 TOWER-PC/)
  await page.handle({ type: 'handoffApprove', id: 'tower', passkey: true }); await settle()
  assert.equal(f.calls.filter(call => call[0] === 'approveHandoff').length, 1)
  assert.match(last().error, /账号密码/)
  await page.handle({ type: 'handoffRefuse', id: 'tower' }); await settle()
  assert.deepEqual(f.calls.at(-1), ['refuseHandoff', 'tower'])
  // A device confirmed.
  await page.handle({ type: 'deviceConfirm', id: 'evil' }); await settle()
  assert.deepEqual(f.calls.at(-1), ['confirm', 'evil']); assert.match(last().notice, /已确认 LAB-PC/)
  // What takes things away asks for the account password.
  const previous = f.calls.length
  await page.handle({ type: 'passkeyAdd', password: 'pw' })
  assert.equal(f.calls.length, previous)
  await page.handle({ type: 'export', password: 'a file password 1' }); assert.match(last().error, /账号密码/)
  await page.handle({ type: 'export', password: 'short', account: 'pw' }); assert.match(last().error, /12/)
  await page.handle({ type: 'export', password: 'a file password 1', account: 'pw' }); await settle()
  assert.deepEqual(exported, []); assert.match(last().error, /邮箱拒绝/)
  approveExport = true
  await page.handle({ type: 'export', password: 'a file password 1', account: 'pw' }); await settle()
  assert.deepEqual(requests, ['pw', 'pw'])
  assert.deepEqual(exported, [['a file password 1', 'pw']])
  await page.handle({ type: 'close' }); assert.match(last().error, /账号密码/)
  await page.handle({ type: 'close', password: 'pw' }); await settle()
  assert.ok(f.calls.some(call => call[0] === 'close' && call[1] === 'pw')); assert.ok(f.calls.some(call => call[0] === 'devicesForget'))
  // The Mac's guard.
  await page.handle({ type: 'guardInstall' }); await settle()
  assert.deepEqual(installs, ['install']); assert.match(last().notice, /小帮手装好了/)
})

test('the 保险箱 page: a computer that asked shows its digits; a vault the Server says closed without the statement; the guard cancelled', async () => {
  let status = { enabled: true, open: false, passwordLock: true, items: 1, passkeys: [], handoffs: [], asked: { code: '771 024', at: Date.now() } }
  const f = fakes({ status: () => status })
  const states = []
  const guard = { installed: () => false, install: async () => { throw Object.assign(new Error('x'), { code: 'GUARD_CANCELLED' }) }, remove: async () => {} }
  const page = createVaultPage({ vault: () => f.vault, secrets: f.secrets, uses: f.uses, devices: f.devices, guard, ownCode: async () => '123 456', openUrl: () => {}, exportVault: async () => ({}) }).open(message => states.push(message))
  await settle()
  assert.equal(states.at(-1).state, 'locked')
  assert.deepEqual([states.at(-1).asked.code, states.at(-1).myCode], ['771 024', '123 456'])
  await page.handle({ type: 'handoffAsk' }); await settle()
  assert.match(states.at(-1).notice, /482 913/)
  await page.handle({ type: 'guardInstall' }); await settle()
  assert.equal(states.at(-1).error, '没有输管理员密码，没有改动')
  status = { enabled: false, canEnable: false, open: false, closed: 'unverified' }
  await page.handle({ type: 'refresh' })
  assert.deepEqual([states.at(-1).state, states.at(-1).closedUnverified], ['off', true])
  await page.handle({ type: 'forgetClosed' }); await settle()
  assert.ok(f.calls.some(call => call[0] === 'forgetClosed'))
})

test('批量预览从不把值发回窗口，且失败保留预览，成功只清导入表单', async () => {
  const f = fakes({ status: () => ({ enabled: true, open: true }) })
  const states = [], secret = 'synthetic-import-fixture'
  let allow = false
  f.secrets.saveBatch = async rows => {
    assert.equal(rows[0].value, secret)
    assert.equal(rows[0].name, '调整名称')
    assert.equal(rows[0].command, true)
    if (!allow) throw new Error('请重试')
    return [{ name: rows[0].name }]
  }
  const page = createVaultPage({ vault: () => f.vault, secrets: f.secrets }).open(m => states.push(m))
  await settle()
  await page.handle({ type: 'importPreview', text: 'FISH_API_KEY=' + secret })
  const preview = states.at(-1).importPreview
  assert.equal(preview.items[0].hosts[0], 'api.fish.audio')
  assert.equal(preview.items[0].command, true)
  assert.ok(!JSON.stringify(states).includes(secret))
  const request = { type: 'secretSaveBatch', id: preview.id, items: [{ name: '调整名称', hosts: 'api.fish.audio', command: true }] }
  await page.handle(request)
  assert.equal(states.at(-1).error, '请重试')
  assert.equal(states.at(-1).importPreview.id, preview.id)
  assert.ok(!states.some(m => m.type === 'cleared'))
  allow = true
  await page.handle(request)
  assert.equal(states.at(-1).importPreview, undefined)
  assert.deepEqual(states.filter(m => m.type === 'cleared'), [{ type: 'cleared', form: 'import' }])
  assert.ok(!JSON.stringify(states).includes(secret))
})
