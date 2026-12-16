// Where a passkey was used is told by its browser; which address that should be, by the Server (company/web-origin.js).
import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebOrigin } from '../products/linxiq-computer/company/web-origin.js'

test('a computer signed in at the Server\'s number takes passkeys of the console at its name', async () => {
  let own = { server: 'https://192.0.2.7:20443', account: 'olive@example.test' }, at = 0, says = 'https://linxiq.example:20443', asked = 0
  const origin = createWebOrigin({ account: () => own, now: () => at, request: async (method, path) => { assert.deepEqual([method, path], ['GET', '/api/v1/account/devices']); asked++; if (says instanceof Error) throw says; return { serverUrl: says } } })
  assert.deepEqual(await Promise.all([origin(), origin(), origin()]), Array(3).fill('https://linxiq.example:20443')); assert.equal(asked, 1, 'asked once for all')
  await origin(); assert.equal(asked, 1, 'kept for a while')
  // The Server is away: what it said last. It is elsewhere now: heard after a while.
  at = 11 * 60_000; says = new Error('offline'); assert.equal(await origin(), 'https://linxiq.example:20443'); assert.equal(asked, 2)
  says = 'https://new.example/'; assert.equal(await origin(), 'https://new.example'); assert.equal(asked, 3)
  // Another account or Server: nothing of what the one before said.
  own = { server: 'https://192.0.2.9', account: 'olive@example.test' }; says = new Error('offline'); assert.equal(await origin(), 'https://192.0.2.9')
  own = undefined; assert.equal(await origin(), undefined)
})

test('a Server that says nothing of use: where the computer is signed in, and never less than https', async () => {
  for (const says of [undefined, '', 'linxiq.example', 'http://linxiq.example', 'javascript:alert(1)', 7]) {
    assert.equal(await createWebOrigin({ account: () => ({ server: 'https://192.0.2.7', account: 'a' }), request: async () => ({ serverUrl: says }) })(), 'https://192.0.2.7', String(says))
  }
  assert.equal(await createWebOrigin({ account: () => ({ server: 'http://127.0.0.1:4000', account: 'a' }), request: async () => ({ serverUrl: 'http://localhost:4000' }) })(), 'http://localhost:4000')
})
