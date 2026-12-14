import assert from 'node:assert/strict'
import test from 'node:test'
import { bringAgentWindowHere, profileBrowserPid } from '../products/linxiq-computer/browser-foreground.js'

const folder = '/example/Agent Browser'
const rows = `101 /Browser --user-data-dir=${folder} --no-first-run
102 /Browser --user-data-dir=${folder}-other
103 /Browser --type=renderer --user-data-dir=${folder}`
const request = { platform: 'darwin', profile: { id: 'agent-aabbcc' }, folder, binary: '/example/view',
  bounds: { left: 20, top: 30, width: 720, height: 520 } }

test('browser handoff only moves the exact Agent-profile process and window bounds', async () => {
  assert.equal(profileBrowserPid(rows, folder), 101)
  assert.equal(profileBrowserPid(rows + `\n105 /Browser --user-data-dir=${folder}`, folder), undefined)
  const sent = []
  const exec = async (file, args) => { sent.push([file, args]); return rows }
  assert.equal(await bringAgentWindowHere({ ...request, exec }), true)
  assert.deepEqual(sent[1], ['/example/view', ['move-browser-window', '101', '20', '30', '720', '520']])
  assert.equal(await bringAgentWindowHere({ ...request, profile: { id: 'default' }, exec }), false)
  assert.equal(sent.length, 2)
})

test('an unavailable native Spaces operation leaves the window for the person to find', async () => {
  const exec = async file => { if (file !== '/bin/ps') throw new Error('unavailable'); return rows }
  assert.equal(await bringAgentWindowHere({ ...request, exec }), false)
})
