// Source-device gate for the resident company route. No I/O or plugin calls here.
// Call on the authenticated WeChat router branch BEFORE staging/queuing any company event,
// and reapply the current binding immediately before releasing a queued delivery.
const ACCOUNT = /^wechat-account:[\w.@-]{1,160}$/
const CHAT = /^wechat-chat:[\w.@-]{1,160}$/
const ID = /^[\w.:@+/=-]{1,100}$/
const COMPANY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const EVENT_ID = /^[\w.:@+/=-]{1,256}$/
const ECHO = ['self', 'isSelf', 'fromSelf', 'fromMe', 'outbound', 'isOutbound', 'echo', 'isEcho', 'bot', 'isBot', 'fromBot', 'generatedByPlugin']
const test = (pattern, value) => typeof value === 'string' && pattern.test(value)
const group = value => value.endsWith('@chatroom')

/** `binding` comes from the current verified owner approval for this source device and service,
 * not from event payloads, web requests, old wildcard routes, peer assertions or cached contacts.
 * `sourceDeviceId` and the emitter identity both come from the source host; bind this function only
 * to the live installed plugin's authenticated message.received feed. `null` means drop locally:
 * do not enqueue, persist, forward, log body, fetch history or reply for this company route.
 */
export function companyWechatEventAtSource(binding, raw, { sourceDeviceId, now = Date.now() } = {}) {
  if (!binding || binding.state !== 'active' || binding.ownerApproved !== true || !test(COMPANY, binding.companyId) ||
      ![binding.serviceId, binding.subscriptionId, sourceDeviceId].every(value => test(ID, value)) ||
      sourceDeviceId !== binding.sourceDeviceId || !test(ACCOUNT, binding.accountId) || !test(CHAT, binding.chatId) ||
      !Number.isSafeInteger(binding.notBefore) || binding.notBefore <= 0 || binding.notBefore > now ||
      !Number.isSafeInteger(binding.expiresAt) || binding.expiresAt <= now) return null
  if (!raw || raw.pluginId !== 'wechat' || raw.name !== 'message.received' || raw.accountId !== binding.accountId ||
      !test(EVENT_ID, raw.eventId) || ECHO.some(flag => raw[flag] !== undefined && raw[flag] !== false) ||
      raw.direction !== undefined && raw.direction !== 'inbound') return null
  // The plugin wire says resourceId; the existing router's normalized envelope says chatId.
  if (raw.resourceId !== undefined && raw.chatId !== undefined && raw.resourceId !== raw.chatId) return null
  const chatId = raw.resourceId ?? raw.chatId, { senderId } = raw
  if (chatId !== binding.chatId || !test(CHAT, senderId) || group(senderId) ||
      senderId.slice('wechat-chat:'.length) === binding.accountId.slice('wechat-account:'.length) ||
      (group(chatId) ? binding.senderId !== undefined : binding.senderId !== chatId || senderId !== binding.senderId)) return null
  const timestamp = raw.timestamp, at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
  if (!Number.isSafeInteger(at) || at < binding.notBefore || at <= now - 86_400_000 || at > now + 60_000) return null
  // This is the first access to the body. Never materialize it for rejected scopes.
  const { text } = raw
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16 * 1024) return null
  return { companyId: binding.companyId, serviceId: binding.serviceId, subscriptionId: binding.subscriptionId, sourceDeviceId,
    event: { pluginId: 'wechat', name: 'message.received', eventId: raw.eventId, accountId: binding.accountId, chatId, senderId, timestamp, text } }
}
