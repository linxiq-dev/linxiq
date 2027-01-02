import { execFileSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PLUGIN_LEASE_OFFLINE_GRACE_MS,
  PLUGIN_LEASE_TTL_MS,
  compareSemver,
  verifyPluginLease,
} from '../products/linxiq-computer/plugins/lease.js'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { bindPluginHostToMcpGateway } from '../products/linxiq-computer/plugins/mcp-provider.js'

function signLeaseTicket(payload, privateKey) {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sigB64 = sign(null, Buffer.from(payloadB64, 'ascii'), privateKey).toString('base64url')
  return `${payloadB64}.${sigB64}`
}

function localRpc(port, body) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolvePromise({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.write(JSON.stringify(body))
    req.end()
  })
}

test('M3.8 plugin lease verification: valid 24h Ed25519, 7d offline grace, expired/tampered/wrong-scope rejected', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const nowMs = 1_750_000_000_000

  const basePayload = {
    v: 1,
    leaseId: 'lease-001',
    pluginId: 'wechat',
    userId: 'user-1',
    deviceId: 'dev-1',
    tier: 'pro',
    iat: nowMs - 1000,
    exp: nowMs + PLUGIN_LEASE_TTL_MS,
  }
  const ticket = signLeaseTicket(basePayload, privateKey)

  // Valid fresh lease
  const ok = verifyPluginLease(ticket, {
    publicKey: pubPem,
    pluginId: 'wechat',
    userId: 'user-1',
    deviceId: 'dev-1',
    now: () => nowMs,
  })
  assert.equal(ok.valid, true)
  assert.equal(ok.offlineGrace, false)

  // Expired by 2 days while offline -> allowed in 7d grace
  const grace = verifyPluginLease(ticket, {
    publicKey: pubPem,
    pluginId: 'wechat',
    userId: 'user-1',
    deviceId: 'dev-1',
    now: () => basePayload.exp + 2 * 86_400_000,
    offline: true,
  })
  assert.equal(grace.valid, true)
  assert.equal(grace.offlineGrace, true)

  // Expired beyond 7d offline grace -> throws PLUGIN_LEASE_EXPIRED
  assert.throws(
    () => verifyPluginLease(ticket, {
      publicKey: pubPem,
      pluginId: 'wechat',
      userId: 'user-1',
      deviceId: 'dev-1',
      now: () => basePayload.exp + PLUGIN_LEASE_OFFLINE_GRACE_MS + 1000,
      offline: true,
    }),
    { code: 'PLUGIN_LEASE_EXPIRED' },
  )

  // Wrong deviceId -> throws PLUGIN_LEASE_MISMATCH
  assert.throws(
    () => verifyPluginLease(ticket, {
      publicKey: pubPem,
      pluginId: 'wechat',
      userId: 'user-1',
      deviceId: 'dev-other',
      now: () => nowMs,
    }),
    { code: 'PLUGIN_LEASE_MISMATCH' },
  )

  // Tampered signature -> throws PLUGIN_LEASE_INVALID
  assert.throws(
    () => verifyPluginLease(`${ticket.split('.')[0]}.${'A'.repeat(86)}`, {
      publicKey: pubPem,
      pluginId: 'wechat',
      now: () => nowMs,
    }),
    { code: 'PLUGIN_LEASE_INVALID' },
  )

  // Semver comparison helper
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0)
  assert.ok(compareSemver('1.2.0', '1.0.0') > 0)
  assert.ok(compareSemver('0.9.9', '1.0.0') < 0)
})

test('M3.8 cross-repo integration: linxiq-wechat 1.0 manifest + dynamic registration into local MCP gateway', async t => {
  const fixture = process.env.LINXIQ_TEST_WECHAT_DIR
  const wechatDir = fixture || join(import.meta.dirname, '..', '..', 'linxiq-wechat')
  const wechatManifestPath = join(wechatDir, 'plugin.json')
  if (fixture) {
    const pinned = process.env.LINXIQ_TEST_WECHAT_COMMIT
    assert.match(pinned || '', /^[a-f0-9]{40}$/, 'explicit WeChat fixture must be pinned')
    assert.equal(execFileSync('git', ['-C', wechatDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pinned)
    execFileSync('git', ['-C', wechatDir, 'diff', '--quiet', 'HEAD', '--'])
    assert.ok(existsSync(wechatManifestPath), 'explicit pinned WeChat fixture is required')
  } else if (!existsSync(wechatManifestPath)) {
    t.skip('sibling linxiq-wechat repo not present in this checkout')
    return
  }
  const manifest = JSON.parse(readFileSync(wechatManifestPath, 'utf8'))

  // Verify 1.0 manifest contract alignment (#17, #18, #36)
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.id, 'wechat')
  assert.equal(manifest.license, 'Apache-2.0')
  assert.ok(compareSemver('1.0.0', manifest.minClientVersion) >= 0)
  assert.equal(typeof manifest.instructions, 'string')
  assert.ok(Buffer.byteLength(manifest.instructions, 'utf8') <= 4096)
  assert.equal(typeof manifest.permissions, 'object')
  assert.equal(manifest.permissions.tools, true)
  assert.equal(manifest.permissions.events, true)

  const dir = mkdtempSync(join(tmpdir(), 'lxq-plug-gw-'))
  const gw = await createLocalMcpGateway({
    dataDir: join(dir, 'data'),
    driveDir: join(dir, 'drive'),
  })
  try {
    const wechatTools = (manifest.tools ?? ['wechat_status', 'wechat_contacts', 'wechat_send']).map(t =>
      typeof t === 'string'
        ? { name: t, description: `WeChat tool ${t}`, inputSchema: { type: 'object', properties: {} } }
        : t,
    )
    let running = true
    const fakeHost = {
      async status() {
        return {
          installed: [
            {
              id: manifest.id,
              name: manifest.name,
              enabled: running,
              running,
              liveTools: wechatTools,
            },
          ],
        }
      },
      async call(id, msg) {
        return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `ok:${id}:${msg.params.name}` }] } }
      },
    }

    const bridge = bindPluginHostToMcpGateway({ pluginHost: fakeHost, gateway: gw })
    await bridge.sync()
    assert.deepEqual(bridge.activePlugins(), ['wechat'])

    // Query tools/list via HTTP MCP gateway
    const listRes = await localRpc(gw.port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    assert.equal(listRes.status, 200)
    const tools = listRes.json.result.tools
    const wechatMapped = tools.filter(t => t.name.startsWith('link_wechat_'))
    assert.ok(wechatMapped.length > 0, 'expected link_wechat_* tools registered')
    assert.ok(!tools.some(t => t.name.startsWith('link_wechat_wechat_')), 'must NEVER double-prefix link_wechat_wechat_*')

    // Call one mapped tool end-to-end
    const firstTool = wechatMapped[0].name
    const callRes = await localRpc(gw.port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: firstTool, arguments: {} } })
    assert.equal(callRes.status, 200)
    assert.ok(callRes.json.result.content[0].text.startsWith('ok:wechat:'))

    // Disable plugin -> unregisters cleanly
    running = false
    await bridge.sync()
    assert.deepEqual(bridge.activePlugins(), [])
  } finally {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
