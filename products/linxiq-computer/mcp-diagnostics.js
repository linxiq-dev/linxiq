// Bounded diagnostic metadata. Do not copy exception messages, remote data,
// identity, input/output, arbitrary error codes or user-supplied MCP IDs into logs.
import { createHash } from 'node:crypto'
const KNOWN_CODES = new Set((
  'INVALID_MESSAGE UNSUPPORTED_VERSION CAPABILITY_NOT_SUPPORTED METHOD_NOT_FOUND METHOD_NOT_ALLOWED REQUEST_CONFLICT FRAME_TOO_LARGE RATE_LIMITED ' +
  'AUTH_REQUIRED AUTH_INVALID ACCOUNT_AUTH_REQUIRED TOKEN_EXPIRED DEVICE_NOT_FOUND DEVICE_REVOKED DEVICE_OWNERSHIP_REQUIRED MEMBERSHIP_REQUIRED ORGANIZATION_ACCESS_REVOKED ASSIST_ENDED PEER_IDENTITY_MISMATCH ' +
  'HOST_REGISTRATION_CODE_NOT_FOUND HOST_REGISTRATION_CODE_EXPIRED HOST_REGISTRATION_CODE_CONSUMED ' +
  'HOST_OFFLINE CONNECTION_NOT_FOUND CONNECTION_FAILED CONNECTION_REPLACED P2P_FAILED TURN_UNAVAILABLE RELAY_UNAVAILABLE SLOW_CONSUMER SECURE_CHANNEL_FAILED ' +
  'HARNESS_UNAVAILABLE HARNESS_VERSION_INCOMPATIBLE RESPONSE_TOO_LARGE SESSION_NOT_FOUND SESSION_NOT_READY AGENT_BUSY PERMISSION_DENIED PERMISSION_NOT_PENDING RPC_TIMEOUT FULL_RESYNC_REQUIRED INTERNAL_ERROR ' +
  'AGENT_NOT_SIGNED_IN ACCOUNT_NOT_SIGNED_IN DEVICE_NAME_CONFLICT DEVICE_NAME_AMBIGUOUS DEVICE_AMBIGUOUS DEVICE_OFFLINE INVALID_ARGUMENT INVALID_ARGUMENTS SERVER_CREDENTIALS_BUSY SERVER_NOT_CONFIGURED ' +
  'MAY_HAVE_RUN NOT_SENT CONNECTION_BROKE CONNECTION_CLOSED TRANSPORT_CLOSED CLIENT_CLOSED RPC_ABORTED NO_SESSION LINXIQ_HERE_GONE LINXIQ_OWN_UI BROWSER_TIMEOUT BROWSER_GONE BROWSER_NOT_CONNECTED PAUSED ENDED_BY_OWNER ' +
  // Exact first-party plugin runner/host and service-directory/deadline codes. No prefix wildcard.
  'PLUGIN_APPROVAL_REQUIRED PLUGIN_SCOPE_CHANGED PLUGIN_PAUSED PLUGIN_UNAVAILABLE PLUGIN_TIMEOUT ' +
  'PLUGIN_LEASE_INVALID PLUGIN_LEASE_MISMATCH PLUGIN_LEASE_EXPIRED PLUGIN_LEASE_REVOKED PRO_PLAN_REQUIRED PLUGIN_NOT_FOUND ' +
  'SERVICE_DIRECTORY_CHANGED SERVICE_TARGET_AMBIGUOUS SERVICE_CALL_TIMEOUT ' +
  'REQUEST_RESULT_EXPIRED REQUEST_ID_CONFLICT COMMAND_NOT_STARTED DIRECTORY_TIMEOUT DIRECTORY_INVALIDATED DIRECTORY_UNAVAILABLE TEAM_ACCESS_DENIED DEVICE_INBOUND_DENIED CHANNEL_CONCURRENCY_LIMIT SERVICE_TARGET_UNKNOWN SERVICE_DIRECT_DENIED SERVICE_DIRECT_UNAVAILABLE SERVICE_DIRECT_DIRECTORY_UNAVAILABLE ACCOUNT_APPROVAL_DENIED ACCOUNT_APPROVAL_EXPIRED DEVICE_LOGIN_CONSUMED DEVICE_LOGIN_EXPIRED DEVICE_LOGIN_REJECTED DEVICE_PROOF_UNAVAILABLE ENROLL_TOKEN_INVALID IDENTITY_INVALID VAULT_DOWNGRADE CANCELLED TIMEOUT ETIMEDOUT ECONNRESET ECONNREFUSED EPIPE ENOTFOUND EAI_AGAIN ENETUNREACH'
).trim().split(/\s+/))
export function safeMcpCode(error) {
  if (KNOWN_CODES.has(error?.code)) return error.code
  if (error?.name === 'AbortError') return 'RPC_ABORTED'
  if (error?.name === 'TimeoutError') return 'RPC_TIMEOUT'
  if (error?.code !== undefined) return 'UNKNOWN_ERROR_CODE'
  return 'UNCLASSIFIED_ERROR'
}
export function mcpErrorDetails(error, { phase='tool-call', requestTag, notDispatched=false }={}) {
  return { code: safeMcpCode(error), phase, ...(requestTag ? { requestTag } : {}), ...(notDispatched ? { sent:false } : {}) }
}
export function mcpDiagnostic(requestId, toolName, emit) {
  const requestTag = createHash('sha256').update(requestId).digest('hex').slice(0,16)
  const tool = ['link_files','link_command','link_computer','link_browser','link_services'].includes(toolName) ? toolName : 'other'
  let phase = 'tool-call', notDispatched = false
  const began = performance.now()
  let usedRequestId = false
  const report = (outcome, error) => {
    try { emit({ requestTag, tool, phase, outcome, elapsedMs:Math.round(performance.now()-began),
      ...(error ? { code:safeMcpCode(error) } : {}), ...(notDispatched ? { sent:false } : {}) }) } catch {}
  }
  return {
    requestTag,
    // Keep exactly one generated requestId for the first actual business call.
    // Copies / browser compounds may have multiple different subrequests and
    // must not share an idempotency key.
    nextRequestId(factory) { if (usedRequestId) return factory(); usedRequestId=true; return requestId },
    async step(label, run, beforeDispatch=false) {
      phase=label; notDispatched=beforeDispatch; report('started')
      const result=await run()
      report(result?.isError === true ? 'returned-error' : 'returned')
      return result
    },
    setPhase(label) { phase=label; notDispatched=false },
    failure(error) { report('failed', error); return mcpErrorDetails(error,{phase,requestTag,notDispatched}) },
  }
}
