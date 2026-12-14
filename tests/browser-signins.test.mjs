import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserSignins, signinOrigin } from '../products/linxiq-computer/browser-signins.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-signin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const profile = { id: 'agent-aabbcc', browser: 'chrome-agent-aabbcc', title: 'Agent·工作', brand: 'chrome' }
  const actions = [], asked = [], audit = []
  const store = new BrowserSignins({ file: () => join(dir, 'signins.json'), owner: () => 'fixture-owner',
    profiles: { find: id => [profile.id, profile.browser].includes(id) ? profile : undefined, async open() {} },
    connected: () => [{ id: 'chrome-default', name: 'Chrome', brand: 'chrome' }, { ...profile, agent: true }],
    debugActive: async () => false, confirm: async request => { asked.push(request); return { allowed: true } },
    call: async (id, request) => {
      actions.push([id, request.action])
      if (request.action === 'borrow-export') return { cookies: [{}], localStorage: [['fixture', 'demo']] }
      if (request.action === 'borrow-import') return { set: request.state.cookies.length, failed: 0 }
      return { cleared: true }
    },
    audit: event => audit.push(event),
  })
  const request = { target: profile.id, site: 'https://shop.example.test', computer: 'DESK-PC', actor: 'Alex', rule: { hosts: ['account.example.test'], paths: ['/app'] } }
  return { store, request, actions, asked, audit }
}

test('sign-in borrowing requires web approval before contacting a source and reuses only the stored grant', async t => {
  const { store, request, asked, actions, audit } = fixture(t)
  assert.deepEqual(await store.borrow({ ...request, existingOnly: true }), { borrowed: false })
  assert.equal(actions.length, 0)
  const answer = await store.borrow(request)
  assert.deepEqual(answer, { borrowed: true, cookies: 1, failed: 0 })
  assert.equal(asked[0].kind, 'browser.signin')
  assert.deepEqual(actions, [['chrome-default', 'borrow-export'], ['chrome-agent-aabbcc', 'borrow-import']])
  await store.borrow({ ...request, existingOnly: true })
  assert.equal(asked.length, 1)
  assert.match(audit[0].target, /1 条 Cookie/)
  await store.revoke(request.target, request.site)
  assert.deepEqual(actions.at(-1), ['chrome-agent-aabbcc', 'borrow-clear'])
  assert.equal(store.has(request.target), false)
  assert.deepEqual(await store.borrow({ ...request, existingOnly: true }), { borrowed: false })
})

test('sign-in borrowing fails closed for refusal, account switches, protected sites or a debugger', async t => {
  const { store, request, actions } = fixture(t)
  assert.equal(signinOrigin('shop.example.test'), 'https://shop.example.test')
  assert.throws(() => signinOrigin('https://shop.example.test/cart'), /不带页面路径/)
  assert.throws(() => store.borrow({ ...request, site: 'https://account.example.test' }), /不能借用/)
  store.debugActive = async () => true
  await assert.rejects(store.borrow(request), /调试会话/)
  store.debugActive = async () => false
  store.confirm = async () => ({ allowed: false })
  await assert.rejects(store.borrow(request), /没有同意/)
  store.confirm = async () => { store.owner = () => 'different-account'; return { allowed: true } }
  await assert.rejects(store.borrow(request), /账号已切换/)
  assert.deepEqual(actions, [])
})

test('the target browser stays busy while a sign-in borrow awaits the person', async t => {
  const { store, request } = fixture(t)
  const answer = Promise.withResolvers()
  store.confirm = () => answer.promise
  const borrow = store.borrow(request)
  assert.equal(store.busy(request.target), true)
  assert.equal(store.busy('agent-ddeeff'), false)
  answer.resolve({ allowed: false })
  await assert.rejects(borrow, /没有同意/)
  assert.equal(store.busy(request.target), false)
})
