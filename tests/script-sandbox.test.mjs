import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeScriptPermissions, runIsolatedScript } from '../products/linxiq-computer/script-sandbox.js'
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

test('script loops work through a fixed browser bridge without Node or host callbacks', { skip: !available }, async () => {
  const seen = []
  const result = await runIsolatedScript({ code: 'async ({page, params}) => { const out = []; for (let i = 0; i < params.count; i++) out.push(await page.title()); return [out, typeof process, typeof fetch]; }',
    params: { count: 3 }, dispatch: async message => { seen.push(message.method); return '演示页' } })
  assert.deepEqual(result, [['演示页', '演示页', '演示页'], 'undefined', 'undefined'])
  assert.deepEqual(seen, ['title', 'title', 'title'])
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
