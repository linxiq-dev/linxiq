import assert from 'node:assert/strict'
import { test } from 'node:test'
import { companyWechatEventAtSource } from '../products/linxiq-computer/company-resident-wechat-source.js'

const now = Date.UTC(2026, 11, 19, 12), sourceDeviceId = 'fixture-source'
const chatId = 'wechat-chat:wxid_approved'
const binding = { companyId: '11111111-1111-4111-8111-111111111111', serviceId: 'fixture-company', subscriptionId: 'fixture-sub',
  sourceDeviceId, accountId: 'wechat-account:wxid_fixture', chatId, senderId: chatId,
  state: 'active', ownerApproved: true, notBefore: now - 1000, expiresAt: now + 30_000 }
const raw = { pluginId: 'wechat', name: 'message.received', eventId: 'fixture-event', accountId: binding.accountId,
  resourceId: chatId, senderId: chatId, timestamp: new Date(now).toISOString(), text: '合成测试正文' }
const project = (scope, event, device = sourceDeviceId) => companyWechatEventAtSource(scope, event, { sourceDeviceId: device, now })

test('微信来源只转发经批准帐号、群和私聊实名 ID；拒绝时正文从未读取', () => {
  for (const [grant, fields, device] of [
    [binding, { accountId: 'wechat-account:wxid_other' }],
    [binding, { resourceId: 'wechat-chat:wxid_unknown' }],
    [binding, { senderId: 'wechat-chat:wxid_unknown', displayName: '跟名单一样的昵称' }],
    [binding, { chatId: 'wechat-chat:wxid_conflict' }],
    [binding, { senderId: undefined }],
    [binding, { self: true }],
    [binding, { direction: 'outbound' }],
    [binding, { timestamp: new Date(now - 2000).toISOString() }],
    [binding, {}, 'not-source'],
    [{ ...binding, chatId: '*' }, {}],
    [{ ...binding, state: 'disabled' }, {}],
    [{ ...binding, ownerApproved: false }, {}],
    [{ ...binding, expiresAt: now }, {}],
    [null, {}],
  ]) {
    const event = { ...raw, ...fields }
    Object.defineProperty(event, 'text', { get() { throw new Error('名单外正文不应被读取') } })
    assert.equal(project(grant, event, device), null)
  }
  assert.deepEqual(project(binding, raw), { companyId: binding.companyId, serviceId: binding.serviceId, subscriptionId: binding.subscriptionId,
    sourceDeviceId, event: { pluginId: raw.pluginId, name: raw.name, eventId: raw.eventId, accountId: binding.accountId, chatId, senderId: chatId,
      timestamp: raw.timestamp, text: raw.text } })
  const groupId = 'wechat-chat:12345@chatroom'
  const groupPolicy = { ...binding, chatId: groupId, senderId: undefined }
  assert.equal(project(binding, { ...raw, resourceId: groupId }), null)
  assert.equal(project(groupPolicy, { ...raw, resourceId: groupId }).event.chatId, groupId)
  assert.equal(project(groupPolicy, { ...raw, resourceId: groupId, senderId: 'wechat-chat:wxid_fixture' }), null)
  assert.equal(project(groupPolicy, { ...raw, resourceId: undefined, chatId: groupId }).event.text, raw.text)
})
