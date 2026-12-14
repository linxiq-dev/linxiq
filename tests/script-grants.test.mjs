import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScriptGrants } from '../products/linxiq-computer/script-grants.js'
import { createBrowsersPage } from '../products/linxiq-computer/browsers-window.js'

test('a script grant is kept with who allowed it, listed, and revoked by the person: asked again after', () => {
  const home = mkdtempSync(join(tmpdir(), 'script-grants-'))
  try {
    const audit = []
    const grants = createScriptGrants({ home, now: () => '2026-12-14T21:30:00.000Z', audit: entry => audit.push(entry) })
    assert.equal(grants.has('Claude Code', 'example.com'), false)
    grants.add('Claude Code', 'example.com', '网页')
    grants.add('Codex', 'github.com')
    assert.equal(grants.has('Claude Code', 'example.com'), true)
    assert.equal(grants.has('Claude Code', 'github.com'), false, 'per Agent and site')
    assert.deepEqual(grants.list(), [
      { agent: 'Claude Code', host: 'example.com', at: '2026-12-14T21:30:00.000Z', by: '网页' },
      { agent: 'Codex', host: 'github.com', at: '2026-12-14T21:30:00.000Z' }])
    if (process.platform !== 'win32') assert.equal(statSync(grants.file).mode & 0o777, 0o600)
    grants.revoke('Claude Code', 'example.com')
    assert.equal(grants.has('Claude Code', 'example.com'), false, 'asked again next time')
    assert.equal(grants.has('Codex', 'github.com'), true, 'the others stay')
    assert.throws(() => grants.revoke('Claude Code', 'example.com'), /没有这项脚本授权/)
    assert.deepEqual(audit.map(entry => entry.event), ['script-granted', 'script-granted', 'script-revoked'])
    // The same grant again replaces the old one (no duplicates).
    grants.add('Codex', 'github.com', '网页')
    assert.equal(grants.list().filter(grant => grant.agent === 'Codex').length, 1)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('a grants file written before (no by, a stray entry) still reads', () => {
  const home = mkdtempSync(join(tmpdir(), 'script-grants-'))
  try {
    writeFileSync(join(home, 'script-grants.json'), JSON.stringify({ version: 1, grants: [{ agent: 'Codex', host: 'example.com', at: '2026-12-01T00:00:00.000Z' }, { nope: true }] }))
    const grants = createScriptGrants({ home })
    assert.deepEqual(grants.list(), [{ agent: 'Codex', host: 'example.com', at: '2026-12-01T00:00:00.000Z' }])
    assert.equal(grants.has('Codex', 'example.com'), true)
    grants.revoke('Codex', 'example.com')
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'script-grants.json'), 'utf8')).grants, [])
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('the 浏览器管理 page lists the grants and revokes one on 收回', async () => {
  let grants = [{ agent: 'Claude Code', host: 'example.com', at: '2026-12-14T21:30:00.000Z' }]
  const revoked = []
  const page = createBrowsersPage({ list: () => ({ browsers: [], shipped: '0.10.23', agentBrowsers: [], scriptGrants: grants }), install: async () => ({}),
    scripts: { revoke: (agent, host) => { revoked.push([agent, host]); grants = grants.filter(grant => grant.agent !== agent || grant.host !== host) } } })
  const sent = []
  const view = page.open(message => sent.push(message))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(sent.at(-1).scriptGrants, grants)
  await view.handle({ type: 'script-revoke', agent: 'Claude Code', host: 'example.com' })
  assert.deepEqual(revoked, [['Claude Code', 'example.com']])
  assert.deepEqual(sent.at(-1).scriptGrants, [])
  assert.match(sent.at(-1).notice, /已收回/)
  await view.handle({ type: 'script-revoke', agent: 'Claude Code', host: 'example.com' })
  assert.equal(revoked.length, 2, 'asked through to the grants, which say there is none')
})
