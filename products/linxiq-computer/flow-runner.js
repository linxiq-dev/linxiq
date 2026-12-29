/**
 * Cross-device flow runner (§13.2 流程库, M2.4): executes `computer` / `browser` / `command` / `wait` / `assert`
 * steps in order on this computer (the daemon), routing each tool step to its target device via `executeTool`.
 *
 * - Variables `{{param.X}}` / `{{params.X}}` and `{{vars.X}}` (dot paths like `prev.content.0.text`) interpolate args and device.
 * - `{{secret:NAME}}` resolves strictly on this machine through `resolveSecret(name, { stepId, tool, device })`.
 *   Plaintext NEVER appears in return values, `vars`, `summary`, error messages, `log` lines or `onStep` events:
 *   every output string is scrubbed of each resolved secret plus its encodeURIComponent / base64 forms (`***`).
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const FLOW_RUNNER_TOOLS = Object.freeze(['computer', 'browser', 'command', 'wait', 'assert'])

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_WAIT_MS = 600_000
const RETRY_DELAY_MS = 500
const SUMMARY_LIMIT = 300
const MAX_DEPTH = 20
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })
const makeAbortError = message => Object.assign(new Error(message || '流程已被外部 signal 取消（aborted）'), { name: 'AbortError', code: 'ABORT_ERR' })
const truncate = (text, max = SUMMARY_LIMIT) => text.length > max ? `${text.slice(0, max - 1)}…` : text

function lookupPath(root, path) {
  const text = String(path ?? '').trim()
  if (!text) return undefined
  let current = root
  for (const segment of text.split('.')) {
    const key = segment.trim()
    if (!key || UNSAFE_KEYS.has(key) || current === null || current === undefined) return undefined
    if (typeof current !== 'object' && typeof current !== 'string') return undefined
    try { current = current[key] } catch { return undefined }
  }
  return current
}

function setPath(root, path, value) {
  const define = (obj, key, val) => Object.defineProperty(obj, key, { value: val, enumerable: true, configurable: true, writable: true })
  const keys = String(path).split('.').map(k => k.trim()).filter(Boolean)
  if (!keys.length || keys.some(k => UNSAFE_KEYS.has(k))) { define(root, String(path), value); return }
  let current = root
  for (const key of keys.slice(0, -1)) {
    if (!current[key] || typeof current[key] !== 'object' || Array.isArray(current[key])) define(current, key, {})
    current = current[key]
  }
  define(current, keys.at(-1), value)
}

const stringifyPart = value => {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') { try { return JSON.stringify(value) } catch { return String(value) } }
  return String(value)
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? makeAbortError()); return }
  const onAbort = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    reject(signal?.reason ?? makeAbortError())
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
})

/** Race an operation against `signal` so even an executor/sleeper that ignores `signal` stops promptly. */
function abortable(workFactory, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? makeAbortError())
  let cleanup = () => {}
  const guard = new Promise((_, reject) => {
    const onAbort = () => reject(signal.reason ?? makeAbortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    cleanup = () => signal?.removeEventListener('abort', onAbort)
  })
  const work = Promise.resolve().then(workFactory)
  work.catch(() => { /* a late rejection after abort/timeout must not become an unhandledRejection */ })
  return Promise.race([work, guard]).finally(() => cleanup())
}

function extractSteps(flowInput) {
  let flow = flowInput
  if (!flow || typeof flow !== 'object') throw fail('INVALID_FLOW', 'INVALID_FLOW：流程定义必须是包含 steps 的对象')
  if (flow.steps === undefined && flow.stepsJson === undefined && flow.steps_json === undefined && flow.flow && typeof flow.flow === 'object') {
    flow = flow.flow
  }
  let raw = flow.steps ?? flow.stepsJson ?? flow.steps_json
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { throw fail('INVALID_FLOW', 'INVALID_FLOW：流程步骤 JSON 解析失败') }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw fail('INVALID_FLOW', 'INVALID_FLOW：流程步骤为空或不是非空数组（需要非空 flow.steps）')
  }
  for (let i = 0; i < raw.length; i++) {
    if (!raw[i] || typeof raw[i] !== 'object' || Array.isArray(raw[i])) {
      throw fail('INVALID_FLOW', `INVALID_FLOW：第 ${i + 1} 个步骤不是有效的步骤对象`)
    }
  }
  return raw
}

/**
 * @param {{
 *   executeTool?: (req: { device: string, tool: string, args: any, signal: AbortSignal, caller: any, runId: string }) => Promise<any>,
 *   resolveSecret?: (name: string, ctx: { stepId: string, tool: string, device: string }) => Promise<string>,
 *   confirmStep?: (req: object) => Promise<boolean | { allowed?: boolean, approved?: boolean }>,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   log?: (line: string) => void,
 *   defaultTimeoutMs?: number,
 *   maxTimeoutMs?: number,
 *   retryDelayMs?: number,
 * }} [options]
 */
export function createFlowRunner({
  executeTool,
  resolveSecret,
  confirmStep,
  sleep,
  log,
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  maxTimeoutMs = MAX_TIMEOUT_MS,
  retryDelayMs = RETRY_DELAY_MS,
} = {}) {
  const sleepImpl = typeof sleep === 'function' ? sleep : defaultSleep
  const safeLog = text => { try { log?.(text) } catch { /* logging never breaks a run */ } }

  async function runFlow(flowInput, { params = {}, signal, caller, onStep } = {}) {
    const steps = extractSteps(flowInput)
    if (signal?.aborted) throw makeAbortError()

    const runId = randomUUID()
    const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {}
    const rawVars = {}
    const results = []
    const secretValues = new Set()
    let sortedNeedles = []

    const addSecretNeedles = value => {
      if (typeof value !== 'string' || !value || secretValues.has(value)) return
      secretValues.add(value)
      const forms = [value]
      try { forms.push(encodeURIComponent(value)) } catch { /* lone surrogate: raw form still scrubbed */ }
      try {
        const buf = Buffer.from(value, 'utf8')
        forms.push(buf.toString('base64'), buf.toString('base64url'))
      } catch { /* ignore encoding edge cases */ }
      sortedNeedles = [...new Set([...sortedNeedles, ...forms.filter(Boolean)])].sort((a, b) => b.length - a.length)
    }

    const redactText = text => {
      let out = String(text ?? '')
      if (!out || sortedNeedles.length === 0) return out
      for (const needle of sortedNeedles) {
        if (out.includes(needle)) out = out.split(needle).join('***')
      }
      return out
    }

    const sanitize = (value, seen = new WeakSet(), depth = 0) => {
      if (typeof value === 'string') return redactText(value)
      if (typeof value === 'bigint') return value.toString()
      if (typeof value === 'number') return Number.isFinite(value) ? value : null
      if (value === null || typeof value === 'boolean') return value
      if (typeof value !== 'object') return undefined
      if (Buffer.isBuffer(value)) return redactText(value.toString('utf8'))
      if (depth >= MAX_DEPTH) return '[Truncated]'
      if (seen.has(value)) return '[Circular]'
      seen.add(value)
      try {
        if (Array.isArray(value)) return value.map(item => sanitize(item, seen, depth + 1) ?? null)
        if (value instanceof Error) return { name: redactText(value.name || 'Error'), message: redactText(value.message) }
        let entries
        try { entries = Object.entries(value) } catch { return redactText(String(value)) }
        const out = {}
        for (const [k, v] of entries) {
          if (k === '__proto__') continue
          let sanitized
          try { sanitized = sanitize(v, seen, depth + 1) } catch { sanitized = undefined }
          if (sanitized !== undefined) out[redactText(k)] = sanitized
        }
        return out
      } finally {
        seen.delete(value)
      }
    }

    const emitStep = async payload => {
      if (typeof onStep !== 'function') return
      try { await onStep(sanitize(payload)) } catch { /* observer errors never fail a run */ }
    }

    const resolveSecretFor = async (name, meta) => {
      if (!name) throw fail('SECRET_NOT_FOUND', '密钥引用名称不能为空（应为 {{secret:NAME}}）')
      if (typeof resolveSecret !== 'function') {
        throw fail('SECRET_RESOLVER_MISSING', `无法解析 {{secret:${name}}}：本机保险箱密钥解析未接入（createFlowRunner 未配置 resolveSecret）`)
      }
      const cache = meta?.secretCache
      if (cache?.has(name)) return cache.get(name)
      let raw
      try {
        raw = await resolveSecret(name, { stepId: meta.stepId, tool: meta.tool, device: meta.device })
      } catch (error) {
        throw fail(error?.code || 'SECRET_RESOLVE_FAILED', `解析密钥 {{secret:${name}}} 失败：${redactText(error?.message ?? String(error))}`)
      }
      const plain = typeof raw === 'string' ? raw
        : raw && typeof raw === 'object' && typeof raw.value === 'string' ? raw.value
          : raw && typeof raw === 'object' && typeof raw.password === 'string' ? raw.password
            : raw && typeof raw === 'object' && typeof raw.token === 'string' ? raw.token : undefined
      if (typeof plain !== 'string' || !plain) {
        throw fail('SECRET_NOT_FOUND', `本机保险箱中找不到密钥或密钥为空：{{secret:${name}}}`)
      }
      addSecretNeedles(plain)
      if (raw && typeof raw === 'object') {
        for (const v of Object.values(raw)) if (typeof v === 'string' && v.length >= 4) addSecretNeedles(v)
      }
      cache?.set(name, plain)
      return plain
    }

    const resolveToken = async (rawToken, meta) => {
      const token = rawToken.trim()
      if (token.startsWith('secret:')) return resolveSecretFor(token.slice('secret:'.length).trim(), meta)
      if (token.startsWith('param.') || token.startsWith('params.')) {
        const path = token.slice(token.startsWith('params.') ? 7 : 6).trim()
        const value = lookupPath(safeParams, path)
        if (value === undefined) throw fail('MISSING_PARAM', `缺少流程参数：占位符 {{${token}}} 找不到对应的 params.${path}`)
        return value
      }
      if (token.startsWith('vars.')) {
        const path = token.slice(5).trim()
        const value = lookupPath(rawVars, path)
        if (value === undefined) throw fail('MISSING_VAR', `缺少流程变量：占位符 {{${token}}} 找不到 vars.${path}（请确认前序步骤已用 saveAs 保存）`)
        return value
      }
      throw fail('INVALID_PLACEHOLDER', `无法识别的流程占位符 {{${token}}}（支持 param./params./vars./secret:）`)
    }

    const interpolate = async (value, meta) => {
      if (typeof value === 'string') {
        const matches = [...value.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)]
        if (!matches.length) return value
        if (matches.length === 1 && value.trim() === matches[0][0]) return resolveToken(matches[0][1], meta)
        let out = ''
        let lastIndex = 0
        for (const match of matches) {
          out += value.slice(lastIndex, match.index)
          out += stringifyPart(await resolveToken(match[1], meta))
          lastIndex = match.index + match[0].length
        }
        out += value.slice(lastIndex)
        return out
      }
      if (Array.isArray(value)) {
        const out = []
        for (const item of value) out.push(await interpolate(item, meta))
        return out
      }
      if (value && typeof value === 'object') {
        const out = {}
        for (const [k, v] of Object.entries(value)) {
          if (k === '__proto__') continue
          out[k] = await interpolate(v, meta)
        }
        return out
      }
      return value
    }

    const summarize = result => {
      let text
      if (typeof result === 'string') text = result
      else if (result && typeof result === 'object') {
        const contentText = Array.isArray(result.content)
          ? result.content.find(c => c && typeof c.text === 'string')?.text
          : undefined
        const candidate = [result.summary, result.text, result.message, result.output, contentText].find(v => typeof v === 'string')
        if (candidate !== undefined) text = candidate
        else { try { text = JSON.stringify(sanitize(result)) } catch { text = String(result) } }
      } else if (result !== undefined && result !== null) text = String(result)
      return truncate(redactText(text || 'ok'))
    }

    const runAssert = args => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw fail('INVALID_ASSERT', 'assert 步骤的 args 必须是包含 equals / contains / truthy 的对象')
      }
      if ('equals' in args) {
        if (!Array.isArray(args.equals) || args.equals.length !== 2) {
          throw fail('INVALID_ASSERT', 'assert equals 必须是长度为 2 的数组 [a, b]')
        }
        const [a, b] = args.equals
        if (a === b || isDeepStrictEqual(a, b)) return '断言通过（equals）'
        const left = truncate(redactText(stringifyPart(sanitize(a))), 160)
        const right = truncate(redactText(stringifyPart(sanitize(b))), 160)
        throw fail('ASSERTION_FAILED', `断言失败（equals）：两侧不相等（左=${left}，右=${right}）`)
      }
      if ('contains' in args) {
        if (!Array.isArray(args.contains) || args.contains.length !== 2) {
          throw fail('INVALID_ASSERT', 'assert contains 必须是长度为 2 的数组 [haystack, needle]')
        }
        const [haystack, needle] = args.contains
        const hit = Array.isArray(haystack)
          ? haystack.some(item => item === needle || isDeepStrictEqual(item, needle))
          : haystack !== undefined && haystack !== null && String(haystack).includes(String(needle ?? ''))
        if (needle !== undefined && hit) return '断言通过（contains）'
        const shown = truncate(redactText(stringifyPart(sanitize(needle))), 100)
        throw fail('ASSERTION_FAILED', `断言失败（contains）：内容不包含预期项（needle=${shown}）`)
      }
      if ('truthy' in args) {
        if (Boolean(args.truthy)) return '断言通过（truthy）'
        throw fail('ASSERTION_FAILED', '断言失败（truthy）：给定值不为真')
      }
      throw fail('INVALID_ASSERT', 'assert 步骤的 args 需包含 equals、contains 或 truthy 之一')
    }

    const needsConfirm = step => Boolean(step.confirm || step.confirmRequired || step.irreversible || step.payment)

    const confirmBeforeStep = async (step, { id, index, device, tool }) => {
      if (!needsConfirm(step)) return
      if (typeof confirmStep !== 'function') {
        throw fail('CONFIRM_REQUIRED', `步骤 ${id} 为付款/敏感步骤，需要本人确认，但未配置 confirmStep`)
      }
      const preview = sanitize({
        runId,
        stepId: id,
        index,
        device,
        tool,
        args: step.args ?? {},
        payment: Boolean(step.payment || step.irreversible === 'payment'),
        irreversible: step.irreversible,
        title: typeof step.title === 'string' ? step.title : undefined,
        note: typeof step.note === 'string' ? step.note : undefined,
        caller,
      })
      const answer = await abortable(() => confirmStep({ ...preview, signal }), signal)
      if (answer !== true && answer?.allowed !== true && answer?.approved !== true) {
        throw fail('NOT_CONFIRMED', `步骤 ${id} 未获本人确认，已阻止执行`)
      }
    }

    const executeStepBody = async (step, { id, index, device, tool, args, stepSignal }) => {
      if (tool === 'wait') {
        const rawMs = typeof args === 'number' ? args : (args?.ms ?? args?.durationMs)
        const parsed = rawMs === undefined ? 1000 : Number(rawMs)
        const ms = Math.min(MAX_WAIT_MS, Math.max(0, Number.isFinite(parsed) ? Math.round(parsed) : 1000))
        await abortable(() => sleepImpl(ms, stepSignal), stepSignal)
        return { value: { waitedMs: ms }, summary: `已等待 ${ms}ms` }
      }
      if (tool === 'assert') {
        const summary = runAssert(args)
        return { value: { passed: true }, summary }
      }
      if (typeof executeTool !== 'function') {
        throw fail('EXECUTE_TOOL_MISSING', `步骤 ${id}（${tool}）无法执行：未接入本机工具执行器 executeTool`)
      }
      const result = await executeTool({ device, tool, args, signal: stepSignal, caller, runId })
      if (result && typeof result === 'object' && (result.ok === false || result.isError === true)) {
        const detail = typeof result.error === 'string' ? result.error
          : typeof result.error?.message === 'string' ? result.error.message
            : typeof result.message === 'string' ? result.message : summarize(result)
        throw fail(typeof result.code === 'string' ? result.code : 'STEP_TOOL_FAILED', `${tool} 步骤执行失败：${redactText(detail)}`)
      }
      return { value: result, summary: summarize(result) }
    }

    for (let index = 0; index < steps.length; index++) {
      if (signal?.aborted) throw makeAbortError()
      const step = steps[index]
      const id = step.id !== undefined && step.id !== null && step.id !== '' ? String(step.id) : String(index + 1)
      const tool = typeof step.tool === 'string' ? step.tool : ''
      let device = typeof step.device === 'string' && step.device ? step.device : 'here'
      const startedAt = Date.now()

      try {
        if (!FLOW_RUNNER_TOOLS.includes(tool)) {
          throw fail('UNSUPPORTED_TOOL', `不支持的流程步骤工具: ${redactText(tool || String(step.tool))}（支持 ${FLOW_RUNNER_TOOLS.join(' / ')}）`)
        }
        if (step.device !== undefined) {
          const resolvedDevice = await interpolate(step.device, { stepId: id, tool, device })
          device = resolvedDevice === undefined || resolvedDevice === null || resolvedDevice === '' ? 'here' : String(resolvedDevice)
        }
        const meta = { stepId: id, tool, device, secretCache: new Map() }
        const isToolStep = tool === 'computer' || tool === 'browser' || tool === 'command'
        if (isToolStep && typeof executeTool !== 'function') {
          throw fail('EXECUTE_TOOL_MISSING', `步骤 ${id}（${tool}）无法执行：未接入本机工具执行器 executeTool`)
        }
        await confirmBeforeStep(step, { id, index, device, tool })
        const args = step.args === undefined ? {} : await interpolate(step.args, meta)

        const maxRetries = Math.min(20, Math.max(0, Math.floor(Number(step.retries) || 0)))
        const baseTimeout = Number.isFinite(Number(defaultTimeoutMs)) && Number(defaultTimeoutMs) > 0 ? Number(defaultTimeoutMs) : DEFAULT_TIMEOUT_MS
        const defaultStepTimeout = tool === 'wait'
          ? Math.max(baseTimeout, (Number(args?.ms ?? args?.durationMs) || 0) + 5_000)
          : baseTimeout
        const explicitTimeout = Number(step.timeoutMs)
        const capTimeout = Number.isFinite(Number(maxTimeoutMs)) && Number(maxTimeoutMs) > 0 ? Number(maxTimeoutMs) : MAX_TIMEOUT_MS
        const timeoutMs = Number.isFinite(explicitTimeout) && explicitTimeout > 0
          ? Math.min(explicitTimeout, capTimeout)
          : defaultStepTimeout
        const retryDelay = Number.isFinite(Number(retryDelayMs)) ? Math.max(0, Number(retryDelayMs)) : RETRY_DELAY_MS

        let outcome
        let lastError
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          if (signal?.aborted) throw makeAbortError()
          const timeoutController = new AbortController()
          const timer = setTimeout(() => {
            timeoutController.abort(fail('STEP_TIMEOUT', `步骤 ${id} 执行超时（超过 ${timeoutMs}ms）`, { name: 'TimeoutError' }))
          }, timeoutMs)
          const stepSignal = signal
            ? AbortSignal.any([signal, timeoutController.signal])
            : timeoutController.signal
          try {
            outcome = await abortable(() => executeStepBody(step, { id, index, device, tool, args, stepSignal }), stepSignal)
            lastError = undefined
            break
          } catch (error) {
            lastError = error
            if (signal?.aborted) throw makeAbortError()
          } finally {
            clearTimeout(timer)
          }
          if (attempt < maxRetries) {
            await abortable(() => sleepImpl(retryDelay, signal), signal)
          }
        }

        if (lastError !== undefined) throw lastError
        if (typeof step.saveAs === 'string' && step.saveAs.trim()) setPath(rawVars, step.saveAs.trim(), outcome.value)
        const entry = {
          id,
          device: redactText(device),
          tool,
          ok: true,
          durationMs: Date.now() - startedAt,
          summary: redactText(outcome.summary),
        }
        results.push(entry)
        safeLog(redactText(`flow ${runId} step ${id} (${tool}@${device}) ok in ${entry.durationMs}ms`))
        await emitStep({ runId, index, ...entry })
      } catch (error) {
        if (signal?.aborted) {
          const reason = signal?.reason?.message && signal.reason.message !== 'This operation was aborted' ? `：${redactText(signal.reason.message)}` : ''
          await emitStep({ runId, index, id, device: redactText(device), tool, ok: false, durationMs: Date.now() - startedAt, summary: '已取消（aborted）', error: `流程已被外部 signal 取消（aborted）${reason}` })
          throw makeAbortError(`流程已被外部 signal 取消（aborted）${reason}`)
        }
        const message = redactText(error?.message ?? String(error))
        const entry = {
          id,
          device: redactText(device),
          tool,
          ok: false,
          durationMs: Date.now() - startedAt,
          summary: truncate(`失败：${message}`, SUMMARY_LIMIT),
          error: message,
          ...(typeof error?.code === 'string' ? { code: error.code } : {}),
        }
        results.push(entry)
        safeLog(redactText(`flow ${runId} step ${id} (${tool}@${device}) failed: ${message}`))
        await emitStep({ runId, index, ...entry })
        if (!step.continueOnError) {
          return { ok: false, runId, steps: results, vars: sanitize(rawVars), error: message, failedStepId: id }
        }
      }
    }

    return { ok: true, runId, steps: results, vars: sanitize(rawVars) }
  }

  return { runFlow }
}
