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

/** A Server holding the change for approval; `decide` says what a registered computer did by the n-th status read. */
function holding(decide) {
  const id = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', requests = []
  let reads = 0
  const request = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`, approval = init.headers?.['x-linxiq-approval']
    requests.push([key, approval])
    let answer = [404, { error: { code: 'METHOD_NOT_FOUND' } }]
    if (key === 'DELETE /api/v1/account/protection') {
      answer = approval === id ? [200, { enabled: false }] : [428, { approval: { id }, error: { code: 'APPROVAL_REQUIRED' } }]
    } else if (key === `GET /api/v1/account/approvals/${id}`) answer = [200, { status: decide(++reads) }]
    else if (key === 'GET /api/v1/account/approval-key') answer = [200, { registered: false, protected: true }]
    return new Response(JSON.stringify(answer[1]), { status: answer[0] })
  }
  return { id, request, requests }
}

test('关闭安全增强：本机没登记时等已登记的电脑批准，批准后自动完成；等的时候说清在等什么', async () => {
  const { id, request, requests } = holding(n => n >= 3 ? 'approved' : 'pending')
  const sharing = createServiceSharing({ home: '/nonexistent', server: () => SERVER, token: async () => 'device', request, every: 5,
    signer: () => { throw new Error('没登记的电脑不签名') } })
  const said = []
  assert.deepEqual(await sharing.change('/api/v1/account/protection', 'DELETE', undefined, { onWait: text => said.push(text) }), { enabled: false })
  assert.match(said[0], /已登记的电脑.*安全增强.*批准/)
  assert.deepEqual(requests.at(-1), ['DELETE /api/v1/account/protection', id])
  assert.equal(requests.filter(([key]) => key.startsWith('GET /api/v1/account/approvals/')).length, 3)
})

test('关闭安全增强：没人批准就在时限后说明；被拒绝或过期也说明，不重发', async () => {
  for (const [decide, why] of [[() => 'pending', /没有在 3 分钟内批准/], [n => n >= 2 ? 'expired' : 'pending', /被拒绝了，或批准请求已过期/]]) {
    const { request, requests } = holding(decide)
    const sharing = createServiceSharing({ home: '/nonexistent', server: () => SERVER, token: async () => 'device', request, every: 5, wait: 40 })
    await assert.rejects(sharing.change('/api/v1/account/protection', 'DELETE'), why)
    assert.equal(requests.filter(([key, approval]) => key === 'DELETE /api/v1/account/protection' && approval).length, 0)
  }
})
