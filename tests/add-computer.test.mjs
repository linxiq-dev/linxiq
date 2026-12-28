import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAddPage } from '../products/linxiq-computer/add-window.js'
import { awaitDeviceApproval } from '../products/linxiq-computer/access-receipt.js'

const site = 'https://linxiq.example.test'
function page(make, list = []) {
  const said = [], panel = createAddPage({ site: () => `${site}/`, make, computers: async () => list }).open(state => said.push(state))
  return { panel, list, state: () => said.at(-1) }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('添加电脑: one command with a code in it, and the computer is told of when it has come', async () => {
  const asked = [], { panel, list, state } = page(async what => { asked.push(what); return { code: 'k7mp2-9xwq4-hd3nt-c8vre-6jbys', expiresAt: 5 } }, [{ deviceId: 'a', name: 'DESK-PC' }])
  await panel.handle({ type: 'make', reach: true, control: false })
  // 授权接入: the least, unless the AIs on it are to operate the person's computers as well.
  assert.deepEqual(asked, [{ access: { preset: 'least', reach: true, vault: 'none' } }])
  assert.equal(state().made.command, `curl -fsSL ${site}/install/host.sh | sh -s -- --code k7mp2-9xwq4-hd3nt-c8vre-6jbys`)
  panel.refresh(); await settle(); assert.equal(state().joined, undefined)
  list.push({ deviceId: 'b', name: 'SERVER-1' })
  panel.refresh(); await settle(); await settle()
  assert.deepEqual(state().joined, { deviceId: 'b', name: 'SERVER-1' }); assert.equal(state().made, undefined, 'the code is spent')
})

test('添加电脑: an older Server gives no codes: the plain command, allowed here by its confirmation code', async () => {
  const { panel, state } = page(async () => { throw Object.assign(new Error('x'), { code: 'METHOD_NOT_FOUND' }) })
  await panel.handle({ type: 'make', reach: true, control: true })
  assert.equal(state().coded, false); assert.equal(state().error, undefined); assert.equal(state().commands.linux, `curl -fsSL ${site}/install/host.sh | sh`)
})

test('添加电脑: what went wrong in words; the last choice counts', async () => {
  const bad = page(async () => { throw Object.assign(new Error('boom'), { code: 'RATE_LIMITED' }) })
  await bad.panel.handle({ type: 'make', reach: true, control: false }); assert.equal(bad.state().error, '要得太频繁了，过一分钟再来')
  const gates = [], { panel, state } = page(what => new Promise(resolve => gates.push(() => resolve({ code: what.access.devices === '*' ? 'both' : 'reach', expiresAt: 1 }))))
  const first = panel.handle({ type: 'make', reach: true, control: false }), second = panel.handle({ type: 'make', reach: true, control: true })
  await settle(); await settle(); gates[1](); await second; gates[0](); await first
  assert.match(state().made.command, /--code both$/)
})

test('添加电脑: a code for the AIs on it to operate the person\'s computers still gives no vault and no sign-in of the person', async () => {
  const asked = [], { panel } = page(async what => { asked.push(what); return { code: 'k7mp2-9xwq4-hd3nt-c8vre-6jbys', expiresAt: 5 } })
  await panel.handle({ type: 'make', reach: false, control: true })
  assert.deepEqual(asked, [{ access: { preset: 'least', reach: false, vault: 'none', devices: '*', abilities: ['control', 'command', 'files', 'browser', 'services', 'plugins'] } }])
})

test('原生添加电脑：待邮件确认时不显示加入码，批准后才可复制', async () => {
  const id = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f', expiresAt = Date.now() + 600_000
  for (const status of ['allowed', 'denied']) {
    const waiting = Promise.withResolvers(), decision = Promise.withResolvers()
    const { panel, state } = page(() => awaitDeviceApproval({ approvalRequired: true, id, expiresAt }, (method, path) => {
      assert.equal(method, 'GET')
      assert.equal(path, `/api/v1/device/confirmations/${id}?wait=20000`)
      waiting.resolve()
      return decision.promise
    }))
    const making = panel.handle({ type: 'make', reach: true })
    await waiting.promise
    assert.equal(state().busy, true)
    assert.equal(state().made, undefined)
    decision.resolve({ status, ...(status === 'allowed' ? { result: { code: 'k7mp2-9xwq4-hd3nt-c8vre-6jbys', expiresAt } } : {}) })
    await making
    if (status === 'allowed') assert.match(state().made.command, /--code k7mp2-9xwq4-hd3nt-c8vre-6jbys$/)
    else { assert.equal(state().made, undefined); assert.ok(state().error) }
  }
})

test('the unified installer builds both public names, is valid sh, and refuses unknown arguments', { skip: process.platform === 'win32' && 'a POSIX shell' }, async t => {
  const out = mkdtempSync(join(tmpdir(), 'linxiq-agent-installer-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  execFileSync(process.execPath, [new URL('../products/linxiq-computer/agent-cli/build.mjs', import.meta.url).pathname, '--out', out], { stdio: 'pipe' })
  const agent = readFileSync(join(out, 'install.sh'), 'utf8'), host = readFileSync(join(out, 'host.sh'), 'utf8')
  assert.equal(host, agent, '添加电脑 and Agent CLI use the same installer implementation')
  for (const name of ['install.sh', 'host.sh']) {
    const script = join(out, name)
    execFileSync('/bin/sh', ['-n', script])
    assert.throws(() => execFileSync('/bin/sh', [script, '--nonsense'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), error => /不认识的参数：--nonsense/.test(error.stderr))
  }
})
