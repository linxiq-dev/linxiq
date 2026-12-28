import assert from 'node:assert/strict'
import test from 'node:test'
import { isOwnApp, ownUiGuard } from '../products/linxiq-computer/own-ui.js'
import { protectedPage, ruleOf } from '../products/linxiq-browser/src/protected.js'

/** A desktop driver whose list_windows answers `rows` (as the computer connector returns it); counts the lists. */
function driver(rows) {
  const state = { rows, lists: 0 }
  state.listAll = async () => { state.lists++; return { text: JSON.stringify({ ok: true, data: { windows: state.rows } }) } }
  return state
}
const row = (pid, app, extra = {}) => ({ pid, window_id: pid * 10, app_name: app, title: app, is_on_screen: true, minimized: false, z_index: 1, ...extra })

test("linxiq's own programs are known by name, on Windows and macOS", () => {
  for (const name of ['linxiq-view.exe', 'linxiq-tray.exe', 'linxiq-card.exe', 'linxiq', 'linxiq-view', 'LINXIQ-VIEW.EXE', '灵栖']) assert.equal(isOwnApp(name), true, name)
  for (const name of ['msedge.exe', 'linxiq-helper-free.exe', 'notlinxiq.exe', 'Microsoft Edge', '']) assert.equal(isOwnApp(name), false, name)
})

test('the Lab approval dialog refuses targeted and whole-screen remote input', async () => {
  assert.equal(isOwnApp('LINXIQ-LAB.EXE'), true)
  assert.equal(isOwnApp('linxiq-lab'), true)
  assert.equal(isOwnApp('linxiq-lab-helper.exe'), false)
  const d = driver([row(100, 'linxiq-lab.exe', { title: '灵栖 Lab：确认插件操作' }), row(200, 'msedge.exe')])
  const blocked = ownUiGuard(d.listAll)
  assert.equal((await blocked({ action: 'run_steps', args: { pid: 100, window_id: 1000, steps: [] } })).code, 'LINXIQ_OWN_UI')
  assert.equal((await blocked({ action: 'press_key', args: { key: 'return', scope: 'desktop' } })).code, 'LINXIQ_OWN_UI')
  assert.equal(await blocked({ action: 'click', args: { pid: 200, window_id: 2000 } }), false)
})

test('remote input to a window of linxiq is refused; other windows and reads are not', async () => {
  const d = driver([row(100, 'linxiq-view.exe'), row(200, 'msedge.exe')])
  const blocked = ownUiGuard(d.listAll)
  assert.equal((await blocked({ action: 'click', args: { pid: 100, window_id: 1000, element_token: 's00000001:3' } })).code, 'LINXIQ_OWN_UI')
  assert.ok(await blocked({ action: 'call', args: { tool: 'type_text', args: { pid: 100, window_id: 1000, text: 'x' } } }), 'the raw driver call too')
  assert.ok(await blocked({ action: 'run_steps', args: JSON.stringify({ pid: 100, window_id: 1000, steps: [] }) }), 'arguments sent as JSON text')
  assert.equal(await blocked({ action: 'click', args: { pid: 200, window_id: 2000, element_token: 's00000001:3' } }), false)
  for (const action of ['get_window_state', 'list_windows', 'get_desktop_state', 'zoom', 'bring_to_front', 'launch_app']) assert.equal(await blocked({ action, args: { pid: 100, window_id: 1000 } }), false, action)
})

test('a window that just opened is looked up again; a known one is not', async () => {
  const d = driver([row(200, 'msedge.exe')])
  let now = 0
  const blocked = ownUiGuard(d.listAll, { clock: () => now })
  assert.equal(await blocked({ action: 'click', args: { pid: 200 } }), false)
  assert.equal(await blocked({ action: 'click', args: { pid: 200 } }), false)
  assert.equal(d.lists, 1, 'a known window: the list from a moment ago')
  d.rows = [...d.rows, row(300, 'linxiq-card.exe')]
  assert.ok(await blocked({ action: 'click', args: { pid: 300 } }), 'a confirmation card that just opened')
  assert.equal(d.lists, 2)
})

test('whole-screen input waits while a window of linxiq is on screen, not while it is minimized', async () => {
  const d = driver([row(100, 'linxiq-view.exe'), row(200, 'msedge.exe')])
  const blocked = ownUiGuard(d.listAll)
  assert.ok(await blocked({ action: 'press_key', args: { key: 'return', scope: 'desktop' } }))
  assert.ok(await blocked({ action: 'click', args: { x: 10, y: 10, capture_id: 'c' } }))
  d.rows = [row(100, 'linxiq-view.exe', { minimized: true }), row(200, 'msedge.exe')]
  assert.equal(await blocked({ action: 'press_key', args: { key: 'return', scope: 'desktop' } }), false)
})

test("the extension refuses linxiq's own pages to an Agent's session", () => {
  const rule = { hosts: ['203.0.113.29', 'linxiq.cn', 'www.linxiq.cn'], paths: ['/app'] }
  for (const url of ['https://linxiq.cn:20443/app/authorize?code=001234', 'https://203.0.113.29:20443/app', 'https://www.linxiq.cn/app/remote', 'https://LINXIQ.CN/app/'])
    assert.equal(protectedPage(url, rule), true, url)
  for (const url of ['https://linxiq.cn/', 'https://linxiq.cn/posts/app', 'https://linxiq.cn/application', 'https://example.com/app', 'not a url'])
    assert.equal(protectedPage(url, rule), false, url)
  assert.equal(protectedPage('https://linxiq.cn/app', undefined), true, 'no rule from an older linxiq never disables the built-in protection')
})

test("linxiq's own sites are always among the pages refused, also when a call names none; only its one-use link opens", () => {
  const none = ruleOf(undefined)
  for (const url of ['https://linxiq.cn:20443/app/services', 'https://linxiq.com/app/test', 'https://www.linxiq.cn/app']) assert.equal(protectedPage(url, none), true, url)
  assert.equal(protectedPage('https://linxiq.cn/blog', none), false)
  // A computer that reaches its Server by IP names that host too; linxiq's sites stay in the rule.
  const named = ruleOf({ hosts: ['203.0.113.29'], paths: ['/app'] })
  assert.equal(protectedPage('https://203.0.113.29:20443/app/login', named), true)
  assert.equal(protectedPage('https://linxiq.cn:20443/app/authorize?code=X', named), true)
  // An empty rule (an older linxiq relaxing it for a service link) cannot take linxiq's sites out.
  assert.equal(protectedPage('https://linxiq.cn:20443/app/services', ruleOf({ hosts: [], paths: [] })), true)
  const link = 'https://linxiq.cn:20443/app/service-open#' + 't'.repeat(43)
  assert.equal(ruleOf({ hosts: [], paths: [], allow: link }).allow, link)
})
