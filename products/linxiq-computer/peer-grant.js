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

/** Who of an assistance may do what now (assist-guests.js); until that is there, what the link was signed with. */
let guests
export function assistGuestsAre(found) { guests = found }

// The device host passes the connection's own lifetime signal to the Agent runtime. Never take a grant from RPC parameters.
const companyPeers = new WeakMap()
export const companyPeer = signal => companyPeers.get(signal)
const companyActions = new Set(['describe', 'start', 'send', 'stop', 'sessions'])

/** The grant a peer came in with, or undefined for a device of this computer's account. */
export function peerGrant(peer) {
  if (peer?.assist) return { kind: 'assist', grantId: peer.assist.grantId, permissions: guests?.permissions(peer) ?? peer.assist.permissions, admitted: guests?.admitted(peer) ?? true, assist: peer.assist }
  if (peer?.organization) {
    const grant = { kind: 'organization', grantId: peer.organization.grantId, permissions: peer.organization.permissions, organization: peer.organization }
    if (peer.signal && grant.permissions.company) companyPeers.set(peer.signal, { grant, device: peer.deviceId })
    return grant
  }
  return undefined
}

/** Whether a computer connector tool is granted: the computer tool needs Agent tools, files and command their own. Who may
 *  work here in an assistance may also draw; a share is for work, not for somebody else's screen. */
export function grantedTool(name, permissions, kind) {
  return (name === 'computer' && permissions.agents) || (name === 'canvas' && kind === 'assist' && permissions.agents) || (name === 'files' && permissions.files) || (name === 'command' && permissions.commands)
}

/**
 * The device-host methods open to such a peer: the screen and the granted tools. An assistance's Agent may also end
 * its operator (link.operator, when its plugin closes), and everybody of it may ask for more and talk (link.assist): that
 * is all an Agent may which the person here did not let in.
 */
export function foreignMethodAllowed(name, grant, params) {
  if (grant.kind === 'assist' && name === 'link.assist') return true
  if (grant.admitted === false) return false
  if (name === 'link.agents') return grant.kind === 'organization' && !!grant.permissions.company && (params === undefined || companyActions.has(params?.action))
  if (grant.permissions.mode === 'off') return false
  return name.startsWith('deviceTools/screen') || name === 'link.mcp' || (name === 'link.terminal' && grant.permissions.commands === true) || (grant.kind === 'assist' && name === 'link.operator')
}

export function deniedText(grant) {
  return grant?.kind === 'assist' ? '此操作超出本次协助的权限' : '此操作超出组织共享权限'
}
