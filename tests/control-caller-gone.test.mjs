import assert from 'node:assert/strict'
import test from 'node:test'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerControl } from '../products/linxiq-computer/control.js'

// An Agent's process that goes while linxiq still answers it (its pipe closed: EPIPE on the reply) must not end
// linxiq: readline passes its input's errors on, and nobody listened (12-13, linxiq restarted under an Agent's test).
test('控制管道：调用方在回复前断开，灵栖不崩', { skip: process.platform === 'win32' && 'unix socket paths' }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'lx-caller-gone-'))
  const control = new OwnerControl({ home: base, settings: {}, runtime: () => null })
  control.audit = () => {}
  let answered
  const asked = new Promise(resolve => { answered = resolve })
  control.conventions = { conventions: async () => { answered(); await new Promise(resolve => setTimeout(resolve, 300)); return { entries: Array.from({ length: 2000 }, (_, i) => ({ id: `e${i}`, text: 'x'.repeat(200) })) } } }
  await control.start()
  t.after(() => { control.server?.close(); rmSync(base, { recursive: true, force: true }) })
  let crashed
  const watch = error => { crashed = error }
  process.on('uncaughtException', watch)
  t.after(() => process.off('uncaughtException', watch))
  // The write that fails as the caller's end closes: the socket says EPIPE (as afterWriteDispatched did).
  control.server.on('connection', socket => setTimeout(() => socket.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' })), 50))
  for (let round = 0; round < 5; round++) {
    const socket = connect(join(base, 'control.sock'))
    await new Promise(resolve => socket.once('connect', resolve))
    socket.write(JSON.stringify({ id: round, method: 'conventions', params: {} }) + '\n')
    await asked
    socket.destroy()
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  assert.equal(crashed, undefined, String(crashed))
  // And it still answers the next caller.
  const socket = connect(join(base, 'control.sock'))
  const reply = await new Promise(resolve => { let data = ''; socket.on('data', chunk => { data += chunk; if (data.includes('\n')) resolve(JSON.parse(data.split('\n')[0])) }); socket.once('connect', () => socket.write(JSON.stringify({ id: 9, method: 'conventions', params: {} }) + '\n')) })
  socket.destroy()
  assert.equal(reply.result.entries.length, 2000)
})
