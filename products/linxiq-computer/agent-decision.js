import { apply as desktop, argsObject, needsDecision, withoutIntents } from '../../core/sdk/device/desktop.js'
import { labelResult, linkDriver, REMOTE_DRIVER } from '../../core/sdk/device/link-driver.js'
import { decideForExtension, extensionNeedsDecision } from '../../core/sdk/device/extension-decision.js'
import { JevSettingsStore } from '../../core/sdk/device/jev-settings.js'
import { readsOnly } from '../../core/sdk/desktop/index.js'
import { decisionKey, decisionRunning, withDecisionLock } from '../../core/sdk/jev/automatic.js'
import { captureToolImages } from './computer/requests.js'
import { toolContent } from './mcp.js'

const intent = { type: 'string', description: '用自然语言描述要查找或操作的控件。' }
const goals = { type: 'array', minItems: 1, items: { type: 'object', required: ['goal'], properties: {
  goal: { type: 'string', description: '一个可验证的子目标。' },
  values: { type: 'object', description: '需要填入的字段及其值。' },
  allowIrreversible: { type: 'boolean', description: '只有用户确认过付款、发送或删除等不可逆操作时才可设为 true。' },
  maxActions: { type: 'integer', minimum: 1, maximum: 25 },
} } }
const browserGoals = { ...goals, items: { ...goals.items, properties: { ...goals.items.properties, expect: {
  type: 'object', additionalProperties: false, description: '在子目标结束时核对一项可观察条件。',
  properties: { text: { type: 'string' }, url: { type: 'string' }, selector: { type: 'string' }, load: { type: 'boolean' } },
} } } }

/**
 * These fields belong to the MCP controller's schema, independent of the target's version. They are offered only
 * while Jev is on for this computer (agent-jev.js): without it an Agent would only be told to turn it on.
 */
export function describeAgentTool(tool, { jev = true } = {}) {
  const schema = tool.inputSchema
  if (!jev || !schema?.properties || !['computer', 'browser'].includes(tool.name)) return tool
  const properties = { ...schema.properties }
  const computer = tool.name === 'computer'
  if (Array.isArray(properties.action?.enum)) {
    properties.action = { ...properties.action, enum: [...new Set([...properties.action.enum, ...(computer ? ['find', 'goals'] : ['goals'])])] }
  }
  if (computer) {
    properties.args = { ...properties.args, properties: { ...properties.args?.properties, intent, goals,
      visual: { type: 'boolean', description: '与 click 的 args.intent 一起使用，按窗口截图定位。' },
      expectText: { type: 'string', minLength: 1, maxLength: 1000, description: '截图点击后要在目标窗口的控件名或值中读到的文字。' },
      delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '可指定输入投递方式。确认画布未收到后台输入后，可在无遮挡时使用前台投递。' },
    } }
  } else {
    Object.assign(properties, { intent, goals: browserGoals, goal: { type: 'string', description: '帮助 Jev 理解当前操作的上下文。' } })
    const steps = properties.steps, items = steps?.items
    if (items) properties.steps = { ...steps, items: { ...items, properties: { ...items.properties, intent } } }
  }
  const usage = computer
    ? '启用本机 Jev 后，click 等操作可用 args.intent 定位控件。find 只定位，goals 接收子目标，run_steps 的步骤可在各自的 args 中提供 intent。桌面定位需要从 list_windows 取得 pid 和 window_id。'
    : '启用本机 Jev 后，find、click、fill 和 steps 内的控件操作可用 intent 定位。find 只定位，goals 接收子目标。'
  return { ...tool, description: `${tool.description} ${usage}`, inputSchema: { ...schema, properties } }
}

const BROWSER_READS = new Set(['snapshot', 'find', 'text', 'value', 'tabs', 'screenshot', 'control', 'tools', 'wait'])
/** Whether a browser call only looks: one that reads, or steps that all do. */
export const onlyReadsPage = ({ action, steps } = {}) => BROWSER_READS.has(action) || action === 'downloads' ||
  action === 'steps' && Array.isArray(steps) && steps.length > 0 && steps.every(step => BROWSER_READS.has(step?.action))

async function decideDesktop({ args, target, invoke, settingsStore, signal }) {
  const { attachments, images } = captureToolImages()
  let tool
  desktop({ tools: { register: definition => { tool = definition } }, get: name => name === 'attachments' ? attachments : undefined },
    { persistImages: false, settingsStore })
  const result = await tool.execute(args, { signal, [REMOTE_DRIVER]: linkDriver(target, invoke) })
  return toolContent({ ...labelResult(result, { label: target.deviceId, name: target.name }), images })
}

async function decideBrowser({ args, target, invoke, settingsStore, signal }) {
  const forward = async request => {
    const result = await invoke(request)
    const text = result.content?.find(part => part.type === 'text')?.text
    if (result.isError || typeof text !== 'string') throw new Error(text || '浏览器未返回可用结果。')
    return { text, result }
  }
  const { text, result } = await decideForExtension({ args, deviceId: target.deviceId, forward, settingsStore, signal })
  return { ...result, content: [{ type: 'text', text }, ...(result?.content.filter(part => part.type !== 'text') ?? [])] }
}

/** Resolve explicit intents on the controller and send only native actions over the authenticated link. */
export function callAgentTool({ toolName, args, target, invoke, openJevSettings, signal }) {
  if (!['computer', 'browser'].includes(toolName)) return invoke(args)
  const surface = toolName === 'computer' ? 'desktop' : 'browser'
  const desktopArgs = surface === 'desktop' ? withoutIntents(argsObject(args.args)) : undefined
  const decide = surface === 'desktop' ? needsDecision(args.action, desktopArgs) : extensionNeedsDecision(args)
  const key = decisionKey(surface, `agent:${target.deviceId}`, args.session)
  if (!decide) {
    const read = surface === 'desktop' ? readsOnly(args.action) || args.action === 'control' : BROWSER_READS.has(args.action)
    if (!read && decisionRunning(key)) throw new Error('该设备或浏览器会话正在执行 Jev 决策，请等待结果后再操作。')
    return invoke(args)
  }
  return withDecisionLock(key, () => {
    signal.throwIfAborted()
    const settingsStore = openJevSettings?.() ?? new JevSettingsStore()
    const settings = settingsStore.read()
    if (!settings.enabled || settings.provider !== 'jev' || !settings.apiKey) {
      throw new Error(settings.apiKey
        ? 'Jev 增强没有开启：请用户在灵栖的 设置 → Agent 接入 → Jev 增强 里打开，或运行 linxiq jev on。没有它时，用 element_token 或 ref 直接操作。'
        : 'Jev 增强还没有 API key：请用户设置环境变量 JEV_API_KEY，或运行 linxiq jev key 把 key 存进密钥文件（也可以在灵栖的 设置 → Agent 接入 里填写），不要替用户填写。没有它时，用 element_token 或 ref 直接操作。')
    }
    const decideOnSurface = surface === 'desktop' ? decideDesktop : decideBrowser
    return decideOnSurface({ args, target, invoke, settingsStore, signal })
  })
}
