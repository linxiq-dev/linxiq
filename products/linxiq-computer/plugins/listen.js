import { setTimeout as sleep } from 'node:timers/promises'

const SOURCE_ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/iu
const SOURCE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const DELIVERY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const CONNECTOR = 'plugin:events'
const WAIT_MS = 20_000
const IDLE_DELAY_MS = 750
const RETRY_START_MS = 250
const RETRY_MAX_MS = 15_000
const STOPPED = Symbol('stopped')

export function isPluginEventSourceDeviceId(value) {
  return typeof value === 'string' && (SOURCE_ULID.test(value) || SOURCE_UUID.test(value))
}

function interruptible(start, signal) {
  if (signal?.aborted) return Promise.resolve(STOPPED)
  if (!signal) return Promise.resolve().then(start)
  return new Promise((resolve, reject) => {
    const stop = () => resolve(STOPPED)
    signal.addEventListener('abort', stop, { once: true })
    Promise.resolve().then(() => signal.aborted ? STOPPED : start()).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

async function pause(delay, signal) {
  try { await sleep(delay, undefined, { signal }) }
  catch (error) { if (!signal?.aborted) throw error }
}

function validDelivery(value) {
  return value?.idle === undefined && typeof value?.deliveryId === 'string' && DELIVERY_ID.test(value.deliveryId) &&
    typeof value.event === 'object' && value.event !== null && !Array.isArray(value.event)
}

/** Receive authorized source deliveries until the caller stops the listener. */
export async function listenForPluginEvents({ link, sourceDeviceId, directory, config, signal, log = () => {}, createDestinations } = {}) {
  if (!isPluginEventSourceDeviceId(sourceDeviceId)) throw new TypeError('Plugin event source must be a stable device ID')
  if (typeof link?.mcp !== 'function' || typeof directory !== 'string' || !directory.length || !config || typeof config !== 'object') {
    throw new TypeError('Plugin event listener requires a connection, directory and destination config')
  }
  if (signal?.aborted) return

  const create = createDestinations ?? (await import('./destinations.js')).createDestinations
  if (signal?.aborted) return
  const destinations = await create({ directory, targets: config.targets, rules: config.rules, enabled: () => true })
  const request = (method, params) => interruptible(() => link.mcp(sourceDeviceId, CONNECTOR, method, params, { signal }), signal)
  let retryMs = RETRY_START_MS
  try {
    while (!signal?.aborted) {
      try {
        const delivery = await request('events/next', { waitMs: WAIT_MS })
        if (delivery === STOPPED || signal?.aborted) break
        if (delivery?.idle === true && delivery.deliveryId === undefined && delivery.event === undefined) {
          retryMs = RETRY_START_MS
          await pause(IDLE_DELAY_MS, signal)
          continue
        }
        if (!validDelivery(delivery)) throw new Error('Invalid plugin event delivery')

        const accepted = await destinations.publish(delivery.event, { fromPeer: true })
        if (signal?.aborted) break
        // An expired event cannot be routed on this receiver. Acknowledge the discard so it does not occupy the source queue.
        if (accepted?.accepted !== true && accepted?.reason !== 'expired') throw new Error('Plugin event destination unavailable')

        const acknowledged = await request('events/ack', { deliveryId: delivery.deliveryId })
        if (acknowledged === STOPPED || signal?.aborted) break
        if (acknowledged?.accepted !== true) throw new Error('Plugin event acknowledgment unavailable')
        retryMs = RETRY_START_MS
      } catch {
        if (signal?.aborted) break
        if (retryMs === RETRY_START_MS) log('插件事件接收暂时失败，正在重试')
        await pause(retryMs, signal)
        retryMs = Math.min(RETRY_MAX_MS, retryMs * 2)
      }
    }
  } finally {
    await destinations.close()
  }
}
