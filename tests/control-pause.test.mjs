import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerControl } from '../products/linxiq-computer/control.js'

test('a pause is kept before plugins are stopped, and they stop also when it cannot be kept', async t => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-pause-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const did = []
  let full = false
  const control = new OwnerControl({ home, settings: {}, runtime: () => null, writeSettings: settings => { did.push(`kept ${settings.paused}`); if (full) throw new Error('disk full') } })
  control.pluginsChanged = async () => { did.push('stopping'); await new Promise(resolve => setTimeout(resolve, 20)); did.push('stopped') }
  await control.handle('pause', { paused: true })
  assert.deepEqual(did, ['kept true', 'stopping', 'stopped'])
  full = true
  await assert.rejects(control.handle('pause', { paused: true }), /disk full/)
  assert.deepEqual(did.slice(3), ['kept true', 'stopping', 'stopped'])
})
