import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTrustedSites, trustedSiteFor, getTrustedSites, setTrustedSites } from '../products/linxiq-browser/src/trusted-sites.js'

test('trusted sites default to an empty list and normalize exact hosts', () => {
  assert.deepEqual(normalizeTrustedSites([]), [])
  assert.deepEqual(normalizeTrustedSites(['https://Muse.ai/', 'muse.ai', 'MUSE.ai.']), ['muse.ai'])
  assert.equal(trustedSiteFor('https://muse.ai/login', ['muse.ai']), true)
  assert.equal(trustedSiteFor('https://login.muse.ai/login', ['muse.ai']), false)
  assert.equal(trustedSiteFor('https://muse.ai.evil.test/', ['muse.ai']), false)
})

test('trusted sites reject paths, ports, credentials and wildcards', () => {
  for (const value of ['*.muse.ai', 'https://muse.ai/path', 'https://u:p@muse.ai', 'muse.ai:443']) {
    assert.throws(() => normalizeTrustedSites([value]), /invalid host/)
  }
})

test('storage round trip is normalized', async () => {
  const state = {}
  const storage = { get: async key => ({ [key]: state[key] }), set: async value => Object.assign(state, value) }
  assert.deepEqual(await getTrustedSites(storage), [])
  assert.deepEqual(await setTrustedSites(['MUSE.ai'], storage), ['muse.ai'])
  assert.deepEqual(await getTrustedSites(storage), ['muse.ai'])
})
