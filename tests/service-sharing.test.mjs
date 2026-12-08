import assert from 'node:assert/strict'
import test from 'node:test'
import { createServiceSharing } from '../products/linxiq-computer/service-sharing.js'

const SERVER = 'https://remote.example.test'
const PATH = '/api/v1/workbench/services/s1/organizations/o1'

function remote(answers) {
  const requests = []
  const request = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`
    requests.push(key)
    const [status, data] = answers[key] ?? [404, { error: { code: 'METHOD_NOT_FOUND' } }]
    return new Response(JSON.stringify(data), { status })
  }
  return { request, requests }
}

test('共享到组织：安全增强关闭时服务端直接共享，不签名', async () => {
  const { request, requests } = remote({ [`POST ${PATH}`]: [200, { status: 'shared' }] })
  const sharing = createServiceSharing({ home: '/nonexistent', server: () => SERVER, token: async () => 'device', request,
    signer: () => { throw new Error('不该签名') } })
  await sharing.share('s1', 'o1')
  assert.deepEqual(requests, [`POST ${PATH}`])
})

test('关闭安全增强：服务端要确认时，本机已登记就本机签名后重发', async () => {
  const id = '0f1e2d3c-4b5a-4987-a654-3210fedcba98'
  let approved = false
  const text = JSON.stringify({ purpose: 'linxiq.remote.approval', version: 1, origin: SERVER, id, expiresAt: 1, userId: 'u', deviceId: 'd',
    action: { type: 'account.change', title: '关闭安全增强' } })
  const requests = []
  const request = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`, approval = init.headers?.['x-linxiq-approval']
    requests.push([key, approval])
    let answer = [404, { error: { code: 'METHOD_NOT_FOUND' } }]
    if (key === 'DELETE /api/v1/account/protection') {
      answer = approval === id && approved ? [200, { enabled: false }] : [428, { approval: { id }, error: { code: 'APPROVAL_REQUIRED' } }]
    } else if (key === `GET /api/v1/account/approvals/${id}`) answer = [200, { status: approved ? 'approved' : 'pending' }]
    else if (key === 'GET /api/v1/account/approval-key') answer = [200, { registered: true, protected: true }]
    else if (key === `GET /api/v1/account/approvals/${id}/sign`) answer = [200, { id, text }]
    else if (key === `PUT /api/v1/account/approvals/${id}`) { approved = true; answer = [200, {}] }
    return new Response(JSON.stringify(answer[1]), { status: answer[0] })
  }
  const sharing = createServiceSharing({ home: '/nonexistent', server: () => SERVER, token: async () => 'device', request,
    signer: () => ({ sign: async () => ({ sig: 'ab'.repeat(64), key: 'k' }) }) })
  assert.ok(sharing.platformSupportsApproval)
  assert.deepEqual(await sharing.change('/api/v1/account/protection', 'DELETE'), { enabled: false })
  assert.deepEqual(requests.map(([key]) => key), ['DELETE /api/v1/account/protection', `GET /api/v1/account/approvals/${id}`,
    'GET /api/v1/account/approval-key', `GET /api/v1/account/approvals/${id}/sign`, `PUT /api/v1/account/approvals/${id}`,
    'DELETE /api/v1/account/protection'])
  assert.equal(requests.at(-1)[1], id)
})

test('经 IP 连接时，确认内容里是服务器自报的地址也认；别的地址不认', async () => {
  const IP = 'https://121.41.121.29:20443', PUBLIC = 'https://linxiq.cn:20443'
  const pending = origin => ({ id: '0f1e2d3c-4b5a-4987-a654-3210fedcba98', text: JSON.stringify({ purpose: 'linxiq.remote.approval', version: 1,
    origin, id: '0f1e2d3c-4b5a-4987-a654-3210fedcba98', expiresAt: 1, userId: 'u', deviceId: 'd',
    action: { type: 'service.organization.share', serviceId: 's1', organizationId: 'o1' } }) })
  for (const [stated, ok] of [[PUBLIC, true], [IP, true], ['https://evil.example', false]]) {
    const signed = []
    const request = async (url, init = {}) => {
      const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`
      if (key === `POST ${PATH}`) return new Response(JSON.stringify(pending(stated)))
      if (key === 'GET /api/v1/account/devices') return new Response(JSON.stringify({ items: [], serverUrl: PUBLIC }))
      if (key === `PUT ${PATH}`) { signed.push(JSON.parse(init.body)); return new Response('{}') }
      return new Response('{}', { status: 404 })
    }
    const sharing = createServiceSharing({ home: '/nonexistent', server: () => IP, token: async () => 'device', request,
      signer: () => ({ sign: async () => ({ sig: 'ab'.repeat(64), key: 'k' }) }) })
    if (ok) { await sharing.share('s1', 'o1'); assert.equal(signed.length, 1) }
    else await assert.rejects(sharing.share('s1', 'o1'), /确认内容与请求不一致/)
  }
})
