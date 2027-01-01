/**
 * linxiq connectors: what this runtime offers the account's controllers, each as one MCP server.
 *
 *   computer  the desktop (Cua): screenshots, windows, UI elements, pointer and keyboard;
 *             commands and files only when switched on here (off by default)
 *
 * Browsers are not a connector of this runtime: the linxiq browser extension is a device of its own.
 *
 * The tools reuse the device-tools definitions and run on this computer's own driver (computer/). Each call
 * runs once per request ID: a repeated request returns the first result instead of running twice.
 *
 * Screen arbitration lives here, on the controlled computer: Agent writes on the desktop run one at a
 * time and stop while a person holds the screen; reads keep working.
 */
import { createHash, randomUUID } from 'node:crypto'
import { apply as desktop } from '../../core/sdk/device/desktop.js'
import { apply as execution } from '../../core/sdk/device/execution.js'
import { ToolRequests } from './computer/requests.js'
import { DesktopControl } from './desktop-assistance.js'
import { desktopAction } from '../../core/sdk/desktop/index.js'
import { managedDeviceDrivers } from './computer/drivers.js'
import { executeCommand, fileOperation } from './computer/operations.js'
import { PART_ACTIONS } from './computer/file-parts.js'
import { LINK_CANVAS } from './canvas.js'
import { inputAnywhere } from './own-ui.js'
import { createApplicationLookup } from './application-activity.js'
import { grantedTool } from './peer-grant.js'


/** Parameters a controller never sends to a connector: the device is the connector's own. */
const ROUTING = ['device', 'target', 'connection', 'sshConfigFile']

/** DSH-only parameters and actions: they need DSH's decision service, which a runtime does not have. */
const DSH_ONLY = { parameters: ['goals', 'intent'], actions: ['goals', 'find'], stepFields: ['intent', 'query', 'visual'] }
/** Whether a desktop call names controls by intent (args.intent, or in a run_steps step). */
const desktopIntent = args => {
  let inner = args?.args
  if (typeof inner === 'string') { try { inner = JSON.parse(inner) } catch { return false } }
  const named = value => (typeof value?.intent === 'string' || value?.visual === true) && !value.element_token
  return named(inner) || Array.isArray(inner?.steps) && inner.steps.some(step => named(step?.args ?? Object.values(step ?? {})[0]))
}

function schemaWithout(schema, names, actions = []) {
  if (!schema || typeof schema !== 'object' || !schema.properties) return schema
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([name]) => !names.includes(name)))
  if (Array.isArray(properties.action?.enum)) {
    const nextAction = { ...properties.action, enum: properties.action.enum.filter(action => !actions.includes(action)) }
    if (typeof nextAction.description === 'string' && actions.includes('find') && actions.includes('goals')) {
      nextAction.description = nextAction.description.replace(/\bfind\s*\/\s*goals\s*\/\s*/gi, '')
    }
    properties.action = nextAction
  }
  if (typeof properties.args?.description === 'string' && (names.includes('goals') || actions.includes('goals'))) {
    const cleaned = properties.args.description
      .replace(/,?\s*plus intent where the description allows it\.?/gi, '.')
      .replace(/\s*goals:\s*\{[^;]*\};?/gi, '')
      .replace(/\.\./g, '.')
      .replace(/\s{2,}/g, ' ')
      .trim()
    properties.args = { ...properties.args, description: cleaned }
  }
  // Steps act by ref only here: intents and visual clicks need DSH's decision service.
  const items = properties.steps?.items
  if (items?.properties) properties.steps = { ...properties.steps, items: { ...items, properties: Object.fromEntries(Object.entries(items.properties).filter(([name]) => !DSH_ONLY.stepFields.includes(name))) } }
  const required = Array.isArray(schema.required) ? schema.required.filter(name => !names.includes(name)) : undefined
  return { ...schema, properties, ...(required ? { required } : {}) }
}

/** The driver's answers to x and y without a screenshot of that window in this connection's session (coordinator.js gives each its own). */
const NO_SCREENSHOT = new Set(['screenshot_context_missing', 'capture_not_found', 'capture_expired'])
export const noScreenshot = ({ pid, window_id: window } = {}, said) => `Nothing was clicked: x and y count from a screenshot of this window taken through this connection, and it has none (yet, or no longer). Each connection keeps its own, so one taken by another connection or before you connected again does not count. Read the window here first, get_window_state {${[Number.isSafeInteger(pid) ? `pid: ${pid}` : 'pid', Number.isSafeInteger(window) ? `window_id: ${window}` : 'window_id'].join(', ')}} with its screenshot, then use pixels of that picture, from its top-left corner (the display's scaling and place do not matter).${said ? ` (${String(said).slice(0, 200)})` : ''}`

/** What an Agent outside DSH reads: this computer's own tools, without DSH's device list or decision service. */
const DESCRIPTIONS = {
  computer: [
    'Fastest first: what a command or a file operation can do (when this computer offers them) and anything inside a web page (the browser connector, when the browser runs the linxiq extension) needs no desktop at all; on the desktop, put every step you already know into one run_steps, which also answers with what changed.',
    'Operate the desktop of the target computer (Windows UI Automation / macOS Accessibility / Linux AT-SPI through the Cua driver). action is a driver tool and args its arguments, exactly as the driver documents them (action describe with args {tool} shows a schema; get_guide with args {topic: overview | batching | menus | drag} the driver\'s own guidance).',
    'Loop: list_windows (args {app}) gives pid and window_id; launch_app (args {name} or {path}; it opens apps in the background) when the app is not open. Read one window with get_window_state {pid, window_id, query: "Save"}: a query returns the matching rows (about 2K characters where a whole tree is 40K); widen only when the target is missing. Re-read with since: "latest" for what changed. Row [N] of a read is element_token "<snapshot_id>:N"; a newer read of the window replaces older tokens.',
    'Act by element_token. Prefer run_steps {pid, window_id, steps: [{tool, args}, …]} even for one step: it runs the steps in order, stops at the first failure and returns what changed (one bounded read of the window; observe: false leaves it out). Steps may target {role, name} instead of a token. Use set_value to replace a field\'s text, type_text to type into the focused field, hotkey {keys: ["ctrl","s"]} or press_key {key}, scroll, drag. Menus: in a modern app (Notepad, Settings and other WinUI/XAML windows) click the menu item by {role: "MenuItem", name} in run_steps, then the item that opens; invoke_menu {path: ["File","Save as"]} is only for a classic menu bar and is called on its own, never inside run_steps. x and y are pixels of the window\'s latest screenshot taken through this connection (a new connection reads the window once first), counted from the picture\'s top-left corner whatever the display\'s scaling or place, only for surfaces the tree does not reach (canvas, images).',
    'Input goes to the window in the background, without moving the person\'s pointer; when the window refuses background input, the same action runs in the foreground by itself (the window comes to the front, the person\'s keyboard and mouse wait meanwhile) and the result shows delivery.fallback. Do not pass delivery_mode: background input runs side by side with other Agents on this computer and leaves the person\'s keyboard and mouse alone, while real (foreground) input waits its turn and takes them over; the fallback picks it when it is needed.',
    'An effect of "unverifiable" is not success: read the window again before repeating an action, and check the result at the end (verify_state or a read). A window with a dialog of its own open (a browser\'s "Leave site?", a Save prompt) is disabled behind it: input to it answers dialog_in_front with the dialog\'s pid, window_id and controls; act on that window. A click on a window\'s close button can report ok while the window stays open: confirm with list_windows. Windows-key shortcuts are refused: open apps with launch_app and switch windows with bring_to_front. call {tool, args} runs any other driver tool from tools.',
    'While this computer shows its sign-in screen, the lock screen or a UAC prompt (the secure desktop), windows cannot be read: if its owner allows Agents there, get_desktop_state gives a screenshot and click / double_click / right_click {x, y} (pixels of that screenshot), type_text, press_key, hotkey and scroll act on it, and hotkey ["ctrl","alt","delete"] sends Ctrl+Alt+Del; otherwise actions fail saying so. Never guess a password: ask your user.',
    'A person may take over this screen: then writes fail without running and reads still work. control {waitMs} (max 40000) waits for the handback, which arrives with a summary; observe again before continuing. handoff {reason} asks a person to do a step only they should do, such as a login, captcha or payment. handoff is never for a failing or slow tool (timeouts, errors, a page that does not load): report the error to your user as it is and stop; do not ask the person to refresh or retry for you.',
  ].join(' '),
  command: 'Run a shell command on this computer in the signed-in user\'s session (PowerShell on Windows, sh elsewhere) and return its exit code, stdout and stderr. timeoutMs is 30000 by default and at most 3600000: to wait for a long job, run one command that polls and returns as soon as the job is done, instead of many calls that sleep. Only available when the computer\'s owner switched commands on.',
  files: 'Read, write and list files on this computer in the signed-in user\'s session (list, stat, read, write, mkdir; contents go through you, at most 1 MiB a call). Only available when the computer\'s owner switched files on.',
}

/**
 * @param {{ exec?: boolean, files?: boolean, canvas?: object, pages?: object, secureDesktop?: object }} switches  local switches
 *   of the computer connector, the canvas (canvas.js), linxiq's windows that step aside
 *   (pages.js) and, in a Windows service install, the Agent on the secure desktop (computer/secure-desktop.js)
 * @returns {Map<string, { type: string, tools: Map<string, { name: string, description: string, inputSchema: object, tool: string }> }>}
 */
export function createConnectors({ exec = false, files = false, desktop: hasDesktop = true, canvas, pages = { unseen: run => run(), deaf: run => run() }, secureDesktop, coordinator } = {}) {
  const executor = new ToolRequests()
  const ctx = {
    tools: { register(definition) { executor.definitions.set(definition.name, definition) } },
    get: name => name === 'attachments' ? executor.attachments(undefined) : undefined,
    effect: () => {},
  }
  const screens = new DesktopControl()
  // A write step: its window first (one operator at a time, coordinator.js), then this screen's one-step-at-a-time.
  const control = { screens, coordinate: async (target, action, screen = 'desktop', label, input) => {
    const lifetime = screens.writeLifetime.signal
    const step = () => { lifetime.throwIfAborted(); return screens.agent(target || 'local', screen, action, label) }
    const result = coordinator && Number.isSafeInteger(input?.window_id) ? await coordinator.window({ pid: input.pid, window_id: input.window_id }, step) : await step()
    // Input the driver says landed in another window (read as a dialog it opened) that is another operator's: it
    // went to the wrong window, which the caller is told rather than "landed".
    const landed = result?.data?.effect === 'opened_window' ? result.data.window : undefined
    const other = landed && coordinator?.holderOf(landed.window_id)
    if (other) return { ok: false, tool: result.tool, errorCode: 'landed_elsewhere', text: `The input went to another operator's window ("${landed.title ?? ''}", window_id ${landed.window_id}, used by ${coordinator.label(other)}), not to yours. Your window was not in front; read it again and retry.` }
    // A point of a screenshot this connection does not have: what to do, not the driver's code alone.
    if (result?.ok === false && NO_SCREENSHOT.has(result.errorCode) && Number.isFinite(input?.x)) return { ...result, text: noScreenshot(input, result.text) }
    return result
  } }
  execution(ctx, { exec: (request, signal) => executeCommand(request, { signal }), files: fileOperation })
  const desktopSdk = () => process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop || undefined
  const applicationFor = createApplicationLookup(async () => {
    const result = await desktopAction({ tool: 'list_windows', sdk: desktopSdk(), signal: AbortSignal.timeout(450) })
    return result?.data?.windows
  })
  // A picture of the screen is without what is drawn on it (run_steps ends with one), and input that names no window
  // does not reach the canvas (the guard of real input, main.mjs, does the same for input to a window).
  const pictures = new Set(['get_window_state', 'get_desktop_state', 'run_steps'])
  const drive = request => {
    const run = () => inputAnywhere(request) ? pages.deaf(() => act(request)) : act(request)
    return pictures.has(request.tool ?? request.action) && request.args?.include_screenshot !== false ? pages.unseen(run) : run()
  }
  const act = request => desktopAction({
    ...request,
    ...(coordinator?.current() ? {
      aroundOperation: async (tool, args, send) => {
        const app = await applicationFor(tool, args) ?? await applicationFor(request.tool, request.args ?? {})
        request.signal?.throwIfAborted()
        return coordinator.usingApp(app, 'desktop', send)
      },
    } : {}),
  })
  desktop(ctx, {
    ...control,
    // ToolRequests already captures the screenshot for the controller's inline response.
    persistImages: false,
    // On the sign-in screen and UAC prompts the screen host acts instead of the driver (computer/secure-desktop.js).
    local: { desktopAction: secureDesktop ? request => secureDesktop.desktopAction(request, drive) : drive, get sdk() { return desktopSdk() } },
  })
  const tool = (name, deviceTool) => {
    const definition = executor.definitions.get(deviceTool)
    if (!definition) throw new Error(`${deviceTool} is not available`)
    const hidden = name === 'computer' ? [...ROUTING, ...DSH_ONLY.parameters, 'session'] : [...ROUTING, ...DSH_ONLY.parameters]
    return [name, { name, description: DESCRIPTIONS[name], inputSchema: schemaWithout(definition.parameters, hidden, DSH_ONLY.actions), tool: deviceTool }]
  }
  const computer = new Map(hasDesktop ? [tool('computer', 'device_desktop')] : [])
  // What Agents draw on this screen (canvas.js): link_canvas; and link_note as Agents with an older linxiq still call it.
  if (canvas) {
    computer.set('canvas', { name: 'canvas', ...LINK_CANVAS, own: args => canvas.call(args.args, { ...args.options, op: coordinator?.current() }) })
    computer.set('note', { name: 'note', description: 'Replaced by link_canvas, which takes the same and more.', inputSchema: { type: 'object' }, own: args => canvas.note(args.args, { ...args.options, op: coordinator?.current() }) })
  }
  const command = tool('command', 'device_exec'), file = tool('files', 'device_files')
  /** Terminal and files: the owner's switches add them for the account; an assistance gets them when it was granted them. */
  const optional = new Map([command, file])
  function switches({ exec, files }) {
    if (exec) computer.set(...command); else computer.delete('command')
    if (files) computer.set(...file); else computer.delete('files')
  }
  switches({ exec, files })
  const connectors = new Map([
    ['computer', { type: 'computer', tools: computer }],
  ])
  /**
   * The computer tools someone from outside the account reaches. An organization share: those the owner's switches
   * offer, as its permissions allow. An assistance: what it was granted (the assistance page decides, not the switches).
   */
  function toolEntries(grant) {
    const granted = name => grantedTool(name, grant.permissions, grant.kind)
    if (grant.kind === 'assist') return [computer.get('computer'), computer.get('canvas'), ...optional.values()].filter(entry => entry && granted(entry.name))
    return [...computer.values()].filter(entry => granted(entry.name))
  }
  return {
    connectors,
    screens, switches, toolEntries,
    toolsFor: grant => toolEntries(grant).map(entry => entry.name),
    /** Run one connector tool. `requestId` makes a retried call return its first result. */
    async call(connector, name, args, { requestId = randomUUID().replaceAll('-', ''), signal, caller, grantId, grantKind, retryOnly = false } = {}) {
      const entry = connectors.get(connector)?.tools.get(name) ?? (grantKind === 'assist' && connector === 'computer' ? optional.get(name) : undefined)
      // DivKit cards went with 0.10.23 (an Agent that still has the old list, DSH's assistant).
      if (!entry && name === 'show_card') throw new Error('show_card is gone: use link_canvas { device, card: "Markdown" | free: "HTML" | draw | text } to show something on this screen')
      if (!entry && !grantId && connector === 'computer' && name === 'files') throw new Error('Remote file access (files) is turned off on this computer. Enable "Allow remote file access" in Linxiq settings (or run `linxiq control switches \'{"files":true}\'` on headless Linux).')
      if (!entry && !grantId && connector === 'computer' && name === 'command') throw new Error('Remote terminal access (command/exec) is turned off on this computer. Enable "Allow terminal" in Linxiq settings (or run `linxiq control switches \'{"exec":true}\'` on headless Linux).')
      if (!entry && connector === 'computer' && name === 'computer' && !hasDesktop) throw new Error('Desktop automation (computer) is unavailable on this headless Linux machine (no DISPLAY or WAYLAND_DISPLAY).')
      if (!entry) throw new Error(`Unknown tool ${connector}/${name}`)
      // An Agent of an assistance draws here as a guest (canvas.js): under the rules for somebody else's screen.
      if (entry.own && grantId && !(grantKind === 'assist' && name === 'canvas')) throw new Error(`${name} is not available to this connection`)
      // Recovery lookups must never invoke a path not protected by ToolRequests.
      // In particular, canvas/notes, handoff/control and file-part operations
      // have their own contracts, not this command result ledger.
      if (retryOnly && (entry.own ||
          (name === 'computer' && (args?.action === 'handoff' || args?.action === 'control')) ||
          (name === 'files' && PART_ACTIONS.has(args?.action)))) {
        throw Object.assign(new Error('The earlier request may have run; this operation has no retained recovery result. Verify before repeating.'), { code: 'REQUEST_RESULT_EXPIRED' })
      }
      if (entry.own) return entry.own({ args: args ?? {}, options: { caller, signal, requestId } })
      if (name === 'computer' && !grantId && caller && (args?.action === 'handoff' || args?.action === 'control')) {
        const input = typeof args.args === 'string' ? JSON.parse(args.args) : args.args ?? {}
        if (args.action === 'handoff') {
          const { ticket, ...state } = screens.requestHelp(input.reason, caller, requestId)
          return { text: JSON.stringify({ device: 'local', screen: 'desktop', ...state,
            note: '用户可以在主控查看器或本机接手。用 control 的 requestId 等待交还，核实目标后继续原任务。' }),
            ...(ticket ? { invitation: { id: state.requestId, ticket } } : {}) }
        }
        return { text: JSON.stringify({ device: 'local', screen: 'desktop', ...await screens.helpState(input.requestId, input.waitMs, caller, signal) }) }
      }
      // The pieces of a copy (computer/file-parts.js): hundreds in a row, each safe to ask twice, so no answer is kept.
      if (name === 'files' && PART_ACTIONS.has(args?.action)) { signal?.throwIfAborted(); return { text: JSON.stringify(await fileOperation(args)) } }
      for (const key of ROUTING) if (args && Object.hasOwn(args, key)) throw new Error(`${key} is not a parameter of ${name}: the connector runs on this device`)
      for (const key of DSH_ONLY.parameters) if (args && Object.hasOwn(args, key)) throw new Error(`${key} is not available on a linxiq computer`)
      if (DSH_ONLY.actions.includes(args?.action)) throw new Error(`${args.action} is not available on a linxiq computer`)
      if (Array.isArray(args?.steps) && args.steps.some(step => DSH_ONLY.stepFields.some(key => step && Object.hasOwn(step, key)))) throw new Error('Steps act by ref here; intents and visual clicks need a controller with a decision service')
      if (entry.tool === 'device_desktop' && desktopIntent(args)) throw new Error('Intents need a controller with a decision service; read the window and act by element_token or {role, name}')
      // A receipt belongs to an authenticated controller (or a local caller)
      // and grant, not to a physical transport connection. Bind ALL identities,
      // including ordinary account peers. Tool and arguments are bound by the
      // ledger, so reusing an ID for different input is an explicit conflict.
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) throw new Error('A requestId is required')
      if ((caller || grantId) && (typeof caller?.deviceId !== 'string' || !caller.deviceId)) {
        throw new Error('An authenticated caller identity is required')
      }
      const requestTag = createHash('sha256').update(requestId).digest('hex').slice(0,16)
      requestId = createHash('sha256').update(JSON.stringify([grantId ?? null, caller?.deviceId ?? null, requestId])).digest('base64url')
      const lifetime = entry.tool === 'device_desktop' ? screens.writeLifetime.signal : undefined
      const callSignal = lifetime && signal ? AbortSignal.any([signal, lifetime]) : lifetime ?? signal
      return executor.run({ requestId, tool: entry.tool, arguments: args ?? {}, retryOnly, requestTag }, callSignal)
    },
  }
}
