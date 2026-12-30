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
    'Send product feedback (send {kind, title, details?, area?}) or list feedback (list {limit?, offset?, includeDetails?}) to the Linxiq team.',
    'When an issue arises, summarize it in one line for your user and ask whether to send it; send only once they agree, one item per issue.',
    'About linxiq only: never passwords, codes, keys, personal data, or private file/page/screen/message contents.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['send', 'list'] },
      kind: { type: 'string', enum: FEEDBACK_KINDS, description: 'For send: problem, suggestion or other' },
      title: { type: 'string', maxLength: 120, description: 'For send: one line, what it is about' },
      details: { type: 'string', maxLength: 4000, description: 'For send: what you did, what happened, what you expected' },
      area: { type: 'string', maxLength: 64, description: 'For send: the tool or part of linxiq (link_computer, link_services, sign-in…)' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'For list: max items to return (default 20, max 100)' },
      offset: { type: 'integer', minimum: 0, description: 'For list: items to skip (default 0)' },
      includeDetails: { type: 'boolean', description: 'For list: include truncated feedback details body (default false)' },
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
export function feedbackLine(item, { includeDetails = false } = {}) {
  const who = item.by?.name ? `, ${item.by.name}` : ''
  const detailText = includeDetails && typeof item.details === 'string' && item.details.trim()
    ? `\n  详情：${item.details.trim().slice(0, 300)}${item.details.trim().length > 300 ? '…' : ''}`
    : ''
  return `- [${FEEDBACK_STATUS[item.status] ?? item.status}] ${item.kind}: ${item.title} (${day(item.at ?? item.createdAt ?? Date.now())}${who}${item.area ? `, ${item.area}` : ''})`
    + detailText
    + (item.reply ? `\n  回复：${item.reply}` : '')
}

/**
 * The tool's call. `request(method, path, body?)` is a call to the account's Server as this Agent; `agent` the Agent
 * application (its MCP client name: claude-code, codex…); `version` linxiq's version here.
 */
export async function callFeedback(args, { request, agent, version }) {
  const { action, kind, title, details, area, limit, offset, includeDetails } = args ?? {}
  if (action === 'list') {
    const pageLimit = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 20
    const pageOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0
    const fetchLimit = Math.min(100, pageOffset + pageLimit)
    const { items = [] } = await request('GET', `/api/v1/feedback?limit=${fetchLimit}`)
    if (!items.length) return text('No feedback from this account yet.')
    const slice = pageOffset > 0 ? items.slice(pageOffset, pageOffset + pageLimit) : items.slice(0, pageLimit)
    if (!slice.length) return text(`No feedback items at offset ${pageOffset} (total available: ${items.length}).`)
    const header = pageOffset > 0 || items.length > slice.length
      ? `This account's feedback (showing ${pageOffset + 1}–${pageOffset + slice.length} of ${items.length}, newest first):`
      : `This account's feedback (${slice.length}, newest first):`
    return text([header, ...slice.map(item => feedbackLine(item, { includeDetails: includeDetails === true }))].join('\n'))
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
