import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserKeepalive } from '../products/linxiq-computer/browser-keepalive.js'

test('BrowserKeepalive refreshes running keepalive profiles on randomized intervals and falls back to open when tab missing', async () => {
  let nowMs = 1_000_000
  const calls = []
  let rngSeq = 0
  const rngVals = [0.25, 0.75, 0.5]
  const profiles = {
    touched: [],
    touch(id) { this.touched.push(id) },
    list: () => [
      { id: 'agent-111111', title: 'Agent·Muse-1', browser: 'fingerprint-agent-111111', running: true, keepalive: { enabled: true, url: 'https://muse.ai', minIntervalSec: 300, maxIntervalSec: 900 } },
      { id: 'agent-222222', title: 'Agent·Daily', browser: 'edge-agent-222222', running: true },
    ],
  }
  const ka = new BrowserKeepalive({
    profiles,
    now: () => nowMs,
    rng: () => rngVals[rngSeq++ % rngVals.length],
    callBrowser: async (browserId, args) => {
      calls.push({ browserId, args })
      if (args.action === 'reload' && calls.length === 1) return { success: false, error: 'Session keepalive has no tab: open a URL first' }
      return { success: true, page: { url: 'https://muse.ai/' } }
    },
  })

  // First tick schedules next due time without firing immediately
  await ka.tick()
  assert.equal(calls.length, 0)
  const firstDue = ka.status('agent-111111').nextAt
  // min=300s, max=900s, rng=0.25 -> +450s
  assert.equal(firstDue, 1_000_000 + 450_000)

  // Before due: still no call
  nowMs = firstDue - 1000
  await ka.tick()
  assert.equal(calls.length, 0)

  // At due: tries reload -> falls back to open https://muse.ai -> schedules next with different jitter (0.75 -> +750s)
  nowMs = firstDue
  await ka.tick()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].args.action, 'reload')
  assert.equal(calls[1].args.action, 'open')
  assert.equal(calls[1].args.url, 'https://muse.ai')
  assert.equal(ka.status('agent-111111').last.ok, true)
  assert.equal(ka.status('agent-111111').nextAt, firstDue + 750_000)
  assert.deepEqual(profiles.touched, ['agent-111111'])
})
