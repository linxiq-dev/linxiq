/** The second part of the account's organization share form. No personal data is put into the page file. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS } from './agent-runtime/catalog.js'

// The Server validates the full schema. Here, point to the field that needs attention before the window closes.
function check(company, choices) {
  if (!company.companies.length || company.companies.length > 8 || !company.companies.every(id => choices.some(one => one.id === id))) throw new Error('请从这个组织中选 1 到 8 家公司')
  if (!company.folders.length || company.folders.length > 20 || company.folders.some(path => path.length > 500 || !/^(?:\/(?!\/)|[a-z]:[\\/])/i.test(path))) throw new Error('请选 1 到 20 个文件夹，写完整路径，每个最多 500 字')
  if (!company.agents.length || company.agents.length > 10) throw new Error('请选 1 到 10 个 Agent')
  if (company.dispatchers.length > 50) throw new Error('最多选 50 位派活人')
  if (company.hours) {
    const { days, from, to, zone } = company.hours
    if (!days.length || !from || !to || from === to) throw new Error('请选星期和时段，开始和结束时间不能一样')
    try { new Intl.DateTimeFormat('en', { timeZone: zone }) } catch { throw new Error('请从列表中选择时区') }
  }
}

const ID = 'company-share'
export function createCompanyShareEditor({ pages, companies, members, folders }) {
  let cancel
  return {
    close() { cancel?.() },
    async edit({ organizationId, deviceId, permissions }, read) {
      const org = await read('/api/v1/organizations/' + encodeURIComponent(organizationId) + '/devices').catch(error => {
        if (error.code !== 'METHOD_NOT_FOUND') throw error
      })
      const device = org?.devices.find(one => one.mine && one.deviceId === deviceId)
      const before = device?.permissions.company
      if (!org?.companies?.length && !before) return permissions
      if (!pages.available()) throw new Error('请在带窗口的灵栖里设置给公司用的共享')
      if (cancel) throw new Error('请先保存或关掉已经打开的共享设置')
      const available = (await companies()).items.filter(one => org.companies.includes(one.id) && !one.place.hosted)
      if (!available.length && !before) return permissions
      const choices = available.map(({ id, name }) => ({ id, name }))
      for (const id of before?.companies ?? []) if (!choices.some(one => one.id === id)) choices.push({ id, name: '原来选的公司（现在看不到）' })
      const data = { choices, agents: AGENTS.map(({ id, name }) => ({ id, name })), before, name: device?.displayName ?? device?.name,
        ordinary: permissions.mode === 'control' ? '可控制' : '仅查看', off: device?.permissions.mode === 'off' }
      const dir = await mkdtemp(join(tmpdir(), 'linxiq-share-')), file = join(dir, 'index.html')
      try {
        await writeFile(file, page, { mode: 0o600 })
        return await new Promise((resolve, reject) => {
          const finish = result => { if (cancel !== leave) return; cancel = undefined; pages.close(ID); resolve(result) }
          const leave = cancel = () => finish(null)
          const send = message => { if (cancel === leave) pages.send(ID, message) }
          const heard = async message => {
            if (cancel !== leave) return
            try {
              if (message.ready) send({ data })
              if (message.cancel) leave()
              if (message.list) send({ directory: await folders({ device: deviceId, path: message.path }) })
              if (message.members && choices.some(one => one.id === message.members)) {
                const list = (await members(message.members)).members.filter(one => one.state === 'active' && one.access !== 'viewer')
                send({ company: message.members, members: list.map(({ id, name }) => ({ id, name })) })
              }
              if (!message.save) return
              const company = message.company
              if (company) check(company, choices)
              const ordinary = company && message.off ? { mode: 'off', files: false, agents: false, commands: false } : permissions
              finish({ ...ordinary, ...(company ? { company } : {}) })
            } catch (error) { send({ error: /[\u4e00-\u9fff]/.test(error.message) ? error.message : '暂时读不到，请稍后再试' }) }
          }
          pages.open({ id: ID, kind: 'company', title: '组织共享 · 给公司用', file, heard, closed: leave })
            .catch(error => { if (cancel === leave) { cancel = undefined; pages.close(ID); reject(error) } })
        })
      } finally { await rm(dir, { recursive: true, force: true }) }
    },
  }
}

const page = String.raw`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>给公司用</title>
<style>
:root{color-scheme:light dark;--line:#8995a640;--accent:#2469cc}
body{font:15px/1.6 system-ui;margin:auto;max-width:800px;padding:24px 32px;color:CanvasText;background:Canvas}
h1{font-size:23px;margin:0}h2{font-size:16px;margin:0 0 6px}p{margin:4px 0 12px;opacity:.76;font-size:14px}
section{padding:16px 0;border-bottom:1px solid var(--line)}label,button{display:inline-block;cursor:pointer;margin:4px 14px 4px 0}
input,button,select{font:inherit;accent-color:var(--accent)}input:not([type=checkbox]),button,select{padding:6px 10px;border:1px solid var(--line);border-radius:7px;background:Canvas;color:CanvasText}
input[type=checkbox]{margin:0 7px 0 0}button:hover{border-color:var(--accent)}button.primary{background:var(--accent);color:white;margin-right:0}
footer{position:sticky;bottom:0;background:Canvas;padding:14px 0;display:flex;align-items:center}#error{color:#c95132;flex:1}
#browse{padding:12px 16px;background:#8995a615;border-radius:10px;overflow-wrap:anywhere}#children{max-height:180px;overflow:auto}
#locations div{overflow-wrap:anywhere}#path{width:60%}#zone{width:180px}.muted{opacity:.72}
</style>
<h1 id="title">给公司用</h1>
<section><label><input type="checkbox" id="enabled">允许公司在这台电脑上启动 Agent</label>
<p>公司派来的活会用这台电脑上的登录和额度。撤掉共享后，在做的活会停下来，退回公司重派。</p>
<label><input type="checkbox" id="screen"><span id="ordinary"></span></label><p id="explain"></p></section>
<main hidden>
<section><h2>哪些公司可以用</h2><div id="companies"></div><p>最多选 8 家，下面的规则对选中的公司都生效。</p></section>
<section><h2>可以在哪些文件夹启动</h2><div id="locations"></div>
<button id="choose">选择文件夹</button><input id="path" placeholder="也可以写这台电脑上的完整路径" maxlength="500"><button id="add">添加</button>
<div id="browse" hidden><div id="places"></div><strong id="current"></strong><div id="children"></div><button id="here">选这个文件夹</button></div>
<p>可选 1 到 20 个。通过链接跳到外面的文件夹不能用。</p></section>
<section><h2>可以启动哪些 Agent</h2><div id="agents"></div>
<label>最多给到 <select id="access"><option value="read">只看</option><option value="folder">只在文件夹里改</option><option value="edit">可以改</option></select></label>
<p>“只在文件夹里改”要求系统能拦住越界操作。选“可以改”时，文件夹只限制从哪里启动。</p></section>
<section><h2>还有谁能往这里派活</h2><p>你和公司总管已经可以派活。还可以从公司的在岗成员里选，最多 50 位。</p><div id="people"></div></section>
<section><h2>什么时候可以接活</h2><label><input type="checkbox" id="limited">只在指定时段接活</label>
<div id="hours" hidden><div id="days"></div>
<label>从 <input id="from" type="time" value="09:00"></label><label>到 <input id="to" type="time" value="18:00"></label>
<label>时区 <input id="zone" list="zones" maxlength="100"></label><datalist id="zones"></datalist>
<p>结束时间比开始时间早，就算到第二天。星期按开始那天算。</p></div>
<div><label><input type="checkbox" id="hold" checked>我在用电脑时先不接活，空闲两分钟后再接</label></div>
<label><input type="checkbox" id="urgent">也接高优先级的活和急活</label></section>
</main>
<footer><span role="alert" id="error"></span><button id="cancel">取消</button><button id="save" class="primary">保存共享</button></footer>
<script>
const $ = id => document.getElementById(id), post = message => window.ipc.postMessage(JSON.stringify(message))
let locations = [], data, directory
const members = new Map(), allowed = new Set()
function add(parent, tag, text) {
  const one = document.createElement(tag)
  one.textContent = text
  parent.append(one)
  return one
}
const button = (parent, name, action) => { add(parent, 'button', name).onclick = action }
function check(parent, name, id, checked, changed) {
  const label = add(parent, 'label', ''), box = add(label, 'input', '')
  box.type = 'checkbox'; box.value = id; box.checked = checked; box.onchange = changed
  label.append(document.createTextNode(name))
}
const picked = id => Array.from($(id).querySelectorAll('input:checked'), one => one.value)
function dispatchers() {
  $('people').replaceChildren()
  for (const id of picked('companies')) {
    const name = data.choices.find(one => one.id === id).name
    add($('people'), 'div', name)
    if (!members.has(id)) { add($('people'), 'span', '正在读成员名单…'); post({ members: id }); continue }
    for (const one of members.get(id)) check($('people'), one.name, one.id, allowed.has(one.id), event => {
      if (event.target.checked) allowed.add(one.id); else allowed.delete(one.id)
    })
  }
}
function layout() {
  $('hours').hidden = !$('limited').checked
  $('screen').disabled = !$('enabled').checked
  $('screen').checked = !$('enabled').checked || $('screen').checked
  document.querySelector('main').hidden = !$('enabled').checked
  $('explain').textContent = $('screen').checked ? '组织里的人也能按上一步选的权限使用这台电脑。' : '只给公司干活，组织成员不能看屏幕或远控。'
}
function showPaths() {
  $('locations').replaceChildren()
  for (const path of locations) {
    const row = add($('locations'), 'div', path + '　')
    button(row, '移除', () => { locations = locations.filter(one => one !== path); showPaths() })
  }
}
function addPath(path) {
  if (path && !locations.includes(path)) locations.push(path)
  $('browse').hidden = true; $('path').value = ''; showPaths()
}
function list(path) { $('error').textContent = ''; post({ list: true, path }) }
function showFolder(one) {
  directory = one
  $('browse').hidden = false; $('places').replaceChildren(); $('children').replaceChildren()
  $('current').textContent = one.path
  if (one.parent) button($('places'), '上一级', () => list(one.parent))
  for (const place of one.places) button($('places'), place.name, () => list(place.path))
  for (const name of one.folders) button($('children'), name, () => list(one.path + (one.path.endsWith(one.sep) ? '' : one.sep) + name))
  if (one.more) add($('children'), 'p', '还有更多文件夹，可以直接写完整路径。')
}
function init(value) {
  data = value
  const before = data.before || {}
  if (data.name) $('title').textContent = data.name + ' · 给公司用'
  $('ordinary').textContent = '同时共享给组织成员（' + data.ordinary + '）'
  $('enabled').checked = !!data.before; $('screen').checked = !data.off
  locations = before.folders || []; showPaths()
  for (const id of before.dispatchers || []) allowed.add(id)
  for (const one of data.choices) check($('companies'), one.name, one.id, before.companies?.includes(one.id), dispatchers)
  for (const one of data.agents) check($('agents'), one.name, one.id, before.agents?.includes(one.id), null)
  $('access').value = before.access || 'folder'
  $('hold').checked = before.whileUsed !== 'take'; $('urgent').checked = !!before.urgent
  $('limited').checked = !!before.hours
  for (const day of [1,2,3,4,5,6,0]) check($('days'), '周' + '日一二三四五六'[day], day, (before.hours?.days || [1,2,3,4,5]).includes(day), null)
  for (const key of ['from', 'to']) if (before.hours) $(key).value = before.hours[key]
  $('zone').value = before.hours?.zone || Intl.DateTimeFormat().resolvedOptions().timeZone
  for (const zone of Intl.supportedValuesOf?.('timeZone') || []) add($('zones'), 'option', zone).value = zone
  dispatchers(); layout()
}
$('enabled').onchange = () => { if ($('enabled').checked) $('screen').checked = false; layout() }
$('screen').onchange = $('limited').onchange = layout
$('choose').onclick = () => list($('path').value || undefined)
$('here').onclick = () => addPath(directory.path)
$('add').onclick = () => addPath($('path').value.trim())
$('cancel').onclick = () => post({ cancel: true })
$('save').onclick = () => {
  if (!data) return
  if (!$('enabled').checked) return post({ save: true })
  const selected = picked('companies')
  const ids = new Set(selected.flatMap(id => (members.get(id) || []).map(one => one.id)))
  const dispatchers = [...allowed].filter(id => ids.has(id) || selected.some(key => !members.has(key)))
  const hours = $('limited').checked ? { days: picked('days').map(Number), from: $('from').value, to: $('to').value, zone: $('zone').value.trim() } : undefined
  const company = { companies: selected, agents: picked('agents'), folders: locations, access: $('access').value, dispatchers, hours,
    urgent: $('urgent').checked, whileUsed: $('hold').checked ? 'hold' : 'take' }
  post({ save: true, company, off: !$('screen').checked })
}
window.linxiq = { receive(value) {
  const message = typeof value === 'string' ? JSON.parse(value) : value
  if (message.data) init(message.data)
  if (message.directory) showFolder(message.directory)
  if (message.members) { members.set(message.company, message.members); dispatchers() }
  if (message.error) $('error').textContent = message.error
} }
post({ ready: true })
</script></html>`
