import assert from 'node:assert/strict'
import test from 'node:test'
import { hostRateSample } from '../products/linxiq-computer/viewer.js'

test('the computer\'s capture rate is timed by the computer, so keepalives every 3 s read a steady 60 from counts every 2 s', () => {
  // dsh-screen counts every 2 s (60 pictures a second); the viewer asks every 3 s and gets the latest counts.
  const countsAt = t => { const at = Math.floor(t / 2000) * 2000; return { flow: { captured: at * 0.06, toEncoder: at * 0.06, encoded: at * 0.06, bitrateSets: 0 }, flowAt: at } }
  let last, rates = []
  for (let t = 3000; t <= 30_000; t += 3000) {
    const { flow, flowAt } = countsAt(t)
    const sample = hostRateSample(last, flow, flowAt)
    last = sample.last
    if (sample.host) rates.push(sample.host.capturedFps)
  }
  assert.ok(rates.length >= 8, `rates: ${rates}`)
  assert.deepEqual([...new Set(rates)], [60], 'timed by the viewer instead they went 40, 80, 40')
})

test('the same counts again, counts that went back (a new stream) and an untimed computer make no rates', () => {
  const first = hostRateSample(undefined, { captured: 0, encoded: 0 }, 1000).last
  assert.equal(hostRateSample(first, { captured: 0, encoded: 0 }, 1000).host, undefined, 'the same counts')
  const later = hostRateSample(first, { captured: 120, encoded: 118 }, 3000)
  assert.deepEqual(later.host, { capturedFps: 60, encodedFps: 59, toEncoderFps: 0, bitrateSets: 0 })
  assert.equal(hostRateSample(later.last, { captured: 10, encoded: 10 }, 5000).host, undefined, 'counts went back')
  assert.equal(hostRateSample(later.last, { captured: 240, encoded: 240 }, undefined).host, undefined, 'an older computer, no flowAt')
})
