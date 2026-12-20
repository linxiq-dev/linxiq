import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createResidentApprovals, principalOf, residentServiceHandler } from '../products/linxiq-computer/resident-service.js'
import { createPluginAccessSync } from '../products/linxiq-computer/plugin-access-sync.js'

const browser = { k: 'browser', u: 'fixture-person', s: 'fixture-service', h: 'fixture.example.test' }
const person = { kind: 'person', user: browser.u }

test('the stdio bridge forwards a verified caller and accepts the company UTF-8 MIME types', async () => {
  const app = residentServiceHandler({ key: 'test-company', dispatch(params) {
    assert.deepEqual(params, { key: 'test-company', serviceId: browser.s, method: 'POST', path: '/api', actor: person, body: '{}' })
    return { status: 200, contentType: 'application/json; charset=utf-8', body: '{"ok":true}' }
  } })
  const invoke = async origin => {
    const request = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', url: '/api', headers: { origin, 'content-type': 'application/json' } })
    const response = Object.assign(new EventEmitter(), { writeHead(status, headers) { Object.assign(this, { status, headers }) }, end(text) { this.body = text } })
    await app(request, response, browser)
    return response
  }
  const response = await invoke('https://' + browser.h)
  assert.equal(response.status, 200)
  assert.equal(response.headers['Content-Type'], 'application/json; charset=utf-8')
  assert.equal(response.headers['Cache-Control'], 'private, no-store')
  assert.equal((await invoke('https://elsewhere.example.test')).status, 403)
  assert.deepEqual(principalOf({ k: 'device', u: browser.u, g: 'device:controller', a: 'device:agent' }), { kind: 'agent', user: browser.u, device: 'controller', identity: 'agent' })
})

test('the resident approval RPC remains bound to the live company request and its authenticated visitor', async () => {
  const calls = [], company = 'test-company', serviceId = browser.s, signal = new AbortController().signal
  const payload = { company, action: 'task.accept' }
  const context = { pluginId: 'company', accountScope: 'scope', signal }
  let late
  const broker = createResidentApprovals({
    remote(path, input) { calls.push({ path, input }); return { id: 'approval', payload } },
    async dispatch(_id, _scope, options) {
      const message = { hostRequestId: options.hostRequestId, companyId: company, serviceId, requestId: 'same-attempt', op: 'request', shown: 'test', payload }
      late = () => broker.approve(message, context)
      return late()
    },
  })
  const result = await broker.request('company', 'scope', { key: company, serviceId, actor: person, method: 'POST', path: '/api',
    body: JSON.stringify({ id: 'same-attempt', action: 'approval.prepare', params: { action: 'task.accept' } }) }, signal, () => true)
  assert.deepEqual(result, { approvalId: 'approval', payload })
  assert.deepEqual(calls, [{ path: '/api/v1/services/resident-approval', input: { service: serviceId, user: person.user, payload, requestId: 'same-attempt', shown: 'test' } }])
  await assert.rejects(late, { status: 403 })
})

test('device sync retries a lost acknowledgement before reporting a changed policy, without repeating the action', async () => {
  const sequence = [], session = {}, id = 'job', epoch = 'epoch'
  let enabled = false, drop = true, applied = 0, ack = false
  const sync = createPluginAccessSync({ connection: () => session,
    status: async () => ({ accessRevision: enabled ? 'two' : 'one', plugins: [{ id: 'sample', enabled }] }),
    apply: async () => { applied++; enabled = true },
    async call(_method, path, data, host) {
      assert.equal(host, session)
      const action = path.split('/').at(-1); sequence.push(action)
      if (action === 'ack') {
        assert.deepEqual(data, { id, applied: true })
        if (drop) { drop = false; throw Error('reply lost') }
        ack = true
      }
      if (action === 'report') return { epoch }
      if (action === 'jobs') return { jobs: ack ? [] : [{ id, epoch, operation: { action: 'enable', pluginId: 'sample' } }] }
    },
  })
  await sync(); await sync()
  assert.equal(applied, 1)
  assert.deepEqual(sequence, ['report', 'jobs', 'ack', 'ack', 'report', 'jobs'])
})

test('the company page can connect only to its verified exact R2 origin', async () => {
  const wanted = 'https://' + '0'.repeat(32) + '.r2.cloudflarestorage.com'
  const render = async (pluginId, path, r2Origin, key = 'company-id') => {
    const handler = residentServiceHandler({ key, pluginId, dispatch: () => ({ status: 200, contentType: 'text/html', body: 'test', r2Origin }) })
    const req = Object.assign(Readable.from([]), { method: 'GET', url: path, headers: {} })
    const res = Object.assign(new EventEmitter(), { writeHead(_status, headers) { this.csp = headers['Content-Security-Policy'] }, end() {} })
    await handler(req, res, browser)
    return res.csp
  }
  assert.match(await render('company', '/', wanted), new RegExp(`connect-src 'self' ${wanted};`))
  assert.match(await render('company', '/', wanted + '/tenant'), /connect-src 'self';/)
  assert.match(await render('company', '/', 'https://different.example.test'), /connect-src 'self';/)
  assert.match(await render('another', '/', wanted), /connect-src 'self';/)
  assert.match(await render('company', '/api', wanted), /connect-src 'self';/)
  // The single company site page under /s/<siteId>/c/<companyId> keeps the verified exact origin too.
  assert.match(await render('company', '/s/site-1/c/11111111-1111-4111-8111-111111111111', wanted, 'office'), new RegExp(`connect-src 'self' ${wanted};`))
  assert.match(await render('company', '/s/site-1/c/11111111-1111-4111-8111-111111111111', wanted + '/tenant', 'office'), /connect-src 'self';/)
  assert.match(await render('company', '/s/site-1/', wanted, 'office'), /connect-src 'self';/)
})

test('公司微信目录反向调用只绑定机主的活动请求，Worker 浏览器断言不会交给插件', async () => {
  const company = '1db8a626-e7b3-4f1a-aea4-d99110b49634', serviceId = '17ff5afe-f278-40aa-afb7-c1af9c662ab9'
  const signal = new AbortController().signal, proof = 'signed-browser-assertion'
  const context = { pluginId: 'company', accountScope: 'scope', signal }
  let late, count = 0
  const broker = createResidentApprovals({
    remote(path, body) {
      assert.equal(path, '/api/v1/services/company-wechat-management')
      assert.equal(body.proof, proof)
      assert.equal(body.input.op, 'sources')
      count++
      return { sources: [] }
    },
    async dispatch(_id, _scope, params) {
      assert.ok(params.hostRequestId)
      assert.equal(JSON.stringify(params).includes(proof), false)
      late = () => broker.wechat({ companyId: company, serviceId, op: 'sources', hostRequestId: params.hostRequestId }, context)
      await assert.rejects(broker.wechat({ companyId: company, serviceId, op: 'request', hostRequestId: params.hostRequestId }, context), { status: 403 })
      return late()
    },
  })
  const payload = { key: 'office', serviceId, actor: person, method: 'POST', path: '/api', body: JSON.stringify({ action: 'wechat.sources', company }) }
  assert.deepEqual(await broker.request('company', 'scope', payload, signal, () => true, proof), { sources: [] })
  await assert.rejects(late(), { status: 403 })
  await assert.rejects(broker.request('company', 'scope', payload, signal, () => true), { status: 403 })
  assert.equal(count, 1)
})
