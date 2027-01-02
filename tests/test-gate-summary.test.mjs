import test from 'node:test'
import assert from 'node:assert/strict'
import { requireExactTapPass } from '../scripts/test-gate-summary.mjs'

test('platform test gate accepts four real passes, rejects skips, missing or duplicated totals and failures', () => {
  const passed = 'TAP version 13\n# tests 4\n# pass 4\n# fail 0\n# skipped 0\n'
  assert.deepEqual(requireExactTapPass(passed,4),{tests:4,pass:4,fail:0,skipped:0})
  assert.throws(()=>requireExactTapPass(passed.replace('# pass 4','# pass 3').replace('# skipped 0','# skipped 1'),4))
  assert.throws(()=>requireExactTapPass(passed.replace('# pass 4\n',''),4))
  assert.throws(()=>requireExactTapPass(passed+'# pass 4\n',4))
  assert.throws(()=>requireExactTapPass(passed.replace('# fail 0','# fail 1'),4))
  assert.throws(()=>requireExactTapPass(passed.replace('# tests 4','# tests 5'),4))
})
