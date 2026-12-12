import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createDesktopWindow } from '../products/linxiq-computer/desktop-window.js'
import { createPluginsPage } from '../products/linxiq-computer/plugins/console.js'

const installed = { running: true, plugins: [{ id: 'fixture', enabled: true, resources: true }],
  grants: [], rules: [], targets: [], pending: [], diagnostics: {} }

async function eventually(read, condition, description) {
  const until = Date.now() + 5_000
  while (Date.now() < until) {
    const value = await read()
    if (condition(value)) return value
    await delay(15)
  }
  assert.fail(`Timed out waiting for ${description}`)
}

test('the native plug-in panel reuses the desktop window and isolates actions across navigation and close', {
  skip: process.platform === 'win32' && 'the fake native viewer uses a POSIX shebang', timeout: 20_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-plugin-desktop-'))
  const binary = join(home, 'fixture viewer')
  const inbox = join(home, 'inbox.jsonl'), journal = join(home, 'journal.jsonl')
  await writeFile(inbox, '')
  await writeFile(journal, '')
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const readline = require('node:readline')
const inbox = ${JSON.stringify(inbox)}, journal = ${JSON.stringify(journal)}
const record = value => fs.appendFileSync(journal, JSON.stringify(value) + '\\n')
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
record({ fixture: 'boot', pid: process.pid, args: process.argv.slice(2) })
process.on('SIGTERM', () => { record({ fixture: 'exit', pid: process.pid }); process.exit(0) })
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  record(message)
  if (message.type === 'focus') send({ type: 'page', tab: message.tab })
})
let sent = 0
setInterval(() => {
  const lines = fs.readFileSync(inbox, 'utf8').split('\\n')
  for (; sent < lines.length - 1; sent++) send(JSON.parse(lines[sent]))
}, 10)
send({ type: 'ready' })
`, { mode: 0o700 })

  const read = async () => (await readFile(journal, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line))
  const wait = (condition, description) => eventually(read, condition, description)
  const send = value => appendFile(inbox, JSON.stringify(value) + '\n')
  const action = (tab, action, params, seq) => send({ type: 'panel-action', tab, data: { action, params, seq } })
  async function barrier(id) {
    await send({ type: 'action', id, action: 'refresh' })
    await wait(rows => rows.some(row => row.type === 'result' && row.id === id), 'the native fixture IPC barrier')
  }

  const calls = [], instances = [], resources = []
  const real = createPluginsPage({
    scope: () => 'fixture-owner',
    invoke(action, params) {
      calls.push({ action, params })
      if (action === 'status') return installed
      if (action === 'resources') {
        const pending = Promise.withResolvers()
        resources.push(pending)
        return pending.promise
      }
      if (action === 'catalog' || action === 'peers') return { items: [] }
      return { ok: true }
    },
  })
  const desktop = createDesktopWindow({
    home, service: false, lab: false, viewer: { peers: async () => [] }, control: { status: () => ({ configured: false }) },
    pages: {
      plugins: () => ({ open(send) {
        const panel = real.open(send)
        const instance = { send, closed: false }
        instances.push(instance)
        return { ...panel, close() { instance.closed = true; panel.close() } }
      } }),
      settings: () => ({ open(send) { send({ fixture: 'settings-open' }); return {} } }),
    },
  })
  const previous = process.env.LINXIQ_VIEW_BIN
  process.env.LINXIQ_VIEW_BIN = binary
  t.after(async () => {
    desktop.close()
    if (previous === undefined) delete process.env.LINXIQ_VIEW_BIN
    else process.env.LINXIQ_VIEW_BIN = previous
    try {
      const rows = await read()
      const [boot] = rows.filter(row => row.fixture === 'boot')
      if (boot) await wait(rows => rows.some(row => row.fixture === 'exit' && row.pid === boot.pid), 'the fake viewer to exit')
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  assert.deepEqual(await desktop.show('devices'), { opened: true })
  await wait(rows => rows.some(row => row.type === 'state' && row.plugins === true), 'the native plug-in entry')
  assert.deepEqual(await desktop.show('plugins'), { opened: false })
  await wait(rows => rows.some(row => row.type === 'panel' && row.tab === 'plugins' && row.data.status.running), 'the plug-in panel state')
  assert.equal(instances.length, 1)
  assert.equal(calls.some(call => call.action === 'resources'), false)
  await action('plugins', 'enable', { id: 'fixture' }, 12)
  await wait(rows => rows.some(row => row.type === 'panel' && row.tab === 'plugins' && row.data.completed?.seq === 12), 'an action result')
  const completed = (await read()).find(row => row.data?.completed?.seq === 12)
  assert.deepEqual(completed.data.completed, { action: 'enable', id: 'fixture', seq: 12, ok: true })

  await action('plugins', 'resources', { id: 'fixture' }, 13)
  await eventually(() => resources.length, count => count === 1, 'the in-flight plug-in discovery')
  assert.deepEqual(await desktop.show('settings'), { opened: false })
  await wait(rows => rows.some(row => row.type === 'panel' && row.tab === 'settings' && row.data.fixture === 'settings-open'), 'the selected settings page')
  assert.equal(instances[0].closed, true)
  instances[0].send({ fixture: 'old-page-payload' })
  resources[0].resolve({ accounts: [{ id: 'resource-before-navigation', resources: [] }] })
  await action('plugins', 'disable', { id: 'fixture' }, 14)
  await barrier('after-navigation')
  assert.equal(calls.some(call => call.action === 'disable'), false)

  assert.deepEqual(await desktop.show('plugins'), { opened: false })
  await wait(rows => rows.filter(row => row.type === 'focus' && row.tab === 'plugins').length === 2, 'returning to the plug-in page')
  await eventually(() => instances.length, count => count === 2, 'the new plug-in panel session')
  instances[0].send({ fixture: 'same-tab-stale-payload' })
  await barrier('after-return')
  const activeTrace = await read()
  assert.deepEqual(activeTrace.filter(row => row.fixture === 'boot').map(row => row.args), [['desktop']])
  assert.doesNotMatch(JSON.stringify(activeTrace), /old-page-payload|resource-before-navigation|same-tab-stale-payload|"seq":(?:13|14)/)

  await action('plugins', 'resources', { id: 'fixture' }, 15)
  await eventually(() => resources.length, count => count === 2, 'discovery in the new panel session')
  desktop.close()
  await eventually(() => instances[1].closed, Boolean, 'the active plug-in panel to close')
  const stopped = await wait(rows => rows.some(row => row.fixture === 'exit'), 'the fake viewer to exit')
  resources[1].resolve({ accounts: [{ id: 'resource-after-close', resources: [] }] })
  instances[1].send({ fixture: 'closed-window-payload' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await read(), stopped)
  assert.doesNotMatch(JSON.stringify(stopped), /resource-after-close|closed-window-payload|"seq":15/)
})
