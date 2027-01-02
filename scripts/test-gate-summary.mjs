import assert from 'node:assert/strict'

/** Parse only the TAP runner's unindented final counts. Missing, repeated, or
 * unexpected/skipped results fail rather than being converted to success. */
export function requireExactTapPass(stdout, expected) {
  const counts = {}
  for (const match of stdout.matchAll(/^# (tests|pass|fail|skipped) (\d+)\s*$/gm)) {
    assert.equal(counts[match[1]], undefined, 'duplicate TAP total')
    counts[match[1]] = Number(match[2])
  }
  assert.deepEqual(counts, { tests: expected, pass: expected, fail: 0, skipped: 0 })
  return counts
}
