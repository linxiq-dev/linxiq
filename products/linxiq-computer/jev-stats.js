/**
 * The goal loop's calibration records on this computer (the SDK's jev/stats.js says what is in them: numbers and the
 * site's host, never page text, labels or values). One file a day under <home>/jev-stats, kept 30 days and at most
 * 5 MB in all; off with settings.jevStats false. `linxiq jev stats` asks the running linxiq for the summary.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const KEEP_DAYS = 30, MAX_BYTES = 5 * 1024 * 1024, FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/

export function createJevStatsStore({ dir, enabled = () => true, now = () => new Date() }) {
  let pruned = ''
  const files = () => { try { return readdirSync(dir).filter(name => FILE.test(name)).sort() } catch { return [] } }
  function prune(today) {
    if (pruned === today) return
    pruned = today
    const oldest = new Date(`${today}T00:00:00Z`).getTime() - KEEP_DAYS * 86_400_000
    let list = files()
    for (const name of list) if (new Date(`${name.slice(0, 10)}T00:00:00Z`).getTime() < oldest) rmSync(join(dir, name), { force: true })
    list = files()
    let total = list.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)
    while (total > MAX_BYTES && list.length > 1) {
      const name = list.shift()
      total -= statSync(join(dir, name)).size
      rmSync(join(dir, name), { force: true })
    }
  }
  return {
    dir,
    record(entry) {
      if (!enabled()) return
      const at = now(), today = at.toISOString().slice(0, 10)
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        prune(today)
        appendFileSync(join(dir, `${today}.jsonl`), JSON.stringify({ at: at.toISOString(), ...entry }) + '\n', { mode: 0o600 })
      } catch { /* A record never stops the work. */ }
    },
    read(days = KEEP_DAYS) {
      const since = now().getTime() - days * 86_400_000
      return files().filter(name => new Date(`${name.slice(0, 10)}T00:00:00Z`).getTime() >= since - 86_400_000).flatMap(name => {
        try { return readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch { return [] }
      }).filter(entry => Date.parse(entry.at) >= since)
    },
  }
}

const BOUNDS = [0, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
const bucketOf = p => BOUNDS.findLast(bound => p >= bound) ?? 0
const label = bound => {
  const next = BOUNDS[BOUNDS.indexOf(bound) + 1]
  return next === undefined ? `${bound.toFixed(1)}–1.0` : `${bound.toFixed(1)}–${next.toFixed(1)}`
}

/**
 * A threshold suggestion: the lowest bound from which on, everything at or above it went right at least `rate` of
 * the time, with at least `least` cases. undefined while there are too few.
 */
function suggest(items, score, right, { rate = 0.95, least = 20 } = {}) {
  for (const bound of BOUNDS.slice(1)) {
    const above = items.filter(item => score(item) >= bound)
    if (above.length < least) return undefined
    if (above.filter(right).length / above.length >= rate) return bound
  }
  return undefined
}

function table(items, score, right) {
  const rows = new Map()
  for (const item of items) {
    const bound = bucketOf(score(item)), row = rows.get(bound) ?? { range: label(bound), count: 0, right: 0 }
    row.count++
    if (right(item)) row.right++
    rows.set(bound, row)
  }
  return [...rows.entries()].sort((x, y) => x[0] - y[0]).map(([, row]) => ({ ...row, rate: +(row.right / row.count).toFixed(2) }))
}

/** What the records say about the thresholds; only numbers, from records that themselves hold only numbers. */
export function summarizeJevStats(records, { days } = {}) {
  const actions = records.filter(entry => entry.kind === 'action' && Number.isFinite(entry.pTarget) && entry.next)
  const actionRight = entry => entry.ok === true && entry.next.error < 0.5 && entry.next.blocked < 0.5
  const checks = records.filter(entry => entry.kind === 'verify' && Number.isFinite(entry.doneScore))
  const checkRight = entry => entry.status === 'verified'
  const goals = records.filter(entry => entry.kind === 'goal')
  const fills = records.filter(entry => entry.kind === 'fill')
  const byStatus = {}
  for (const goal of goals) byStatus[goal.status] = (byStatus[goal.status] ?? 0) + 1
  const current = goals.at(-1)?.thresholds
  return {
    days, records: records.length,
    goals: { count: goals.length, byStatus, decisionRequests: goals.reduce((sum, goal) => sum + (goal.requests ?? 0), 0) },
    target: { actions: actions.length, buckets: table(actions, entry => entry.pTarget, actionRight),
      suggested: suggest(actions, entry => entry.pTarget, actionRight), current: current?.minTarget },
    done: { checks: checks.length, buckets: table(checks, entry => entry.doneScore, checkRight),
      suggested: suggest(checks, entry => entry.doneScore, checkRight, { least: 10 }), current: current?.doneAt },
    fill: { forms: fills.length, belowThreshold: fills.reduce((sum, fill) => sum + (fill.below ?? 0), 0), picked: fills.reduce((sum, fill) => sum + (fill.picked ?? 0), 0) },
    irreversible: { held: byStatus.needs_confirmation ?? 0, current: current?.irreversibleAt },
  }
}

/** The summary in the person's words, for `linxiq jev stats`. */
export function jevStatsText(summary) {
  const lines = [`Jev 记录（最近 ${summary.days} 天，${summary.records} 条）`]
  if (!summary.records) return [...lines, '还没有记录：Agent 用 goals 做过事以后才会有。'].join('\n')
  const status = Object.entries(summary.goals.byStatus).map(([name, count]) => `${name} ${count}`).join('、')
  lines.push(`目标 ${summary.goals.count} 个（${status}），决策请求 ${summary.goals.decisionRequests} 次`)
  const block = (title, part, unit, current, suggested) => {
    lines.push('', `${title}：${part}${unit}`)
    for (const row of part === 0 ? [] : summaryRows(title, summary)) lines.push(`  把握 ${row.range}：${row.count} 次，做对 ${Math.round(row.rate * 100)}%`)
    lines.push(`  现在的阈值 ${current ?? '—'}；建议 ${suggested ?? '数据还不够'}`)
  }
  block('选控件的把握（minTarget）', summary.target.actions, ' 次动作', summary.target.current, summary.target.suggested)
  block('判断完成的把握（doneAt，用核对结果判断对错）', summary.done.checks, ' 次核对', summary.done.current, summary.done.suggested)
  lines.push('', `表单：${summary.fill.forms} 次一次性分配，分配了 ${summary.fill.picked} 个，因把握不够没分配 ${summary.fill.belowThreshold} 个`)
  lines.push(`不可逆前停下问人：${summary.irreversible.held} 次（阈值 ${summary.irreversible.current ?? '—'}）`)
  return lines.join('\n')
}
const summaryRows = (title, summary) => title.startsWith('选控件') ? summary.target.buckets : summary.done.buckets
