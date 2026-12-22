/**
 * The owner's side of a running runtime: what the tray shows and what it can do, plus the local
 * record of every connector call.
 *
 *   control pipe   JSON lines { id, method, params } → { id, result } | { id, error }:
 *                  status · pause { paused } · disconnect · unblock · switches { exec, files, lockAfterRemote, secureDesktop: false }
 *                  · hud { motion } · canvas { clear | close | restore | gadget | owner, refuse: false }
 *                  interrupt · handback · terminate                       (the HUD's buttons)
 *                  inputLock { version, waitMs } · inputLockAck { version }   (input-lock.js)
 *                  peers · view { deviceId, control? } · views   other computers (viewer.js)
 *                  pet { enabled?, download?, remove? }      the desktop pet 小糯米 (pet.js)
 *   control.json   in the home: the pipe's path and this process, for the tray to find it
 *   audit.jsonl    one line per tool call: when, who, which tool and action, outcome, duration;
 *                  never arguments or results (no typed text, no page content)
 *   agent-work.jsonl   what the Agents linxiq runs here did for a task (its `ref`; agent-runtime/), commands included. A
 *                  file of its own: an Agent at work writes thousands of lines, and those above must not go for them
 *
 * Pausing stops desktop control without dropping unrelated shared-service connections.
 * Disconnecting drops the current controllers; they may connect again at once, and the next call of
 * each is told that the person here disconnected it (no block: it was ten minutes once, and people
 * then could not get back in). A block from an older runtime is still lifted by unblock or resuming.
 * Changing a switch updates the owner settings and the live tool map.
 */
import { createServer, connect as connectSocket } from 'node:net'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { proxyVariables, RESTART_WITH_PROXY } from './daemon.js'
import { eachLine } from './lines.js'

/** The viewer name of the person at this computer when they take the desktop from the HUD. */
const OWNER_VIEWER = 'owner:local'
/** How long after its last step an Agent counts as operating the desktop (the HUD stays up). */
const AGENT_WINDOW_MS = 30_000
/** How long a controller's next call is still told that the person here ended its remote control. */
const ENDED_NOTICE_MS = 60 * 60_000
const PIECE_LINE_MS = 60_000
export const RESTART_EXIT = 75
export const SIGNED_OUT_EXIT = 2
/** MCP requests that get an Agent content like a tool call does (a plugin's, main.mjs link.mcp). */
const RESOURCE_CALLS = new Set(['resources/read', 'resources/subscribe'])
const AUDIT_LIMIT = 5 * 1024 * 1024
const ACTIVE_MS = 15_000
/** An error's code for the caller: a name, or the number of a JSON-RPC error. */
const errorCode = error => ({ ...(typeof error?.code === 'string' || Number.isSafeInteger(error?.code) ? { code: error.code } : {}),
  // Why a sign-in is gone (agent-auth.js).
  ...(typeof error?.signIn === 'string' ? { signIn: error.signIn } : {}) })

/** A call that shows on the desktop: it ends an earlier 结束远控. */
function opensDesktopHud(call) {
  return call.name === 'computer' && (call.arguments ?? {}).action !== 'control'
}

export function controlPath(home) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\linxiq-control-${createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 16)}`
    : join(home, 'control.sock')
}

/** What shows on the screen: still unless the owner turned motion on. */
export function hudLook(settings) {
  return { motion: settings.hud?.motion === true }
}

export class OwnerControl {
  /** @param {{ home: string, version: string, settings: object, writeSettings: (s: object) => void, runtime: () => any, screens?: any }} options */
  constructor({ home, version, settings, writeSettings, runtime, screens, views, inputLock, onCloseDesktopViews, onSwitches, authorizeSwitches, publicPipe, secureDesktop, problems, installDrivers, agentLink, agentLinkWatch, agentRuntime, allowedAgents, refreshProof }) {
    Object.assign(this, { home, version, settings, writeSettings, runtime, screens, views, inputLock, onCloseDesktopViews, onSwitches, authorizeSwitches, publicPipe, secureDesktop, problems, installDrivers, agentLink, agentLinkWatch, agentRuntime, allowedAgents, refreshProof })
    this.paused = settings.paused === true
    this.activity = new Map()  // peer device ID → { name, at, tool, action, calls }
    this.blocked = new Map()   // peer device ID → { name, until }
    this.pieces = new Map()    // peer, direction and file → when a piece of its copy was last recorded
    this.ended = new Map()     // peer device ID → when the person here ended its remote control (told once)
    this.desktopEnded = false
    this.hudEndVersion = 0
    this.hudEndWaiters = new Set()
    // A fresh human takeover also starts a new desktop session, without a tool call.
    this.screens?.subscribe?.(() => {
      if (this.desktopEnded && this.screens.status('local', 'desktop').holder === 'human') this.setDesktopEnded(false)
    })
    this.auditFile = join(home, 'audit.jsonl')
    this.workFile = join(home, 'agent-work.jsonl')
  }

  setDesktopEnded(ended) {
    if (this.desktopEnded === ended) return
    this.desktopEnded = ended
    this.hudEndVersion++
    for (const wake of this.hudEndWaiters) wake()
  }

  async waitForHudEnd(version, waitMs) {
    if (version !== this.hudEndVersion || !(waitMs > 0)) return
    await new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer)
        this.hudEndWaiters.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, Math.min(waitMs, 2000))
      this.hudEndWaiters.add(wake)
    })
  }

  peerName(deviceId) {
    return this.runtime()?.hostStatus().connectedClients.find(client => client.deviceId === deviceId)?.name || this.activity.get(deviceId)?.name || deviceId.slice(0, 8)
  }

  /** Throws while remote control is paused or this controller is blocked. */
  check(peer) {
    if (this.paused) throw Object.assign(new Error('本机已暂停设备接入'), { code: 'PAUSED' })
    const block = this.blocked.get(peer.deviceId)
    if (block && block.until > Date.now()) throw Object.assign(new Error('The owner of this computer disconnected you'), { code: 'DISCONNECTED_BY_OWNER', until: block.until })
  }

  /** Refuse while paused; otherwise run the call and record it. Reading a plugin's resource, or having its changes told, is one too. */
  async guard(peer, connector, message, run, signal = peer.signal) {
    const call = message?.method === 'tools/call' ? message.params ?? {} : RESOURCE_CALLS.has(message?.method) ? { name: message.method.replace('/', '.') } : null
    this.check(peer)
    if (!call) return run()
    signal?.throwIfAborted()
    this.check(peer)
    // After 终止远控 the controller's next call is not run: its Agent learns that the person here
    // ended the remote control, not that something failed. Calls after that work again.
    const ended = this.ended.get(peer.deviceId)
    if (ended !== undefined) {
      this.ended.delete(peer.deviceId)
      if (Date.now() - ended < ENDED_NOTICE_MS) throw Object.assign(new Error(this.endedBy ? `${this.endedBy} ended the remote control of this computer` : 'The person at this computer ended the remote control'), { code: 'ENDED_BY_OWNER', at: ended, ...(this.endedBy ? { by: this.endedBy } : {}) })
    }
    const started = Date.now(), name = this.peerName(peer.deviceId)
    const entry = this.activity.get(peer.deviceId) ?? { name, calls: 0 }
    // What the controller says it is doing (linxiq.com/step: its own label and, when known, its assistant), for the HUD.
    const step = call._meta?.['linxiq.com/step']
    Object.assign(entry, { name, at: started, tool: `${connector}/${call.name}`, action: typeof call.arguments?.action === 'string' ? call.arguments.action : undefined, calls: entry.calls + 1,
      ...(step && typeof step === 'object' ? { step: typeof step.label === 'string' ? step.label.slice(0, 120) : undefined, assistant: typeof step.assistant === 'string' ? step.assistant.slice(0, 60) : undefined } : {}) })
    const master = call._meta?.['linxiq.com/operator']?.master
    if (typeof master === 'string' && master.trim()) entry.master = master.trim().slice(0, 80)
    this.activity.set(peer.deviceId, entry)
    const operator = this.coordinator?.current()
    if (operator) operator.hudAdmitted = true
    if (connector === 'computer' && opensDesktopHud(call)) this.setDesktopEnded(false)
    let ok = false
    try { const reply = await run(); ok = !reply?.message?.error && reply?.message?.result?.isError !== true; return reply }
    finally {
      // A copy is hundreds of pieces (computer/file-parts.js), a screen watched from another computer two pictures a second: one line a minute for each file is kept, and what failed.
      const part = call.name === 'files' && ['put', 'get'].includes(call.arguments?.action) || call.arguments?.action === 'watch' ? call.arguments : undefined
      const piece = part && `${peer.deviceId} ${part.action} ${part.path}`
      if (!piece || !ok || started - (this.pieces.get(piece) ?? 0) > PIECE_LINE_MS) {
        if (piece) { this.pieces.delete(piece); this.pieces.set(piece, started); if (this.pieces.size > 200) this.pieces.delete(this.pieces.keys().next().value) }
        this.audit({ at: new Date(started).toISOString(), peer: peer.deviceId, peerName: name, connector, tool: call.name, action: entry.action ?? null, ok, ms: Date.now() - started })
      }
    }
  }

  audit(record) {
    // The account's activity gets the same line (activity-upload.js), sent in batches.
    try { this.onAudit?.(record) } catch { /* never breaks a call */ }
    try {
      const file = record.event === 'agent-work' ? this.workFile : this.auditFile
      if (existsSync(file) && statSync(file).size > AUDIT_LIMIT) renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'))
      appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 })
    } catch { /* the record must never break a call */ }
  }

  status() {
    const host = this.runtime()?.hostStatus()
    const now = Date.now()
    const controllers = (host?.connectedClients ?? []).map(client => {
      const entry = this.activity.get(client.deviceId)
      return { deviceId: client.deviceId, name: client.assist?.controller.name || client.name || client.deviceId.slice(0, 8), mode: client.mode, lastCallAt: entry?.at, lastTool: entry?.tool, lastAction: entry?.action, calls: entry?.calls ?? 0, active: entry ? now - entry.at < ACTIVE_MS : false,
        // From outside the account: an organization member, or someone the owner let in once (remote assistance).
        ...(client.authorization && client.authorization !== 'account' ? { authorization: client.authorization } : {}),
        ...(client.assist ? { assist: { grantId: client.assist.grantId, kind: client.assist.controller.kind, guest: client.assist.controller.guest,
          ...(client.assist.controller.account ? { account: client.assist.controller.account } : {}), permissions: client.assist.permissions, endsAt: client.assist.endsAt } } : {}),
        ...(client.organization ? { organization: client.organization.organizationName } : {}) }
    })
    const screen = this.screens?.status('local', 'desktop')
    return {
      version: this.version, name: this.settings.name, machineId: this.settings.machineId, server: this.settings.server, account: host?.account,
      ...(this.updates ? { update: this.updates.status() } : {}),
      ...(this.pet ? { pet: this.pet.status() } : {}),
      ...(this.canvas ? { canvas: { count: this.canvas.count(), drawn: this.canvas.drawn(), ...this.canvasLook?.() } } : {}),
      ...(this.deviceContinuity?.() ? { deviceContinuity: this.deviceContinuity() } : {}),
      // Going out through a proxy (from the environment, or handed over), and whether one can be handed to it.
      proxy: process.env.NODE_USE_ENV_PROXY === '1' && Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy),
      takesProxy: typeof process.send === 'function', ...(process.env.INVOCATION_ID ? { supervisor: 'systemd' } : {}),
      online: host?.online === true, reconnecting: host?.reconnecting === true, accountRequired: host?.accountRequired === true, error: host?.error,
      configured: !!this.settings.server, ...(this.guest?.() ? { guest: true } : {}), ...(this.assist ? { assist: this.assist.status() } : {}), paused: this.paused, switches: { exec: this.settings.connectors?.computer?.exec === true, files: this.settings.connectors?.computer?.files === true, ...(this.secureDesktop ? { secureDesktop: this.secureDesktop.allowed() } : {}), ...(process.platform === 'win32' ? { lockAfterRemote: this.settings.lockAfterRemote === true } : {}) },
      controllers, active: controllers.some(controller => controller.active), hudEndVersion: this.hudEndVersion, hud: hudLook(this.settings), terminals: this.terminals?.list().length ?? 0,
      // What the person here has to fix (problems.js): the tray marks it and offers the fix.
      problems: this.problems?.list() ?? [], ...(this.agentLink ? { agentLinks: 1 } : {}), ...(this.agentRuntime ? { agentRuntime: 1 } : {}), ...(this.problems?.installState ? { driverInstall: this.problems.installState } : {}),
      screen: screen ? { holder: screen.holder, ...(screen.human ? { human: screen.human.from } : {}) } : undefined,
      // What the on-screen HUD shows: an Agent operating the desktop, who, its current step, and
      // whether the person here took it over (interrupt) or is asked to do something (handoff).
      desktop: screen ? {
        master: [...this.activity.values()].filter(e => e.master && now - e.at < AGENT_WINDOW_MS).sort((a,b) => b.at - a.at)[0]?.master,
        agentActive: screen.agent.active, agentRunning: screen.agent.running, ...(screen.agent.step ? { step: screen.agent.step } : screen.agent.recent.at(-1)?.label ? { step: screen.agent.recent.at(-1).label } : {}),
        // Who: every controller that called in the Agent's active window, connected now or not (a
        // command-line controller connects for one call).
        by: [...new Set([...this.activity.values()].filter(entry => now - entry.at < AGENT_WINDOW_MS).map(entry => entry.name))],
        ownerHolds: screen.holder === 'human' && screen.human?.viewer === OWNER_VIEWER,
        ...(screen.holder === 'human' && screen.human?.viewer !== OWNER_VIEWER ? { heldBy: screen.human.from ?? 'a viewer' } : {}),
        // Each operator here (coordinator.js: one per controller session, with its task), else each controller.
        steps: this.coordinator
          ? this.coordinator.snapshot().filter(op => op.step && (op.status !== 'idle' || now - op.at < AGENT_WINDOW_MS)).map(op => ({ by: op.label, step: op.status === 'waiting' ? `等待${op.waitingFor ?? ''}` : op.step, color: op.color }))
          : [...this.activity.values()].filter(entry => now - entry.at < AGENT_WINDOW_MS && entry.step).map(entry => ({ by: entry.name, ...(entry.assistant ? { assistant: entry.assistant } : {}), step: entry.step })),
        ...(this.coordinator ? {
          operators: this.coordinator.snapshot(),
          conversations: this.desktopEnded ? [] : this.coordinator.conversations({
            human: screen.holder === 'human', keyboardLocked: this.inputLock?.locked === true,
          }),
        } : {}),
        recent: screen.agent.recent.slice(-3).map(step => ({ label: step.label, ok: step.ok })),
        ...(() => { const active = [...this.activity.values()].filter(entry => now - entry.at < AGENT_WINDOW_MS && entry.assistant).sort((a, b) => b.at - a.at)[0]; return active ? { assistant: active.assistant } : {} })(),
        ...(screen.handoff ? { handoff: screen.handoff.reason ?? '',
          ...(screen.handoff.phase ? { assistance: screen.handoff } : {}) } : {}),
        ...(this.desktopEnded ? { terminated: true } : {}),
      } : undefined,
      views: (this.views?.() ?? []).map(({ deviceId, source, mode }) => ({
        deviceId, source, mode,
        name: controllers.find(controller => controller.deviceId === deviceId)?.name ?? String(deviceId ?? '').slice(0, 8),
      })),
      blocked: [...this.blocked.values()].filter(block => block.until > now).map(block => ({ name: block.name, until: block.until })),
    }
  }

  async disconnect() {
    // Assistances end with it (their grant is gone; they ask again to come back).
    await this.assist?.actions.end().catch(() => {})
    const runtime = this.runtime()
    const peers = runtime?.hostStatus().connectedClients ?? []
    const now = Date.now()
    // Not a block: a controller may connect again at once. Its next call is not run, so its Agent learns that the
    // person here disconnected it (as after 终止远控) instead of carrying on unaware; calls after that work again.
    this.endedBy = undefined
    for (const peer of peers) this.ended.set(peer.deviceId, now)
    this.terminals?.endAll()
    for (const peer of peers) await runtime.connections.revoke(peer.deviceId).catch(() => {})
    for (const peer of peers) this.audit({ at: new Date(now).toISOString(), event: 'disconnected-by-owner', peer: peer.deviceId, peerName: peer.name })
    return { disconnected: peers.length }
  }

  resetConnections() {
    this.screens?.endHelp?.('signed-out')
    this.screens?.release('local', 'desktop', { reason: 'signed-out' })
    this.activity.clear()
    this.blocked.clear()
    this.ended.clear()
    this.setDesktopEnded(false)
    this.endedBy = undefined
  }

  setComputerSwitches({ exec, files }) {
    const before = this.settings.connectors?.computer
    if (before?.exec === exec && before?.files === files) return
    const computer = { ...before, exec, files }
    this.settings.connectors = { ...this.settings.connectors, computer }
    this.onSwitches?.(computer)
  }

  async runAgent(params, signal, execute) {
    if (!execute) throw new Error('This linxiq does not run Agents')
    if (this.paused && ['start', 'send'].includes(params.action)) throw Object.assign(new Error('本机已暂停设备接入'), { code: 'PAUSED' })
    const result = await execute(params, signal)
    if (['start', 'stop', 'close'].includes(params.action)) this.audit({ at: new Date().toISOString(), event: `agent-${params.action}`, agent: result.session?.agent, session: result.session?.id, ...(result.session?.ref ? { ref: result.session.ref } : {}), ...(params.by ? { by: String(params.by).slice(0, 64) } : {}) })
    return result
  }

  // Only the in-process window supplies the fourth argument. JSON parameters are untrusted.
  async handle(method, params = {}, signal, { desktop = false } = {}) {
    if (method === 'plugins' && this.plugins) return this.plugins(params)
    if (method === 'status') {
      // The tray reads the macOS permissions (it runs as linxiq) and sends them with its reads.
      if (params.permissions) this.problems?.report(params.permissions)
      await this.waitForHudEnd(params.hudEndVersion, params.waitMs)
      return this.status()
    }
    // Self-update (update.js createAutoUpdate): check the Remote server's hosting now; installs when nobody operates.
    if (method === 'checkUpdate') return this.updates ? this.updates.check() : { state: 'unsupported' }
    // … and what the person asks for in 关于与诊断: look only, or fetch and install (interrupt: also while somebody operates).
    if (method === 'askUpdate') return this.updates ? this.updates.ask({ look: params.look === true, interrupt: params.interrupt === true }) : { state: 'unsupported' }
    if (method === 'pause') {
      this.paused = params.paused === true
      this.settings.paused = this.paused
      // Kept first: plugins take seconds to stop, and a linxiq that ends meanwhile comes back paused all the same.
      try { this.writeSettings(this.settings) } finally { await this.pluginsChanged?.() }
      this.audit({ at: new Date().toISOString(), event: this.paused ? 'paused-by-owner' : 'resumed-by-owner' })
      if (this.paused) { this.screens?.endHelp?.('access-disabled'); await this.onCloseDesktopViews?.('本机已暂停设备接入') }
      else this.blocked.clear()
      return this.status()
    }
    if (method === 'disconnect') return this.disconnect()
    // An Agent's link through this runtime (main.mjs agentLinks): its `linxiq mcp` processes share one per Agent.
    if (method === 'agentLink') {
      if (!this.agentLink) throw new Error('This linxiq does not keep Agent links')
      return this.agentLink(params, signal)
    }
    // The Agents linxiq runs here (agent-runtime/): start one, follow it, put in a word, stop it.
    if (method === 'agentRuntime') return this.runAgent(params, signal, this.agentRuntime)
    // The Agents the person lets work here without asking about each step (agent-runtime/allowed.js); giving it is the
    // person's answer on the web alone, so from here it can only be seen and taken back.
    if (method === 'allowedAgents') {
      if (!this.allowedAgents) throw new Error('This linxiq does not run Agents')
      if (params.revoke !== undefined) this.allowedAgents.revoke(String(params.revoke))
      return { agents: this.allowedAgents.list() }
    }
    // An Agent's sign-in on this computer, refreshed (device-continuity.js): signed with this computer's key, which in a
    // service install only linxiq itself can use. Only such a refresh is signed, and only for this computer's Server.
    if (method === 'refreshProof') {
      const { serverUrl, deviceId, refreshToken } = params ?? {}
      if (!this.settings.server || new URL(String(serverUrl)).origin !== new URL(this.settings.server).origin || !/^[a-f\d-]{36}$/i.test(deviceId) ||
        typeof refreshToken !== 'string' || refreshToken.length > 4096) throw new Error('Not a sign-in of this computer')
      return await this.refreshProof?.({ serverUrl, deviceId, refreshToken }) ?? null
    }
    // The tray's 安装桌面驱动: the same installation as `linxiq drivers`, started when the person clicks it.
    if (method === 'installDrivers') {
      if (!this.installDrivers) throw new Error('The desktop driver cannot be installed from here')
      void this.installDrivers()
      this.audit({ at: new Date().toISOString(), event: 'drivers-install-by-owner' })
      return this.status()
    }
    // Remote assistance here (assist.js): assist { password? } · assistSettings { enabled?, confirm?, permissions? } ·
    // assistPassword (a new one) · assistInvite { preset | permissions, recipient?, redeemMinutes?, sessionMinutes? } ·
    // assistInviteWithdraw { id } · assistEnd { grantId? } (every assistance without one) · assistDecide { requestId, allow }.
    if (method.startsWith('assist') && ['assist', 'assistSettings', 'assistPassword', 'assistInvite', 'assistInviteWithdraw', 'assistEnd', 'assistDecide'].includes(method)) {
      if (!this.assist) throw new Error('Remote assistance is not available')
      const actions = this.assist.actions
      const done = async result => { this.audit({ at: new Date().toISOString(), event: `assist-${method.slice(6).toLowerCase() || 'status'}` }); return result }
      // A program (the control pipe: a terminal, an Agent; the tray works in-process) reading the password or making an
      // invitation code: the person confirms it where the policy says so (assist.invite, device-policy.js).
      if (((method === 'assist' && params.password === true) || method === 'assistInvite') && this.devicePolicy?.value('assist.invite') === 'confirm' && this.confirmStep) {
        const title = method === 'assistInvite' ? '这台电脑上的一个程序要发远程协助邀请' : '这台电脑上的一个程序要看远程协助的密码'
        try { await this.confirmStep({ kind: 'assist.invite', title, details: ['拿到它的人不用登录你的账号，就能看和操作这台电脑。', '要是你没让哪个 Agent 或程序找人来帮忙，就点拒绝。'] }) }
        catch (error) { this.audit({ at: new Date().toISOString(), event: 'held-assist.invite-refused' }); throw error }
        this.audit({ at: new Date().toISOString(), event: 'held-assist.invite-allowed' })
      }
      if (method === 'assist') {
        if (params.password === true) { await actions.show(); return { ...this.assist.status(), passwordText: this.assist.password() ?? '' } }
        return this.assist.refresh(params.refresh === true)
      }
      if (method === 'assistSettings') return done(await actions.settings(params))
      if (method === 'assistPassword') return done(await actions.rotate())
      if (method === 'assistInvite') return done(await actions.invite(params))
      if (method === 'assistInviteWithdraw') return done(await actions.withdraw(params))
      if (method === 'assistEnd') return done(await actions.end(params))
      return done(await actions.decide(params))
    }
    // The tray follows the input lock (the Agent's foreground input) and confirms each change.
    if (method === 'inputLock') return this.inputLock ? this.inputLock.watch(params) : { locked: false, version: 0 }
    if (method === 'inputLockAck') return this.inputLock ? this.inputLock.ack(params) : { acked: 0 }
    if (method === 'interrupt' || method === 'assistHere') {
      const help = this.screens.help
      const owner = { viewer: OWNER_VIEWER, from: '本机用户', local: true }
      // New surfaces send the exact revision they displayed, including an explicit null
      // for ordinary control. Older local takeover buttons follow the current request.
      const expected = Object.hasOwn(params, 'id') || method === 'assistHere'
        ? params : help && { id: help.id, revision: help.revision }
      let result
      if (expected?.id) {
        if (this.paused || help?.id !== expected.id) throw new Error('求助已更新，请查看当前状态')
        result = await this.screens.claim({ id: expected.id, revision: expected.revision }, owner)
      } else {
        if (help || method === 'assistHere') throw new Error('求助已更新，请查看当前状态')
        result = await this.screens.take('local', 'desktop', owner)
      }
      this.audit({ at: new Date().toISOString(), event: 'interrupted-by-owner', ...(expected?.id ? { requestId: expected.id } : {}) })
      return method === 'assistHere' ? result : this.status()
    }
    // The HUD's 终止远控 ends desktop views and pending desktop input; shared services retain their channels.
    // Not a block: the controllers may connect again, and the next call of each is told that the
    // person here ended it (also controllers that connect for single calls, by their recent calls).
    // The event wakes conversations that waited for a handback here (issue #41).
    if (method === 'terminate') {
      this.screens?.endHelp?.('terminated')
      this.screens?.interruptWrites?.()
      // End both local and remote ownership of the desktop.
      this.screens.release('local', 'desktop', { reason: 'terminated' })
      this.endedBy = typeof params.by === 'string' && params.by ? params.by : undefined
      const now = Date.now(), runtime = this.runtime()
      const connected = runtime?.hostStatus().connectedClients ?? []
      const recent = [...this.activity.entries()].filter(([, entry]) => now - entry.at < AGENT_WINDOW_MS).map(([deviceId]) => deviceId)
      const peers = new Set([...connected.map(client => client.deviceId), ...recent])
      for (const deviceId of peers) this.ended.set(deviceId, now)
      this.screens.emit({ kind: 'state', key: 'remote-control', title: this.endedBy ? `${this.endedBy} 终止了远程控制` : '本机用户终止了远程控制', data: { state: 'remote-control-ended', peers: [...peers], ...(this.endedBy ? { by: this.endedBy } : {}) } })
      this.setDesktopEnded(true)
      this.coordinator?.endDesktopIndicators()
      await this.onCloseDesktopViews?.('本次远程控制已结束')
      this.audit({ at: new Date(now).toISOString(), event: this.endedBy ? 'terminated-by-controller' : 'terminated-by-owner', ...(this.endedBy ? { by: this.endedBy } : {}), peers: [...peers].map(deviceId => this.peerName(deviceId)) })
      return this.status()
    }
    if (method === 'handback') {
      if (params.id) this.screens.checkReturn(params, OWNER_VIEWER)
      else if (Object.hasOwn(params, 'id') && this.screens.help?.viewer === OWNER_VIEWER) throw new Error('求助已更新，请查看当前状态')
      this.screens.release('local', 'desktop', { viewer: OWNER_VIEWER })
      this.audit({ at: new Date().toISOString(), event: 'handed-back-by-owner' })
      return this.status()
    }
    // A proxy to go out through, handed by an Agent of this user that has it in its environment (a sandbox's egress
    // proxy, with credentials): to the supervisor (daemon.js) in memory, which starts this runtime again with it.
    if (method === 'proxy') {
      if (typeof process.send !== 'function') throw new Error('linxiq here runs without its supervisor (linxiq daemon): it cannot take a proxy')
      const env = proxyVariables(params)
      if (!env) throw new Error('No proxy: HTTPS_PROXY or HTTP_PROXY, an http(s):// address')
      process.send({ type: 'proxy', env })
      setTimeout(() => process.exit(RESTART_WITH_PROXY), 300)
      return { restarting: true }
    }
    // The pipe may open the account window or sign this computer out. It cannot submit account credentials.
    if (method === 'login') throw Object.assign(new Error('请在灵栖账号窗口或运行 linxiq login，前往浏览器授权'), { code: 'METHOD_NOT_FOUND' })
    if (method === 'logout' || method === 'signin') {
      if (!this.account) throw new Error('Account changes are not available')
      return this.account[method](params)
    }
    // The browsers here (the tray's 浏览器 window, `linxiq browsers`): browsers, browserInstall { brand, profile }, browsersWindow.
    // The person's Agents and Jev on this computer (agent-setup.js, agent-jev.js; the Agent 接入 page, `linxiq agent`):
    // agentSetup { op: list | setup | remove | shared | unshare | config | refresh, id?, mcp?, skills? },
    // jev { op: status | on | off | auto | check | test | key | clearKey, key? }.
    if (method === 'agentPolicy' && this.agentPolicy) return this.agentPolicy(params)
    if (method === 'agentSetup' || method === 'jev') {
      if (!this.agentSetup) throw new Error('Agent setup is not available')
      return this.agentSetup[method](params ?? {})
    }
    // The account notebook (conventions.js): reading it, and proposals (`linxiq conventions add`, an Agent here). Any
    // program of this person can reach this pipe, an Agent too: a change from here is a proposal the person allows on
    // the account, and nothing is decided from here (linxiq's own window changes and decides: main.mjs).
    if (method === 'conventions' || method === 'conventionsPropose') {
      if (!this.conventions) throw new Error('Conventions are not available')
      return this.conventions[method](params ?? {})
    }
    // An Agent here asks for a computer's SSH key to be deployed (main.mjs): the 部署公钥 page opens filled in; the person
    // types the password there. Nothing is deployed from the pipe itself.
    if (method === 'sshDeployRequest') {
      if (!this.sshDeployRequest) throw new Error('SSH key deployment is not available')
      return this.sshDeployRequest(params ?? {})
    }
    if (method === 'conventionsSave' || method === 'conventionsDecide') {
      throw Object.assign(new Error('账号记事本只能在灵栖自己的窗口里修改和批准；从这里只能提议（conventionsPropose），要本人在「权限」里同意'), { code: 'PERMISSION_DENIED' })
    }
    // The service workbench (services.js): services | servicePublish { name, url } | serviceRemove { key }; calling the
    // account's services from here (service-access.js): serviceToken | serviceConnect | serviceDisconnect | serviceConnections; the tray's
    // 服务 page and `linxiq service`.
    if (['services', 'servicePublish', 'serviceRemove', 'servicePause', 'serviceProtocol', 'serviceToken', 'serviceConnect', 'serviceDisconnect', 'serviceConnections'].includes(method)) {
      if (!this.services) throw new Error('Services are not available')
      return this.services[method](params ?? {})
    }
    if (method === 'storage') {
      if (!this.storage) throw new Error('Shared storage is not available')
      return this.storage(params ?? {})
    }
    if (['browsers', 'browserInstall', 'browserAdopt', 'browsersWindow', 'agentBrowsers', 'agentBrowserCreate', 'agentBrowserOpen', 'agentBrowserRemove'].includes(method)) {
      if (!this.browsers) throw new Error('Browsers are not available')
      return this.browsers[method](params)
    }
    // The account's AI companies (company/backup.js): company { op: status | backup | keepOn | restore | move | cancel | confirm, which?, … }.
    if (method === 'company') {
      if (!this.company) throw new Error('Companies are not available')
      return this.company(params ?? {})
    }
    // The goal loop's calibration records (jev-stats.js): jevStats { days?, enabled? } — `linxiq jev stats`.
    if (method === 'jevStats') {
      if (!this.jevStats) throw new Error('Jev stats are not available')
      return this.jevStats(params ?? {})
    }
    // The desktop pet 小糯米 (pet.js): pet { enabled?, download?, remove? } — the tray's 小糯米 menu.
    if (method === 'pet') {
      if (!this.pet) throw new Error('The desktop pet is not available')
      return this.pet.control(params ?? {})
    }
    // The tray's canvas menu (canvas.js): take everything down, as if the person closed each, so no answer comes from here;
    // Esc: strokes and drawings only; what went lately or a pinned tool comes up again; an Agent may draw here again.
    if (method === 'canvas') {
      if (!this.canvas) throw new Error('The canvas is not available')
      // In a terminal Esc is the program's in there (vim), again and again: what is drawn stays.
      if (params.clear === true) return { closed: this.typing?.() ? 0 : this.canvas.clear() }
      if (params.close === true) {
        const closed = this.canvas.closeAll()
        this.audit({ at: new Date().toISOString(), event: 'canvas-closed', ...closed })
        return closed
      }
      return this.canvasAction?.(params) ?? {}
    }
    // An Agent on this computer signs in with this computer's account, as its own controller (agentSignIn { name }).
    if (method === 'agentSignIn') {
      if (!this.agents) throw new Error('Agent sign-in is not available')
      const signedIn = await this.agents.signIn(params)
      this.audit({ at: new Date().toISOString(), event: 'agent-signed-in', agent: signedIn.agent, name: signedIn.name })
      return signedIn
    }
    // The account's other computers, opened from this one (viewer.js): peers · view { deviceId, control? } · views · window { kind }.
    if (this.desktop && Object.hasOwn(this.desktop, method)) {
      if (method === 'replaceDevice') return this.desktop.replaceDevice(params, desktop)
      return this.desktop[method](params)
    }
    if (method === 'unblock') { this.blocked.clear(); this.audit({ at: new Date().toISOString(), event: 'unblocked-by-owner' }); return this.status() }
    // What shows on the screen while this computer is operated (the tray's HUD): whether its dot turns.
    if (method === 'hud') {
      const hud = { ...hudLook(this.settings) }
      if (typeof params.motion === 'boolean') hud.motion = params.motion
      this.settings.hud = hud
      this.writeSettings(this.settings)
      return this.status()
    }
    if (method === 'switches') {
      // A remote controller (an Agent operating the desktop or a remote person holding it) must not change permissions.
      const screen = this.screens?.status('local', 'desktop')
      const ownerHolds = screen?.holder === 'human' && screen.human?.viewer === OWNER_VIEWER
      if (screen && !ownerHolds && (screen.agent.active || screen.agent.running || (screen.holder === 'human' && screen.human?.viewer !== OWNER_VIEWER)))
        throw new Error('这台电脑正在被远程控制，暂时不能修改权限')
      // Agents on the sign-in screen and UAC prompts: on only through the tray's UAC-confirmed step, off from here.
      if (params.secureDesktop === true) throw new Error('Allowing Agents on the sign-in screen and UAC prompts needs an administrator: turn it on in linxiq (设置 → 本机接入 → 允许 AI 操作登录界面和 UAC 提示), which asks Windows to confirm')
      const computer = this.settings.connectors?.computer
      const patch = Object.fromEntries(['exec', 'files'].filter(key => typeof params[key] === 'boolean' && params[key] !== computer?.[key])
        .map(key => [key, params[key]]))
      if (Object.keys(patch).length) {
        if (!this.authorizeSwitches) throw new Error('设备权限需由 Remote 确认')
        await this.authorizeSwitches(patch, desktop)
        this.audit({ at: new Date().toISOString(), event: 'switches-changed', switches: this.settings.connectors?.computer })
      }
      if (params.secureDesktop === false && this.secureDesktop?.allowed()) { this.secureDesktop.revoke(); this.audit({ at: new Date().toISOString(), event: 'secure-desktop-agents-off' }) }
      // Lock this computer when remote control ends (the last remote view closes; the service also locks a session it
      // brings back to the screen after Remote Desktop).
      if (typeof params.lockAfterRemote === 'boolean' && params.lockAfterRemote !== (this.settings.lockAfterRemote === true)) {
        this.settings.lockAfterRemote = params.lockAfterRemote
        this.writeSettings(this.settings)
        this.audit({ at: new Date().toISOString(), event: 'switches-changed', switches: { lockAfterRemote: params.lockAfterRemote } })
      }
      return this.status()
    }
    throw new Error(`Unknown method ${method}`)
  }

  async start() {
    const path = controlPath(this.home)
    if (process.platform !== 'win32' && existsSync(path)) {
      // Unlink a socket left by a crashed process only after checking there is no listener.
      await new Promise((resolve, reject) => {
        const socket = connectSocket(path)
        socket.once('connect', () => { socket.destroy(); reject(Object.assign(new Error('Already running'), { code: 'EADDRINUSE' })) })
        socket.once('error', error => { if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(); else reject(error) })
      })
      rmSync(path, { force: true })
    }
    this.server = createServer(socket => {
      socket.on('error', () => {})
      // A request ends with its socket: an Agent's call through agentLink is cancelled when its process lets go of it.
      const closed = new AbortController()
      socket.once('close', () => closed.abort())
      eachLine(socket, async line => {
        let request
        try { request = JSON.parse(line) } catch { return }
        if (request.method === 'agentLinkWatch') {
          try {
            if (!this.agentLinkWatch) throw new Error('This linxiq does not keep Agent links')
            const emit = event => { if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, event }) + '\n') }
            const ack = await this.agentLinkWatch(request.params, closed.signal, emit)
            if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, result: ack ?? { watching: true } }) + '\n')
          } catch (error) {
            if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, error: String(error?.message ?? error), ...errorCode(error) }) + '\n')
          }
          return
        }
        try { socket.write(JSON.stringify({ id: request.id, result: await this.handle(request.method, request.params, closed.signal) }) + '\n') }
        catch (error) { if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, error: String(error?.message ?? error), ...errorCode(error) }) + '\n') }
      })
    })
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(path, resolve) })
    // The tray's pipe: this one, or in a service install the session host's in the person's session (session-link.js).
    writeFileSync(join(this.home, 'control.json'), JSON.stringify({ pipe: this.publicPipe ?? path, pid: process.pid, version: this.version }))
  }
}
