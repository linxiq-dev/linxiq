/**
 * Someone from outside this computer's account: an organization member (a share of this computer) or an assistance
 * (the device code with its password, or a one-time invite). Either comes with permissions the Server signed for the
 * connection: view or control, files, commands (a terminal) and Agent tools (the computer tool).
 */

/** The screen methods open to such a peer: watching, and controlling when its permissions say so. */
export const FOREIGN_SCREEN_METHODS = new Set([
  'screenOpen', 'screenFrame', 'screenKeepalive', 'screenClose', 'screenHolder', 'screenInputOpen',
  'screenRtcFeatures', 'screenRtcOpen', 'screenRtcCandidate', 'screenRtcKeepalive', 'screenRtcClose',
])

/** The grant a peer came in with, or undefined for a device of this computer's account. */
export function peerGrant(peer) {
  if (peer?.assist) return { kind: 'assist', grantId: peer.assist.grantId, permissions: peer.assist.permissions, assist: peer.assist }
  if (peer?.organization) return { kind: 'organization', grantId: peer.organization.grantId, permissions: peer.organization.permissions, organization: peer.organization }
  return undefined
}

/** Whether a computer connector tool is granted: the computer tool needs Agent tools, files and command their own. */
export function grantedTool(name, permissions) {
  return (name === 'computer' && permissions.agents) || (name === 'files' && permissions.files) || (name === 'command' && permissions.commands)
}

/**
 * The device-host methods open to such a peer: the screen and the granted tools. An assistance's Agent may also end
 * its operator (link.operator, when its plugin closes).
 */
export function foreignMethodAllowed(name, grant) {
  return name.startsWith('deviceTools/screen') || name === 'link.mcp' || (name === 'link.terminal' && grant.permissions.commands === true) || (grant.kind === 'assist' && name === 'link.operator')
}

export function deniedText(grant) {
  return grant?.kind === 'assist' ? '此操作超出本次协助的权限' : '此操作超出组织共享权限'
}
