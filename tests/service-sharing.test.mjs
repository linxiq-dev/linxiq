import assert from 'node:assert/strict'
import test from 'node:test'
import { createServiceSharing } from '../products/linxiq-computer/service-sharing.js'

const SERVER = 'https://remote.example.test'
const PATH = '/api/v1/workbench/services/s1/organizations/o1'

function remote(answers) {
  const requests = []
  const request = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`
    requests.push([key, init.headers?.authorization])
    const [status, data] = answers[key] ?? [404, { error: { code: 'METHOD_NOT_FOUND' } }]
    return new Response(JSON.stringify(data), { status })
  }
  return { request, requests }
}

test('共享到组织：本机凭自己的登录直接共享，不签名、不等批准', async () => {
  const { request, requests } = remote({ [`POST ${PATH}`]: [200, { status: 'shared' }], [`DELETE ${PATH}`]: [200, { status: 'revoked' }] })
  const sharing = createServiceSharing({ server: () => SERVER, token: async () => 'device', request })
  await sharing.share('s1', 'o1')
  await sharing.revoke('s1', 'o1')
  assert.deepEqual(requests, [[`POST ${PATH}`, 'Bearer device'], [`DELETE ${PATH}`, 'Bearer device']])
})

test('账号上的修改：本机凭自己的登录直接发，服务端拒绝时说明原因', async () => {
  const { request, requests } = remote({
    'PUT /api/v1/account/policy': [200, { preset: 'strict' }],
    'POST /api/v1/workbench/services/s1/shares': [403, { error: { code: 'APPROVAL_DEVICE_REQUIRED' } }],
  })
  const sharing = createServiceSharing({ server: () => SERVER, token: async () => 'device', request })
  assert.deepEqual(await sharing.change('/api/v1/account/policy', 'PUT', { preset: 'strict' }), { preset: 'strict' })
  await assert.rejects(sharing.issuePersonal('s1', 'link'), /Mac 或 Windows/)
  assert.deepEqual(requests.map(([key]) => key), ['PUT /api/v1/account/policy', 'POST /api/v1/workbench/services/s1/shares'])
})

test('服务列表：说明这台电脑能不能管理账号（Mac、Windows 能）', async () => {
  const { request } = remote({
    'GET /api/v1/workbench/services': [200, { items: [{ id: 's1' }], shared: [] }],
    'GET /api/v1/organizations': [200, { items: [{ id: 'o1' }] }],
  })
  const listed = await createServiceSharing({ server: () => SERVER, token: async () => 'device', request }).list()
  assert.deepEqual(listed, { owned: [{ id: 's1' }], shared: [], organizations: [{ id: 'o1' }], canManage: ['darwin', 'win32'].includes(process.platform) })
})

test('服务器换了：不发请求', async () => {
  let server = SERVER
  const { request, requests } = remote({})
  const sharing = createServiceSharing({ server: () => server, token: async () => { server = 'https://other.example.test'; return 'device' }, request })
  await assert.rejects(sharing.share('s1', 'o1'), /服务器已切换/)
  assert.equal(requests.length, 0)
})
