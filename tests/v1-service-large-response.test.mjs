import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServiceAccess } from '../products/linxiq-computer/service-access.js'
import { createServicesTool } from '../products/linxiq-computer/services-tool.js'
import { createLinkServicesCoreTool } from '../products/linxiq-computer/mcp-core-tools.js'

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

test('service-access call natively handles large (>64 KiB) responses via auto-spool, read_response pagination, and explicit saveToPath', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-svc-large-'))
  try {
    const bigPayloadText = JSON.stringify({
      created: 1798824000,
      data: [{ b64_json: 'A'.repeat(210_000), note: '中文多字节边界测试'.repeat(200) }],
    })
    const bigPayloadBuf = Buffer.from(bigPayloadText, 'utf8')
    const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(140_000, 0x5a)])

    const mockFetch = async url => {
      const href = String(url)
      if (href.endsWith('/api/v1/services')) {
        return new Response(JSON.stringify({
          items: [{
            id: 'svc-cpa',
            slug: 'cliproxy',
            name: 'cliproxyapi',
            host: 'cliproxy.dev-app.linxiq.com',
            entry: '/',
            status: 'active',
            publisherConnected: true,
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (href.includes('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-image-2.6' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (href.includes('/v1/images/generations')) {
        // Stream in irregular chunks to verify boundary math across 64 KiB threshold.
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(bigPayloadBuf.subarray(0, 40_000))
            controller.enqueue(bigPayloadBuf.subarray(40_000, 90_000))
            controller.enqueue(bigPayloadBuf.subarray(90_000))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } })
      }
      if (href.includes('/v1/images/raw.png')) {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('not found', { status: 404 })
    }

    const access = createServiceAccess({
      home,
      server: () => 'https://dev.linxiq.com',
      account: () => 'u1',
      token: async () => 'lxq_dev_test_token',
      fetch: mockFetch,
    })

    // 1. Small response stays inline with no truncation or spooling.
    const small = await access.call({ target: 'cliproxyapi', path: '/v1/models' })
    assert.equal(small.status, 200)
    assert.equal(small.truncated, undefined)
    assert.equal(small.savedPath, undefined)
    assert.match(small.body, /gpt-image-2\.6/)

    // 2. Large (>64 KiB) response WITHOUT saveToPath auto-spools completely to disk + returns responseId.
    const large = await access.call({
      target: 'cliproxyapi',
      method: 'POST',
      path: '/v1/images/generations',
      body: JSON.stringify({ model: 'gpt-image-2.6', prompt: 'cat' }),
    })
    assert.equal(large.status, 200)
    assert.equal(large.truncated, true)
    assert.equal(large.totalBytes, bigPayloadBuf.byteLength)
    assert.equal(large.sha256, sha256(bigPayloadBuf))
    assert.ok(large.savedPath && large.savedPath.endsWith('.json'))
    assert.match(large.responseId, /^resp_[0-9a-f]{24}$/)
    assert.ok(large.hint && large.hint.includes('read_response'))
    assert.deepEqual(readFileSync(large.savedPath), bigPayloadBuf)

    // 3. Pure-MCP chunked read_response reassembles the entire 210+ KiB UTF-8 payload losslessly.
    let offset = 0
    let reassembled = ''
    let chunks = 0
    while (true) {
      const page = access.readResponse({ responseId: large.responseId, offset, maxBytes: 50_000, encoding: 'utf8' })
      reassembled += page.content
      chunks += 1
      if (page.eof) break
      offset = page.nextOffset
      assert.ok(chunks < 20, 'pagination must terminate')
    }
    assert.equal(reassembled, bigPayloadText)

    // 4. Explicit saveToPath writes binary PNG directly with exact SHA-256 and zero truncation.
    const outPng = join(home, 'out', 'generated.png')
    const saved = await access.call({
      target: 'cliproxyapi',
      path: '/v1/images/raw.png',
      saveToPath: outPng,
      timeoutMs: 120_000,
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.savedPath, outPng)
    assert.equal(saved.totalBytes, pngBytes.byteLength)
    assert.equal(saved.sha256, sha256(pngBytes))
    assert.deepEqual(readFileSync(outPng), pngBytes)

    // 5. link_services core MCP tool exposes both call(saveToPath) and read_response.
    const tool = createLinkServicesCoreTool({
      servicesV1: async () => ({ items: [{ id: 'svc-cpa', slug: 'cliproxy', name: 'cliproxyapi', host: 'cliproxy.dev-app.linxiq.com', status: 'active' }] }),
      services: () => null,
      serviceAccess: () => access,
      isLocalDevice: () => true,
      callDevice: async () => { throw new Error('unexpected remote') },
      selfLabel: () => 'Test',
    })
    const res1 = JSON.parse((await tool.call({ action: 'read_response', responseId: large.responseId, offset: 0, maxBytes: 1024, encoding: 'base64' })).content[0].text)
    assert.equal(res1.bytesRead, 1024)
    assert.equal(res1.encoding, 'base64')
    assert.deepEqual(Buffer.from(res1.content, 'base64'), bigPayloadBuf.subarray(0, 1024))

    // 6. Binary response WITHOUT saveToPath auto-spools losslessly and omits corrupted binary UTF-8 from `body`.
    const autoBin = await access.call({ target: 'cliproxy', path: '/v1/images/raw.png' })
    assert.equal(autoBin.status, 200)
    assert.equal(autoBin.binary, true)
    assert.equal(autoBin.body, undefined)
    assert.equal(autoBin.returnedBytes, 0)
    assert.equal(autoBin.totalBytes, pngBytes.byteLength)
    assert.equal(autoBin.sha256, sha256(pngBytes))
    assert.ok(autoBin.savedPath && autoBin.savedPath.endsWith('.png'))
    assert.match(autoBin.responseId, /^resp_[0-9a-f]{24}$/)
    assert.deepEqual(readFileSync(autoBin.savedPath), pngBytes)

    // 7. Remote device services-tool.js forwards slug, saveToPath, timeoutMs AND supports read_response.
    const remoteTool = createServicesTool({ services: () => ({}), access: () => access })
    const remoteOutPng = join(home, 'out', 'remote-saved.png')
    const remoteSaveRaw = await remoteTool({
      args: { action: 'call', slug: 'cliproxy', path: '/v1/images/raw.png', saveToPath: remoteOutPng, timeoutMs: 90_000 },
    })
    const remoteSave = JSON.parse(remoteSaveRaw.text)
    assert.equal(remoteSave.status, 200)
    assert.equal(remoteSave.savedPath, remoteOutPng)
    assert.equal(remoteSave.totalBytes, pngBytes.byteLength)
    assert.deepEqual(readFileSync(remoteOutPng), pngBytes)

    const remoteChunkRaw = await remoteTool({
      args: { action: 'read_response', responseId: autoBin.responseId, offset: 0, maxBytes: 4096, encoding: 'base64' },
    })
    const remoteChunk = JSON.parse(remoteChunkRaw.text)
    assert.equal(remoteChunk.bytesRead, 4096)
    assert.deepEqual(Buffer.from(remoteChunk.content, 'base64'), pngBytes.subarray(0, 4096))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
