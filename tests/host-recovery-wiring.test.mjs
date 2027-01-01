import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('ordinary inbound host recovery refreshes the catalog without resetting independent outbound links', () => {
  const source = readFileSync(new URL('../products/linxiq-computer/main.mjs', import.meta.url), 'utf8')
  const callback = source.match(/onOnline: info => \{([\s\S]+?)\n      \},\n      createPeerRouter:/)?.[1]
  assert.ok(callback, 'host online callback exists')
  assert.doesNotMatch(callback, /\.dropAll|onControlReconnect/)
  assert.match(callback, /if \(info\?\.reconnected\)\s*\{[\s\S]*mcpDeviceTools\?\.refreshCatalog\?\.\(\)/)
})
