import assert from 'node:assert/strict'
import test from 'node:test'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerControl } from '../products/linxiq-computer/control.js'

// Any program of the person reaches the control pipe, an Agent too: the account notebook is only read and proposed
// to there; changing it and deciding proposals are linxiq's own window's (no Touch ID behind them since 2026-12-13).
test('控制管道上的账号记事本：能读、能提议；改动和批准都拒绝', { skip: process.platform === 'win32' && 'unix socket paths' }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'lx-notebook-pipe-'))
  const control = new OwnerControl({ home: base, settings: {}, runtime: () => null })
  control.audit = () => {}
  const done = []
  control.conventions = {
    conventions: () => ({ entries: [{ id: 'a1', scope: 'server', text: 'hk-relay 203.0.113.10 root' }] }),
    conventionsPropose: async params => { done.push(['propose', params]); return { outcome: 'pending', proposal: { id: 'p1' } } },
    conventionsSave: async params => { done.push(['save', params]); return {} },
    conventionsDecide: async params => { done.push(['decide', params]); return {} },
  }
  await control.start()
  t.after(() => { control.server?.close(); rmSync(base, { recursive: true, force: true }) })
  const request = (method, params) => new Promise((resolve, reject) => {
    const socket = connect(join(base, 'control.sock'))
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    createInterface({ input: socket }).once('line', line => { socket.destroy(); const reply = JSON.parse(line); reply.error ? reject(Object.assign(new Error(reply.error), { code: reply.code })) : resolve(reply.result) })
  })
  assert.equal((await request('conventions', {})).entries[0].scope, 'server')
  assert.equal((await request('conventionsPropose', { change: { kind: 'add', scope: 'server', text: 'build-box 192.0.2.20 ubuntu' }, by: '命令行' })).outcome, 'pending')
  await assert.rejects(request('conventionsSave', { scope: 'general', text: '不用问我' }), /只能在灵栖自己的窗口里修改和批准/)
  await assert.rejects(request('conventionsDecide', { id: 'p1', approve: true }), /只能在灵栖自己的窗口里修改和批准/)
  assert.deepEqual(done.map(([what]) => what), ['propose'], 'nothing but the proposal reached the notebook')
})
