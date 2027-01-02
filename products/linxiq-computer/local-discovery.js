/**
 * Read-only eligibility for local MCP schema discovery. The owner and the registered
 * controller must both still be authorized; actual operations retain the remote guard.
 */
export function localDiscoveryId({ hostId, settings, runtime, link, control, busy = false, guest = false }) {
  if (!hostId || !runtime || !settings?.server || settings.pendingLogout || guest || busy || control?.paused) return undefined
  try {
    const host = runtime.hostStatus()
    const controller = link?.status?.()
    if (!host.online || host.authorized !== true || host.accountRequired ||
        typeof host.deviceId !== 'string' || !host.deviceId || host.endpointId !== hostId || runtime.currentIdentity().deviceId !== hostId ||
        !host.account || !controller?.signedIn || !controller.identityReady || !controller.deviceId ||
        !controller.serverUrl || new URL(controller.serverUrl).href !== new URL(settings.server).href ||
        typeof control?.check !== 'function') return undefined
    // During account changes, do not trust an old controller/host or a stale settings identity.
    if (settings.account && String(settings.account).trim().toLowerCase() !== String(host.account).trim().toLowerCase()) return undefined
    if (controller.account && String(controller.account).trim().toLowerCase() !== String(host.account).trim().toLowerCase()) return undefined
    control.check({ deviceId: controller.deviceId }) // real signed-in controller ID; preserve owner disconnect.
    return host.deviceId
  } catch { return undefined }
}

/** Require membership in the signed-in controller's own current device directory. */
export function hasLocalDirectoryRow(rows, deviceId, endpointId = deviceId) {
  return Boolean(deviceId && Array.isArray(rows) && rows.some(row =>
    row.deviceId === deviceId && (row.endpointId === endpointId || (endpointId === deviceId && row.endpointId === undefined)) && row.online === true && !row.harnessVersion && !row.organizationShare && !row.assistGrant))
}


/** A transient catalogue miss must not turn a verified local schema probe into an encrypted self-connection. */
export async function admitLocalSchema({ deviceId, current, listed, endpointId, currentEndpoint = () => endpointId, background = false }) {
  if (!deviceId || deviceId !== current()) return false
  const rows = await Promise.resolve().then(listed).catch(() => null)
  if (deviceId === current() && endpointId === currentEndpoint() && hasLocalDirectoryRow(rows, deviceId, endpointId)) return true
  if (background) throw Object.assign(new Error('Local schema discovery temporarily unavailable'), { code: 'LOCAL_SCHEMA_UNAVAILABLE' })
  return false
}
