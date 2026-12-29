/**
 * The account's 做法库 (flow library, from 2026-12-13): flows the person allowed in (a flow: steps a browser replays
 * on its sites, products/linxiq-browser/src/flow.js), and what Agents learnt about sites (站点记忆: notes, and the pace a
 * site wants). Kept like the account notebook (conventions.js): every linxiq computer of the account keeps a copy and
 * they sync over the end-to-end links, so the Server never sees it; an Agent reads it from any online computer.
 *
 * A flow comes in only when the person allows an Agent's proposal on the web (askFlowProposal in main.mjs, kind
 * flows.change; they are shown what it does, step by step). Site notes need no one's allowing (product-direction
 * 七、15): an Agent adds them as it learns. Flows are private to the account for now; organization and public
 * flows come later.
 *
 *   doc      { version: 1, flows: { id → entry }, sites: { host → site }, proposals: { id → proposal }, decided: { id → { at, outcome } } }
 *   entry    { id, flow, version, updatedAt, by, deleted?, proposal? }
 *   site     { host, notes: [text], pace?: human | fast, updatedAt, by }
 *   proposal { id, by, from, at, reason, change: { kind: add | edit | remove, id?, flow? } }
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { bindParams, checkFlow, describeStep, FLOW_CONFIRM_MS, siteOf } from '../linxiq-browser/src/flow.js'
import { createFlowRunner } from './flow-runner.js'
import { looksSecret } from './vault-secrets.js'
import { asks, siteCalled } from './site-names.js'

export const FLOW_VISIBILITIES = Object.freeze(['private', 'team'])
export const CROSS_DEVICE_TOOLS = Object.freeze(['computer', 'browser', 'command', 'wait', 'assert'])
const SECRET_REF_PATTERN = /\{\{secret:([A-Za-z0-9_.\-\u4e00-\u9fa5]{1,64})\}\}/g

/**
 * Resolves `{{secret:NAME}}` placeholders strictly on the local machine at execution time (§13.2, M2.4).
 * Secret plaintext NEVER leaves the device or gets persisted into cloud flow definitions.
 */
export async function resolveFlowSecrets(value, resolveSecret, seenSecrets = []) {
  if (typeof value === 'string') {
    const matches = [...value.matchAll(SECRET_REF_PATTERN)]
    if (!matches.length) return value
    let out = value
    for (const match of matches) {
      const secretName = match[1]
      const plaintext = await resolveSecret(secretName)
      if (typeof plaintext !== 'string' || !plaintext) {
        throw Object.assign(new Error(`本机保险箱中找不到密钥引用 {{secret:${secretName}}}`), { code: 'SECRET_NOT_FOUND' })
      }
      seenSecrets.push({ name: secretName, value: plaintext })
      out = out.split(match[0]).join(plaintext)
    }
    return out
  }
  if (Array.isArray(value)) {
    const arr = []
    for (const item of value) arr.push(await resolveFlowSecrets(item, resolveSecret, seenSecrets))
    return arr
  }
  if (value && typeof value === 'object') {
    const obj = {}
    for (const [k, v] of Object.entries(value)) {
      obj[k] = await resolveFlowSecrets(v, resolveSecret, seenSecrets)
    }
    return obj
  }
  return value
}

/** Validates a 1.0 cross-device flow before cloud sync (private/team only; zero raw secret literals!). */
export function validateCloudFlow(flow) {
  if (!flow || typeof flow !== 'object') throw Object.assign(new Error('Invalid flow object'), { code: 'INVALID_ARGUMENT' })
  const visibility = flow.visibility ?? 'private'
  if (!FLOW_VISIBILITIES.includes(visibility)) {
    throw Object.assign(new Error('流程仅支持 private 或 team 可见性（不做公开流程平台）'), { code: 'INVALID_ARGUMENT' })
  }
  const name = String(flow.name ?? '').trim()
  if (!name || name.length > 120) throw Object.assign(new Error('流程名称需为 1–120 字符'), { code: 'INVALID_ARGUMENT' })
  if (!Array.isArray(flow.steps) || flow.steps.length === 0 || flow.steps.length > 100) {
    throw Object.assign(new Error('流程需包含 1–100 个步骤'), { code: 'INVALID_ARGUMENT' })
  }
  // Ensure no raw secret plaintext leaked anywhere in flow JSON (only {{secret:NAME}} references allowed)
  const serialized = JSON.stringify({ name, description: flow.description ?? '', steps: flow.steps, params: flow.params ?? [] })
  if (looksSecret(serialized.replace(SECRET_REF_PATTERN, ''))) {
    throw Object.assign(new Error('流程不得包含密钥明文，请使用 {{secret:NAME}} 引用'), { code: 'SECRET_LIKE' })
  }
  for (const step of flow.steps) {
    if (!step || typeof step !== 'object') throw Object.assign(new Error('无效的流程步骤'), { code: 'INVALID_ARGUMENT' })
    if (step.tool && !CROSS_DEVICE_TOOLS.includes(step.tool)) {
      throw Object.assign(new Error(`不支持的流程步骤工具: ${step.tool}`), { code: 'INVALID_ARGUMENT' })
    }
  }
  return {
    name,
    description: String(flow.description ?? '').slice(0, 1000),
    visibility,
    ...(flow.teamId ? { teamId: String(flow.teamId) } : {}),
    steps: flow.steps,
    params: Array.isArray(flow.params) ? flow.params : [],
  }
}

const isFlowConflict = error => Boolean(error) && typeof error === 'object' && (
  error.status === 409 || error.statusCode === 409 ||
  error.code === 'CONFLICT' || (typeof error.code === 'string' && error.code.endsWith('_CONFLICT')) ||
  error.conflict === true
)

/** Normalize 409 / optimistic-lock failures to an explicit CONFLICT error; never auto-overwrite. */
const toFlowConflictError = error => {
  const details = error?.details && typeof error.details === 'object' ? error.details : {}
  const currentRev = details.currentRev ?? error?.currentRev ?? details.rev
  const rawCode = typeof error?.code === 'string' ? error.code : ''
  const code = rawCode.endsWith('CONFLICT') ? rawCode : 'CONFLICT'
  const wrapped = new Error(error?.message && error.message !== '409 CONFLICT' ? error.message : '流程版本冲突（409 CONFLICT）：baseRev 已过期，未覆盖云端数据，请重新读取后再操作')
  return Object.assign(wrapped, {
    status: 409,
    code,
    ...(currentRev !== undefined ? { currentRev } : {}),
    details,
    cause: error,
  })
}

/**
 * Cloud-synced Flow Store client (`/api/v1/flows`, private & team only, `baseRev` conflict-stop).
 * Methods: `list`, `get`, `save`, `delete` (alias `remove`), `runFlow(flowOrId, opts)` / `run`.
 */
export function createCloudFlowClient({ api, cacheFile, resolveSecret, executeStep, executeTool, runner, confirmStep, sleep, log } = {}) {
  const readCache = () => {
    try { return JSON.parse(readFileSync(cacheFile, 'utf8')) } catch { return { flows: {} } }
  }
  const mutableCache = () => {
    const cache = readCache()
    if (!cache || typeof cache !== 'object' || !cache.flows || typeof cache.flows !== 'object') return { flows: {} }
    return cache
  }
  const writeCache = doc => {
    if (!cacheFile) return
    mkdirSync(dirname(cacheFile), { recursive: true, mode: 0o700 })
    writeFileAtomic(cacheFile, JSON.stringify(doc, null, 2) + '\n', 0o600)
  }

  const apiCall = async (method, path, body) => {
    if (typeof api !== 'function') throw Object.assign(new Error('云端流程接口未配置（api 缺失）'), { code: 'FLOW_API_MISSING' })
    let res
    try {
      res = await api(method, path, body)
    } catch (error) {
      if (isFlowConflict(error)) throw toFlowConflictError(error)
      throw error
    }
    // Tolerate adapters that resolve with an error envelope instead of throwing on HTTP 409.
    if (res && typeof res === 'object' && (isFlowConflict(res) || (res.ok === false && res.error && isFlowConflict(res.error)))) {
      throw toFlowConflictError(res.error ? Object.assign(new Error(res.error.message || 'CONFLICT'), { ...res.error, status: res.status ?? res.error.status ?? 409 }) : res)
    }
    return res
  }

  let fallbackRunner
  const runViaRunner = (flow, opts) => {
    if (typeof runner === 'function') return runner(flow, opts)
    if (runner && typeof runner.runFlow === 'function') return runner.runFlow(flow, opts)
    if (!fallbackRunner) {
      const bridgedTool = executeTool ?? (typeof executeStep === 'function'
        ? req => executeStep({ index: 0, device: req.device, tool: req.tool, args: req.args, params: opts?.params ?? {} })
        : undefined)
      fallbackRunner = createFlowRunner({ executeTool: bridgedTool, resolveSecret, confirmStep, sleep, log })
    }
    return fallbackRunner.runFlow(flow, opts)
  }

  const listFlows = async ({ visibility, teamId } = {}) => {
    const qs = new URLSearchParams()
    if (visibility) qs.set('visibility', visibility)
    if (teamId) qs.set('teamId', teamId)
    const res = await apiCall('GET', `/api/v1/flows${qs.size ? `?${qs}` : ''}`)
    const items = Array.isArray(res?.items) ? res.items : []
    const cache = mutableCache()
    for (const item of items) cache.flows[item.id] = item
    writeCache(cache)
    return items
  }

  const getFlow = async flowId => {
    const res = await apiCall('GET', `/api/v1/flows/${encodeURIComponent(flowId)}`)
    const item = res?.flow ?? res
    const cache = mutableCache()
    cache.flows[item.id] = item
    writeCache(cache)
    return item
  }

  const loadFlow = async flowId => {
    const flow = await getFlow(flowId).catch(() => mutableCache().flows[flowId])
    if (!flow) throw Object.assign(new Error(`Flow not found: ${flowId}`), { code: 'FLOW_NOT_FOUND' })
    return flow
  }

  const saveFlow = async (flow, { id, baseRev, rev } = {}) => {
    const validated = validateCloudFlow(flow)
    // Match server.ts createFlowSchema.strict() (no baseRev on POST) and updateFlowSchema.strict() (baseRev >= 1 on PUT).
    // Never auto-merge or retry on 409: a stale baseRev surfaces as CONFLICT to the caller.
    const body = id
      ? { ...validated, baseRev: baseRev ?? rev ?? flow.baseRev ?? flow.rev ?? 1 }
      : { ...validated }
    const res = id
      ? await apiCall('PUT', `/api/v1/flows/${encodeURIComponent(id)}`, body)
      : await apiCall('POST', '/api/v1/flows', body)
    const saved = res?.flow ?? res
    const cache = mutableCache()
    cache.flows[saved.id] = saved
    writeCache(cache)
    return saved
  }

  const removeFlow = async (flowId, { baseRev, rev } = {}) => {
    const expectedRev = baseRev ?? rev
    const qs = expectedRev !== undefined ? `?baseRev=${encodeURIComponent(String(expectedRev))}` : ''
    const res = await apiCall('DELETE', `/api/v1/flows/${encodeURIComponent(flowId)}${qs}`)
    const cache = mutableCache()
    delete cache.flows[flowId]
    writeCache(cache)
    return res
  }

  /** Run the cross-device engine on a flow object, a flow ID, or `{ id, params, signal, caller, onStep }`. */
  const runFlowEngine = async (flowOrId, opts = {}) => {
    let flow = null
    let runOpts = { ...opts }
    if (flowOrId && typeof flowOrId === 'object') {
      const hasInlineSteps = flowOrId.steps !== undefined || flowOrId.stepsJson !== undefined || flowOrId.steps_json !== undefined
      if (hasInlineSteps) {
        flow = flowOrId
      } else if (flowOrId.flow && typeof flowOrId.flow === 'object' && !flowOrId.id) {
        flow = flowOrId.flow
        if (!runOpts.params && flowOrId.params && !Array.isArray(flowOrId.params)) runOpts.params = flowOrId.params
      } else if (flowOrId.id) {
        const { id, op: _op, ...rest } = flowOrId
        runOpts = { ...rest, ...opts }
        flow = await loadFlow(id)
      }
    } else if (typeof flowOrId === 'string' && flowOrId) {
      flow = await loadFlow(flowOrId)
    }
    if (!flow) throw Object.assign(new Error('INVALID_FLOW：runFlow 需要流程对象或流程 id'), { code: 'INVALID_FLOW' })
    const { params = {}, signal, caller, onStep } = runOpts
    const runtimeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {}
    const result = await runViaRunner(flow, { params: runtimeParams, signal, caller, onStep })
    return { ...result, flowId: flow.id, ...(flow.rev !== undefined ? { rev: flow.rev } : {}) }
  }

  /** Execute a cross-device flow, resolving `{{secret:NAME}}` locally per step without leaking plaintext. */
  const run = async (flowOrId, opts = {}) => {
    // Backward compatibility: legacy `executeStep` callback when the new runner is not wired.
    if (typeof executeStep === 'function' && !runner && !executeTool) {
      const isRequest = flowOrId && typeof flowOrId === 'object'
      const flowId = isRequest ? flowOrId.id : flowOrId
      const params = isRequest && flowOrId.params && !Array.isArray(flowOrId.params) ? flowOrId.params : opts.params ?? {}
      const flow = await loadFlow(flowId)
      const results = []
      for (let i = 0; i < flow.steps.length; i++) {
        const rawStep = flow.steps[i]
        const usedSecrets = []
        const resolvedArgs = await resolveFlowSecrets(rawStep.args ?? rawStep, resolveSecret, usedSecrets)
        const outcome = await executeStep({
          index: i,
          device: rawStep.device ?? 'local',
          tool: rawStep.tool ?? 'browser',
          args: resolvedArgs,
          params,
          usedSecrets,
        })
        results.push({ index: i, tool: rawStep.tool ?? 'browser', device: rawStep.device ?? 'local', ok: outcome?.ok !== false, outcome })
      }
      return { flowId: flow.id, rev: flow.rev, stepsExecuted: results.length, results }
    }
    return runFlowEngine(flowOrId, opts)
  }

  return {
    list: listFlows,
    get: getFlow,
    save: saveFlow,
    remove: removeFlow,
    delete: removeFlow,
    runFlow: runFlowEngine,
    run,
  }
}

export const LIMITS = { flows: 100, proposals: 50, decided: 500, sites: 300, notes: 10, note: 300, runs: 500 }
const HISTORY = 5
const ID = /^[A-Za-z0-9_-]{6,64}$/
const RECEIPT = /^[0-9a-f]{64}$/
const invalid = (message, code = 'INVALID_ARGUMENT') => Object.assign(new Error(message), { code })

/** A flow the person could allow: well formed (checkFlow), and no secret written into it (those are params). */
export function checkLibraryFlow(flow) {
  const checked = checkFlow(flow)
  const written = [checked.name, checked.description, checked.guide, ...checked.params.flatMap(param => [param.description, param.example]),
    ...checked.steps.flatMap(step => [step.url, step.note, step.code, step.text, step.text?.secret, step.key, step.target?.name, step.target?.text,
      step.toTarget?.name, step.toTarget?.text, step.waitFor?.text, step.waitFor?.url, ...Object.values(step.expect ?? {}),
      ...Object.keys(step.fields ?? {}), ...Object.values(step.fields ?? {}), ...(step.values ?? [])])]
  if (written.some(value => typeof value === 'string' && looksSecret(value))) throw invalid('A flow holds no passwords, codes, keys or tokens. Use a person step when a website needs them.', 'SECRET_LIKE')
  return checked
}

export const emptyDoc = () => ({ version: 1, flows: {}, sites: {}, proposals: {}, decided: {} })

function entryShape(entry) {
  if (!entry || typeof entry.id !== 'string' || !ID.test(entry.id) || !Number.isSafeInteger(entry.updatedAt) || !Number.isSafeInteger(entry.version)) return false
  if (entry.deleted) return true
  try {
    const flow = checkLibraryFlow(entry.flow)
    if (entry.history !== undefined && (!Array.isArray(entry.history) || entry.history.length > HISTORY ||
      entry.history.some(old => !Number.isSafeInteger(old.version) || old.version >= entry.version || !checkLibraryFlow(old.flow)))) return false
    const grants = entry.stepApprovals
    return grants === undefined || (grants && typeof grants === 'object' && !Array.isArray(grants) &&
      Object.entries(grants).every(([number, grant]) => /^[1-9]\d?$/.test(number) &&
        flow.steps[Number(number) - 1]?.irreversible === true && typeof grant?.allowed === 'boolean' && Number.isSafeInteger(grant.at) &&
        (grant.allowed ? RECEIPT.test(grant.receipt) : grant.receipt === undefined)))
  } catch { return false }
}
function siteShape(site) {
  try { return site && siteOf(site.host) === site.host && Array.isArray(site.notes) && site.notes.length <= LIMITS.notes && site.notes.every(note => typeof note === 'string' && note.length <= LIMITS.note)
    && Number.isSafeInteger(site.updatedAt) && (site.pace === undefined || ['human', 'fast'].includes(site.pace)) } catch { return false }
}
function proposalShape(proposal) {
  return proposal && typeof proposal.id === 'string' && ID.test(proposal.id) && Number.isSafeInteger(proposal.at) && ['add', 'edit', 'remove', 'repair', 'restore'].includes(proposal.change?.kind)
}
/** Which of two versions with the same updatedAt wins, the same on every computer. */
const tieKey = value => JSON.stringify(value)
const later = (mine, theirs) => !mine || theirs.updatedAt > mine.updatedAt || (theirs.updatedAt === mine.updatedAt && tieKey(theirs) > tieKey(mine))

const withoutApprovals = ({ stepApprovals, ...entry }) => entry
const revision = entry => entry && !entry.deleted ? tieKey(withoutApprovals(entry)) : undefined
const newerApproval = (mine, theirs) => !mine || theirs.at > mine.at || (theirs.at === mine.at && !theirs.allowed && mine.allowed)
const runShape = (key, run) => /^[a-f\d]{32}$/.test(key) && run && ID.test(run.flowId) &&
  Number.isSafeInteger(run.version) && run.version > 0 && Number.isSafeInteger(run.at) && typeof run.success === 'boolean'
const recentRuns = runs => Object.fromEntries(Object.entries(runs).sort(([id, a], [other, b]) => b.at - a.at || id.localeCompare(other)).slice(0, LIMITS.runs))

/** Merge another computer's copy: for each flow and site the later change; proposals by ID unless decided. */
export function mergeDocs(local, incoming) {
  const doc = { version: 1, flows: { ...local.flows }, sites: { ...local.sites }, proposals: { ...local.proposals }, decided: { ...local.decided } }
  let changed = false, rejected = 0
  for (const entry of Object.values(incoming?.flows ?? {})) {
    if (!entryShape(entry)) { rejected++; continue }
    const prior = doc.flows[entry.id]
    if (prior && !prior.deleted && revision(prior) === revision(entry)) {
      const grants = { ...prior.stepApprovals }
      let updated = false
      for (const [step, grant] of Object.entries(entry.stepApprovals ?? {})) {
        if (newerApproval(grants[step], grant)) { grants[step] = grant; updated = true }
      }
      if (updated) { doc.flows[entry.id] = { ...prior, stepApprovals: grants }; changed = true }
    } else if (later(prior && withoutApprovals(prior), withoutApprovals(entry))) {
      doc.flows[entry.id] = entry; changed = true
    }
  }
  for (const site of Object.values(incoming?.sites ?? {})) {
    if (!siteShape(site)) { rejected++; continue }
    if (later(doc.sites[site.host], site)) { doc.sites[site.host] = site; changed = true }
  }
  for (const [id, decision] of Object.entries(incoming?.decided ?? {})) {
    if (!doc.decided[id] && Number.isSafeInteger(decision?.at)) { doc.decided[id] = { at: decision.at, outcome: decision.outcome === 'approved' ? 'approved' : 'rejected' }; changed = true }
  }
  for (const proposal of Object.values(incoming?.proposals ?? {})) {
    if (!proposalShape(proposal) || doc.proposals[proposal.id] || doc.decided[proposal.id]) continue
    doc.proposals[proposal.id] = proposal; changed = true
  }
  for (const id of Object.keys(doc.proposals)) if (doc.decided[id]) { delete doc.proposals[id]; changed = true }
  const runs = { ...local.runs }
  for (const [key, run] of Object.entries(incoming?.runs ?? {})) {
    if (runShape(key, run) && (!runs[key] || tieKey(run) > tieKey(runs[key]))) runs[key] = run
  }
  const kept = recentRuns(runs)
  if (Object.keys(kept).length) doc.runs = kept
  if (tieKey(kept) !== tieKey(local.runs ?? {})) changed = true
  const newest = (map, field, limit) => Object.fromEntries(Object.entries(map).sort(([, a], [, b]) => b[field] - a[field]).slice(0, limit))
  return { doc: { ...doc, proposals: newest(doc.proposals, 'at', LIMITS.proposals), decided: newest(doc.decided, 'at', LIMITS.decided), sites: newest(doc.sites, 'updatedAt', LIMITS.sites) }, changed, rejected }
}

/** The flows in effect, by name. */
export const liveFlows = doc => Object.values(doc.flows).filter(entry => !entry.deleted).sort((a, b) => a.flow.name.localeCompare(b.flow.name))

export function flowStats(doc, id, version) {
  const results = Object.values(doc?.runs ?? {}).filter(run => run.flowId === id && run.version === version)
  const passed = results.filter(run => run.success).length
  return { runs: results.length, passed, ...(results.length ? { percent: Math.round(passed * 100 / results.length) } : {}) }
}

export function suggestFlows(doc, host, task) {
  const normalize = value => String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const match = normalize(task)
  if (!doc || !host || match.length < 2) return []
  return liveFlows(doc).filter(({ flow }) => {
    const name = normalize(flow.name)
    return name.length >= 2 && (match.includes(name) || name.includes(match)) &&
      flow.sites.some(site => host === site || host.endsWith('.' + site))
  }).slice(0, 3).map(({ id, flow }) => ({ id, name: flow.name }))
}

/** What Agents see of the library first (link_devices): how many flows, their names and sites. */
export function libraryBrief(doc) {
  const flows = liveFlows(doc)
  return { count: flows.length, flows: flows.slice(0, 30).map(entry => ({ id: entry.id, name: entry.flow.name, sites: entry.flow.sites })),
    sites: Object.keys(doc.sites).length, pending: Object.keys(doc.proposals).length }
}

/** What the person is shown when asked to allow a flow (the web's 权限 page: a title and at most 8 lines). */
export function approvalLines(flow, reason) {
  const params = flow.params.map(param => param.description ? `${param.name}（${param.description}）` : param.name)
  const head = `网站：${flow.sites.join('、')}${params.length ? `；每次填的：${params.join('、')}` : ''}${flow.description ? `；${flow.description}` : ''}`
  const guide = guidePreview(flow.guide)
  const intro = [head.slice(0, 400), ...(guide ? [`说明：${guide}`] : [])]
  const ending = reason ? [`为什么：${String(reason).slice(0, 380)}（它自己说的）`] : []
  const slots = 8 - intro.length - ending.length
  const steps = flow.steps.map((step, index) => `${index + 1}. ${describeStep(step)}`)
  // Several short steps fit on one line. Keep the total within the confirmation API's limit.
  const lines = []
  for (const step of steps) {
    const last = lines.at(-1)
    if (last && `${last.text}；${step}`.length <= 380) { last.text += `；${step}`; last.count++ } else lines.push({ text: step.slice(0, 380), count: 1 })
  }
  const shown = lines.length > slots ? [...lines.slice(0, slots - 1).map(line => line.text), `……还有 ${lines.slice(slots - 1).reduce((sum, line) => sum + line.count, 0)} 步`] : lines.map(line => line.text)
  return [...intro, ...shown, ...ending]
}

export function guidePreview(guide) {
  if (!guide) return undefined
  const lines = guide.split(/\r?\n/)
  const first = lines.slice(0, 3).join('\n')
  return lines.length > 3 || first.length > 390 ? `${first.slice(0, 389)}…` : first
}

function changedTargets(previous, next) {
  const strip = ({ steps, ...rest }) => ({ ...rest, steps: steps.map(({ target, toTarget, ...step }) =>
    ({ ...step, hasTarget: Boolean(target), hasDestination: Boolean(toTarget) })) })
  if (tieKey(strip(previous)) !== tieKey(strip(next))) throw invalid('修补只能调整已有的定位，核对条件和其他内容需要重新提议')
  const changes = []
  const name = target => target && `${target.role ?? '控件'}「${target.name ?? target.text}」${target.nth ? ` #${target.nth}` : ''}${target.exact ? '（精确）' : ''}`
  for (const [index, step] of next.steps.entries()) {
    for (const key of ['target', 'toTarget']) {
      const prior = previous.steps[index][key]
      if (tieKey(prior) !== tieKey(step[key])) changes.push({ step: index + 1, key, before: name(prior), after: name(step[key]) })
    }
  }
  if (!changes.length) throw invalid('没有修改定位')
  return changes
}

export function flowChangeLines(change, reason) {
  if (change.kind === 'repair') {
    const numbers = [...new Set(change.targets.map(item => item.step))]
    return [`变更：第 ${numbers.join('、')} 步的定位`,
      ...change.targets.slice(0, 6).map(({ step, key, before, after }) => `第 ${step} 步${key === 'toTarget' ? '的拖放终点' : ''}：${before} → ${after}`.slice(0, 400)),
      ...(reason ? [String(reason).slice(0, 400)] : [])]
  }
  if (change.kind === 'restore') return [`恢复第 ${change.restoreVersion} 版的内容，批准后生成新版本`, ...approvalLines(change.flow, reason).slice(0, 7)]
  return approvalLines(change.flow, reason)
}

export function replayFlow(library, args) {
  const flow = checkLibraryFlow(args.flow)
  const steps = bindParams(flow, args.params ?? {})
  const ref = args.flowRef
  const entry = ref && library.doc.flows[ref.id]
  const heldSteps = steps.reduce((count, step) => count + Number(Boolean(step.irreversible)) + Number(step.action === 'script' && step.engine === 'page'), 0)
  const needsApproved = heldSteps || steps.some(step => step.action === 'script')
  const matched = entry && !entry.deleted && entry.version === ref.version &&
    entry.updatedAt === ref.updatedAt && tieKey(checkLibraryFlow(entry.flow)) === tieKey(flow)
  if (needsApproved && !matched) {
    throw invalid('当前电脑还没有这条已批准的做法版本，请同步后重试', 'FLOW_CHANGED')
  }
  return { flow, steps, heldSteps, entry: matched ? entry : undefined }
}

export function flowReplayMs(steps, heldSteps, handoffs = 0, vaultFills = 0) {
  return Math.min(3_600_000, Math.max(120_000, steps * 60_000 + heldSteps * (FLOW_CONFIRM_MS + 60_000) + handoffs * 630_000 + vaultFills * 630_000))
}

/**
 * Hold one marked step while the account's person decides in the web UI: a payment each time, another step that cannot be
 * undone once for this version. `trusting`: a computer whose person lets Agents run commands is not asked about the latter.
 */
export async function allowFlowStep({ library, entry, steps, step, url, agent, computer, confirm, signal, shot, amount, trusting = false }) {
  const definition = steps[step - 1]
  if (!definition?.irreversible) throw invalid('这一步不在回放确认请求中', 'NOT_CONFIRMED')
  const current = () => {
    if (signal?.aborted) throw invalid('回放已结束，这一步没有执行', 'NOT_CONFIRMED')
    return library.currentRevision(entry)
  }
  const previous = current().stepApprovals?.[step]
  const payment = definition.irreversible === 'payment'
  if (!payment && trusting) return { allowed: true }
  // A server receipt is issued only after the person approves on the web. A synced flag alone cannot approve a step.
  const scope = payment ? undefined : createHash('sha256').update(JSON.stringify([revision(entry), step])).digest('hex')
  if (!payment && previous?.allowed && await confirm.verifyFlowReceipt({ scope, receipt: previous.receipt, approvedAt: previous.at })) {
    if (tieKey(current().stepApprovals?.[step]) !== tieKey(previous)) throw invalid('这一步的授权已变更', 'NOT_CONFIRMED')
    return { allowed: true }
  }
  const address = new URL(url)
  address.username = address.password = ''
  address.search = address.hash = ''
  const answer = await confirm({ kind: 'flow.step', ...(payment ? { payment: true } : { scope }),
    title: asks(agent, `要在${siteCalled(url).name}${payment ? `付款${amount ? ` ${amount}` : '（金额看截图）'}` : '做一步撤不回来的事'}（做法「${entry.flow.name}」）`),
    details: [`要做的：${describeStep(definition).replace(/（(付款，每次都问|不可逆，回放前先问你)）/, '')}`, `为什么：在照着你批准过的做法「${entry.flow.name}」做，现在到第 ${step} 步（第 ${entry.version} 版，共 ${steps.length} 步）`,
      `页面：${address.href}`, `在哪台电脑：${computer}`,
      payment ? '同意只管这一笔，下一笔还会再问你' : '只问这一次：同意以后，这个做法的这一步不再问。想收回，在灵栖的「做法库」'],
    ...(shot ? { shot } : {}),
    waitMs: FLOW_CONFIRM_MS, signal })
  if (answer?.allowed !== true) throw invalid('本人没有同意，这一步没有执行', 'NOT_CONFIRMED')
  const after = current().stepApprovals?.[step]
  if (payment) return { allowed: true }
  if (tieKey(after) !== tieKey(previous) && !after?.allowed) throw invalid('这一步的授权已收回', 'NOT_CONFIRMED')
  if (tieKey(after) === tieKey(previous) || !after?.allowed) library.setStepApproval(entry, step, true, answer)
  return { allowed: true }
}

/**
 * One computer's library: its copy of the document.
 *
 * @param {{ file: string, device: () => string, now?: () => number, log?: (line: string) => void }} options
 */
export class FlowLibrary {
  constructor({ file, device, now = Date.now, log = () => {} }) {
    Object.assign(this, { file, device, now, log })
    this.listeners = new Set()
    this.doc = this.load()
  }

  load() {
    let saved
    try { saved = JSON.parse(readFileSync(this.file, 'utf8')) } catch { saved = emptyDoc() }
    return mergeDocs(emptyDoc(), saved?.version === 1 ? saved : emptyDoc()).doc
  }
  save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    writeFileAtomic(this.file, JSON.stringify(this.doc, null, 1) + '\n', 0o600)
    for (const listener of this.listeners) { try { listener() } catch { /* a listener must not break saving */ } }
  }
  onChange(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }

  merge(incoming) {
    const { doc, changed, rejected } = mergeDocs(this.doc, incoming)
    if (rejected) this.log(`flows: ${rejected} malformed change(s) not taken`)
    if (changed) { this.doc = doc; this.save() }
    return { changed, rejected }
  }

  recordRun(id, entry, success) {
    const run = { flowId: entry.id, version: entry.version, success: success === true, at: this.now() }
    if (this.doc.runs?.[id] || !runShape(id, run)) return
    this.doc = { ...this.doc, runs: recentRuns({ ...this.doc.runs, [id]: run }) }
    this.save()
  }

  /** A flow in effect: by its ID, or by its name (case and spaces aside). */
  find(idOrName) {
    const key = String(idOrName ?? '').trim()
    const live = liveFlows(this.doc)
    return live.find(entry => entry.id === key) ?? live.find(entry => entry.flow.name.toLowerCase() === key.toLowerCase())
  }

  currentRevision(entry) {
    const current = this.doc.flows[entry.id]
    if (!revision(current) || revision(current) !== revision(entry)) throw invalid('做法版本已更新，请读取当前版本后再运行', 'FLOW_CHANGED')
    return current
  }

  setStepApproval(entry, step, allowed, { receipt, approvedAt } = {}) {
    const current = this.currentRevision(entry)
    if (current.flow.steps[step - 1]?.irreversible !== true) throw invalid('这一步不能保存授权')
    const prior = current.stepApprovals?.[step]
    if (allowed && (!RECEIPT.test(receipt) || !Number.isSafeInteger(approvedAt) || approvedAt <= 0 || (!prior?.allowed && approvedAt <= (prior?.at ?? 0)))) {
      throw invalid('未收到有效的网页授权凭据，这一步没有执行', 'NOT_CONFIRMED')
    }
    const grant = allowed ? { allowed, at: approvedAt, receipt } : { allowed, at: Math.max(this.now(), (prior?.at ?? 0) + 1) }
    const updated = { ...current, stepApprovals: { ...current.stepApprovals, [step]: grant } }
    const priorDoc = this.doc
    this.doc = { ...priorDoc, flows: { ...priorDoc.flows, [entry.id]: updated } }
    try { this.save() } catch (error) { this.doc = priorDoc; throw error }
    return updated
  }

  /** The person picked a historical version on this computer. Don't re-use its step grants. */
  restoreHere(id, version, updatedAt) {
    const current = this.find(id)
    if (!current || current.id !== id || current.updatedAt !== updatedAt) throw invalid('做法已变化，请刷新后重新选择版本')
    const previous = current.history?.find(item => item.version === version)
    if (!previous) throw invalid('该做法的这个旧版本已经不可用')
    return this.apply({ id, flow: previous.flow })
  }

  /** An Agent's proposal (the person decides): { kind: add, flow } | { kind: edit, id, flow } | { kind: remove, id }. */
  propose({ change, reason, by, from }) {
    const kind = change?.kind
    if (!['add', 'edit', 'remove', 'repair', 'restore'].includes(kind)) throw invalid('change.kind is add, edit, remove, repair or restore')
    const target = kind === 'add' ? undefined : this.find(change.id)
    if (kind !== 'add' && !target) throw invalid(`No flow ${change.id} in the library`)
    if (kind === 'add' && liveFlows(this.doc).length >= LIMITS.flows) throw invalid(`The library holds at most ${LIMITS.flows} flows`, 'LIMIT_REACHED')
    const previous = kind === 'restore' ? target.history?.find(item => item.version === change.version) : undefined
    if (kind === 'restore' && !previous) throw invalid('该做法的这个旧版本已经不可用')
    const flow = kind === 'remove' ? target.flow : checkLibraryFlow(previous?.flow ?? change.flow)
    const base = kind === 'repair' || kind === 'restore' ? { version: target.version, updatedAt: target.updatedAt } : undefined
    const targets = kind === 'repair' ? changedTargets(checkLibraryFlow(target.flow), flow) : undefined
    // The person approves the whole flow by its steps in words: what a script does has to be among them.
    const unsaid = ['add', 'edit'].includes(kind) ? flow.steps.findIndex(step => step.action === 'script' && !(step.note ?? '').trim()) : -1
    if (unsaid >= 0) throw invalid(`第 ${unsaid + 1} 步是一段脚本：在它的 note 里用一句大白话写清楚它做什么，本人批准前要看得懂`)
    if (Object.keys(this.doc.proposals).length >= LIMITS.proposals) throw invalid('Too many proposals wait for the person; ask them to look at the 权限 page on the web first', 'LIMIT_REACHED')
    const proposal = { id: randomUUID().replaceAll('-', ''), by: String(by ?? 'Agent').slice(0, 80), from: String(from ?? '').slice(0, 80), at: this.now(),
      reason: String(reason ?? '').slice(0, 300), change: { kind, ...(target ? { id: target.id } : {}), flow,
        ...(base ? { base } : {}), ...(targets ? { targets } : {}), ...(previous ? { restoreVersion: previous.version } : {}) } }
    this.doc = { ...this.doc, proposals: { ...this.doc.proposals, [proposal.id]: proposal } }
    this.save()
    return proposal
  }

  /** A change made here (a proposal the person allowed): { id?, flow, remove?, proposal? }. */
  apply({ id, flow, remove = false, proposal }) {
    const current = id ? this.doc.flows[id] : undefined
    if (id && !current) throw invalid(`No flow ${id}`)
    const checked = remove ? current.flow : checkLibraryFlow(flow)
    const history = current && !current.deleted ? [{ version: current.version, flow: current.flow }, ...(current.history ?? [])].slice(0, HISTORY) : undefined
    const entry = { id: id ?? randomUUID().replaceAll('-', '').slice(0, 24), flow: checked, version: (current?.version ?? 0) + 1,
      updatedAt: Math.max(this.now(), (current?.updatedAt ?? 0) + 1), ...(history ? { history } : {}),
      ...(remove ? { deleted: true } : {}), ...(proposal ? { proposal } : {}), by: String(this.device() ?? '').slice(0, 64) }
    this.doc = { ...this.doc, flows: { ...this.doc.flows, [entry.id]: entry } }
    this.save()
    return entry
  }

  /** The person decides a proposal: allowed (applied here) or refused. */
  decide(proposalId, approve) {
    const proposal = this.doc.proposals[proposalId]
    if (!proposal) throw invalid('That proposal was decided already or does not exist', 'NOT_FOUND')
    let entry
    if (approve) {
      const { kind, id, flow, base } = proposal.change
      const current = id ? this.doc.flows[id] : undefined
      if (base && (current?.deleted || current?.version !== base.version || current?.updatedAt !== base.updatedAt)) {
        return { ...this.decide(proposalId, false), stale: true }
      }
      entry = this.apply({ ...(kind === 'add' ? {} : { id }), flow, remove: kind === 'remove', proposal: proposalId })
    }
    const { [proposalId]: _gone, ...proposals } = this.doc.proposals
    this.doc = { ...this.doc, proposals, decided: { ...this.doc.decided, [proposalId]: { at: this.now(), outcome: approve ? 'approved' : 'rejected' } } }
    this.save()
    return { outcome: approve ? 'approved' : 'rejected', ...(entry ? { entry } : {}) }
  }

  /**
   * What an Agent learnt about a site (站点记忆), in effect at once: a note (forget: drop the notes that contain it),
   * the pace it wants (null: no longer). { host, note?, forget?, pace? } → the site.
   */
  remember({ host, note, forget, pace }) {
    const key = siteOf(host)
    const current = this.doc.sites[key] ?? { host: key, notes: [] }
    let notes = [...current.notes]
    if (forget !== undefined) notes = notes.filter(text => !text.includes(String(forget)))
    if (note !== undefined) {
      const text = String(note).trim()
      if (!text || text.length > LIMITS.note) throw invalid(`A site note is 1–${LIMITS.note} characters`)
      if (looksSecret(text)) throw invalid('Site notes hold no passwords, codes, keys or tokens', 'SECRET_LIKE')
      notes = [...notes.filter(existing => existing !== text), text].slice(-LIMITS.notes)
    }
    if (pace !== undefined && pace !== null && !['human', 'fast'].includes(pace)) throw invalid('pace is human, fast or null')
    if (!this.doc.sites[key] && Object.keys(this.doc.sites).length >= LIMITS.sites) throw invalid(`Site memory holds at most ${LIMITS.sites} sites`, 'LIMIT_REACHED')
    const { pace: _old, ...rest } = current
    const site = { ...rest, notes, ...(pace === undefined ? (current.pace ? { pace: current.pace } : {}) : pace ? { pace } : {}), updatedAt: Math.max(this.now(), (current.updatedAt ?? 0) + 1), by: String(this.device() ?? '').slice(0, 64) }
    this.doc = { ...this.doc, sites: { ...this.doc.sites, [key]: site } }
    this.save()
    return site
  }

  /** The notes of a site and of the sites it is under (kyfw.12306.cn: 12306.cn too). */
  sitesFor(host) {
    const name = String(host ?? '').toLowerCase()
    return Object.values(this.doc.sites).filter(site => name === site.host || name.endsWith(`.${site.host}`))
  }
}

/** Where a computer keeps the library of one account (server and account): <home>/flows/<hash>.json. */
export function flowsFile(home, server, account) {
  const scope = createHash('sha256').update(JSON.stringify([server ?? '', account ?? ''])).digest('hex').slice(0, 24)
  return join(home, 'flows', `${scope}.json`)
}
