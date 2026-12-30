/**
 * Canonical `link_secrets` core tool for the 1.0 local MCP gateway (终态 §8.2 / §8.5).
 *
 * `link_secrets` is the unified entry point for vault secrets and environment variables:
 *  - `list` (default, via `op` or legacy `action`) lists names, kinds, notes, usage scopes (command / browser /
 *    computer / flow), allowed hosts and allowed Agents. Plaintext values are never returned.
 *  - `request` sends an HTTP request with `{{secret}}` substituted on the target computer to the entry's
 *    whitelisted hosts; the response is masked by the underlying secrets implementation.
 *  - `status` reports non-sensitive vault readiness fields.
 * Agents cannot create or modify secret values or modify environment variables through this tool.
 *
 * All dependencies are injected (`createLinkSecretsCoreTool(deps)`), keeping this module free of Electron,
 * local config files and live gateway imports.
 */

export const LINK_SECRETS_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    op: { type: 'string', enum: ['status', 'list', 'request'] },
    action: { type: 'string' },
    secret: { type: 'string' },
    url: { type: 'string' },
    method: { type: 'string' },
    body: {},
    headers: { type: 'object' },
    device: { type: 'string' },
  },
}

const LINK_SECRETS_DESCRIPTION = 'Use vault secrets and environment variables without seeing plaintext. Use list (default; op:"list" or action:"list", optional device) to see available secret and environment variable names, kinds, notes, allowed hosts, usage scopes (command / browser / computer / flow) and allowed Agents — values are never returned. Use request {secret, url, method?, headers?, body?, device?} to send an HTTP request from that computer to the secret\'s whitelisted hosts with {{secret}} filled in (response masked). Use status (op:"status") to check vault readiness. Agents cannot create or modify secret values; ask the person to add or edit them on the 保险箱 page.'

// Explicit status whitelist: readiness flags only, never key material, session tokens or internal fields.
const STATUS_FIELDS = Object.freeze([
  'state', 'status', 'open', 'enabled', 'disabled', 'deviceEnabled',
  'vaultEpoch', 'epoch', 'vaultPolicy', 'policy',
  'confirmOnOldDevice', 'rebuildPending', 'pollingStopped', 'code',
  'device', 'commands',
])

// Values shorter than 3 chars are skipped by redactSecretVariants: 1–2 char strings (single letters, short digits,
// common flags) appear constantly in ordinary output, so masking them causes widespread false positives while
// adding negligible secrecy. Real vault secrets are long tokens/passwords; >= 3 avoids clobbering normal text.
const MIN_REDACT_SECRET_LENGTH = 3

const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })

function fail(message, code = 'INVALID_REQUEST') {
  return Object.assign(new Error(message), { code })
}

/** Explicit whitelist projection of a vault/variable entry: NEVER spreads the raw object, never leaks values. */
function publicEntry(entry) {
  const x = entry && typeof entry === 'object' ? entry : {}
  return {
    id: x.id,
    name: x.name,
    kind: x.kind,
    hosts: Array.isArray(x.hosts) ? [...x.hosts] : x.hosts,
    command: !!x.command,
    note: x.note,
    scopes: x.scopes ?? {
      command: !!x.command,
      browser: (x.hosts?.length ?? 0) > 0,
      computer: true,
      flow: true,
    },
    ...(x.allowedAgents ? { agents: x.allowedAgents } : {}),
  }
}

function publicStatus(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const field of STATUS_FIELDS) {
    if (source[field] !== undefined) out[field] = source[field]
  }
  return out
}

/**
 * Replace every form of each secret value in `text` with `'***'`.
 * Covered forms: raw string, `encodeURIComponent(value)`, standard base64, lowercase hex and uppercase hex.
 *  - Values shorter than 3 characters are skipped (see MIN_REDACT_SECRET_LENGTH above).
 *  - All candidate encodings are deduplicated and sorted longest-first so replacing a short secret or short
 *    encoding cannot corrupt a longer secret that contains it (and regex metacharacters are never an issue
 *    because replacement uses split/join rather than RegExp).
 *
 * @param {unknown} text non-strings are coerced with `String` (`null`/`undefined` become `''`)
 * @param {Iterable<string>|string} secretValues plaintext values to mask
 * @returns {string}
 */
export function redactSecretVariants(text, secretValues) {
  let out = text === undefined || text === null ? '' : String(text)
  const list = Array.isArray(secretValues)
    ? secretValues
    : secretValues && typeof secretValues[Symbol.iterator] === 'function' && typeof secretValues !== 'string'
      ? [...secretValues]
      : secretValues !== undefined && secretValues !== null ? [secretValues] : []

  const variants = new Set()
  for (const value of list) {
    if (typeof value !== 'string' || value.length < MIN_REDACT_SECRET_LENGTH) continue
    const bytes = Buffer.from(value, 'utf8')
    const hex = bytes.toString('hex')
    for (const form of [value, encodeURIComponent(value), bytes.toString('base64'), hex, hex.toUpperCase()]) {
      if (form.length >= MIN_REDACT_SECRET_LENGTH) variants.add(form)
    }
  }

  const ordered = [...variants].sort((a, b) => b.length - a.length)
  for (const form of ordered) out = out.split(form).join('***')
  return out
}

/**
 * @param {{
 *   getStatus?: (query?: { device?: string, agentLabel?: string }) => Promise<object>|object,
 *   listEntries?: (query: { device?: string, agentLabel?: string }) => Promise<object|Array>|object|Array,
 *   secretsOperation?: (params: object, meta?: object) => Promise<any>,
 *   resolveAgentLabel?: (context: { agentLabel?: string, sessionId?: string, requestId?: string, device?: string, args: object }) => string|Promise<string>,
 * }} deps
 */
export function createLinkSecretsCoreTool({ getStatus, listEntries, secretsOperation, resolveAgentLabel } = {}) {
  async function callerLabel(input, meta) {
    const fallback = typeof meta?.agentLabel === 'string' && meta.agentLabel ? meta.agentLabel : 'Agent'
    if (typeof resolveAgentLabel !== 'function') return fallback
    const resolved = await resolveAgentLabel({
      ...(meta && typeof meta === 'object' ? meta : {}),
      device: input.device,
      args: input,
    })
    return typeof resolved === 'string' && resolved.trim() ? resolved : fallback
  }

  async function listSecrets(input, meta) {
    const agentLabel = await callerLabel(input, meta)
    if (typeof listEntries === 'function') {
      const raw = await listEntries({ device: input.device, agentLabel })
      if (Array.isArray(raw)) return { secrets: raw.map(publicEntry) }
      const data = raw && typeof raw === 'object' ? raw : {}
      const items = Array.isArray(data.secrets) ? data.secrets : Array.isArray(data.items) ? data.items : []
      return {
        ...(data.device !== undefined ? { device: data.device } : {}),
        ...(data.commands !== undefined ? { commands: !!data.commands } : {}),
        secrets: items.map(publicEntry),
        ...(Array.isArray(data.variables) ? { variables: data.variables.map(publicEntry) } : {}),
      }
    }
    if (typeof secretsOperation === 'function') {
      const raw = await secretsOperation({ op: 'list' })
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.secrets) ? raw.secrets : []
      return {
        ...(raw && !Array.isArray(raw) && raw.device !== undefined ? { device: raw.device } : {}),
        ...(raw && !Array.isArray(raw) && raw.commands !== undefined ? { commands: !!raw.commands } : {}),
        secrets: list.map(publicEntry),
      }
    }
    throw fail('link_secrets 未配置密钥列表来源（listEntries 或 secretsOperation）', 'NOT_CONFIGURED')
  }

  return {
    name: 'link_secrets',
    description: LINK_SECRETS_DESCRIPTION,
    inputSchema: LINK_SECRETS_TOOL_SCHEMA,
    /**
     * Gateway contract (mcp-gateway.js): called as `call(args, { agentLabel, sessionId, requestId })`,
     * returns an MCP tool result `{ content: [{ type: 'text', text: ... }] }`.
     */
    async call(args = {}, meta = {}) {
      const input = args && typeof args === 'object' ? args : {}
      const action = input.op ?? input.action ?? 'list'

      if (action === 'status') {
        if (typeof getStatus !== 'function') throw fail('link_secrets 未配置 getStatus', 'NOT_CONFIGURED')
        const agentLabel = await callerLabel(input, meta)
        return textResult(publicStatus(await getStatus({ device: input.device, agentLabel })))
      }

      if (action === 'list') {
        return textResult(await listSecrets(input, meta))
      }

      if (action === 'request') {
        if (typeof secretsOperation !== 'function') throw fail('link_secrets 未配置 secretsOperation', 'NOT_CONFIGURED')
        return textResult(await secretsOperation({ ...input, action: 'request' }, meta))
      }

      throw fail('link_secrets 仅支持 status、list、request、run（及旧版 propose），用 op 或 action 指定；Agent 不能新建、修改或删除密钥值，也不能修改环境变量')
    },
  }
}
