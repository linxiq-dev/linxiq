/**
 * The controller side of linxiq without DSH: this computer signs in to the account as a client,
 * lists the account's devices and calls their connectors end to end (the same `link.mcp` method the
 * DSH device tools use). The command line uses it directly; a local MCP front for other Agents
 * builds on it (docs/device-connectors.md, 9.3).
 */
import { randomUUID } from 'node:crypto'
import { ClientModeRuntime, ClientServerApi, IdentityStore, loadNodeRtcFactory, ServerCredentialStore, serverStorageDirectory } from 'linxiq-remote'

// Room for direct WebRTC (12 s) and TURN (8 s) before the relay (core/shared/remote-hub.js).
const CONNECT_TIMEOUT_MS = 45_000
const CALL_TIMEOUT_MS = 120_000
const MAX_CALL_TIMEOUT_MS = 3_660_000

/**
 * How long to wait for a device's answer: two minutes, or longer for a call that names its own time (a
 * command's timeoutMs, up to the hour a device allows) plus a margin for the trip.
 */
export function callTimeoutMs(params) {
  const own = params?.arguments?.timeoutMs
  return Number.isSafeInteger(own) && own > 0 ? Math.min(MAX_CALL_TIMEOUT_MS, Math.max(CALL_TIMEOUT_MS, own + 30_000)) : CALL_TIMEOUT_MS
}
const DEVICE_LIST_TTL_MS = 15_000
/** How long the device list waits for one device to describe itself (its connection keeps opening behind). */
const DESCRIBE_TIMEOUT_MS = 6_000

function createDeviceClient(config, identities, api, logger) {
  return new ClientModeRuntime(config, identities, api, logger, {
    interpretDescription: capabilities => capabilities.has('device.host.v1') ? { deviceHost: true } : {},
    rtcFactoryProvider: options => loadNodeRtcFactory({ ...options, nativeNodeHint: process.env.DSH_REMOTE_NODE }),
  })
}

export class LinkController {
  /** @param {{ home: string, server: string, name: string, logger: object, connectionSource?: import('@local/remote-protocol').ConnectionSource, createRuntime?: typeof createDeviceClient }} options */
  constructor({ home, server, name, logger, connectionSource = 'linxiq', createRuntime = createDeviceClient }) {
    this.home = home
    const directory = serverStorageDirectory(`${home}/remote`, server, 'client')
    this.api = new ClientServerApi(server, new ServerCredentialStore(directory), fetch, true)
    this.api.connectionSource = connectionSource
    this.runtime = createRuntime({
      enabled: true, serverUrl: server, deviceName: name, forceRelay: process.env.LINXIQ_FORCE_RELAY === '1', rotatePinnedPeerKey: false, logLevel: 'info',
      reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 30_000, jitter: 0.2 }, hostControl: { enabled: false },
    }, new IdentityStore({ directory }), this.api, logger)
    this.connections = new Map()
    this.name = name
  }

  async start() { await this.runtime.start() }
  signIn(email, password) { return this.runtime.signIn(email, password) }
  status() { return this.runtime.status() }

  /** The account's devices; with `describe`, each online device host's connectors too. */
  async devices({ describe = false } = {}) {
    const devices = await this.listed()
    if (!describe) return devices
    return Promise.all(devices.map(async device => {
      // DSH Hosts report their Harness version and are not connector runtimes; skip connecting to them.
      if (!device.online || device.harnessVersion || device.deviceId === this.runtime.status()?.deviceId) return device
      // One slow device (a relay-only network) must not hold the whole list: it is described when it answers.
      let timer
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The device did not describe itself in time')), DESCRIBE_TIMEOUT_MS) })
      try { return { ...device, describe: await Promise.race([this.connect(device.deviceId).then(remote => remote.client.rpc('harness.transport.describe', {}, undefined, { timeoutMs: DESCRIBE_TIMEOUT_MS })), late]) } }
      catch (error) { return { ...device, describeError: error.message } }
      finally { clearTimeout(timer) }
    }))
  }

  /** The account's devices, at most one Server request per 15 s (the Server rate-limits the list). */
  async listed() {
    if (!this.cache || Date.now() - this.cache.at > DEVICE_LIST_TTL_MS) this.cache = { at: Date.now(), devices: await this.runtime.devices() }
    return this.cache.devices
  }

  async resolve(nameOrId) {
    const devices = await this.listed()
    let found = devices.filter(device => device.deviceId === nameOrId || device.endpointId === nameOrId || device.name === nameOrId)
    // A DSH Host often shares the computer's name with its linxiq runtime; the runtime is the one meant here.
    if (found.length > 1) { const runtimes = found.filter(device => !device.harnessVersion && device.online); if (runtimes.length === 1) found = runtimes }
    if (found.length !== 1) {
      if (found.length) throw new Error(`"${nameOrId}" names ${found.length} devices; use the device ID: ${found.map(device => device.deviceId).join(', ')}`)
      const names = devices.filter(device => !device.harnessVersion).map(device => `${device.name}${device.online ? '' : ' (offline)'}`)
      throw new Error(`No device "${nameOrId}" in this account${names.length ? `. Devices: ${names.join(', ')}` : ''}`)
    }
    return found[0]
  }

  /** One encrypted connection per device; concurrent callers share the one being opened. */
  connect(deviceId) {
    let pending = this.connections.get(deviceId)
    if (!pending) {
      pending = this.open(deviceId)
      this.connections.set(deviceId, pending)
      pending.catch(() => { if (this.connections.get(deviceId) === pending) this.connections.delete(deviceId) })
    }
    return pending
  }

  async open(deviceId) {
    try { return await this.runtime.connection.connect(deviceId, AbortSignal.timeout(CONNECT_TIMEOUT_MS)) }
    catch (error) {
      // A Server request can fail on a flaky network; one more attempt before giving up.
      if (error?.retryable !== true && !/CONNECTION_FAILED|Server request failed/.test(String(error?.code ?? error?.message))) throw error
      return this.runtime.connection.connect(deviceId, AbortSignal.timeout(CONNECT_TIMEOUT_MS))
    }
  }

  drop(deviceId) {
    const pending = this.connections.get(deviceId)
    this.connections.delete(deviceId)
    void pending?.then(remote => remote.client.close()).catch(() => {})
  }

  /**
   * Send one MCP request to a device's connector and return its result (throws on a JSON-RPC error).
   * A transport failure drops the connection and tries once more on a fresh one: tool calls carry
   * their request ID, so a device that already ran the call returns its first result instead.
   */
  async mcp(deviceId, connector, method, params = {}, { signal } = {}) {
    const id = randomUUID().replaceAll('-', '')
    // Cancelling tells the device too (notifications/cancelled), so its tool stops instead of running on.
    const cancel = () => { void this.connect(deviceId).then(remote => remote.client.rpc('link.mcp', { connector, message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'cancelled by the controller' } } }, undefined, { timeoutMs: 10_000 })).catch(() => {}) }
    signal?.addEventListener('abort', cancel, { once: true })
    let reply
    try {
    for (let attempt = 0; ; attempt++) {
      try {
        const remote = await this.connect(deviceId)
        reply = await remote.client.rpc('link.mcp', { connector, message: { jsonrpc: '2.0', id, method, params } }, signal, { timeoutMs: callTimeoutMs(params) })
        break
      } catch (error) {
        if (signal?.aborted) throw error
        // Opening the connection or sending on it failed (a replaced or closed channel, a Server hiccup).
        const transport = error?.name === 'RemoteClientError' || /closed|disconnect|CONNECTION|Server request failed/i.test(String(error?.code ?? error?.message))
        if (!transport || attempt >= 1) throw error
        this.drop(deviceId)
      }
    }
    } finally { signal?.removeEventListener('abort', cancel) }
    const message = reply?.message
    if (message?.error) throw Object.assign(new Error(message.error.message), { code: message.error.code })
    return message?.result
  }

  /** A person's control of a screen on the device; it lasts while this connection does. */
  async screen(deviceId, params) {
    return (await this.connect(deviceId)).client.rpc('link.screen', params, undefined, { timeoutMs: CALL_TIMEOUT_MS })
  }

  /** What the device's owner sees (link.status): version, pause, who operates. */
  async linkStatus(deviceId) {
    return (await this.connect(deviceId)).client.rpc('link.status', {}, undefined, { timeoutMs: 15_000 })
  }

  /** The device's event journal after a cursor (link.events); `boot` changes when its runtime restarts. */
  async events(deviceId, params) {
    return (await this.connect(deviceId)).client.rpc('link.events', params, undefined, { timeoutMs: 40_000 })
  }

  /** One step of updating the device (link.update, products/linxiq-computer/update.js). */
  async update(deviceId, params) {
    return (await this.connect(deviceId)).client.rpc('link.update', params, undefined, { timeoutMs: CALL_TIMEOUT_MS })
  }

  /** What a computer says about itself now (connectors, and the browsers here with the linxiq extension). */
  async describe(deviceId) {
    return (await this.connect(deviceId)).client.rpc('harness.transport.describe', {}, undefined, { timeoutMs: DESCRIBE_TIMEOUT_MS })
  }

  /**
   * A browser on a computer, named "<computer>/<browser>" (example-pc/Edge, example-pc/edge-default): the computer, and the
   * browser as the computer describes it ({ id, connector: 'browser:<id>', name, brand, profile }).
   */
  async resolveBrowser(name) {
    const slash = String(name).lastIndexOf('/')
    if (slash <= 0) throw new Error(`Name a browser as <computer>/<browser>, such as example-pc/Edge`)
    const computer = await this.resolve(name.slice(0, slash)), which = name.slice(slash + 1).toLowerCase()
    const browsers = (await this.describe(computer.deviceId)).browsers ?? []
    const browser = browsers.find(item => item.id === which || item.name?.toLowerCase() === which) ?? (browsers.filter(item => item.brand === which).length === 1 ? browsers.find(item => item.brand === which) : undefined)
    if (!browser) throw new Error(`${computer.name} has no browser "${name.slice(slash + 1)}" connected now. Its browsers: ${browsers.map(item => item.name).join(', ') || 'none'}`)
    return { computer, browser }
  }

  /** Reload a browser's extension on a computer from its files (link.reload { browser }); it connects again. */
  async reload(deviceId, browser) {
    return (await this.connect(deviceId)).client.rpc('link.reload', { browser }, undefined, { timeoutMs: 15_000 })
  }

  /** One operator (a session of this controller, linxiq.com/operator) is done on the device: it lets go of what it held. */
  async endOperator(deviceId, session) {
    return (await this.connect(deviceId)).client.rpc('link.operator', { action: 'end', session }, undefined, { timeoutMs: 3_000 })
  }

  tools(deviceId, connector) { return this.mcp(deviceId, connector, 'tools/list') }

  /**
   * Call a connector tool once; the request ID lets the device return the first result if this is retried. `meta`
   * goes with it (linxiq.com/operator: who and for what; linxiq.com/step: this step, for the device's screen).
   */
  call(deviceId, connector, name, args, { requestId = randomUUID().replaceAll('-', ''), signal, meta } = {}) {
    return this.mcp(deviceId, connector, 'tools/call', { name, arguments: args ?? {}, _meta: { ...(meta ?? {}), 'linxiq.com/requestId': requestId } }, { signal })
  }

  async close() {
    for (const pending of this.connections.values()) await pending.then(remote => remote.client.close()).catch(() => {})
    await this.runtime.close()
  }
}
