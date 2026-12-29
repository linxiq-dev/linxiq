import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { bindPluginHostToMcpGateway } from '../products/linxiq-computer/plugins/mcp-provider.js'

const USER_ID = 'user-test-0001'
const DEVICE_ID = 'device-test-0001'
const HOUR = 3600_000
const DAY = 24 * HOUR

function makeSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const makeTicket = ({ expMs, nowMs = expMs - DAY, pluginId = 'wechat', deviceId = DEVICE_ID }) => {
    const payload = {
      v: 1,
      leaseId: `lease-${expMs}-${nowMs}`,
      userId: USER_ID,
      deviceId,
      pluginId,
      tier: 'free',
      iat: Math.floor(nowMs / 1000),
      exp: Math.floor(expMs / 1000),
    }
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const sigB64 = sign(null, Buffer.from(payloadB64, 'ascii'), privateKey).toString('base64url')
    return { ticket: `${payloadB64}.${sigB64}`, payload }
  }
  return { pubPem, makeTicket }
}

function fakePluginHost() {
  return {
    async owner({ action }) {
      assert.equal(action, 'status')
      return {
        running: true,
        plugins: [{
          id: 'wechat',
          title: 'Test WeChat',
          enabled: true,
          state: 'ready',
          tools: [
            { name: 'wechat_accounts_read', description: 'read accounts', inputSchema: { type: 'object', properties: {} } },
            { name: 'wechat_send', description: 'send message', inputSchema: { type: 'object', properties: {} } },
          ],
        }],
      }
    },
  }
}

async function withGateway(run) {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-mcp-lease-test-'))
  const gw = await createLocalMcpGateway({ dataDir: join(dir, 'data'), driveDir: join(dir, 'drive') })
  try {
    await run(gw)
  } finally {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const toolNames = async gw => (await gw.listTools()).map(t => t.name)

test('expired plugin lease is refreshed online, persisted via callback and reused without re-fetching', async () => {
  await withGateway(async gw => {
    const nowMs = 1_790_000_000_000
    let clock = nowMs
    const { pubPem, makeTicket } = makeSigner()
    const fresh = makeTicket({ expMs: nowMs + DAY, nowMs })
    let stored = { pluginId: 'wechat', ticket: makeTicket({ expMs: nowMs - HOUR, nowMs: nowMs - DAY }).ticket }
    let refreshCalls = 0

    // Simulate main.mjs persistence callback behaviour: refreshLease persists into `stored`
    const bridge = bindPluginHostToMcpGateway({
      pluginHost: fakePluginHost(),
      gateway: gw,
      getLease: () => stored,
      leasePublicKeys: () => pubPem,
      userId: () => USER_ID,
      deviceId: () => DEVICE_ID,
      leaseNow: () => clock,
      refreshLease: async () => {
        refreshCalls += 1
        stored = { pluginId: 'wechat', ticket: fresh.ticket, verifiedAt: clock, payload: fresh.payload }
        return stored
      },
    })

    await bridge.sync()
    const names1 = await toolNames(gw)
    assert.ok(names1.includes('link_wechat_accounts_read'), `expected wechat tools, got ${names1.join(',')}`)
    assert.ok(names1.includes('link_wechat_send'))
    assert.equal(refreshCalls, 1)

    clock += 5 * 60_000
    await bridge.sync()
    assert.equal(refreshCalls, 1, 'valid renewed lease must not trigger another refresh')
    assert.deepEqual(bridge.activePlugins(), ['wechat'])
  })
})

test('expired lease within 7-day offline grace stays mounted when refresh fails, with failure cooldown', async () => {
  await withGateway(async gw => {
    const nowMs = 1_790_000_000_000
    let clock = nowMs
    const { pubPem, makeTicket } = makeSigner()
    const expiredTicket = makeTicket({ expMs: nowMs - 2 * DAY, nowMs: nowMs - 2 * DAY - HOUR }).ticket
    let refreshAttempts = 0

    const bridge = bindPluginHostToMcpGateway({
      pluginHost: fakePluginHost(),
      gateway: gw,
      getLease: () => ({ pluginId: 'wechat', ticket: expiredTicket }),
      leasePublicKeys: () => pubPem,
      userId: () => USER_ID,
      deviceId: () => DEVICE_ID,
      leaseNow: () => clock,
      refreshCooldownMs: 60_000,
      refreshLease: async () => { refreshAttempts += 1; throw new Error('network down') },
    })

    for (let i = 0; i < 5; i++) await bridge.sync()
    assert.equal(refreshAttempts, 1, 'repeated syncs inside cooldown must not hammer lease endpoint')
    const names = await toolNames(gw)
    assert.ok(names.includes('link_wechat_accounts_read'), 'offline grace must keep tools available while offline')

    clock += 61_000
    await bridge.sync()
    assert.equal(refreshAttempts, 2, 'after cooldown a refresh retry is attempted')
  })
})

test('forged or beyond-grace leases are never mounted via offline grace', async () => {
  await withGateway(async gw => {
    const nowMs = 1_790_000_000_000
    const clock = nowMs
    const { pubPem, makeTicket } = makeSigner()
    const beyondGrace = makeTicket({ expMs: nowMs - 8 * DAY, nowMs: nowMs - 8 * DAY - HOUR }).ticket

    let ticket = beyondGrace
    const bridge = bindPluginHostToMcpGateway({
      pluginHost: fakePluginHost(),
      gateway: gw,
      getLease: () => ({ pluginId: 'wechat', ticket }),
      leasePublicKeys: () => pubPem,
      userId: () => USER_ID,
      deviceId: () => DEVICE_ID,
      leaseNow: () => clock,
      refreshLease: async () => null,
    })

    await bridge.sync()
    assert.ok(!(await toolNames(gw)).includes('link_wechat_accounts_read'), 'beyond-grace expired ticket must not mount')

    // Tamper payload of a valid unexpired ticket (signature no longer matches) -> must never pass offline grace
    const valid = makeTicket({ expMs: nowMs + DAY, nowMs })
    const parts = valid.ticket.split('.')
    const tamperedPayload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    tamperedPayload.tier = 'pro'
    ticket = `${Buffer.from(JSON.stringify(tamperedPayload)).toString('base64url')}.${parts[1]}`
    await bridge.sync()
    assert.ok(!(await toolNames(gw)).includes('link_wechat_accounts_read'), 'tampered ticket must not mount even inside exp')
  })
})

test('concurrent sync() calls share one in-flight lease refresh (single-flight)', async () => {
  await withGateway(async gw => {
    const nowMs = 1_790_000_000_000
    const { pubPem, makeTicket } = makeSigner()
    const fresh = makeTicket({ expMs: nowMs + DAY, nowMs })
    let stored = { pluginId: 'wechat', ticket: makeTicket({ expMs: nowMs - HOUR, nowMs: nowMs - DAY }).ticket }
    let refreshCalls = 0
    let releaseRefresh
    const gate = new Promise(resolve => { releaseRefresh = resolve })

    const bridge = bindPluginHostToMcpGateway({
      pluginHost: fakePluginHost(),
      gateway: gw,
      getLease: () => stored,
      leasePublicKeys: () => pubPem,
      userId: () => USER_ID,
      deviceId: () => DEVICE_ID,
      leaseNow: () => nowMs,
      refreshLease: async () => {
        refreshCalls += 1
        await gate
        stored = { pluginId: 'wechat', ticket: fresh.ticket, verifiedAt: nowMs, payload: fresh.payload }
        return stored
      },
    })

    const p1 = bridge.sync()
    const p2 = bridge.sync()
    const p3 = bridge.sync()
    // Give all three sync calls a tick to reach the shared refresh promise before resolving it
    await new Promise(r => setTimeout(r, 20))
    assert.equal(refreshCalls, 1, 'all concurrent syncs share one refresh in flight')
    releaseRefresh()
    await Promise.all([p1, p2, p3])
    assert.ok((await toolNames(gw)).includes('link_wechat_accounts_read'))
  })
})
