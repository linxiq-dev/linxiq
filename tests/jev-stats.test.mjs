import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJevStatsStore, jevStatsText, summarizeJevStats } from '../products/linxiq-computer/jev-stats.js'

test('records go to a file a day, readable only by the owner, kept 30 days and 5 MB at most, and not at all when off', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'jev-stats-')), 'jev-stats')
  try {
    let clock = new Date('2026-12-14T10:00:00Z'), on = true
    const store = createJevStatsStore({ dir, enabled: () => on, now: () => clock })
    store.record({ kind: 'goal', status: 'done' })
    assert.deepEqual(readdirSync(dir), ['2026-12-14.jsonl'])
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, '2026-12-14.jsonl')).mode & 0o777, 0o600)
    assert.deepEqual(store.read(1).map(entry => [entry.kind, entry.at]), [['goal', '2026-12-14T10:00:00.000Z']])
    on = false
    store.record({ kind: 'goal', status: 'stuck' })
    assert.equal(store.read(1).length, 1, 'off keeps nothing')
    on = true
    // An old day goes after 30 days; a big pile is cut from the oldest.
    writeFileSync(join(dir, '2026-11-01.jsonl'), '{"at":"2026-11-01T00:00:00Z","kind":"goal"}\n')
    writeFileSync(join(dir, '2026-12-10.jsonl'), 'x'.repeat(6 * 1024 * 1024))
    clock = new Date('2026-12-15T09:00:00Z')
    store.record({ kind: 'goal', status: 'done' })
    assert.deepEqual(readdirSync(dir).sort(), ['2026-12-14.jsonl', '2026-12-15.jsonl'])
    assert.equal(store.read(7).length, 2, 'a broken line never breaks the reading')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the summary: success by how sure, and thresholds only once there is enough', () => {
  const action = (pTarget, right) => ({ kind: 'action', pTarget, ok: true, next: { error: right ? 0 : 0.9, done: 0.2, blocked: 0 } })
  const records = [
    ...Array.from({ length: 25 }, () => action(0.85, true)),
    ...Array.from({ length: 10 }, (_, i) => action(0.55, i < 7)),
    ...Array.from({ length: 5 }, () => action(0.35, false)),
    { kind: 'action', pTarget: 0.9, ok: true, final: 'done' },                    // no next round: not counted
    ...Array.from({ length: 12 }, () => ({ kind: 'verify', status: 'verified', doneScore: 0.92 })),
    ...Array.from({ length: 4 }, () => ({ kind: 'verify', status: 'unconfirmed', doneScore: 0.55 })),
    { kind: 'goal', status: 'done', requests: 3, thresholds: { minTarget: 0.3, doneAt: 0.5, irreversibleAt: 0.6 } },
    { kind: 'goal', status: 'needs_confirmation', requests: 2, thresholds: { minTarget: 0.3, doneAt: 0.5, irreversibleAt: 0.6 } },
    { kind: 'fill', picked: 3, below: 1 }]
  const summary = summarizeJevStats(records, { days: 30 })
  assert.equal(summary.target.actions, 40)
  assert.deepEqual(summary.target.buckets.map(row => [row.range, row.count, row.rate]), [['0.3–0.4', 5, 0], ['0.5–0.6', 10, 0.7], ['0.8–0.9', 25, 1]])
  assert.equal(summary.target.suggested, 0.6, 'from 0.6 on everything went right, with 25 cases')
  assert.equal(summary.target.current, 0.3)
  assert.equal(summary.done.suggested, 0.6, 'the checks that held all scored 0.9 and up')
  assert.deepEqual(summary.goals, { count: 2, byStatus: { done: 1, needs_confirmation: 1 }, decisionRequests: 5 })
  assert.deepEqual(summary.fill, { forms: 1, belowThreshold: 1, picked: 3 })
  assert.equal(summary.irreversible.held, 1)
  const few = summarizeJevStats(records.slice(0, 10), { days: 30 })
  assert.equal(few.target.suggested, undefined, 'ten cases are too few')
  const text = jevStatsText(summary)
  assert.match(text, /选控件的把握（minTarget）：40 次动作/)
  assert.match(text, /把握 0\.5–0\.6：10 次，做对 70%/)
  assert.match(text, /现在的阈值 0\.3；建议 0\.6/)
  assert.match(jevStatsText(summarizeJevStats([], { days: 7 })), /还没有记录/)
})
