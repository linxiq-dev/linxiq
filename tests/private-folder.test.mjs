import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { privateFolder } from '../products/linxiq-computer/private-folder.js'

test('the folder is closed to others before anything is in it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-private-')), folder = join(root, 'residents'), ran = []
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await privateFolder(folder, { service: true, icacls: 'icacls', run: async (...args) => { ran.push(args.slice(0, 2)) } })
  assert.deepEqual(ran, [['icacls', [folder, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F']]])
  assert.equal(existsSync(folder), true)
})
