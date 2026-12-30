/**
 * Runtime JSON-Schema argument validation and 1.0 retired-tool guidance shared by
 * `mcp-gateway.js`, `mcp-device-tools.js`, and `local-mcp.js`.
 */

export const RETIRED_TOOL_GUIDANCE = Object.freeze({
  link_agent: 'link_agent has been retired in Linxiq 1.0. Run CLI/coding agents directly on a target computer via link_command, or orchestrate multi-agent sessions outside Linxiq.',
  link_vault: 'link_vault has been retired as an MCP tool in Linxiq 1.0. Use link_secrets (op: "status" | "list" | "request" | "run") to use vault secrets without exposing plaintext.',
  link_env: 'link_env has been merged into link_secrets in Linxiq 1.0. Use link_secrets (op: "list" | "run") instead.',
  link_conventions: 'link_conventions has been retired in Linxiq 1.0. Store user rules in Cloud Drive AGENTS.md and read them via link_context or resource linxiq://context.',
  link_wechat_watch: 'link_wechat_watch has been retired in Linxiq 1.0. Use link_plugin_events (action: "poll" | "peek" | "ack") instead.',
  link_ssh: 'link_ssh has been retired in Linxiq 1.0. Use link_command on a Linxiq device instead.',
  link_jev: 'link_jev has been retired in Linxiq 1.0. Use link_computer / link_browser directly.',
  link_mcp_hub: 'link_mcp_hub has been retired in Linxiq 1.0. All tools are served by the single local MCP gateway (/mcp).',
})

const FIELD_ALIAS_HINTS = Object.freeze({
  link_feedback: { body: 'details', content: 'details', message: 'details', text: 'details', type: 'kind' },
  link_storage: { file: 'path', data: 'content', rev_base: 'baseRev' },
  link_services: { port: 'localPort', id: 'serviceId' },
  link_devices: { force: 'refresh' },
  link_assist: { id: 'grantId' },
})

export function retiredToolMessage(toolName) {
  return typeof toolName === 'string' && Object.hasOwn(RETIRED_TOOL_GUIDANCE, toolName)
    ? RETIRED_TOOL_GUIDANCE[toolName]
    : null
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function valueType(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v
}

function validateNode(toolName, schema, value, path, errors, isRoot) {
  if (!schema || typeof schema !== 'object') return

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}`)
    return
  }

  if (Array.isArray(schema.oneOf)) {
    const branchOk = schema.oneOf.some(sub => {
      const subErrs = []
      validateNode(toolName, sub, value, path, subErrs, false)
      return subErrs.length === 0
    })
    if (!branchOk) {
      errors.push(`${path} does not match any allowed schema variant`)
    }
    return
  }

  if (Array.isArray(schema.anyOf) && !schema.type) {
    const branchOk = schema.anyOf.some(sub => {
      const subErrs = []
      validateNode(toolName, sub, value, path, subErrs, false)
      return subErrs.length === 0
    })
    if (!branchOk) {
      errors.push(`${path} does not match any allowed type`)
    }
    return
  }

  if (schema.type === 'object') {
    if (!isPlainObject(value)) {
      errors.push(`${path} must be an object, got ${valueType(value)}`)
      return
    }
    const props = isPlainObject(schema.properties) ? schema.properties : {}
    if (schema.additionalProperties === false) {
      const allowed = Object.keys(props)
      const hints = isRoot ? (FIELD_ALIAS_HINTS[toolName] ?? {}) : {}
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) {
          const alias = hints[key]
          const hint = alias ? ` (did you mean "${alias}"?)` : ''
          const fieldPath = isRoot ? `"${key}"` : `${path}.${key}`
          errors.push(`Unknown field ${fieldPath} for ${toolName}${hint}. Allowed fields: ${allowed.join(', ') || '(none)'}`)
        }
      }
    }
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (value[req] === undefined) {
          errors.push(`Missing required field "${req}" for ${toolName}`)
        }
      }
    }
    if (Array.isArray(schema.anyOf)) {
      const reqBranches = schema.anyOf.filter(b => Array.isArray(b?.required) && b.required.length > 0)
      if (reqBranches.length > 0 && !reqBranches.some(b => b.required.every(k => value[k] !== undefined))) {
        const desc = reqBranches.map(b => b.required.join('+')).join(' or ')
        errors.push(`${toolName} requires ${desc}`)
      }
    }
    for (const [key, subSchema] of Object.entries(props)) {
      if (value[key] !== undefined) {
        validateNode(toolName, subSchema, value[key], isRoot ? key : `${path}.${key}`, errors, false)
      }
    }
    if (isPlainObject(schema.additionalProperties)) {
      for (const [key, val] of Object.entries(value)) {
        if (!Object.hasOwn(props, key) && val !== undefined) {
          validateNode(toolName, schema.additionalProperties, val, isRoot ? key : `${path}.${key}`, errors, false)
        }
      }
    }
    return
  }

  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') {
      errors.push(`Field "${path}" must be a boolean, got ${valueType(value)} (${JSON.stringify(value)})`)
    }
    return
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      errors.push(`Field "${path}" must be a string, got ${valueType(value)}`)
      return
    }
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`Invalid value "${value}" for "${path}". Allowed: ${schema.enum.join(', ')}`)
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`Field "${path}" must have length >= ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`Field "${path}" exceeds maxLength ${schema.maxLength}`)
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(`Field "${path}" does not match pattern ${schema.pattern}`)
        }
      } catch { /* ignore invalid regex */ }
    }
    return
  }

  if (schema.type === 'integer' || schema.type === 'number') {
    const valid = schema.type === 'integer'
      ? (typeof value === 'number' && Number.isInteger(value))
      : (typeof value === 'number' && Number.isFinite(value))
    if (!valid) {
      errors.push(`Field "${path}" must be a ${schema.type}, got ${valueType(value)} (${JSON.stringify(value)})`)
      return
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`Field "${path}" must be >= ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`Field "${path}" must be <= ${schema.maximum}`)
    }
    return
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`Field "${path}" must be an array, got ${valueType(value)}`)
      return
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`Field "${path}" must have at least ${schema.minItems} item(s)`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`Field "${path}" must have at most ${schema.maxItems} item(s)`)
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateNode(toolName, schema.items, value[i], `${path}[${i}]`, errors, false)
      }
    }
    return
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`Invalid value ${JSON.stringify(value)} for "${path}". Allowed: ${schema.enum.join(', ')}`)
  }
}

/**
 * Validates MCP `tools/call` arguments against a tool's declared JSON Schema.
 * Enforces `additionalProperties: false`, primitive types, enums, and bounds so typos like
 * `body` instead of `details` or `refresh: "yes"` fail immediately with actionable hints.
 */
export function validateToolArguments(toolName, schema, args) {
  if (!schema || typeof schema !== 'object') return { ok: true }
  const input = args === undefined ? {} : args
  const errors = []
  validateNode(toolName, schema, input, '$', errors, true)
  if (!errors.length) return { ok: true }
  return { ok: false, error: errors.join('; ') }
}
