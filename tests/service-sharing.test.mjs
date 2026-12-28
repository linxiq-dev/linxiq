import assert from 'node:assert/strict'
import test from 'node:test'
import { createServiceSharing } from '../products/linxiq-computer/service-sharing.js'

const SERVER = 'https://remote.example.test'

function remote(answers) {
  const requests = []
  const request = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`
    requests.push([key, init.headers?.authorization, init.body ? JSON.parse(init.body) : undefined])
    const [status, data] = answers[key] ?? [404, { error: { code: 'METHOD_NOT_FOUND' } }]
    return new Response(JSON.stringify(data), { status })
  }
  return { request, requests }
}

test('共享到团队（1.0 teams）：POST /api/v1/teams/:id/shares，撤销先查详情再 DELETE share id', async () => {
  const { request, requests } = remote({
    'POST /api/v1/teams/o1/shares': [201, { share: { id: 'sh1' } }],
    'GET /api/v1/teams/o1': [200, { shares: [{ id: 'sh1', resourceType: 'service', resourceId: 's1' }, { id: 'sh9', resourceType: 'device', resourceId: 's1' }] }],
    'DELETE /api/v1/teams/o1/shares/sh1': [200, { ok: true }],
  })
  const sharing = createServiceSharing({ server: () => SERVER, token: async () => 'device', request })
  await sharing.share('s1', 'o1')
  await sharing.revoke('s1', 'o1')
  assert.deepEqual(requests.map(([key, auth]) => [key, auth]), [
    ['POST /api/v1/teams/o1/shares', 'Bearer device'],
    ['GET /api/v1/teams/o1', 'Bearer device'],
    ['DELETE /api/v1/teams/o1/shares/sh1', 'Bearer device'],
  ])
  assert.deepEqual(requests[0][2], { resourceType: 'service', resourceId: 's1' })
})

test('外部分享链接（Pro share-token）：生成 /app/s/<token>，撤销走 DELETE share-token；一次性码提示已下线', async () => {
  const { request, requests } = remote({
    'POST /api/v1/services/s1/share-token': [201, { token: 'lxq_share_abc', expiresAt: 123 }],
    'DELETE /api/v1/services/s1/share-token': [200, { ok: true }],
  })
  const sharing = createServiceSharing({ server: () => SERVER, token: async () => 'device', request })
  const issued = await sharing.issuePersonal('s1', 'link')
  assert.equal(issued.value, `${SERVER}/app/s/lxq_share_abc`)
  await sharing.revokePersonal('s1', 'shares')
  assert.deepEqual(requests.map(([key, , body]) => [key, body]), [
    ['POST /api/v1/services/s1/share-token', { ttlDays: 7 }],
    ['DELETE /api/v1/services/s1/share-token', undefined],
  ])
  await assert.rejects(sharing.issuePersonal('s1', 'code'), /1\.0/)
})

test('远端暂停/改名（PATCH /api/v1/services/:id）：paused 转成 status，严格不带多余字段', async () => {
  const { request, requests } = remote({
    'PATCH /api/v1/services/s1': [200, { service: { id: 's1', slug: 'kb', host: 'kb.app.linxiq.com', name: '看板', localPort: 3000, entry: '/', status: 'paused', userId: 'me' } }],
  })
  const sharing = createServiceSharing({ server: () => SERVER, token: async () => 'device', request })
  const item = await sharing.updateService('s1', { paused: true, slug: 'hacker' })
  assert.equal(item.paused, true)
  assert.equal(item.url, 'https://kb.app.linxiq.com/')
  assert.deepEqual(requests[0][2], { status: 'paused' })
})

test('账号上的通用修改 change 保持原样透传（工具权限等仍可用）', async () => {
  const { request, requests } = remote({
    'PUT /api/v1/device/tool-permissions': [200, { exec: true }],
  })
  const sharing = createServiceSharing({ server: () => SERVER, token: async () => 'device', request })
  assert.deepEqual(await sharing.change('/api/v1/device/tool-permissions', 'PUT', { exec: true }), { exec: true })
  assert.equal(requests[0][0], 'PUT /api/v1/device/tool-permissions')
})

test('服务列表：1.0 /api/v1/services + /api/v1/teams + /api/v1/me，分出 owned / shared 并说明能否管理', async () => {
  const { request } = remote({
    'GET /api/v1/services': [200, { items: [
      { id: 's1', name: '本机看板', slug: 'kb', host: 'kb.app.linxiq.com', localPort: 8080, entry: '/dash', status: 'active', userId: 'u-me' },
      { id: 's2', name: '队友看板', slug: 'tm', host: 'tm.app.linxiq.com', localPort: 3000, entry: '/', status: 'paused', userId: 'u-team' },
    ] }],
    'GET /api/v1/teams': [200, { items: [{ id: 'o1', name: '组' }] }],
    'GET /api/v1/me': [200, { userId: 'u-me' }],
  })
  const listed = await createServiceSharing({ server: () => SERVER, token: async () => 'device', request }).list()
  assert.equal(listed.owned.length, 1)
  assert.equal(listed.owned[0].url, 'https://kb.app.linxiq.com/dash')
  assert.equal(listed.shared.length, 1)
  assert.equal(listed.shared[0].paused, true)
  assert.deepEqual(listed.organizations, [{ id: 'o1', name: '组' }])
  assert.equal(listed.canManage, ['darwin', 'win32'].includes(process.platform))
})

test('服务器换了：不发请求', async () => {
  let server = SERVER
  const { request, requests } = remote({})
  const sharing = createServiceSharing({ server: () => server, token: async () => { server = 'https://other.example.test'; return 'device' }, request })
  await assert.rejects(sharing.share('s1', 'o1'), /服务器已切换/)
  assert.equal(requests.length, 0)
})
