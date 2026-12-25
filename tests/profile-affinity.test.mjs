import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowsers, agentDataFolder } from '../products/linxiq-computer/agent-browsers.js'

function setup(t, gateway) {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-affinity-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agents = new AgentBrowsers({
    home, token: () => 't'.repeat(43), source: () => home, installed: () => true,
    connected: () => false, waitFor: async () => false, launch: () => {}, proxyGateway: gateway,
  })
  return { home, agents }
}

test('pool profile selects a dedicated node and rejects IPv6 drift without an orphan data folder', async t => {
  const released = []
  const gateway = {
    async lease(input) { assert.deepEqual(input.excludeNodeIds, []); return { leaseId: 'lease-1', nodeId: 'node-a', country: 'US', timezone: 'America/New_York', http: 'http://127.0.0.1:1', hasIpv6Drift: true } },
    async release(id) { released.push(id) },
  }
  const { home, agents } = setup(t, gateway)
  const created = agents.create({ name: '固定出口', network: { mode: 'pool', country: 'US', pinNode: true } })
  await assert.rejects(agents.open(created.id), { code: 'PROXY_IPV6_DRIFT' })
  assert.deepEqual(released, ['lease-1'])
  assert.equal(existsSync(agentDataFolder(home, created.id)), false)
  const saved = JSON.parse(readFileSync(join(home, 'agent-browsers.json'), 'utf8'))
  assert.equal(saved.profiles.length, 1)
  assert.equal(saved.profiles[0].name, '固定出口')
})

test('pool affinity excludes nodes pinned by another profile', async t => {
  let request
  const gateway = {
    async lease(input) { request = input; return { leaseId: 'lease-2', nodeId: 'node-b', country: 'US', timezone: 'America/Los_Angeles', http: 'http://127.0.0.1:1' } },
    async release() {},
  }
  const { agents } = setup(t, gateway)
  const first = agents.create({ name: '一号', network: { mode: 'pool', country: 'US', nodeId: 'node-a', pinNode: true } })
  agents.create({ name: '二号', network: { mode: 'pool', country: 'US', pinNode: true } })
  await assert.rejects(agents.prepareNetwork(agents.find(first.id)), { code: 'PROXY_NODE_MISMATCH' })
  const second = agents.find('二号')
  await agents.prepareNetwork(second)
  assert.deepEqual(request.excludeNodeIds, ['node-a'])
})

test('failed pinned creation removes only the new ledger entry', async t => {
  const { agents } = setup(t, { lease: async () => { throw Error('missing node') }, release: async () => {} })
  const previous = agents.create({ name: 'existing' })
  await assert.rejects(agents.createBound({ name: 'new', network: { mode: 'pool', pinNode: true } }), /missing node/)
  assert.deepEqual(agents.list().map(p => p.id), [previous.id])
})

test('a different IP on the same fixed node aborts the transaction', async t => {
  const { agents } = setup(t, { lease: async () => ({ leaseId: 'lease', nodeId: 'fixture', exitIp: '192.0.2.2',
    country: 'SG', timezone: 'Asia/Singapore', hasIpv6Drift: false }), release: async () => {} })
  await assert.rejects(agents.createBound({ name: 'new', network: { mode: 'pool', nodeId: 'fixture', pinNode: true,
    expectedExitIp: '192.0.2.1' } }), { code: 'PROXY_EXIT_MISMATCH' })
  assert.equal(agents.list().length, 0)
})

test('prepareNetwork mismatch on an already-active lease preserves the running browser lease', async t => {
  const released = []
  let activeOwnerId = ''
  const gateway = {
    status() {
      return { leases: activeOwnerId ? [{ leaseId: 'lease-existing', ownerId: activeOwnerId }] : [] }
    },
    async lease() {
      return {
        leaseId: 'lease-existing',
        nodeId: 'fixture',
        exitIp: '192.0.2.2',
        country: 'TW',
        timezone: 'Asia/Taipei',
        hasIpv6Drift: false,
        http: 'http://127.0.0.1:18087',
      }
    },
    async release(id) { released.push(id) },
  }
  const { agents } = setup(t, gateway)
  const created = agents.create({
    name: '运行中浏览器',
    network: { mode: 'pool', nodeId: 'fixture', pinNode: true, expectedExitIp: '192.0.2.1' },
  })
  activeOwnerId = `browser:${created.id}`
  await assert.rejects(agents.prepareNetwork(agents.find(created.id)), { code: 'PROXY_EXIT_MISMATCH' })
  assert.deepEqual(released, [], 'pre-existing active lease must NOT be released on validation mismatch')
})
