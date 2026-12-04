import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { EXTENSION_ID } from '../products/linxiq-computer/browser-install.js'

test('the unpacked extension carries the public key of the ID linxiq looks for', () => {
  const key = readFileSync(new URL('../products/linxiq-browser/public-key.txt', import.meta.url), 'utf8').trim()
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
  assert.equal([...digest].map(c => String.fromCharCode(97 + parseInt(c, 16))).join(''), EXTENSION_ID)
})
