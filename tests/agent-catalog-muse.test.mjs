import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AGENTS, installedAgents } from '../products/linxiq-computer/agent-runtime/catalog.js'
import { createAgentRuntime } from '../products/linxiq-computer/agent-runtime/client.js'

test('catalog registers Muse ACP with full mode and discovers muse-acp on PATH', t => {
  const muse = AGENTS.find(entry => entry.id === 'muse')
  assert.ok(muse, 'AGENTS should include muse')
  assert.equal(muse.name, 'Muse')
  assert.equal(muse.command, 'muse-acp')
  assert.deepEqual(muse.args, [])
  assert.deepEqual(muse.modes, { read: 'read-only', ask: 'ask', edit: 'auto-l1', full: 'auto-l1' })

  const bin = mkdtempSync(join(tmpdir(), 'lx-muse-bin-'))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  const exe = join(bin, process.platform === 'win32' ? 'muse-acp.cmd' : 'muse-acp')
  writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })

  const found = installedAgents({ env: { PATH: bin }, home: bin, agents: [muse] })
  assert.equal(found.length, 1)
  assert.equal(found[0].id, 'muse')
  assert.equal(found[0].command, exe)
})

test('agent runtime client advertises full access for Muse', async () => {
  const seen = []
  const runtime = createAgentRuntime({
    home: () => tmpdir(),
    version: 'test',
    limit: () => 'full',
    ask: async (_home, action, params) => {
      seen.push({ action, params })
      if (action === 'agents') return { agents: [{ id: 'muse', name: 'Muse' }] }
      if (action === 'sessions') return { sessions: [] }
      return { session: { id: 's1', state: 'running', asks: [] } }
    },
  })
  const listed = await runtime.handle({ action: 'agents' })
  assert.equal(listed.limit, 'full')
  assert.deepEqual(listed.agents, [{ id: 'muse', name: 'Muse' }])

  await runtime.handle({
    action: 'start',
    agent: 'muse',
    cwd: tmpdir(),
    task: 'deliver report',
    access: 'full',
  })
  runtime.close()
  const startCall = seen.find(item => item.action === 'start')
  assert.equal(startCall.params.access, 'full')
})
