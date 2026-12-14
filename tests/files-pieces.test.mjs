import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { localFileOperation } from '../products/linxiq-computer/computer/operations.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

test('a file over 1 MiB is read in pieces and written piece by piece', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-files-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const big = randomBytes(2_500_000), file = join(dir, 'big.bin')
  writeFileSync(file, big)
  await assert.rejects(localFileOperation({ action: 'read', path: file, encoding: 'base64' }), /read it in pieces with offset and length/)
  const pieces = []
  for (let offset = 0, eof = false; !eof;) {
    const piece = await localFileOperation({ action: 'read', path: file, encoding: 'base64', offset, length: 1_048_576 })
    pieces.push(Buffer.from(piece.data, 'base64')); offset += piece.bytes; eof = piece.eof
    assert.equal(piece.size, big.length)
  }
  assert.equal(pieces.length, 3)
  assert.ok(Buffer.concat(pieces).equals(big))
  const copy = join(dir, 'copy.bin')
  for (const [i, piece] of pieces.entries()) await localFileOperation({ action: 'write', path: copy, encoding: 'base64', data: piece.toString('base64'), ...(i ? { append: true } : {}) })
  assert.ok(readFileSync(copy).equals(big))
  await assert.rejects(localFileOperation({ action: 'write', path: join(dir, 'x'), encoding: 'base64', data: big.toString('base64') }), /in pieces, append: true/)
  await assert.rejects(localFileOperation({ action: 'read', path: file, offset: 0, length: 2_000_000 }), /length from 1 to 1048576/)
})

test('a write over 1 MiB is refused before anything is sent', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer', 'files'] }] } }
  let sent = 0
  const controller = { devices: async () => [pc], tools: async () => ({ tools: [{ name: 'files', description: 'Files.', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }] }),
    resolve: async () => pc, call: async () => { sent++; return { content: [{ type: 'text', text: 'ok' }] } } }
  const served = serveLocalMcp({ controller, version: 'test', preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const waiting = new Map(); let next = 1
  createInterface({ input: output }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m) })
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const started = performance.now()
  const big = await request('tools/call', { name: 'link_files', arguments: { device: 'TOWER-PC', action: 'write', path: 'C:\\\\x.bin', encoding: 'base64', data: randomBytes(2_000_000).toString('base64') } })
  assert.equal(big.result.isError, true)
  assert.match(big.result.content[0].text, /Nothing was sent/)
  assert.ok(performance.now() - started < 200)
  assert.equal(sent, 0)
  const small = await request('tools/call', { name: 'link_files', arguments: { device: 'TOWER-PC', action: 'write', path: 'C:\\\\x.bin', encoding: 'base64', data: randomBytes(1_048_576).toString('base64') } })
  assert.notEqual(small.result.isError, true)
  assert.equal(sent, 1)
})
