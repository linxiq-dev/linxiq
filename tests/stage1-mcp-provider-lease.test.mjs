import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { bindPluginHostToMcpGateway } from '../products/linxiq-computer/plugins/mcp-provider.js'
import { createLeaseSiteKeyCache } from '../products/linxiq-computer/plugins/market.js'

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

// Synthetic gateway and host isolate local admission and pending refresh ordering;
// no devices, actual plugin side effects or online lease endpoint are used.
function localAdmissionFixture(options) {
  const mounted = new Map()
  const status = () => ({ plugins: ['wechat', 'healthy'].map(id => ({
    id, enabled: true, state: 'ready', tools: [id + '_status'],
  })) })
  let invocations = 0
  const bridge = bindPluginHostToMcpGateway({
    pluginHost: {
      status,
      async call() { invocations++; return { result: { content: [{ type: 'text', text: 'fixture' }] } } },
    },
    gateway: {
      registerPlugin: plugin => mounted.set(plugin.id, plugin),
      unregisterPlugin: id => mounted.delete(id),
    },
    ...options,
  })
  return { bridge, mounted, invocations: () => invocations }
}

test('invalid replacement immediately removes a mounted lease even while refresh is held; stale closure cannot dispatch or resurrect', { timeout: 3000 }, async () => {
  const nowMs = 1_790_000_000_000
  const { pubPem, makeTicket } = makeSigner()
  let ticket = makeTicket({ expMs: nowMs + DAY, nowMs }).ticket
  const refresh = Promise.withResolvers(), started = Promise.withResolvers()
  const { bridge, mounted, invocations } = localAdmissionFixture({
    getLease: id => id === 'wechat' ? ticket : null,
    leasePublicKeys: pubPem, userId: () => USER_ID, deviceId: () => DEVICE_ID,
    leaseNow: () => nowMs,
    refreshLease: () => { started.resolve(); return refresh.promise },
  })
  await bridge.sync()
  const old = mounted.get('wechat')
  ticket = 'malformed.invalid'
  const updating = bridge.sync()
  try {
    await started.promise
    assert.ok(!mounted.has('wechat'))
    assert.ok(mounted.has('healthy'))
    await assert.rejects(old.call('wechat_status', {}), err => ['PLUGIN_LEASE_INVALID', 'PLUGIN_UNAVAILABLE'].includes(err.code))
    assert.equal(invocations(), 0)
    // A newer valid local lease can admit independently of a hung old refresh.
    ticket = makeTicket({ expMs: nowMs + DAY, nowMs: nowMs - HOUR }).ticket
    await bridge.sync()
    const replacement = mounted.get('wechat')
    assert.ok(replacement)
    await replacement.call('wechat_status', {})
    await assert.rejects(old.call('wechat_status', {}), { code: 'PLUGIN_UNAVAILABLE' })
    assert.equal(invocations(), 1)
  } finally { refresh.resolve(null); await updating }
  assert.ok(mounted.has('wechat'), 'older refresh must not delete newer valid registration')
})

test('live handler checks current local lease identity and grace before dispatch; valid grace does not wait for WAN refresh', { timeout: 3000 }, async () => {
  const nowMs = 1_790_000_000_000
  let clock = nowMs, identity = DEVICE_ID
  const { pubPem, makeTicket } = makeSigner()
  const ticket = makeTicket({ expMs: nowMs + HOUR, nowMs }).ticket
  const refresh = Promise.withResolvers(), started = Promise.withResolvers()
  let refreshCalls = 0
  const { bridge, mounted, invocations } = localAdmissionFixture({
    getLease: id => id === 'wechat' ? ticket : null,
    leasePublicKeys: pubPem, userId: () => USER_ID, deviceId: () => identity,
    leaseNow: () => clock,
    refreshLease: () => { refreshCalls++; started.resolve(); return refresh.promise },
  })
  await bridge.sync()
  let live = mounted.get('wechat')
  clock += 2 * HOUR // Valid signed offline-grace lease.
  await live.call('wechat_status', {})
  assert.equal(refreshCalls, 0, 'a normal call must not make an online entitlement refresh')
  const updating = bridge.sync()
  try {
    await started.promise
    live = mounted.get('wechat')
    assert.ok(live, 'valid signed grace remains available while refresh is pending')
    await live.call('wechat_status', {})
    assert.equal(invocations(), 2)
    identity = 'other-device'
    await assert.rejects(live.call('wechat_status', {}), { code: 'PLUGIN_LEASE_MISMATCH' })
    assert.equal(invocations(), 2)
    assert.ok(!mounted.has('wechat'))
    identity = DEVICE_ID
    clock += 8 * DAY
  } finally { refresh.resolve(null); await updating }
  assert.ok(!mounted.has('wechat'), 'beyond-grace ticket must not be mounted after identity changes')
  assert.equal(refreshCalls, 1)
})

test('call-time check rejects a removed local ticket or unavailable key once entitlement is required; optional plugins remain available', async () => {
  const nowMs = 1_790_000_000_000
  let clock = nowMs
  const { pubPem, makeTicket } = makeSigner()
  const valid = makeTicket({ expMs: nowMs + HOUR, nowMs }).ticket
  let ticket = valid, key = pubPem
  const { bridge, mounted, invocations } = localAdmissionFixture({
    getLease: id => id === 'wechat' ? ticket : null,
    leasePublicKeys: () => key, userId: () => USER_ID, deviceId: () => DEVICE_ID,
    leaseNow: () => clock,
  })
  await bridge.sync()
  const live = mounted.get('wechat')
  ticket = null
  await assert.rejects(live.call('wechat_status', {}), { code: 'PLUGIN_LEASE_INVALID' })
  assert.equal(invocations(), 0)
  await bridge.sync()
  assert.ok(!mounted.has('wechat'))
  assert.ok(mounted.has('healthy'))
  ticket = valid
  await bridge.sync()
  key = null
  await assert.rejects(mounted.get('wechat').call('wechat_status', {}), { code: 'PLUGIN_LEASE_INVALID' })
  assert.equal(invocations(), 0)
  key = pubPem
  await bridge.sync()
  clock += 9 * DAY
  await assert.rejects(mounted.get('wechat').call('wechat_status', {}), { code: 'PLUGIN_LEASE_EXPIRED' })
  assert.equal(invocations(), 0)
  assert.ok(!mounted.has('wechat'))
})

test('an explicit authority refusal is not offline grace; a new signed ticket can restore access', async () => {
  const nowMs = 1_790_000_000_000
  const { pubPem, makeTicket } = makeSigner()
  let clock = nowMs, ticket = makeTicket({ expMs: nowMs + HOUR, nowMs }).ticket
  const { bridge, mounted, invocations } = localAdmissionFixture({
    getLease: id => id === 'wechat' ? ticket : null,
    leasePublicKeys: pubPem, userId: () => USER_ID, deviceId: () => DEVICE_ID,
    leaseNow: () => clock,
    refreshLease: async () => { throw Object.assign(new Error('fixture authority refusal'), { code: 'PRO_PLAN_REQUIRED' }) },
  })
  await bridge.sync()
  clock += 2 * HOUR
  await bridge.sync()
  assert.ok(!mounted.has('wechat'))
  await bridge.sync()
  assert.ok(!mounted.has('wechat'), 'failure cooldown cannot restore a rejected ticket through grace')
  ticket = makeTicket({ expMs: clock + DAY, nowMs: clock }).ticket
  await bridge.sync()
  await mounted.get('wechat').call('wechat_status', {})
  assert.equal(invocations(), 1)
})

test('only trusted TLS site keys persist across offline startup; exact server scope and key rotation reject foreign tickets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-lease-site-key-'))
  const server = 'https://fixture-dev.invalid/'
  const other = 'https://fixture-other.invalid/'
  const nowMs = 1_790_000_000_000
  const original = makeSigner(), rotated = makeSigner()
  let calls = 0
  try {
    const activated = createLeaseSiteKeyCache({
      directory: dir,
      fetchKeys: async ({ server: received }) => {
        assert.equal(received, server)
        calls++
        return { pluginLeasePublicKey: original.pubPem }
      },
    })
    assert.equal(await activated.refresh('http://fixture-dev.invalid/'), null)
    assert.equal(calls, 0)
    assert.equal(await activated.refresh(server), original.pubPem)
    assert.equal(calls, 1)
    const offline = createLeaseSiteKeyCache({
      directory: dir, fetchKeys: async () => { throw new Error('fixture offline') },
    })
    assert.equal(offline.get(server), original.pubPem)
    assert.equal(await offline.refresh(server), original.pubPem)
    assert.equal(offline.get(other), null)
    assert.equal(offline.get('https://fixture-dev.invalid:8443/'), null)
    assert.equal(offline.get('https://fixture-dev.invalid/other'), null)
    let activeServer = server, keyCache = offline
    const ticket = original.makeTicket({ expMs: nowMs - HOUR, nowMs: nowMs - DAY }).ticket
    const fixture = localAdmissionFixture({
      getLease: id => id === 'wechat' ? ticket : null,
      leasePublicKeys: () => keyCache.get(activeServer),
      userId: () => USER_ID, deviceId: () => DEVICE_ID, leaseNow: () => nowMs,
    })
    await fixture.bridge.sync()
    await fixture.mounted.get('wechat').call('wechat_status', {})
    assert.equal(fixture.invocations(), 1)
    activeServer = other
    await assert.rejects(fixture.mounted.get('wechat').call('wechat_status', {}), { code: 'PLUGIN_LEASE_INVALID' })
    assert.equal(fixture.invocations(), 1)
    activeServer = server
    keyCache = createLeaseSiteKeyCache({
      directory: dir, fetchKeys: async () => ({ pluginLeasePublicKey: rotated.pubPem }),
    })
    assert.equal(await keyCache.refresh(server), rotated.pubPem)
    await fixture.bridge.sync()
    assert.ok(!fixture.mounted.has('wechat'), 'old key is not usable after successful rotation')
    // A malformed successful response invalidates both memory and disk; an
    // offline restart cannot resurrect the formerly cached trust root.
    keyCache = createLeaseSiteKeyCache({
      directory: dir, fetchKeys: async () => ({ pluginLeasePublicKey: 'not-an-ed25519-key' }),
    })
    assert.equal(await keyCache.refresh(server), null)
    assert.equal(createLeaseSiteKeyCache({ directory: dir }).get(server), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('persisted explicit denial prevents offline daemon restart from admitting the rejected ticket', async () => {
  const nowMs = 1_790_000_000_000
  const { pubPem, makeTicket } = makeSigner()
  let stored = { ticket: makeTicket({ expMs: nowMs - HOUR, nowMs: nowMs - DAY }).ticket, deniedCode: 'PRO_PLAN_REQUIRED' }
  const { bridge, mounted } = localAdmissionFixture({
    getLease: id => id === 'wechat' ? stored : null,
    leasePublicKeys: pubPem, userId: () => USER_ID, deviceId: () => DEVICE_ID,
    leaseNow: () => nowMs,
  })
  await bridge.sync()
  assert.ok(!mounted.has('wechat'))
  assert.ok(mounted.has('healthy'))
  stored = { ticket: makeTicket({ expMs: nowMs + DAY, nowMs }).ticket }
  await bridge.sync()
  assert.ok(mounted.has('wechat'))
})
