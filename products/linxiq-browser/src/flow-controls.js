export const FLOW_CONTROLS = new Set(['repeatUntil', 'ifExists', 'extract'])

export async function runControl(step, { ready, click, extract }) {
  if (step.action === 'extract') return { rows: await extract(step) }
  const limit = step.action === 'ifExists' ? 1 : step.maxIterations
  let clicks = 0
  while (clicks < limit) {
    const target = await ready()
    if (!target) break
    await click(target)
    clicks += 1
  }
  return { clicks, ...(step.action === 'repeatUntil' ? { limitReached: clicks === limit && Boolean(await ready()) } : {}) }
}

/** This fixed DOM projection is used by both browser adapters. It returns visible text only. */
export function collectRows(selector, fields, maxItems) {
  const output = []
  for (const row of document.querySelectorAll(selector)) {
    if (!row.getClientRects().length || getComputedStyle(row).visibility === 'hidden') continue
    const record = {}
    for (const [key, field] of Object.entries(fields)) {
      const element = field ? row.querySelector(field) : row
      if (!element || !element.getClientRects().length || element.matches('input, textarea, [contenteditable], [data-linxiq-vault-filled]')) record[key] = ''
      else record[key] = (element.innerText ?? '').trim().slice(0, 300)
    }
    output.push(record)
    if (output.length === maxItems) break
  }
  return output
}
