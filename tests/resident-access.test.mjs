import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { principalOf, residentServiceHandler } from '../products/linxiq-computer/resident-service.js'
import { createPluginAccessSync } from '../products/linxiq-computer/plugin-access-sync.js'

const browser = { k: 'browser', u: 'fixture-person', s: 'fixture-service', h: 'fixture.app.linxiq.cn:20444' }
const person = { kind: 'person', user: browser.u }

test('the stdio bridge forwards a verified caller and applies strict default CSP headers', async () => {
  const app = residentServiceHandler({ key: 'test-resident', dispatch(params) {
    assert.deepEqual(params, { key: 'test-resident', serviceId: browser.s, method: 'POST', path: '/api', actor: person, body: '{}' })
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
  assert.match(response.headers['Content-Security-Policy'], /connect-src 'self';/)
  assert.equal((await invoke('https://elsewhere.example.test')).status, 403)
  assert.deepEqual(principalOf({ k: 'device', u: browser.u, g: 'device:controller', a: 'device:agent' }), { kind: 'agent', user: browser.u, device: 'controller', identity: 'agent' })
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
