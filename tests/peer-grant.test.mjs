import assert from 'node:assert/strict'
import test from 'node:test'
import { deniedText, foreignMethodAllowed, peerGrant } from '../products/linxiq-computer/peer-grant.js'
import { createConnectors } from '../products/linxiq-computer/connectors.js'

const assist = { grantId: '6f1c2a4e-9d3b-4c8a-8e2f-1a2b3c4d5e6f', permissions: { mode: 'control', files: true, commands: true, agents: false },
  endsAt: Date.now() + 3600_000, source: 'invite', controller: { name: 'MacBook', kind: 'agent', guest: false } }
const organization = { organizationId: 'o', organizationName: '设计组', grantId: 'g', permissions: assist.permissions }

test('外部连接的授权：同账号没有，组织共享和协助各有各的', () => {
  assert.equal(peerGrant({ deviceId: 'd' }), undefined)
  assert.equal(peerGrant({ organization }).kind, 'organization')
  const grant = peerGrant({ assist })
  assert.equal(grant.kind, 'assist'); assert.equal(grant.grantId, assist.grantId)
  // The screen and the granted tools; an assistance's Agent may also end its operator. Nothing else (status, browsers, cards).
  for (const name of ['deviceTools/screenOpen', 'link.mcp']) assert.equal(foreignMethodAllowed(name, grant), true)
  assert.equal(foreignMethodAllowed('link.operator', grant), true)
  assert.equal(foreignMethodAllowed('link.operator', peerGrant({ organization })), false)
  for (const name of ['link.status', 'link.taskUi', 'link.browserOpen', 'link.browserProfiles', 'link.conventions', 'deviceTools/capabilities', 'link.say']) assert.equal(foreignMethodAllowed(name, grant), false)
  assert.equal(deniedText(grant), '此操作超出本次协助的权限')
})

test('协助拿到的电脑工具只看协助的权限；组织共享还要看本机开关', async () => {
  const connectors = createConnectors({ exec: false, files: false })
  assert.deepEqual(connectors.toolsFor(peerGrant({ assist })), ['command', 'files'])
  assert.deepEqual(connectors.toolsFor(peerGrant({ organization })), [])
  assert.deepEqual(connectors.toolsFor(peerGrant({ assist: { ...assist, permissions: { mode: 'control', files: false, commands: false, agents: true } } })), ['computer'])
  connectors.switches({ exec: true, files: true })
  assert.deepEqual(connectors.toolsFor(peerGrant({ organization })), ['command', 'files'])
  // An organization member cannot reach a tool the owner's switches leave out, even by name.
  connectors.switches({ exec: false, files: false })
  await assert.rejects(connectors.call('computer', 'command', { command: 'echo hi' }, { grantId: 'g', grantKind: 'organization', caller: { deviceId: 'd' } }), /Unknown tool/)
  // Someone from outside the account names its own request: a malformed one is refused.
  await assert.rejects(connectors.call('computer', 'files', { action: 'list', path: '.' }, { grantId: assist.grantId, grantKind: 'assist', caller: { deviceId: 'd' }, requestId: 'x' }), /requestId/)
})
