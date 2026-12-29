/**
 * link_feedback: an Agent tells the team that makes linxiq what failed, got in its way or could be better, while it
 * uses linxiq (the Server keeps it: linxiq-remote products/remote-server/src/feedback.ts). The team reads every item
 * and answers with a status and a reply, which the account's Agents read back (list) — so the same thing is not sent
 * twice and the Agent learns what changed.
 *
 * The Server records who sent it (the Agent and the computer it runs on), its linxiq version and platform; the tool
 * sends only what the Agent writes, and refuses text that looks like a secret (conventions.js).
 */
import { looksSecret } from './vault-secrets.js'

export const FEEDBACK_KINDS = ['problem', 'suggestion', 'other']
export const FEEDBACK_STATUS = { new: '未读', seen: '已看', planned: '已排期', done: '已解决', declined: '不做' }

export const FEEDBACK_TOOL = {
  name: 'link_feedback',
  description: [
    'Feedback to the team that makes linxiq (反馈): something in linxiq that failed, got in your way or could be better — a tool error or an unexpected result, a description that misled you, a step that was slow or took many calls, something missing. The team reads every item and answers; this is how linxiq changes.',
    'send {kind, title, details?, area?}: kind problem | suggestion | other; title one line; details what you did, what happened and what you expected (tool names, the arguments in outline, error codes, how often); area the tool or part (link_computer, link_services, sign-in…). When something comes up, tell your user in a line what you would report and ask whether to send it; send only once they agree, one item per issue.',
    'list: this account\'s feedback with its status and the team\'s replies; read it before sending the same thing again.',
    'About linxiq only: never passwords, codes, keys, personal data, or the contents of files, pages, screens or messages.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['send', 'list'] },
      kind: { type: 'string', enum: FEEDBACK_KINDS, description: 'For send: problem, suggestion or other' },
      title: { type: 'string', maxLength: 120, description: 'For send: one line, what it is about' },
      details: { type: 'string', maxLength: 4000, description: 'For send: what you did, what happened, what you expected' },
      area: { type: 'string', maxLength: 64, description: 'For send: the tool or part of linxiq (link_computer, link_services, sign-in…)' },
    },
    required: ['action'],
    additionalProperties: false,
  },
}

const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) })
const day = at => {
  const d = new Date(at)
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : 'unknown'
}

/** One feedback item as a line (and its reply under it). */
export function feedbackLine(item) {
  const who = item.by?.name ? `, ${item.by.name}` : ''
  return `- [${FEEDBACK_STATUS[item.status] ?? item.status}] ${item.kind}: ${item.title} (${day(item.at ?? item.createdAt ?? Date.now())}${who}${item.area ? `, ${item.area}` : ''})`
    + (item.reply ? `\n  回复：${item.reply}` : '')
}

/**
 * The tool's call. `request(method, path, body?)` is a call to the account's Server as this Agent; `agent` the Agent
 * application (its MCP client name: claude-code, codex…); `version` linxiq's version here.
 */
export async function callFeedback(args, { request, agent, version }) {
  const { action, kind, title, details, area } = args ?? {}
  if (action === 'list') {
    const { items = [] } = await request('GET', '/api/v1/feedback?limit=30')
    if (!items.length) return text('No feedback from this account yet.')
    return text([`This account's feedback (${items.length}, newest first):`, ...items.map(feedbackLine)].join('\n'))
  }
  if (action !== 'send') return text('action is send or list', true)
  const clean = value => typeof value === 'string' && value.trim() ? value.trim() : undefined
  if (!FEEDBACK_KINDS.includes(kind) || !clean(title)) return text('send takes kind (problem, suggestion or other) and title (one line)', true)
  if ([title, details, area].some(value => typeof value === 'string' && looksSecret(value))) {
    return text('This looks like it holds a password, code, key or card number: feedback is about linxiq\'s behavior only. Leave those out and send again.', true)
  }
  const body = { kind, title: clean(title).slice(0, 120), ...(clean(details) ? { details: clean(details).slice(0, 4000) } : {}),
    ...(clean(area) ? { area: clean(area).slice(0, 64) } : {}), ...(agent ? { agent: String(agent).slice(0, 64) } : {}),
    ...(version && version !== 'dev' && version !== 'test' ? { version: String(version).slice(0, 64) } : {}) }
  const sent = await request('POST', '/api/v1/feedback', body)
  const feedbackId = sent?.id ?? sent?.feedback?.id ?? ''
  return text(`Sent to the linxiq team (feedback ${feedbackId}); list shows the team's answer later.`)
}
