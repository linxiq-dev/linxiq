import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolatedCommand, probeScriptPermissions, runIsolatedScript } from '../products/linxiq-computer/script-sandbox.js'
import { approvedScriptShape } from '../products/linxiq-browser/src/flow-script.js'
import { checkFlow } from '../products/linxiq-browser/src/flow.js'

const available = process.platform === 'darwin' || process.allowedNodeEnvironmentFlags.has('--allow-net')

test('the same child launch denies read, write, fork, workers and raw networking', { skip: !available }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-script-fixture-'))
  const read = join(dir, 'read.txt'), write = join(dir, 'write.txt')
  writeFileSync(read, 'fixture')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let connected = false
  const socket = createServer(client => { connected = true; client.destroy() }).listen(0, '127.0.0.1')
  await once(socket, 'listening')
  t.after(() => socket.close())
  assert.deepEqual(await probeScriptPermissions({ read, write, port: socket.address().port }),
    { read: false, write: false, child: false, worker: false, net: false })
  assert.equal(existsSync(write), false)
  assert.equal(connected, false)
})

// Windows and Linux have no macOS sandbox: Node's permission model alone (Node 25 and later, which linxiq ships) must
// hold. Run where the test runs on such a Node (the client's tests under Node 26).
test('without the macOS sandbox, the permission model alone denies read, write, fork, workers and networking', { skip: !process.allowedNodeEnvironmentFlags.has('--allow-net') }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-script-fixture-'))
  const read = join(dir, 'read.txt'), write = join(dir, 'write.txt')
  writeFileSync(read, 'fixture')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let connected = false
  const socket = createServer(client => { connected = true; client.destroy() }).listen(0, '127.0.0.1')
  await once(socket, 'listening')
  t.after(() => socket.close())
  assert.deepEqual(await probeScriptPermissions({ read, write, port: socket.address().port, platform: 'win32' }),
    { read: false, write: false, child: false, worker: false, net: false })
  assert.equal(existsSync(write), false)
  assert.equal(connected, false)
})

test('a Node without network permissions refuses to run scripts off a Mac; a Mac adds its sandbox', () => {
  const old = new Set(['--permission'])
  assert.throws(() => isolatedCommand({ platform: 'win32', flags: old }), /Node 25/)
  assert.equal(isolatedCommand({ platform: 'win32', flags: new Set(['--allow-net']), node: 'node.exe' })[0], 'node.exe')
  assert.ok(!isolatedCommand({ platform: 'win32', flags: new Set(['--allow-net']), node: 'node.exe' })[1].includes('--allow-net'))
  assert.equal(isolatedCommand({ platform: 'darwin', flags: old, node: 'node' })[0], '/usr/bin/sandbox-exec')
})

test('script loops work through a fixed browser bridge without Node or host callbacks', { skip: !available }, async () => {
  const seen = []
  const result = await runIsolatedScript({ code: 'async ({page, params}) => { const out = []; for (let i = 0; i < params.count; i++) out.push(await page.title()); return [out, typeof process, typeof fetch]; }',
    params: { count: 3 }, dispatch: async message => { seen.push(message.method); return '演示页' } })
  assert.deepEqual(result, [['演示页', '演示页', '演示页'], 'undefined', 'undefined'])
  assert.deepEqual(seen, ['title', 'title', 'title'])
  // The line ends of a web page, given to the script and read by it.
  assert.deepEqual(await runIsolatedScript({ code: 'async ({page, params}) => [params.said, await page.title()]', params: { said: '一\u2028二' }, timeoutMs: 5000, dispatch: async () => '上\u2029下' }), ['一\u2028二', '上\u2029下'])
  await assert.rejects(runIsolatedScript({ code: 'async () => { while (true) {} }', timeoutMs: 400 }), /运行超时/)
  await assert.rejects(runIsolatedScript({ code: 'async () => "x".repeat(40000)', timeoutMs: 3000 }), /未能完成|超过上限/)
})

test('full script format keeps original source and marks only possible writes', () => {
  const draft = code => checkFlow({ name: '执行脚本', sites: ['example.test'],
    steps: [{ action: 'open', url: 'https://example.test/' }, { action: 'script', engine: 'playwright', code }] })
  assert.equal(draft('return await page.title()').steps[1].irreversible, undefined)
  const code = 'async ({page}) => { await page.getByRole("button", {name:"显示"}).click(); return true; }'
  assert.equal(draft(code).steps[1].irreversible, true)
  assert.equal(draft(code).steps[1].code, code)
  assert.equal(approvedScriptShape('page', 'document.querySelector("button").click()').readonly, false)
  assert.throws(() => approvedScriptShape('playwright', 'async () => import("node:fs")'))
})
