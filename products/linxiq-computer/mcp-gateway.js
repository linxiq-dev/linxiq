/**
 * Linxiq 1.0 Single Local MCP Gateway (M3.1, §4 & §19.2).
 *
 * - Single Streamable HTTP endpoint: http://127.0.0.1:<port>/mcp (discovery written to <dataDir>/gateway.json).
 * - Strict loopback security:
 *     * Host MUST be 127.0.0.1[:port], localhost[:port], or [::1][:port].
 *     * Rejects ANY request carrying Origin or Sec-Fetch-* headers with 403 ORIGIN_FORBIDDEN.
 *     * Optional localToken auth for multi-user hosts.
 * - Cloud Drive AGENTS.md Auto-Inject (§19.2):
 *     * Reads 1..N configured relative paths from local cloud drive sync directory (default ['AGENTS.md']).
 *     * Caps combined drive context at 32 KB (32,768 UTF-8 bytes) with explicit truncation notice pointing to link_storage.
 *     * Appends enabled plugin manifest `instructions` sections.
 *     * Exposes the assembled context via:
 *         1) MCP initialize.instructions
 *         2) MCP resource `linxiq://context` (with notifications/resources/updated on change)
 *         3) `link_context` tool
 *         4) First `link_devices` call summary
 * - Dynamic plugin tools (§4.3):
 *     * Deterministically maps `<plugin>_<op>` (or `<op>`) -> `link_<plugin>_<op>` without double prefixing.
 *     * Broadcasts `notifications/tools/list_changed` on enable/disable/install/uninstall/settings change.
 * - Pure stdio bridge (`runStdioBridge`) for `linxiq mcp`: discovers gateway.json via paths.js, zero --as identity flags.
 */
import { createServer, request as httpRequest } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, watch } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { gatewayFile, resolvePaths } from './paths.js'
import { linesOf } from './lines.js'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const CONTEXT_URI = 'linxiq://context'
export const CONTEXT_MAX_BYTES = 32 * 1024 // 32 KB cap per §19.2
export const PLUGIN_INSTRUCTIONS_MAX_BYTES = 4096
export const DEFAULT_INJECT_PATHS = Object.freeze(['AGENTS.md'])
export const MAX_INJECT_PATHS = 16

const BASE_INSTRUCTIONS = [
  'Linxiq (灵栖) 1.0 local MCP gateway: unified cross-device control, cloud drive, vault secrets, flows, and plugins.',
  'Call `link_devices` to inspect online devices and capabilities. Use `link_context` or read `linxiq://context` at any time for full user rules.',
  'Never attempt to control Linxiq own UI (/app, /a/*, local client windows) — such actions are hard-denied with LINXIQ_OWN_UI.',
].join('\n')

const ALLOWED_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i

/**
 * Validates and normalizes 1..N relative cloud-drive markdown paths for auto-injection.
 */
export function normalizeInjectPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return [...DEFAULT_INJECT_PATHS]
  if (paths.length > MAX_INJECT_PATHS) {
    throw Object.assign(new Error(`最多支持配置 ${MAX_INJECT_PATHS} 个自动注入文件`), { code: 'INVALID_ARGUMENT' })
  }
  const seen = new Set()
  const clean = []
  for (const raw of paths) {
    if (typeof raw !== 'string') throw Object.assign(new Error('自动注入路径必须是字符串'), { code: 'INVALID_ARGUMENT' })
    const unix = raw.trim().replaceAll('\\', '/').replace(/^\/+/, '')
    if (!unix || unix.length > 512 || /[\u0000-\u001f]/.test(unix)) {
      throw Object.assign(new Error(`无效的云盘相对路径: ${raw}`), { code: 'INVALID_ARGUMENT' })
    }
    if (isAbsolute(raw.trim()) || /^[A-Za-z]:/.test(raw.trim())) {
      throw Object.assign(new Error(`自动注入路径必须是云盘内相对路径: ${raw}`), { code: 'INVALID_ARGUMENT' })
    }
    const parts = unix.split('/')
    if (parts.some(p => !p || p === '.' || p === '..')) {
      throw Object.assign(new Error(`自动注入路径不能包含 . 或 ..: ${raw}`), { code: 'INVALID_ARGUMENT' })
    }
    if (!seen.has(unix)) {
      seen.add(unix)
      clean.push(unix)
    }
  }
  return clean.length ? clean : [...DEFAULT_INJECT_PATHS]
}

/**
 * Maps a plugin tool name into deterministic `link_<plugin>_<op>` without duplicating `<plugin>_`.
 * Example: ('wechat', 'wechat_send') -> 'link_wechat_send'; ('wechat', 'send') -> 'link_wechat_send'.
 */
export function mapPluginToolName(pluginId, rawToolName) {
  const pid = String(pluginId ?? '').trim().toLowerCase().replace(/^linxiq-/, '')
  const raw = String(rawToolName ?? '').trim()
  if (!pid || !raw) throw new Error('Invalid plugin tool mapping')
  if (raw.startsWith(`link_${pid}_`)) return raw
  if (raw.startsWith(`${pid}_`)) return `link_${raw}`
  return `link_${pid}_${raw}`
}

/** Truncates a UTF-8 string cleanly at `maxBytes` without splitting multibyte characters. */
export function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  if (buf.length <= maxBytes) return { text: String(text ?? ''), truncated: false, bytes: buf.length }
  let end = maxBytes
  // Back up past UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true, bytes: buf.length }
}

/**
 * Assembles MCP context from local cloud drive files (32 KB cap) + enabled plugin instructions.
 */
export function assembleGatewayContext({
  driveDir,
  injectPaths = DEFAULT_INJECT_PATHS,
  pluginInstructions = [],
  maxDriveBytes = CONTEXT_MAX_BYTES,
} = {}) {
  const normalizedPaths = normalizeInjectPaths(injectPaths)
  const driveRoot = driveDir ? resolve(driveDir) : null
  const loadedFiles = []
  let driveText = ''
  let driveTruncated = false

  if (driveRoot && existsSync(driveRoot)) {
    const chunks = []
    for (const relPath of normalizedPaths) {
      const target = resolve(driveRoot, relPath)
      const rel = relative(driveRoot, target)
      if (rel.startsWith('..') || isAbsolute(rel)) continue
      if (!existsSync(target)) continue
      try {
        const raw = readFileSync(target, 'utf8')
        chunks.push(`<!-- linxiq-drive:${relPath} -->\n${raw}`)
        loadedFiles.push(relPath)
      } catch {
        // Unreadable file does not break MCP handshake
      }
    }
    if (chunks.length) {
      const joined = chunks.join('\n\n')
      const capped = truncateUtf8(joined, maxDriveBytes)
      driveText = capped.text
      driveTruncated = capped.truncated
      if (driveTruncated) {
        driveText += `\n\n[Truncated at ${maxDriveBytes} bytes. Use \`link_storage\` to read full files: ${loadedFiles.join(', ')}]`
      }
    }
  }

  const pluginBlocks = []
  for (const entry of pluginInstructions) {
    if (!entry?.id || typeof entry?.instructions !== 'string' || !entry.instructions.trim()) continue
    const capped = truncateUtf8(entry.instructions.trim(), PLUGIN_INSTRUCTIONS_MAX_BYTES)
    pluginBlocks.push(`## Plugin: ${entry.id}\n${capped.text}`)
  }

  const sections = [BASE_INSTRUCTIONS]
  if (driveText) sections.push(`# Cloud Drive Context (${loadedFiles.join(', ')})\n${driveText}`)
  if (pluginBlocks.length) sections.push(`# Enabled Plugins\n${pluginBlocks.join('\n\n')}`)

  const text = sections.join('\n\n')
  return {
    text,
    loadedFiles,
    truncated: driveTruncated,
    pluginsIncluded: pluginInstructions.filter(p => p?.instructions?.trim()).map(p => p.id),
    bytes: Buffer.byteLength(text, 'utf8'),
  }
}

/**
 * Checks strict local MCP HTTP security rules (§4.4, §3.3).
 * Returns null if allowed, or `{ status: 403, code: 'ORIGIN_FORBIDDEN', message }`.
 */
export function checkMcpRequestSecurity(headers, { localToken } = {}) {
  const host = String(headers?.host ?? '').trim()
  if (!ALLOWED_HOST.test(host)) {
    return { status: 403, code: 'ORIGIN_FORBIDDEN', message: 'Invalid Host header for local MCP gateway' }
  }
  if (headers?.origin !== undefined) {
    return { status: 403, code: 'ORIGIN_FORBIDDEN', message: 'Browser Origin header is forbidden on local MCP gateway' }
  }
  for (const key of Object.keys(headers ?? {})) {
    if (key.toLowerCase().startsWith('sec-fetch-')) {
      return { status: 403, code: 'ORIGIN_FORBIDDEN', message: 'Browser Sec-Fetch headers are forbidden on local MCP gateway' }
    }
  }
  if (localToken) {
    const auth = String(headers?.authorization ?? '')
    const expected = Buffer.from(`Bearer ${localToken}`, 'utf8')
    const actual = Buffer.from(auth, 'utf8')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return { status: 401, code: 'UNAUTHORIZED', message: 'Valid local MCP token required' }
    }
  }
  return null
}

function readJsonBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolvePromise(raw ? JSON.parse(raw) : null)
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

export const LINK_CONTEXT_TOOL = Object.freeze({
  name: 'link_context',
  description: 'Read the assembled Linxiq user context (cloud drive AGENTS.md / configured markdown files + enabled plugin instructions).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
})

/**
 * Starts the single local Streamable HTTP MCP gateway on 127.0.0.1:<port>/mcp.
 */
export async function createLocalMcpGateway({
  dataDir,
  driveDir,
  port = 0,
  version = '1.0.0',
  localToken = '',
  injectPaths = DEFAULT_INJECT_PATHS,
  getInjectPaths = null,
  coreTools = null,
  sessionTools = null,
  builtinTools = () => [],
  callBuiltinTool = async () => ({ isError: true, content: [{ type: 'text', text: 'Tool handler not configured' }] }),
  pluginProvider = null, // { listEnabled(): Array<{ id, instructions?, tools: Array<{ name, description?, inputSchema }> }>, callTool(pluginId, rawToolName, args, meta): Promise<any> }
  extraResources = () => [],
  readExtraResource = null,
  audit = () => {},
  log = () => {},
} = {}) {
  let currentInjectPaths = normalizeInjectPaths(typeof getInjectPaths === 'function' ? getInjectPaths() : injectPaths)
  let currentDriveDir = driveDir
  const sessions = new Map() // sessionId -> { id, clientName, sseResponses: Set<res>, seenDevicesContext: boolean }
  const dynamicPlugins = new Map() // pluginId -> { id, instructions?, tools, call }
  let watcher = null

  const coreToolMap = new Map()
  if (Array.isArray(coreTools)) {
    for (const t of coreTools) if (t?.name) coreToolMap.set(t.name, t)
  }

  function effectiveInjectPaths() {
    return typeof getInjectPaths === 'function' ? normalizeInjectPaths(getInjectPaths()) : currentInjectPaths
  }

  function getPluginSnapshots() {
    const out = []
    const seen = new Set()
    if (pluginProvider?.listEnabled) {
      for (const p of pluginProvider.listEnabled() ?? []) {
        if (p?.id) { seen.add(p.id); out.push(p) }
      }
    }
    for (const p of dynamicPlugins.values()) {
      if (!seen.has(p.id)) out.push(p)
    }
    return out
  }

  function buildContext() {
    const plugins = getPluginSnapshots()
    return assembleGatewayContext({
      driveDir: currentDriveDir,
      injectPaths: effectiveInjectPaths(),
      pluginInstructions: plugins.map(p => ({ id: p.id, instructions: p.instructions ?? '' })),
    })
  }

  async function buildToolList(session = null) {
    const list = []
    const seen = new Set()
    const add = tool => {
      if (!tool?.name || seen.has(tool.name)) return
      seen.add(tool.name)
      list.push(tool)
    }

    for (const tool of coreToolMap.values()) {
      add({ name: tool.name, description: tool.description || tool.name, inputSchema: tool.inputSchema ?? { type: 'object', properties: {} } })
    }
    const builtins = session && sessionTools ? await sessionTools.list(session.id, session.clientName) : await builtinTools()
    for (const tool of builtins ?? []) add(tool)
    add(LINK_CONTEXT_TOOL)

    // Dynamically register enabled plugin tools with deterministic `link_<plugin>_<op>` names
    for (const plugin of getPluginSnapshots()) {
      for (const tool of plugin.tools ?? []) {
        const mapped = mapPluginToolName(plugin.id, tool.name)
        add({
          name: mapped,
          description: tool.description || `[${plugin.id}] ${tool.name}`,
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        })
      }
    }
    return list
  }

  function resolvePluginTool(mappedName) {
    for (const plugin of getPluginSnapshots()) {
      for (const tool of plugin.tools ?? []) {
        if (mapPluginToolName(plugin.id, tool.name) === mappedName) {
          return { pluginId: plugin.id, rawToolName: tool.name, tool, dynamic: dynamicPlugins.get(plugin.id) ?? null }
        }
      }
    }
    return null
  }

  function sendNotification(session, method, params = {}) {
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`
    for (const res of [...session.sseResponses]) {
      try { res.write(payload) } catch { session.sseResponses.delete(res) }
    }
  }

  function broadcastNotification(method, params = {}) {
    for (const session of sessions.values()) sendNotification(session, method, params)
  }

  const stopSessionNotifications = sessionTools?.onNotification?.((sessionId, message) => {
    const session = sessions.get(sessionId)
    if (session && typeof message?.method === 'string') sendNotification(session, message.method, message.params ?? {})
  })

  function refreshDriveWatcher() {
    if (watcher) {
      try { watcher.close() } catch { /* ignore */ }
      watcher = null
    }
    if (!currentDriveDir || !existsSync(currentDriveDir)) return
    try {
      watcher = watch(currentDriveDir, { recursive: true }, (_event, filename) => {
        if (!filename) return
        const norm = String(filename).replaceAll('\\', '/')
        if (currentInjectPaths.some(p => norm === p || norm.endsWith('/' + p))) {
          broadcastNotification('notifications/resources/updated', { uri: CONTEXT_URI })
        }
      })
      watcher.on('error', () => {})
    } catch {
      // Recursive fs.watch may be unsupported on some Linux kernels; non-fatal.
    }
  }

  async function callResource(method, params, session, requestId) {
    if (typeof sessionTools?.resource !== 'function') {
      throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 })
    }
    return sessionTools.resource(session.id, session.clientName, method, params, { requestId })
  }

  function resourceFailure(id, error) {
    const code = Number.isSafeInteger(error?.rpcCode) ? error.rpcCode : Number.isSafeInteger(error?.code) ? error.code : -32000
    return { jsonrpc: '2.0', id, error: { code, message: String(error?.message ?? error) } }
  }

  async function handleJsonRpc(msg, session) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { id, method, params = {} } = msg
    const isNotification = id === undefined || id === null

    if (method === 'notifications/cancelled') {
      await sessionTools?.cancel?.(session.id, params?.requestId, params?.reason)
      return null
    }

    if (method === 'notifications/initialized') return null

    if (method === 'ping') {
      return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'initialize') {
      const clientName = typeof params?.clientInfo?.name === 'string' && params.clientInfo.name.trim()
        ? params.clientInfo.name.trim().slice(0, 128)
        : 'unknown-agent'
      session.clientName = clientName
      const ctx = buildContext()
      audit({ agentLabel: clientName, tool: 'mcp.initialize', target: 'local-gateway', outcome: 'ok', detail: { loadedFiles: ctx.loadedFiles, plugins: ctx.pluginsIncluded } })
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: true, listChanged: true },
          },
          serverInfo: { name: 'linxiq', version },
          instructions: ctx.text,
        },
      }
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: await buildToolList(session) } }
    }

    if (method === 'resources/list') {
      try {
        const remote = typeof sessionTools?.resource === 'function'
          ? await callResource(method, params, session, id)
          : { resources: [] }
        const resources = [
          { uri: CONTEXT_URI, name: 'Linxiq Context', description: 'Cloud drive AGENTS.md and enabled plugin instructions', mimeType: 'text/markdown' },
          ...(extraResources() ?? []),
          ...(remote?.resources ?? []),
        ]
        return { jsonrpc: '2.0', id, result: { resources } }
      } catch (error) { return resourceFailure(id, error) }
    }

    if (method === 'resources/templates/list') {
      try { return { jsonrpc: '2.0', id, result: await callResource(method, params, session, id) } }
      catch (error) { return resourceFailure(id, error) }
    }

    if (method === 'resources/read') {
      if (params?.uri === CONTEXT_URI) {
        const ctx = buildContext()
        return {
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri: CONTEXT_URI, mimeType: 'text/markdown', text: ctx.text }] },
        }
      }
      try {
        if (typeof sessionTools?.resource === 'function') {
          return { jsonrpc: '2.0', id, result: await callResource(method, params, session, id) }
        }
        if (readExtraResource) {
          const out = await readExtraResource(params?.uri, { agentLabel: session.clientName })
          return { jsonrpc: '2.0', id, result: out }
        }
        return { jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } }
      } catch (error) { return resourceFailure(id, error) }
    }

    if (method === 'resources/subscribe' || method === 'resources/unsubscribe') {
      try { return { jsonrpc: '2.0', id, result: await callResource(method, params, session, id) } }
      catch (error) { return resourceFailure(id, error) }
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name ?? '')
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      const agentLabel = session.clientName || 'unknown-agent'

      if (toolName === 'link_context') {
        const ctx = buildContext()
        audit({ agentLabel, tool: toolName, target: CONTEXT_URI, outcome: 'ok' })
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: ctx.text }],
            structuredContent: { loadedFiles: ctx.loadedFiles, truncated: ctx.truncated, pluginsIncluded: ctx.pluginsIncluded },
          },
        }
      }

      const pluginMatch = resolvePluginTool(toolName)
      if (pluginMatch) {
        try {
          const result = pluginMatch.dynamic?.call
            ? await pluginMatch.dynamic.call(pluginMatch.rawToolName, args, { agentLabel, sessionId: session.id })
            : await pluginProvider.callTool(pluginMatch.pluginId, pluginMatch.rawToolName, args, {
              agentLabel,
              sessionId: session.id,
            })
          audit({ agentLabel, tool: toolName, target: `plugin:${pluginMatch.pluginId}`, outcome: result?.isError ? 'error' : 'ok' })
          return { jsonrpc: '2.0', id, result }
        } catch (err) {
          audit({ agentLabel, tool: toolName, target: `plugin:${pluginMatch.pluginId}`, outcome: err?.code === 'LINXIQ_OWN_UI' ? 'denied' : 'error', detail: { code: err?.code } })
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: `${err?.code ? `[${err.code}] ` : ''}${err?.message ?? String(err)}` }] },
          }
        }
      }

      try {
        const coreHandler = coreToolMap.get(toolName)
        let result = coreHandler?.call
          ? await coreHandler.call(args, { agentLabel, sessionId: session.id, requestId: id })
          : sessionTools
            ? await sessionTools.call(session.id, agentLabel, toolName, args, { requestId: id })
            : await callBuiltinTool(toolName, args, { agentLabel, sessionId: session.id })
        // Fallback (§19.2 item 4): inject context summary on first link_devices call for clients ignoring initialize.instructions
        if (toolName === 'link_devices' && !session.seenDevicesContext && result && !result.isError) {
          session.seenDevicesContext = true
          const ctx = buildContext()
          if (ctx.loadedFiles.length || ctx.pluginsIncluded.length) {
            const content = Array.isArray(result.content) ? [...result.content] : []
            content.push({ type: 'text', text: `\n---\n${ctx.text}` })
            result = { ...result, content }
          }
        }
        audit({ agentLabel, tool: toolName, target: String(args?.device ?? 'local'), outcome: result?.isError ? 'error' : 'ok' })
        return { jsonrpc: '2.0', id, result }
      } catch (err) {
        const outcome = err?.code === 'LINXIQ_OWN_UI' || err?.code === 'PERMISSION_DENIED' ? 'denied' : 'error'
        audit({ agentLabel, tool: toolName, target: String(args?.device ?? 'local'), outcome, detail: { code: err?.code } })
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: `${err?.code ? `[${err.code}] ` : ''}${err?.message ?? String(err)}` }] },
        }
      }
    }

    return isNotification ? null : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  }

  const server = createServer(async (req, res) => {
    const secErr = checkMcpRequestSecurity(req.headers, { localToken })
    if (secErr) {
      res.writeHead(secErr.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: { code: secErr.code, message: secErr.message } }))
      return
    }

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (parsedUrl.pathname === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, version, sessions: sessions.size }))
      return
    }

    if (parsedUrl.pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Use /mcp' } }))
      return
    }

    let sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : ''
    let session = sessionId ? sessions.get(sessionId) : null

    if (req.method === 'DELETE') {
      if (session) {
        for (const sse of session.sseResponses) { try { sse.end() } catch { /* ignore */ } }
        sessions.delete(session.id)
        await sessionTools?.closeSession?.(session.id)
      }
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET') {
      if (!session) {
        sessionId = sessionId || randomUUID()
        session = { id: sessionId, clientName: 'sse-listener', sseResponses: new Set(), seenDevicesContext: false }
        sessions.set(sessionId, session)
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        connection: 'keep-alive',
        'mcp-session-id': session.id,
      })
      res.write(': connected\n\n')
      session.sseResponses.add(res)
      req.on('close', () => session.sseResponses.delete(res))
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST, GET, or DELETE on /mcp' } }))
      return
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      res.writeHead(err.status ?? 400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'INVALID_JSON', message: err.message } }))
      return
    }

    if (!session) {
      sessionId = sessionId || randomUUID()
      session = { id: sessionId, clientName: 'unknown-agent', sseResponses: new Set(), seenDevicesContext: false }
      sessions.set(sessionId, session)
    }

    const reply = await handleJsonRpc(body, session)
    if (!reply) {
      res.writeHead(202, { 'mcp-session-id': session.id })
      res.end()
      return
    }

    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'mcp-session-id': session.id,
    })
    res.end(JSON.stringify(reply))
  })

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolvePromise)
  })

  const boundPort = server.address().port
  const url = `http://127.0.0.1:${boundPort}/mcp`
  const discoveryPath = dataDir ? gatewayFile(dataDir) : null

  if (discoveryPath) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    writeFileAtomic(
      discoveryPath,
      JSON.stringify({ url, port: boundPort, pid: process.pid, version, startedAt: Date.now() }, null, 2) + '\n',
      0o600,
    )
  }

  refreshDriveWatcher()
  log(`mcp-gateway listening on ${url}`)

  return {
    port: boundPort,
    url,
    discoveryPath,
    getInjectPaths: () => [...currentInjectPaths],
    setInjectPaths(nextPaths) {
      currentInjectPaths = normalizeInjectPaths(nextPaths)
      broadcastNotification('notifications/resources/updated', { uri: CONTEXT_URI })
      return [...currentInjectPaths]
    },
    setDriveDir(nextDriveDir) {
      currentDriveDir = nextDriveDir
      refreshDriveWatcher()
      broadcastNotification('notifications/resources/updated', { uri: CONTEXT_URI })
    },
    notifyToolsChanged() {
      broadcastNotification('notifications/tools/list_changed', {})
      broadcastNotification('notifications/resources/updated', { uri: CONTEXT_URI })
    },
    registerPlugin(plugin) {
      if (!plugin?.id) throw new Error('Plugin id is required')
      dynamicPlugins.set(plugin.id, plugin)
      broadcastNotification('notifications/tools/list_changed', {})
      broadcastNotification('notifications/resources/updated', { uri: CONTEXT_URI })
    },
    unregisterPlugin(pluginId) {
      if (dynamicPlugins.delete(pluginId)) {
        broadcastNotification('notifications/tools/list_changed', {})
        broadcastNotification('notifications/resources/updated', { uri: CONTEXT_URI })
      }
    },
    notifyResourceUpdated(uri = CONTEXT_URI) {
      broadcastNotification('notifications/resources/updated', { uri })
    },
    getContext: buildContext,
    listTools: buildToolList,
    async close() {
      stopSessionNotifications?.()
      await sessionTools?.close?.()
      if (watcher) { try { watcher.close() } catch { /* ignore */ } watcher = null }
      for (const session of sessions.values()) {
        for (const res of session.sseResponses) { try { res.end() } catch { /* ignore */ } }
      }
      sessions.clear()
      await new Promise(resolvePromise => server.close(resolvePromise))
      if (discoveryPath) {
        try {
          const saved = JSON.parse(readFileSync(discoveryPath, 'utf8'))
          if (saved.port === boundPort && saved.pid === process.pid) rmSync(discoveryPath, { force: true })
        } catch { /* ignore */ }
      }
    },
  }
}

/** Minimal node:http request helper that NEVER injects browser Sec-Fetch-* or Origin headers. */
function localHttpRequest(targetUrl, { method = 'POST', headers = {}, body } = {}) {
  const parsed = new URL(targetUrl)
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: {
              get: name => {
                const v = res.headers[String(name).toLowerCase()]
                return Array.isArray(v) ? v[0] : (v ?? null)
              },
            },
            text: async () => Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    if (body !== undefined && body !== null) req.write(body)
    req.end()
  })
}

/**
 * Pure stdio <-> local Streamable HTTP MCP gateway bridge (`linxiq mcp`).
 * Zero identity flags (--as removed); discovers single gateway.json via unified paths.js.
 * Uses node:http (never Node fetch/undici) so no browser Sec-Fetch-* header is ever emitted.
 */
export async function runStdioBridge({
  gatewayUrl,
  url,
  dataDir,
  localToken = '',
  input = process.stdin,
  output = process.stdout,
  fetchImpl = null,
} = {}) {
  let targetUrl = gatewayUrl || url
  if (!targetUrl) {
    const resolvedDir = dataDir ?? resolvePaths().dataDir
    const info = JSON.parse(readFileSync(gatewayFile(resolvedDir), 'utf8'))
    targetUrl = info.url
  }
  if (!targetUrl) throw new Error('Local Linxiq MCP gateway is not running (gateway.json missing)')

  const sendHttp = fetchImpl ?? localHttpRequest
  let sessionId = ''
  const headersBase = () => ({
    'content-type': 'application/json',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    ...(localToken ? { authorization: `Bearer ${localToken}` } : {}),
  })

  let sseReq = null
  let sseStarted = false

  function startSse() {
    if (sseStarted || !sessionId || fetchImpl) return
    sseStarted = true
    const parsed = new URL(targetUrl)
    sseReq = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': sessionId,
          ...(localToken ? { authorization: `Bearer ${localToken}` } : {}),
        },
      },
      res => {
        if ((res.statusCode ?? 0) !== 200) { res.resume(); return }
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          buf += chunk
          const parts = buf.split('\n\n')
          buf = parts.pop() ?? ''
          for (const block of parts) {
            for (const line of block.split('\n')) {
              if (line.startsWith('data: ')) {
                output.write(line.slice(6).trim() + '\n')
              }
            }
          }
        })
        res.on('error', () => {})
      },
    )
    sseReq.on('error', () => {})
    sseReq.end()
  }

  const inFlight = new Set()
  let firstRequest = null
  const dispatch = async trimmed => {
    let message
    try { message = JSON.parse(trimmed) } catch { message = null }
    try {
      const resp = await sendHttp(targetUrl, { method: 'POST', headers: headersBase(), body: trimmed })
      const sid = resp.headers?.get?.('mcp-session-id')
      if (sid && !sessionId) { sessionId = sid; startSse() }
      if (resp.status === 202 || resp.status === 204) return
      const text = await resp.text()
      if (text.trim()) output.write(text.trim() + '\n')
    } catch (error) {
      if (message && message.id !== undefined) output.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
        error: { code: -32000, message: String(error?.message ?? error) } }) + '\n')
    }
  }
  try {
    for await (const rawLine of linesOf(input)) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      // The first request establishes the MCP session. Later calls share it but do not serialize behind a long call,
      // so notifications/cancelled and independent tool calls still reach the gateway while one is running.
      const waiting = !sessionId && firstRequest ? firstRequest : null
      const task = (async () => { if (waiting) await waiting; await dispatch(trimmed) })()
      if (!sessionId && !firstRequest) firstRequest = task
      inFlight.add(task)
      task.finally(() => inFlight.delete(task)).catch(() => {})
    }
  } finally {
    if (sseReq) { try { sseReq.destroy() } catch { /* ignore */ } sseReq = null }
    // DELETE aborts this session's device calls before waiting for their HTTP responses.
    if (sessionId) await sendHttp(targetUrl, { method: 'DELETE', headers: headersBase() }).catch(() => {})
    await Promise.all([...inFlight])
  }
}
