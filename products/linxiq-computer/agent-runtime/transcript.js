/**
 * What happened in a session, in words, from its journal (journal.js): for an Agent or a person reading along, without
 * the protocol around it. The messages as they came are in the journal.
 */
const MARK = { pending: '…', in_progress: '…', completed: '✓', failed: '✗' }
const cut = (value, size) => value.length > size ? `${value.slice(0, size)}…` : value

/** [{ seq, kind: 'task' | 'steer' | 'text' | 'thought' | 'tool' | 'plan' | 'ask' | 'answer' | 'end' | 'note', text }], each thing once at its last state. */
export function transcript(entries, { thoughts = false } = {}) {
  const items = [], tools = new Map(), asks = new Map()
  const push = item => { items.push(item); return item }
  for (const entry of entries) {
    if (entry.replay) continue
    const { seq, event } = entry
    if (event === 'turn') push({ seq, kind: 'task', text: `${entry.ref ? `(${entry.ref}) ` : ''}${entry.text}` })
    else if (event === 'steer') push({ seq, kind: 'steer', text: entry.text })
    else if (event === 'asks') asks.set(entry.ask, push({ seq, kind: 'ask', text: [entry.title, ...(entry.details ?? [])].join(' — ') }))
    else if (event === 'answered') push({ seq, kind: 'answer', text: `${entry.decision}${entry.by ? ` (${entry.by})` : ''}: ${entry.title}` })
    else if (event === 'turn-end') push({ seq, kind: 'end', text: entry.error ?? entry.stopReason })
    else if (event === 'limit') push({ seq, kind: 'note', text: `limit reached: ${entry.limit} ${entry.value}` })
    else if (event === 'failed') push({ seq, kind: 'note', text: `failed: ${entry.error}` })
    else if (event === 'closed' || event === 'stop') push({ seq, kind: 'note', text: event })
    const update = entry.method === 'session/update' ? entry.params?.update : undefined
    const kind = update?.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const name = kind === 'agent_message_chunk' ? 'text' : 'thought'
      const words = update.content?.type === 'text' ? update.content.text : `[${update.content?.type ?? 'content'}]`
      const before = items.at(-1)
      if (before?.kind === name && before.message === update.messageId) { before.text += words; before.seq = seq } else push({ seq, kind: name, message: update.messageId, text: words })
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const tool = tools.get(update.toolCallId) ?? push({ seq, kind: 'tool', title: '', status: 'pending' })
      tools.set(update.toolCallId, tool)
      if (update.title) tool.title = update.title
      if (update.status) tool.status = update.status
      const files = (update.content ?? []).filter(part => part.type === 'diff').map(part => part.path)
      if (files.length) tool.files = files
      tool.text = `${MARK[tool.status] ?? tool.status} ${cut(tool.title.replace(/\s+/g, ' '), 200)}${tool.files ? ` [${tool.files.join(', ')}]` : ''}`
    } else if (kind === 'plan') push({ seq, kind: 'plan', text: (update.entries ?? []).map(step => `${step.status === 'completed' ? '[x]' : step.status === 'in_progress' ? '[>]' : '[ ]'} ${step.content}`).join('\n') })
  }
  return items.filter(item => (thoughts || item.kind !== 'thought') && item.text?.trim()).map(({ seq, kind, text }) => ({ seq, kind, text: text.trim() }))
}

const LABEL = { task: '任务', steer: '插话', text: '', thought: '思考', tool: '工具', plan: '计划', ask: '请求', answer: '答复', end: '结束', note: '' }

/** The transcript as lines, the latest `limit` characters of it. */
export function transcriptText(items, { limit = 12_000 } = {}) {
  const lines = items.map(({ kind, text }) => `${LABEL[kind] ? `[${LABEL[kind]}] ` : ''}${text}`)
  let size = 0, from = lines.length
  while (from > 0 && size + lines[from - 1].length <= limit) size += lines[--from].length + 1
  if (from === lines.length && lines.length) return `…${lines.at(-1).slice(-limit)}`
  return `${from ? `… (${from} earlier left out)\n` : ''}${lines.slice(from).join('\n')}`
}
