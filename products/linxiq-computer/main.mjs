/**
 * linxiq runtime: signs this computer in to the Remote account as a device host and offers its
 * computer connector to the account's controllers, as an MCP server reached end to
 * end through the gateway. It runs no DSH and no model. See docs/device-connectors.md.
 *
 *   linxiq login [--server <url>] [--account <email>] [--name <device name>]
 *   linxiq logout
 *   linxiq start
 *   linxiq status
 *   linxiq drivers                                             install or repair the desktop driver
 *   linxiq control [status | pause | resume | disconnect | switches <json>]   the running runtime, as the tray sees it
 *
 * The same program controls the account's devices from a computer without DSH (docs/device-connectors.md, 9.3):
 *
 *   linxiq connect [--auth url] [--email <email>] [--server <url>]
 *                                                                sign in as the account's controller: a link to allow in any
 *                                                                browser (url; with --email it is mailed there), where the
 *                                                                person chooses what it may; never the account's password
 *   linxiq devices [--describe]                               the account's devices (and their connectors)
 *   linxiq tools <device> <connector>                          the connector's MCP tools
 *   linxiq call <device> <connector> <tool> [<json arguments>] [--out <dir>]
 *                                                                one tool call; screenshots are saved to --out
 *   linxiq screen <device> take|release|state [--hold <seconds>]
 *                                                                a person's control of a screen (held while connected)
 *   linxiq update <device> <linxiq-setup.exe | C:\\…\\linxiq-setup-x.y.z.exe>
 *                                                                update a Windows computer: upload (files switch on) or a path there,
 *                                                                then wait until it is back with the new version
 *   linxiq view <device>                                       that computer's screen in a window (keyboard and mouse)
 *   linxiq mcp                                                 stdio MCP server for Claude Code, Codex and others
 *
 * Data (identity, Server credentials, settings) lives in LINXIQ_HOME, by default
 * %LOCALAPPDATA%\linxiq on Windows and ~/.local/share/linxiq elsewhere. A Windows service install
 * (windows/service; LINXIQ_MODE=service) runs `start` as SYSTEM with its home in %ProgramData%\linxiq, and
 * `session-host` in the signed-in person's session for what needs their desktop (session-link.js). The account's password
 * signs in only in linxiq's own window; a terminal asks for it (LINXIQ_PASSWORD or LINXIQ_PASSWORD_FILE for scripted
 * test accounts) only to confirm replacing a device, and never stores it.
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync, existsSync, rmdirSync, rmSync, renameSync, statSync, utimesSync } from 'node:fs'
import { proxyVariables, supervise } from './daemon.js'
import { localSignIn, resumeCloudHost } from './cloud-host.js'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { tmpdir } from 'node:os'
import { hostname, homedir, platform, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createHash, randomUUID } from 'node:crypto'
import {
  ClientServerApi,
  detectHostIpv4Candidates,
  detectRouteHostIpv4Candidates,
  DEVICE_HOST_CONNECTIONS_PER_PEER,
  DeviceHostRouter,
  HostPluginRuntime,
  HostServerApi,
  IdentityStore,
  LEGACY_CLIENT_VERSION,
  loadNodeRtcFactory,
  RpcError,
  SafeLogger,
  ServerCredentialStore,
  setRefreshProver,
  serverStorageDirectory,
  decideTransport,
  installWebSocketFallback,
  TunnelWebSocket,
  enableDpop, withDpop,
} from 'linxiq-remote'
import { ASSIST_CAPABILITY, ORGANIZATION_SHARING_CAPABILITY } from '@local/remote-protocol'
import * as remoteCrypto from '@local/remote-crypto'
import { FOREIGN_SCREEN_METHODS, deniedText, foreignMethodAllowed, assistGuestsAre, grantedTool, peerGrant } from './peer-grant.js'
import { createConnectors } from './connectors.js'
import { pluginBridge, userPluginSession } from './plugins/bridge.js'
import { createDistribution } from './plugins/catalog.js'
import { createPluginAccessSync } from './plugin-access-sync.js'
import { pluginPeers } from './plugins/peers.js'
import { createResidents, privateFolder } from './plugins/residents.js'
import { servePluginWait } from './plugins/wait.js'
import { runPluginCli } from './plugins/cli.js'
import { createPluginsPage } from './plugins/console.js'
import { localCapabilities } from './computer/capabilities.js'
import { closeOperations } from './computer/operations.js'
import { setScreenAddresses } from './computer/screen-engine.js'
import { createIceAddresses } from './ice-addresses.js'
import { mcpServer, MCP_PROTOCOL_VERSION } from './mcp.js'
import { LinkController } from '../../core/sdk/remote-controller/index.js'
import { createUpdater, createAutoUpdate } from './update.js'
import { relaunchPlan, startDetached } from './self-update.js'
import { createCanvas, LIBRARIES } from './canvas.js'
import { createAssets } from './canvas/assets.js'
import { createMirrors } from './canvas/mirror.js'
import { createAssistGuests } from './assist-guests.js'
import { createAssistTalks } from './assist-talks.js'
import { alike, colorsAt, libraryFile, pixels } from './canvas/around.js'
import { compactPicture, laidOver } from './images.js'
import { createPages } from './company/pages.js'
import { webRequest } from '../../core/sdk/company-backup/files.js'
import { createCompanies } from './company/index.js'
import { folderOperation } from './company/folders.js'
import { reveal } from './view-files.js'
import { directOwnerOperation, readPeerKind } from './peer-kind.js'
import { createPet } from './pet.js'
import { playSpeech } from './speech.js'
import { serveLocalMcp } from './local-mcp.js'
import { askOver, askPlugin, callDevice, sayingWhy } from './link-lost.js'
import { eachLine } from './lines.js'
import { whereToTurnOn } from './where-to.js'
import { createTerminals } from './terminal/host.js'
import { createTerminalWindow, terminalPage } from './terminal/window.js'
import { fetchFile, sendFile } from './file-copy.js'
import { OwnerControl, controlPath } from './control.js'
import { createSessionLink, runSessionHost, SESSION_CONTROL_PIPE } from './session-link.js'
import { asPerson, desktopSession, desktopSpawn, useDesktopLauncher, useKeptLauncher } from '../../core/sdk/desktop/spawn.js'
import { chooseCompanyStorage, pickCompanyFolder, pickVaultImportFile } from './company/storage-picker.js'
import { openTaskDisk, taskDiskRequest, serveTaskDisk } from './company/run-disk.js'
import { createAsThePerson } from './as-the-person.js'
import { authLost, healing, onHold } from './agent-auth.js'
import { executeCommand, FILE_PIECE_BYTES, localFileOperation } from './computer/operations.js'
import { desktop as desktopFolder, readableFiles } from './computer/file-transfer.js'
import { createSecureDesktop } from './computer/secure-desktop.js'
import { COMPUTER_PORTS, serveComputerId } from './computer-id.js'
import { BrowserHub, BrowserError, browsersFile } from './browsers.js'
import { Coordinator, CoordinationError } from './coordinator.js'
import { createPointers } from './pointer.js'
import { browserHint, browserPids, checkUpload, FOREGROUND_IN_BROWSERS, mixedSteps, withDesktop } from './browser-desktop.js'
import { stepLabel } from '../../core/sdk/device/step-label.js'
import { scanBrowsers, installExtension, prepareExtension, extensionSource, extensionFolder, openBrowser, linkPort } from './browser-install.js'
import { createBrowsersPage } from './browsers-window.js'
import { createProxiesPage } from './proxies-window.js'
import { ProxyPool } from './proxy-pool.js'
import { MihomoGateway } from './mihomo-gateway.js'
import { BrowserKeepalive } from './browser-keepalive.js'
import { ensureFingerprintKernel, findFingerprintKernel } from './fingerprint-kernel.js'
import { createPayments } from './payments.js'
import { asks } from './site-names.js'
import { createConventionsPage } from './conventions-window.js'
import { createFlowsPage } from './flows-window.js'
import { readImportSources, vaultImportProposals } from './vault-import.js'
import { createVaultPage } from './vault-window.js'
import { sshOperation } from './ssh-deploy.js'
import { createSshPage } from './ssh-window.js'
import { createAddPage } from './add-window.js'
import { awaitDeviceApproval } from './access-receipt.js'
import { pathToFileURL } from 'node:url'
import { sharedStorage } from './storage/index.js'
import { runStorageCli } from './storage/cli.js'
import { createStoragePage } from './storage-window.js'
import { createServices } from './services.js'
import { createResidentApprovals } from './resident-service.js'
import { createCompanyDiskDevice, companyDiskIntentText } from './company/plugin-disk.js'
import { openApprovedCompanyFile } from './file-copy.js'
import { createControllerCompanyDisk } from './company/controller-disk.js'
import { controllerServiceCall } from './company/service-call.js'
import { createPluginMigrationTransfer } from './company/plugin-migration.js'
import { createCompanyRunChannel } from './company-run-channel.js'
import { COMPANY_PLUGIN_VERSION } from './plugins/company-version.js'
import { createWechatWake } from './wechat-wake.js'
import { createCompanyWechat, forwardCompanyWechat } from './company-wechat.js'
import { companyWorkspace } from './company-workspace.js'
import { createAcpRunExecutor } from './company-run-acp.js'
import { RUN_START as COMPANY_RUN_START, RUN_STOP as COMPANY_RUN_STOP } from './company-resident-runs.js'
import { createActivityUpload, createCallCounter } from './activity-upload.js'
import { abilityOf, createAgentScopes } from './agent-scopes.js'
import { createDevicePolicy } from './device-policy.js'
import { createConfirm } from './confirm.js'
import { createNotices, showNotification } from './notices.js'
import { createServiceAccess } from './service-access.js'
import { runMcpBridge } from './service-mcp-bridge.js'
import { createServicesPage } from './services-window.js'
import { createServicesTool, SERVICES_TOOL } from './services-tool.js'
import { callFeedback, feedbackLine, FEEDBACK_STATUS } from './feedback-tool.js'
import { createServiceSharing } from './service-sharing.js'
import { AgentBrowsers, agentDataFolder } from './agent-browsers.js'
import { bringAgentWindowHere } from './browser-foreground.js'
import { createBrowserVerification } from './browser-verification.js'
import { BrowserSignins } from './browser-signins.js'
import { authorizeVaultFill } from './browser-vault.js'
import { matchProxyChallenge, probeBrowserProxy } from './browser-network.js'
import { openSocksRelay } from './socks-relay.js'
import { prepareFlowRunner, runPlaywrightFlow, withFlowNavigation } from './playwright-flow.js'
import { resolveToolTarget, withFlowStartupTime } from './browser-target.js'
import { ownUiGuard } from './own-ui.js'
import { protectedPage } from '../linxiq-browser/src/protected.js'
import { Conventions, conventionsFiles, liveEntries, purposes, SCOPE_NAMES, summaryFor } from './conventions.js'
import { allowFlowStep, flowChangeLines, FlowLibrary, flowReplayMs, flowsFile, flowStats, guidePreview, libraryBrief, liveFlows, replayFlow } from './flows.js'
import { AccountVault, localKeeper, vaultFile } from './vault.js'
import { allowsRememberedSecretUse, allowsUnattended, mask, SecretUses, VaultSecrets } from './vault-secrets.js'
import { useVaultHooks, VaultDevices } from './vault-devices.js'
import { GUARD_SOCKET, GuardSecrets, GuardVault } from './vault-guard-client.js'
import { asAdministrator, guardInstalled, installScript, removeScript } from './vault-guard-install.js'
import { exportKeePass, readKeePass } from './vault-export.js'
import { COMPANY_USAGE, runCompanyCli } from './company/backup.js'
import { checkVaultReference, onSites } from '../linxiq-browser/src/flow.js'
import { deviceCode } from './vault-crypto.js'
import { describeStep } from '../linxiq-browser/src/flow.js'
import { systemInfo } from './system-info.js'
/** linxiq's own sites: their /app pages are the person's in every browser here (the extension refuses them to Agents). */
const LINXIQ_HOSTS = ['linxiq.cn', 'www.linxiq.cn', 'linxiq.com', 'www.linxiq.com']
/** Browser actions that do not act on the session's page (as the extension's device.js OFF_TAB). */
const BROWSER_OFF_TAB = new Set(['tabs', 'close', 'downloads', 'handoff', 'control', 'tools'])
/** Extensions before 0.8.8 know no `allow` in linxiq.com/protected: a service's one-use link goes to them with no rule. */
const knowsAllow = version => { const [a = 0, b = 0, c = 0] = String(version ?? '').split('.').map(part => Number.parseInt(part, 10) || 0); return a > 0 || b > 8 || (b === 8 && c >= 8) }
import { closeDesktopWorkers, desktopAction, tokenWindow } from '../../core/sdk/desktop/index.js'
import { createScreenHost } from './screen-host.js'
import { createDesktopViewer, viewBinary } from './viewer.js'
import { createAccessCenter, createDesktopRecents, createDesktopWindow } from './desktop-window.js'
import { createAgentPreview } from './agent-preview.js'
import { createAccountPage, pairHostInBrowser } from './account-window.js'
import { createAccountManage } from './account-manage.js'
import { createAssistHost } from './assist.js'
import { createAssistBanner } from './assist-banner.js'
import { assistCredentials, assistMessage, endAssist, incomingInvites, redeemAssist } from './assist-client.js'
import { bindDeviceContinuity, createRefreshProver } from './device-continuity.js'
import { InputLock } from './input-lock.js'
import { setForegroundGuard } from '../../core/sdk/desktop/index.js'
import { jevConfigFile } from '../../core/sdk/device/jev-settings.js'
import { setJevRecorder } from '../../core/sdk/jev/stats.js'
import { createJevStatsStore, jevStatsText, summarizeJevStats } from './jev-stats.js'
import { AGENT_NAME, agentFromClient } from './agent-names.js'
import { checkProblem, createJevControl, jevKeyHelp } from './agent-jev.js'
import { agentContext, manualConfig, nativeMcp, refreshSkills, removeAgent, removeShared, scanAgents, setupAgent, setupShared, skillSourceNear } from './agent-setup.js'
import { createAgentsPage } from './agents-window.js'
import { connect as connectSocket } from 'node:net'
import { spawn } from 'node:child_process'
import { managedDeviceDrivers, DEVICE_DRIVER_VERSIONS } from './computer/drivers.js'
import { installManagedDeviceDrivers } from './computer/install-drivers.mjs'
import { installedAppVersion, localProblems } from './problems.js'
import { runMcpHub } from './mcp-hub.js'
import { agentLinkProxy, createAgentLinks, isNotPassedOn, SIGNED_OUT } from './agent-links.js'
import { ENDED, holdSubscriptions, keepSubscriptions } from './resource-watch.js'
import { agentRpc, runOwnedAgent } from './agent-runtime/device-policy.js'
import { createAgentRuntime } from './agent-runtime/client.js'
import { createAllowedAgents } from './agent-runtime/allowed.js'
import { askElsewhere, computerNamed, RUNS_AGENTS } from './agent-runtime/remote.js'
import { AGENT_RUNTIME_COMMANDS, AGENT_RUNTIME_USAGE, runAgentRuntimeCli } from './agent-runtime/cli.js'
import { createAgentCompanies } from './company/agent.js'
import { diskCommand } from './agent-cli/disk.js'
import { callCompany, ONLINE_USAGE, runOnlineCli } from './company-tool.js'
import { askPipe, pipePath } from './agent-runtime/pipe.js'
import { deskClient, installDesk, isMissing, openDesk, uninstallDesk } from './online.js'
import driverPackage from './computer/driver-deps/package.json' with { type: 'json' }
import driverLock from './computer/driver-deps/package-lock.json' with { type: 'json' }

const VERSION = typeof __LINXIQ_VERSION__ === 'string' ? __LINXIQ_VERSION__ : 'dev'
// A Mac app updated on disk under this runtime: refusals of Screen Recording then mean restart (problems.js).
localProblems.versions(VERSION, () => installedAppVersion())
const DEFAULT_SERVER = typeof __LINXIQ_DEFAULT_SERVER__ === 'string' ? __LINXIQ_DEFAULT_SERVER__ : 'http://127.0.0.1:8080'
/** A Windows service install: this runtime is SYSTEM in session 0; the person's desktop is reached through the session host. */
const SERVICE = process.platform === 'win32' && process.env.LINXIQ_MODE === 'service'
const LAB = process.env.LINXIQ_MODE === 'lab'
/** A Server on this very computer needs no HTTPS. By its name too: a browser takes passkeys at http://localhost, never at a bare address. */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const labServer = LAB ? new URL(process.env.LINXIQ_SERVER).origin : undefined
const usualHome = join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), '.local/share'), 'linxiq')
const baseHome = process.env.LINXIQ_HOME || usualHome
// An Agent's own identity: its own controller sign-in in <home>/agents/<name>, apart from the person's linxiq on
// this computer and from other Agents. `linxiq mcp` names it after the Agent's MCP clientInfo (agent-names.js);
// `--as <name>` or LINXIQ_AS name it by hand.
// Every Agent signs in as linxiq-agent. Sign-ins made before as codex or claude-code keep that source: the Server
// does not change an Agent's source once it has one.
function linkConnectionSource(agent) {
  return agent ? 'linxiq-agent' : 'linxiq'
}
const agentName = (() => {
  const i = process.argv.indexOf('--as'), named = i > 2 ? process.argv[i + 1] : process.env.LINXIQ_AS || undefined
  const waiting = process.argv[2] === 'plugin' && process.argv[3] === 'wait'
  if (named || (!waiting && !['online', 'company'].includes(process.argv[2]))) return named
  // Only infer the identity when exactly one Agent is configured here.
  let all = []
  try { all = readdirSync(join(baseHome, 'agents')).filter(name => AGENT_NAME.test(name) && existsSync(join(baseHome, 'agents', name, 'settings.json'))) } catch { /* none yet */ }
  return all.length === 1 ? all[0] : undefined
})()
if (agentName !== undefined && !AGENT_NAME.test(agentName)) { console.error('--as takes a short lowercase name, such as claude or codex'); process.exit(2) }
const AGENT_COMMANDS = ['connect', 'mcp', 'mcp-hub', 'devices', 'tools', 'call', 'files', 'screen', 'status', 'view', 'update', 'feedback', 'agent', 'plugin', 'online', 'company']
if (agentName !== undefined && !AGENT_COMMANDS.includes(process.argv[2])) { console.error(`--as goes with ${AGENT_COMMANDS.filter(name => name !== 'mcp-hub').join(', ')}`); process.exit(2) }
const home = agentName ? join(baseHome, 'agents', agentName) : baseHome
// Where only plain HTTPS gets out (a cloud sandbox: no WebSocket upgrade, no UDP), linxiq's sockets to its Remote go
// over HTTPS (linxiq-remote web-socket.ts); which way each Remote is reached is remembered here for 12 hours.
const transportFile = join(baseHome, 'transport.json')
installWebSocketFallback({ file: transportFile, log: line => console.warn(`linxiq: ${line}`) })
// DPoP (docs/design/identity-and-access.md 5.3; SDK dpop.ts): this process's access tokens are bound to a key it holds in
// memory only, so a token copied out of the credentials file works nowhere else. Every request carrying one gets the
// proof (the SDK's own, and this product's fetches through the global fetch).
enableDpop()
globalThis.fetch = withDpop(globalThis.fetch)
const transports = new Map()
/** How this process reaches `server`: decided once, before its connections start; over HTTPS they use the relay only. */
function reachServer(server) {
  let origin
  try { origin = new URL(server).origin } catch { return Promise.resolve() }
  if (!transports.has(origin)) {
    transports.set(origin, decideTransport(origin, { file: transportFile }).then(mode => {
      if (mode === 'https') { process.env.LINXIQ_FORCE_RELAY = '1'; console.warn(`linxiq: ${origin} is reached over HTTPS here (WebSockets do not get through)`) }
    }).catch(() => {}))
  }
  return transports.get(origin)
}
// Every credential this process refreshes is signed with this computer's hardware key (device-continuity.js), also
// in an Agent's runtime: a credential copied off this computer does not refresh anywhere else.
setRefreshProver(createRefreshProver(baseHome, process.platform === 'win32' && !SERVICE && agentName
  ? { through: credential => requestControl('refreshProof', credential, baseHome, 8000) } : {}))
// Keep the user's decision config environment before switching driver state to this runtime's home. A runtime that
// `daemon` starts inherits the switched DSH_HOME, so the person's own is handed on in LINXIQ_PERSON_DSH_HOME.
if (process.env.LINXIQ_PERSON_DSH_HOME === undefined) process.env.LINXIQ_PERSON_DSH_HOME = process.env.DSH_HOME ?? ''
const jevEnvironment = { DSH_HOME: process.env.LINXIQ_PERSON_DSH_HOME || undefined, DSH_JEV_CONFIG: process.env.DSH_JEV_CONFIG }
/** DSH's decision settings on this computer (its Jev key and endpoint still serve linxiq's Agents), if any. */
const dshJevFile = () => { try { return jevConfigFile(jevEnvironment) } catch { return undefined } }
// The device tools keep drivers and settings under DSH_HOME; a runtime keeps them in its own home,
// apart from any DSH on this computer.
process.env.DSH_HOME = home
// The desktop driver linxiq.app carries beside this runtime (macos/bundle.sh), as the Windows installer carries its
// own: a Mac never lacks it, and it is always the version this runtime pins (computer/drivers.js).
if (process.env.LINXIQ_BUNDLED_DRIVERS === undefined) {
  const bundled = join(dirname(resolve(process.argv[1] ?? '.')), 'drivers')
  if (existsSync(join(bundled, 'node_modules'))) process.env.LINXIQ_BUNDLED_DRIVERS = bundled
}
// The UIAccess desktop worker, when installed (Program Files, signed): the desktop driver runs in it so
// the foreground lock does not refuse it and elevated windows can be driven (core/sdk/desktop/worker.mjs).
if (process.platform === 'win32' && !LAB && !process.env.DSH_CUA_UIA) {
  const uia = join(process.env.ProgramFiles || 'C:\\Program Files', 'linxiq UIA', 'linxiq-uia.exe')
  if (existsSync(uia)) process.env.DSH_CUA_UIA = uia
}
const settingsFile = join(home, 'settings.json')

const fail = message => { console.error(message); process.exit(1) }
// The ICE addresses of this computer's video, both ways (ice-addresses.js): the remote desktop window's and this computer's screen.
const iceAddresses = createIceAddresses({ detectHostIpv4Candidates, detectRouteHostIpv4Candidates })
setScreenAddresses(iceAddresses)
const option = (name, args = process.argv.slice(3)) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

function readSettings(file = settingsFile) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}
function writeSettings(settings) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileAtomic(settingsFile, JSON.stringify(settings, null, 2) + '\n', 0o600)
}

function ask(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) fail('Signing in needs an interactive terminal (or LINXIQ_PASSWORD for a test account)')
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  if (hidden) rl._writeToOutput = text => { if (!rl.line) rl.output.write(text) }
  return new Promise(done => rl.question(question, answer => { if (hidden) process.stdout.write('\n'); rl.close(); done(answer.trim()) }))
}

/** The password: asked in the terminal, or for scripted test accounts LINXIQ_PASSWORD / LINXIQ_PASSWORD_FILE (read once). */
async function password() {
  if (process.env.LINXIQ_PASSWORD) return process.env.LINXIQ_PASSWORD
  if (process.env.LINXIQ_PASSWORD_FILE) return readFileSync(process.env.LINXIQ_PASSWORD_FILE, 'utf8').trim()
  return ask('Password: ', { hidden: true })
}

const identities = settings => new IdentityStore({ directory: serverStorageDirectory(join(home, 'remote'), settings.server, 'host') })
const defaultServer = settings => labServer || settings.server || settings.lastServer || process.env.LINXIQ_SERVER || DEFAULT_SERVER
const defaultName = () => hostname()

/** A Windows service install's home, when this computer has one: its runtime serves the person's terminal and Agents too. */
function serviceHome() {
  const at = process.platform === 'win32' && process.env.ProgramData ? join(process.env.ProgramData, 'linxiq') : null
  return at && at !== home && existsSync(join(at, 'install.json')) ? at : null
}

/**
 * The running runtime's control pipe: the one it announced (a service install's is the session host's), else its own.
 * From the person's own folder (a terminal, an Agent) on a service install, the service's: a control.json the per-user
 * install left there names a pipe nobody serves any more.
 */
function announcedPipe(at) {
  for (const dir of (process.env.LINXIQ_HOME ? [at] : [serviceHome(), at]).filter(Boolean)) {
    try { const pipe = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).pipe; if (typeof pipe === 'string' && pipe) return pipe } catch { /* not running */ }
  }
  return controlPath(at)
}

/** One request to the running runtime over its local control pipe; null when it is not running. */
function requestControl(method, params, at = home, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(announcedPipe(at))
    if (timeoutMs) socket.setTimeout(timeoutMs, () => { socket.destroy(); resolve(null) })
    socket.once('error', error => ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? resolve(null) : reject(error))
    socket.once('close', () => resolve(null))
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    eachLine(socket, line => {
      socket.destroy()
      try {
        const reply = JSON.parse(line)
        if (reply.error) reject(controlError(reply)); else resolve(reply.result)
      } catch (error) { reject(error) }
    })
  })
}

const controlError = reply => Object.assign(new Error(reply.error), ['string', 'number'].includes(typeof reply.code) ? { code: reply.code } : {}, typeof reply.signIn === 'string' ? { signIn: reply.signIn } : {})

/**
 * One request on linxiq's control pipe here that may take long (an Agent's call through agentLink): its socket closes
 * when `signal` aborts (linxiq then cancels the call); errors keep their code; linxiq not there is LINXIQ_HERE_GONE.
 */
function pipeCall(method, params, signal, at = baseHome) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (error, value) => { if (done) return; done = true; signal?.removeEventListener('abort', abort); socket.destroy(); error ? reject(error) : resolve(value) }
    const socket = connectSocket(announcedPipe(at))
    const abort = () => finish(signal.reason instanceof Error ? signal.reason : Object.assign(new Error('The call was cancelled'), { code: 'CANCELLED' }))
    if (signal?.aborted) { abort(); return }
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('error', error => finish(['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(error.code)
      ? Object.assign(new Error('linxiq on this computer is not running'), { code: 'LINXIQ_HERE_GONE' }) : error))
    // It went after the request was written: it may have been passed on (link-lost.js).
    socket.once('close', () => finish(Object.assign(new Error('linxiq on this computer closed the request'), { code: 'LINXIQ_HERE_GONE', sent: true })))
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    eachLine(socket, line => {
      try {
        const reply = JSON.parse(line)
        finish(reply.error ? controlError(reply) : null, reply.result)
      } catch (error) { finish(error) }
    })
  })
}

/**
 * A stream of linxiq's control pipe here (agentLinkWatch): what it says goes to `onEvent`, and its end, unless this side
 * stopped it, to `onGone` (linxiq here stopped, or starts again).
 */
function pipeWatch(method, params, onEvent, onGone = () => {}, at = baseHome) {
  return new Promise((resolve, reject) => {
    let settled = false, stopped = false
    const socket = connectSocket(announcedPipe(at))
    const stop = () => { stopped = true; if (!socket.destroyed) socket.destroy() }
    const failEarly = error => { if (settled) return; settled = true; stop(); reject(error) }
    socket.once('error', error => failEarly(['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(error.code)
      ? Object.assign(new Error('linxiq on this computer is not running'), { code: 'LINXIQ_HERE_GONE' }) : error))
    socket.once('close', () => settled ? stopped || onGone() : failEarly(Object.assign(new Error('linxiq on this computer closed the watch stream'), { code: 'LINXIQ_HERE_GONE' })))
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    eachLine(socket, line => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (!settled) {
        settled = true
        if (msg.error) { stop(); reject(controlError(msg)); return }
        resolve(stop)
        return
      }
      if (msg.event !== undefined) {
        try { onEvent(msg.event) } catch {}
      }
    })
  })
}

async function login() {
  const previous = readSettings() ?? {}
  const server = option('--server') || defaultServer(previous)
  // Not the bare computer name: a DSH Host on the same computer is usually listed under it already.
  const name = option('--name') || previous.name || defaultName()
  const mode = option('--auth') ?? (option('--email') ? 'url' : undefined)
  if (option('--code')) {
    try {
      const joined = await joinWithCode(previous, server, name, option('--code'))
      console.log(`已加入灵栖账号 ${joined.account}，设备名称为「${joined.name}」。`)
    } catch (error) { console.error(`没有加入：${error.message}`); process.exitCode = 1 }
    return
  }
  if (mode === 'password' || option('--account')) fail('不再用账号密码登录设备：运行 linxiq login 打开浏览器授权链接，或者用加入码')
  if (mode && mode !== 'url') fail('登录方式只有 --auth url（在浏览器里打开链接授权）')
  try {
    if (previous.server) throw new Error('本机已经登录，请先退出当前账号')
    await finishLogout(previous)
    const signedIn = saveBrowserLogin(previous, await loginHostInBrowser(server, name, undefined, undefined, option('--email')))
    console.log(`已加入 ${signedIn.server}，设备名称为「${signedIn.name}」。`)
  } catch (error) { console.error(`登录失败：${error.message}`); process.exitCode = 1 }
}

/**
 * Joins the account with a code made on one of the person's signed-in computers (添加电脑; the Server's join-codes.ts): nothing
 * to confirm here. What this computer may was chosen with the code: whether the others connect to it (reach: then with a
 * terminal and files), and whether the Agents on it operate them (control).
 */
async function joinWithCode(previous, server, name, code) {
  if (previous.server) throw new Error('这台电脑已经登录了，请先退出（linxiq logout）')
  const endpoint = new URL(server)
  if (endpoint.pathname !== '/' || endpoint.search || (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && LOOPBACK.includes(endpoint.hostname)))) throw new Error('请输入有效的灵栖服务器地址')
  if (!/^[a-z0-9]{5}(?:-[a-z0-9]{5}){4}$/i.test(code)) throw new Error('加入码不完整，请重新复制整条命令')
  const settings = { ...previous, version: 1, server: endpoint.origin, name: name.trim(), machineId: previous.machineId ?? randomUUID(), connectors: { computer: { exec: false, files: false } } }
  if (!settings.name || settings.name.length > 80) throw new Error('设备名称应为 1–80 个字符')
  const own = identities(settings)
  let host = await own.loadOrCreate(settings.name)
  const ask = async () => {
    const device = { deviceId: host.deviceId, identityKey: host.publicKey, name: host.name, role: 'host', platform: process.platform, clientVersion: VERSION }
    const response = await fetch(new URL('/api/v1/auth/join', endpoint), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ v: 1, code, device }) })
    return { status: response.status, data: await response.json().catch(() => ({})) }
  }
  let { status, data } = await ask()
  // The code is spent only when it is taken: a removed identity is told before that.
  if (data?.error?.code === 'DEVICE_REVOKED') { host = await own.reset(settings.name); ({ status, data } = await ask()) }
  if (status !== 200) throw new Error({ JOIN_CODE_INVALID: '加入码已过期或用过了。在灵栖设备窗口的「添加电脑」里重新复制一条命令', RATE_LIMITED: '试得太频繁，过一分钟再来',
    METHOD_NOT_FOUND: '这个灵栖服务器还不支持加入码，去掉 --code 再运行，用确认码加入' }[data?.error?.code] ?? `服务器没有同意（${data?.error?.code ?? status}）`)
  const { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt } = data.tokens
  await new ServerCredentialStore(own.directory).save({ serverUrl: endpoint.origin, deviceId: host.deviceId, authorizationMethod: 'account', account: data.account, accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt })
  const next = { ...settings, account: data.account, connectors: { computer: { exec: data.reach === true, files: data.reach === true } }, access: { reach: data.reach === true, control: data.control === true } }
  writeSettings(next)
  return next
}

async function loginHostInBrowser(server, name, announce = ({ code, verificationUrl, emailed, email: to }) => {
  const steps = `在浏览器里核对配对码 ${code}、选择权限，再按邮件提示确认。确认前设备不会加入。`
  console.log(emailed ? `授权链接已发到 ${to}（如果它是灵栖账号的邮箱）。${steps}\n也可以直接打开：${verificationUrl}`
    : `${steps}\n打开：${verificationUrl}`)
}, signal, email) {
  let endpoint
  try { endpoint = new URL(server) } catch { throw new Error('请输入有效的 Remote HTTPS 地址') }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/'
    || (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && LOOPBACK.includes(endpoint.hostname)))
    || (LAB && endpoint.origin !== labServer)) throw new Error('请输入有效的 Remote HTTPS 地址')
  const deviceName = name.trim()
  if (!deviceName || deviceName.length > 80) throw new Error('设备名称应为 1–80 个字符')
  signal?.throwIfAborted()
  const identitiesForHost = identities({ server: endpoint.origin })
  let host = await identitiesForHost.loadOrCreate(deviceName)
  const descriptor = () => ({ deviceId: host.deviceId, identityKey: host.publicKey, name: host.name, role: 'host', platform: process.platform, clientVersion: VERSION })
  const { account, tokens: { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt } } = await pairHostInBrowser({
    endpoint, device: descriptor(), announce, signal, email,
    renewDevice: async () => {
      // The server already revoked the old host. Its companion must not supply authorization for the new identity,
      // even if this attempt is cancelled and the user pairs again later.
      const clients = new IdentityStore({ directory: serverStorageDirectory(join(home, 'remote'), endpoint.origin, 'client') })
      if (existsSync(join(clients.directory, 'device.json'))) await clients.reset(deviceName)
      host = await identitiesForHost.reset(deviceName)
      return descriptor()
    },
  })
  signal?.throwIfAborted()
  await new ServerCredentialStore(identitiesForHost.directory).save({ serverUrl: endpoint.origin, deviceId: host.deviceId,
    authorizationMethod: 'account', account, accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt })
  return { server: endpoint.origin, name: deviceName, account }
}

function saveBrowserLogin(settings, { server, name, account }) {
  const next = { ...settings, version: 1, server, name, account, machineId: settings.machineId ?? randomUUID(),
    // Stay closed until the runtime reads the permissions selected in the browser.
    connectors: { ...settings.connectors, computer: { ...settings.connectors?.computer, exec: false, files: false } } }
  writeSettings(next)
  return next
}

async function logout() {
  try {
    let result = await requestControl('logout', {})
    if (!result) {
      const settings = readSettings() ?? {}
      beginLogout(settings)
      result = await finishLogout(settings)
    }
    console.log(result.warning ?? '已退出 Remote。')
  } catch (error) { console.error(`退出登录失败：${error.message}`); process.exitCode = 1 }
}

function beginLogout(settings) {
  if (!settings.server) return
  const { server, account: _account, ...local } = settings
  const next = { ...local, lastServer: server, pendingLogout: server }
  // Publish the signed-out state first so an interrupted exit cannot reconnect on startup.
  writeSettings(next)
  Object.assign(settings, next)
  delete settings.server
  delete settings.account
}

async function finishLogout(settings) {
  if (!settings.pendingLogout) return { ok: true }
  const server = settings.pendingLogout
  const store = identities({ server })
  const api = new HostServerApi(server, new ServerCredentialStore(store.directory))
  let warning
  try {
    api.bindIdentity(await store.loadOrCreate(settings.name || defaultName()))
    await api.revokeCurrentDevice()
  } catch {
    warning = '已退出本机。Remote 暂未确认移除此设备，可在账号的设备列表中核对。'
  } finally { api.close() }
  await store.reset(settings.name || defaultName())
  // This computer's controller role goes with it.
  const clients = new IdentityStore({ directory: serverStorageDirectory(join(home, 'remote'), server, 'client') })
  if (existsSync(join(clients.directory, 'device.json'))) {
    const clientApi = new ClientServerApi(server, new ServerCredentialStore(clients.directory))
    try { clientApi.bindIdentity(await clients.loadOrCreate(settings.name || defaultName())); await clientApi.revokeCurrentDevice() } catch { /* removed with the account's device list */ }
    finally { clientApi.close() }
    await clients.reset(settings.name || defaultName())
  }
  const { pendingLogout: _pending, ...next } = settings
  writeSettings(next)
  delete settings.pendingLogout
  return { ok: true, ...(warning ? { warning } : {}) }
}

/**
 * Every linxiq computer also opens the account's other computers (viewer.js): a controller role
 * registered once from this computer's own host sign-in (register-owned-role), so no second password.
 * Called only while the host runtime is not running (startup, right after sign-in), so the host's
 * stored tokens are never refreshed by two processes at once.
 */
async function ensureControllerRole(settings) {
  if (!settings.server) return false
  const directory = serverStorageDirectory(join(home, 'remote'), settings.server, 'client')
  const clients = new IdentityStore({ directory })
  const client = await clients.loadOrCreate(settings.name)
  const clientApi = new ClientServerApi(settings.server, new ServerCredentialStore(directory))
  clientApi.connectionSource = 'linxiq'
  clientApi.bindIdentity(client)
  try {
    if (await clientApi.hasStoredAuthorization()) return true
    const hosts = identities(settings)
    const hostApi = new HostServerApi(settings.server, new ServerCredentialStore(hosts.directory))
    try {
      const credentials = await hostApi.authenticate(await hosts.loadOrCreate(settings.name))
      await clientApi.authorizeOwnedRole(client, credentials.accessToken, settings.account)
    } finally { hostApi.close() }
    return true
  } finally { clientApi.close() }
}

async function joinAccount() {
  const previous = readSettings() ?? {}
  if (previous?.server) fail('This linxiq home already has a Remote identity')
  const path = option('--code-file')
  if (!path) fail('Usage: linxiq join --code-file <private file> [--server <url>] [--name <name>]')
  const code = readFileSync(path, 'utf8').trim()
  if (!/^[A-Z0-9-]{6,60}$/i.test(code)) fail('Invalid Remote join code')
  const endpoint = new URL(option('--server') || process.env.LINXIQ_SERVER || DEFAULT_SERVER)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') fail('Joining needs a Remote HTTPS origin')
  const name = option('--name') || previous.name || defaultName()
  if (!name.trim() || name.length > 80) fail('The device name must be 1–80 characters')
  await finishLogout(previous)
  const settings = { ...previous, version: 1, server: endpoint.origin, name, machineId: previous?.machineId ?? randomUUID(),
    connectors: { computer: { exec: false, files: false } } }
  const store = identities(settings)
  const host = await store.loadOrCreate(name)
  const api = new HostServerApi(settings.server, new ServerCredentialStore(store.directory))
  api.connectionSource = 'linxiq'
  try { await api.authorizeHostWithCode(host, code) } catch (e) {
    fail('Remote did not authorize the join code (' + (e.code || 'connection') + ')')
  } finally { api.close() }
  writeSettings(settings)
  console.log(`Joined Remote as "${name}" (${host.deviceId}).`)
}

/** A browser's screen journal event as this computer's: its screen named browser:<id>/<session>. */
function browserEvent(id, event, name) {
  const screen = typeof event?.data?.screen === 'string' ? event.data.screen.replace(/^browser:/, `browser:${id}/`) : `browser:${id}`
  return { kind: String(event?.kind ?? 'takeover'), key: `local|${screen}`, title: `${name()} · ${String(event?.title ?? '')}`.slice(0, 200),
    ...(event?.body ? { body: String(event.body).slice(0, 2000) } : {}), data: { ...(event?.data ?? {}), screen, browser: id } }
}
/** browser:<id>/<session>: a session of one of this computer's browsers. */
const BROWSER_SCREEN = /^browser:([a-z0-9-]{1,48})\/([A-Za-z0-9_.-]{1,64})$/
/** How long to wait for a browser's tool call: two minutes, or its own wait plus a margin. */
function browserCallMs(message) {
  const args = message?.params?.arguments ?? {}
  // Waits for the person (a payment or the first use of a vault item: up to ten minutes) and fills.
  if (args.action === 'fill' && typeof args.text === 'object') return 660_000
  if (args.action === 'handoff') return 630_000
  if (args.action === 'signin') return 660_000
  const own = Math.max(Number(args.timeoutMs) || 0, Number(args.waitMs) || 0)
  return Math.min(10 * 60_000, Math.max(120_000, own + 30_000))
}

/** What a browser without any window says of a page it is to open, or of the one it had. */
const NO_WINDOW = /"error":"(?:Browser windows not allowed|No current window)/

function ownBrowserPages(settings) {
  return { hosts: [...new Set([settings.server, settings.lastServer].flatMap(origin => {
    try { return [new URL(origin).hostname.toLowerCase()] } catch { return [] }
  }).concat(LINXIQ_HOSTS))], paths: ['/app'] }
}

function describe(settings, connectors, grant, browsers, agentBrowsers, extras = {}) {
  // Someone from outside the account sees the computer tools it was granted and nothing else.
  if (grant) {
    const tools = connectors.toolsFor(grant)
    return { kind: 'device', product: 'linxiq', appVersion: VERSION, platform: platform(),
      capabilities: ['device.host.v1', ...(tools.length ? ['link.mcp.v1'] : []), ...(foreignMethodAllowed('link.terminal', grant) ? ['link.terminal.v1'] : [])],
      desktop: process.platform !== 'linux',
      connectors: tools.length ? [{ type: 'computer', name: settings.name, tools }] : [],
      ...(grant.kind === 'assist' ? { assist: { endsAt: grant.assist.endsAt, permissions: grant.permissions } } : {}) }
  }
  return {
    kind: 'device',
    product: 'linxiq',
    appVersion: VERSION,
    desktopAssistance: 1,
    capabilities: ['device.host.v1', 'link.mcp.v1', 'link.screen.v1', 'link.status.v1', 'link.events.v1', 'link.end.v1', 'link.company.v1', 'link.terminal.v1', ...(extras.agents ? [RUNS_AGENTS] : [])],
    machineId: settings.machineId,
    platform: platform(),
    // Whether it has a screen to be seen and operated: no Linux computer has one for linxiq (dsh-screen runs on Windows and macOS).
    desktop: process.platform !== 'linux',
    mcp: { protocolVersion: MCP_PROTOCOL_VERSION },
    connectors: [...connectors.connectors.values()].map(({ type, tools }) => ({ type, name: `${settings.name}`, tools: [...tools.keys()] })),
    // The browsers here with the linxiq extension (browsers.js): one connector each, browser:<id>.
    browsers: (browsers?.list() ?? []).map(({ id, brand, profile, profileName, name, version, agent }) => ({ id, connector: `browser:${id}`, brand, profile, ...(profileName ? { profileName } : {}), name, ...(version ? { version } : {}), ...(agent ? { agent } : {}), tools: ['browser'] })),
    // Profiles with the extension installed whose browser is not running, and the Agent browsers not running
    // (agent-browsers.js): controllers start them with link.browserOpen.
    browsersClosed: [...closedBrowsers(browsers), ...(agentBrowsers?.closed() ?? [])],
    // What this computer is (system-info.js) and the account notebook as Agents read it first (conventions.js).
    ...(extras.system ? { system: extras.system } : {}),
    ...(extras.conventions ? { conventions: extras.conventions } : {}),
    // The account's 做法库 as Agents see it first (flows.js): how many flows, their names and sites.
    ...(extras.flows ? { flows: extras.flows } : {}), ...(extras.canvas ? { canvas: true } : {}),
    // The account's vault is open here: its secrets can be used here (link_secrets).
    ...(extras.vault ? { vault: extras.vault } : {}),
    // Web services published from here (services.js): their names and public addresses.
    ...(extras.services?.length ? { services: extras.services } : {}),
    // What its owner has to fix before it can be viewed or operated (problems.js), for the Agents to say so.
    ...(extras.problems?.length ? { problems: extras.problems } : {}),
  }
}

/** The browser profiles here with the extension linxiq installed and no connection now (looked up at most every 30 s). */
let closedCache = { at: 0, value: [] }
function closedBrowsers(browsers) {
  if (!browsers) return []
  if (Date.now() - closedCache.at > 30_000) {
    try {
      const connected = new Set(browsers.list().map(item => item.id))
      closedCache = { at: Date.now(), value: scanBrowsers().flatMap(browser => browser.profiles.filter(profile => profile.installed && profile.byLinxiq)
        .map(profile => ({ id: profile.id, brand: browser.brand, profile: profile.dir, profileName: profile.name, name: browser.profiles.length > 1 ? `${browser.name}（${profile.name}）` : browser.name }))) .filter(item => !connected.has(item.id)) }
    } catch { closedCache = { at: Date.now(), value: [] } }
  }
  const connected = new Set(browsers.list().map(item => item.id))
  return closedCache.value.filter(item => !connected.has(item.id))
}

/** The device tools label their results `local`; a controller sees this device's name instead. */
function labelled(value, name) {
  try { const parsed = JSON.parse(value.text); if (parsed?.device === 'local') return { ...value, text: JSON.stringify({ ...parsed, device: name }) } } catch {}
  return value
}

async function start() {
  const settings = readSettings() ?? { name: defaultName(), connectors: { computer: { exec: false, files: false } } }
  // Kept running by systemd: an Agent here then only hands it a proxy, it never starts a second one (hereComputer).
  if (process.env.INVOCATION_ID && settings.server && settings.supervisor !== 'systemd') { settings.supervisor = 'systemd'; writeSettings(settings) }
  const closedPermissions = { exec: false, files: false }
  settings.connectors = { ...settings.connectors, computer: { ...settings.connectors?.computer, ...closedPermissions } }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!managedDeviceDrivers().desktop) console.warn('The desktop driver is not installed; run linxiq drivers. Until then the computer connector reports that it is unavailable.')
  const logger = new SafeLogger({ debug: () => {}, info: line => console.log(line), warn: line => console.warn(line), error: line => console.error(line) }, process.env.LINXIQ_LOG_LEVEL || 'info', 'dsh-remote')
  // The company's window and the canvas Agents draw on (company/pages.js, canvas.js): link_canvas. The web
  // control's data and the window's place are the person's own files (a service install's home is SYSTEM's).
  const pages = createPages({ log: line => console.log(line), openUrl: url => openInBrowser(url),
    data: () => { const local = desktopSession()?.localAppData; return local ? join(local, 'linxiq', 'pages') : join(home, 'pages') } })
  const canvasFolder = join(home, 'canvas')
  // The canvas could be unfolded and drawn on from 0.10.23-rc.47 to rc.50: what was kept of that is put aside and goes after a
  // month. An Agent started from it worked in work/: what it made there stays.
  const oldBoards = join(canvasFolder, 'boards-old')
  try { renameSync(join(canvasFolder, 'boards'), oldBoards); utimesSync(oldBoards, new Date(), new Date()) } catch { /* there were none */ }
  try { if (Date.now() - statSync(oldBoards).mtimeMs > 30 * 86_400_000) rmSync(oldBoards, { recursive: true, force: true }) } catch { /* none */ }
  try { rmdirSync(join(canvasFolder, 'work')) } catch { /* there was none, or something is in it */ }
  // A file of this computer that is to be drawn is read as link_files reads it: as the person, never as the service.
  const filesAsThePerson = createAsThePerson({ service: SERVICE, desktopSession, asPerson, nobody: () => new Error('那台电脑上还没有人登录 Windows，读不了它的文件') })
  const canvasAssets = createAssets({ folder: join(canvasFolder, 'assets'), filesAllowed: () => settings.connectors?.computer?.files === true, file: request => filesAsThePerson('files', request, localFileOperation), log: line => console.log(line) })
  /** What is drawn, said and kept here is the person's: on a service install theirs to write and nobody else's to read. */
  const canvasForThePerson = async () => { const person = SERVICE && desktopSession()?.user; if (person) await privateFolder(canvasFolder, { service: true, person }).catch(error => console.warn(`canvas: ${error.message}`)) }
  /** The rows of a window that can be named, as the HUD's own driver session reads them; most: nodes it goes through (a browser's or
   *  an Electron app's window has thousands, the driver stops after a second by itself). */
  const windowRows = async (window, query, most) => {
    const answer = await desktopAction({ tool: 'get_window_state', args: { ...window, tree_format: 'elements', include_screenshot: false, max_elements: most, ...(query ? { query } : {}) },
      sdk: process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop || undefined, environment: {}, session: 'linxiq-hud' }).catch(() => undefined)
    return Array.isArray(answer?.data?.elements) ? answer.data.elements : []
  }
  /** Whether an Agent may draw here; names: those who may not, as the person saw them, for when they change their mind. */
  const mayDraw = (owner, may, name) => {
    const names = { ...settings.canvas?.names, ...(name ? { [owner]: name } : {}) }, refused = [...new Set([...settings.canvas?.refused ?? [], owner])].filter(one => !may || one !== owner)
    settings.canvas = { ...settings.canvas, refused, names: Object.fromEntries(refused.map(one => [one, names[one] ?? 'Agent'])) }
    writeSettings(settings)
  }
  /** What the person here is called by those they help, and by those who help them, until they say otherwise there. */
  const calledHere = () => settings.nickname || settings.name || defaultName()
  // The discussions of those who help this computer, as their linxiq shows them here.
  const mirrors = createMirrors({ pages, you: () => settings.name || defaultName() })
  const canvas = pages.available() ? createCanvas({ pages, folder: canvasFolder, before: join(home, 'notes.json'), assets: canvasAssets, log: line => console.log(line), computer: () => settings.name,
    locate: (op, place) => pointers.locate(op, place), shot: (op, window) => pointers.shot(op, window),
    names: async (window, name) => alike(name, (await windowRows(window, undefined, 4_000)).map(row => row.label || row.value)),
    colors: async (window, [x, y, w, h]) => {
      const answer = await desktopAction({ tool: 'get_window_state', args: { ...window, include_accessibility_tree: false, display_only: true }, sdk: process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop || undefined, environment: {}, session: 'linxiq-hud' })
      const image = answer?.images?.[0], bounds = answer?.data?.window_bounds
      if (!image || !bounds) return undefined
      const shot = pixels(image), k = shot.width / bounds.width
      return colorsAt(shot, [(x - bounds.x) * k, (y - bounds.y) * k, w * k, h * k])
    },
    picture: file => compactPicture(readFileSync(file)), deliver: tellAgent,
    // What a board lies on, without linxiq's own windows: its window, or the primary display (the only one get_desktop_state has).
    under: on => on.window || on.screen === 1 ? pages.unseen(async () => {
      const answer = await desktopAction({ ...(on.window ? { tool: 'get_window_state', args: { ...on.window, include_accessibility_tree: false, display_only: true } } : { tool: 'get_desktop_state', args: { max_image_dimension: 1600 } }), sdk: process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop || undefined, environment: {}, session: 'linxiq-hud' })
      const image = answer?.images?.[0]
      return image ? pixels(image) : undefined
    }) : Promise.resolve(undefined),
    compose: (png, beneath) => compactPicture(png, beneath), lay: laidOver,
    // A board's export is the person's file: written as them (a service install runs as SYSTEM), in pieces.
    mayWrite: () => settings.connectors?.computer?.files === true,
    keep: async ({ name, bytes, to, replace }) => {
      if (to === undefined) return (await asPerson('download', { name, folder: '灵栖白板', data: Buffer.from(bytes).toString('base64') }, saveDownload)).path
      for (let at = 0; at === 0 || at < bytes.length; at += FILE_PIECE_BYTES) {
        const answer = await filesAsThePerson('files', { action: 'write', path: to, encoding: 'base64', data: Buffer.from(bytes).subarray(at, at + FILE_PIECE_BYTES).toString('base64'), ...(at ? { append: true } : { overwrite: replace }) }, localFileOperation)
        if (at === 0) to = answer?.path ?? to
      }
      return to
    },
    libraries: name => LIBRARIES.includes(name) ? libraryFile(name) : undefined,
    refused: owner => settings.canvas?.refused?.includes(owner) === true, refuse: (owner, name) => mayDraw(owner, false, name),
    helped: mirrors, you: calledHere, rename: name => { settings.nickname = name; writeSettings(settings) },
    pinned: how => scheduleGadgetSync(how === 'tool' ? 4_000 : 3 * 60_000),
    watch: (device, owner, frame) => watchScreen(device, owner, frame),
  }) : undefined
  /** The person's answer to the Agent itself, where linxiq runs it here (agent-runtime/): into its turn, or as a new one. */
  async function tellAgent(item, said) {
    if (!agentRuntime || !item.conversation) return false
    const { sessions = [] } = await control.handle('agentRuntime', { action: 'sessions' })
    const session = sessions.find(one => one.nativeId === item.conversation && one.state !== 'closed')
    if (!session) return false
    await control.handle('agentRuntime', { action: 'send', session: session.id, text: said })
    return true
  }
  /** A small picture of this computer's screen, for a card on another of the account's (link.canvas). */
  const smallScreen = async () => {
    const answer = await desktopAction({ tool: 'get_desktop_state', args: { max_image_dimension: 640 }, sdk: process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop || undefined, environment: {}, session: 'linxiq-hud' })
    const image = answer?.images?.[0]
    if (!image) throw new RpcError('NO_PICTURE', answer?.text || '没有取到画面')
    return image.mimeType === 'image/png' ? compactPicture(Buffer.from(image.dataBase64, 'base64')) : { mediaType: image.mimeType, dataBase64: image.dataBase64 }
  }
  /** Another computer's screen twice a second, while the card is up and somebody is here to look at it; look: its window.
   *  That computer decides whether the Agent who asked (owner) may see it. */
  function watchScreen(device, owner, frame) {
    let stopped = false, target
    const run = async () => {
      const link = await desktopController()
      target = await link.resolve(device)
      for (let n = 0; !stopped; n++) {
        const began = Date.now()
        if (n % 60 === 59) while (!stopped && await pages.idle().then(here => here?.locked || here?.idle > 10 * 60_000, () => false)) await new Promise(resolve => setTimeout(resolve, 5_000))
        const shown = await (await link.connect(target.deviceId)).client.rpc('link.canvas', { op: 'frame', for: owner }, undefined, { timeoutMs: 8_000 }).catch(error => { if (['PERMISSION_DENIED', 'METHOD_NOT_FOUND', 'PAUSED', 'ENDED_BY_OWNER', 'DISCONNECTED_BY_OWNER'].includes(error.code)) throw error; return undefined })
        if (!stopped && shown?.dataBase64) frame(`data:${shown.mediaType};base64,${shown.dataBase64}`)
        await new Promise(resolve => setTimeout(resolve, Math.max(50, (shown ? 500 : 3_000) - (Date.now() - began))))
      }
    }
    run().catch(error => console.warn(`canvas: ${device}: ${error.message}`))
    return { stop() { stopped = true }, look() { if (target) void Promise.resolve(control.desktop?.view?.({ deviceId: target.deviceId })).catch(error => console.warn(`canvas: ${error.message}`)) } }
  }
  // Agents on the sign-in screen, the lock screen and UAC prompts (computer/secure-desktop.js): the owner's switch, which
  // an administrator turns on (the service writes it, confirmed by UAC: linxiq-service.exe allow-agents-on-secure-desktop).
  const secureSwitchFile = join(home, 'service', 'secure-desktop-agents.json')
  const secureSwitch = SERVICE ? {
    allowed: () => { try { return JSON.parse(readFileSync(secureSwitchFile, 'utf8')).allowed === true } catch { return false } },
    revoke: () => rmSync(secureSwitchFile, { force: true }),
  } : null
  const secureDesktop = secureSwitch ? createSecureDesktop({ allowed: secureSwitch.allowed, log: line => console.warn(line) }) : null
  // One scheduler for this computer's desktop and browsers (coordinator.js): who operates, what each one holds.
  const coordinator = new Coordinator()
  // Where each operator acts, for its cursor on the HUD (pointer.js): an element's place is read in the HUD's own driver
  // session (the Agent's element tokens stay valid), on the same driver worker as the computer tool (environment {}).
  const pointers = createPointers({
    log: line => console.log(line),
    point: (op, place) => coordinator.point(op, place),
    refine: (op, pointer, bounds) => coordinator.pointerBounds(op, pointer, bounds),
    lookup: async (window, { role, label, index }) => {
      const named = typeof label === 'string' && label !== ''
      const elements = await windowRows(window, named ? label.slice(0, 80) : undefined, named ? 80 : 300)
      const reads = item => (item.label ?? '') === label, words = item => String(item.label || item.value || '').trim()
      const same = elements.filter(item => (label === undefined || reads(item)) && (!role || item.role === role))
      // Text on a Mac stands in the value, not the name; a name may have more around it ("导出…").
      const found = same.find(item => item.element_index === index) ?? same[0] ?? (named ? elements.find(reads) ?? elements.find(item => words(item) === label.trim())
        ?? elements.filter(item => item.frame && words(item).includes(label.trim())).sort((a, b) => words(a).length - words(b).length)[0] : undefined)
      return found?.frame
    },
  })
  const connectors = createConnectors({ ...settings.connectors?.computer, canvas, pages, secureDesktop, coordinator })
  // The browsers here (browsers.js): each connects its extension over loopback and is a connector of this computer.
  // Their screen journal (takeovers, handbacks, handoff requests) joins this computer's, named by browser.
  // An extension that runs older code than its folder (linxiq was updated while the browser was closed or not yet
  // connected) reloads itself from the folder: once per version and browser, so a folder it does not load from cannot loop.
  const reloaded = new Map()
  const reloadOutdated = entry => {
    let manifest; try { manifest = JSON.parse(readFileSync(join(extensionFolder(home, entry.id), 'manifest.json'), 'utf8')) } catch { return }
    // The build (version_name: the version and a hash of its code) tells apart two copies of one version.
    const onDisk = manifest.version_name || manifest.version, running = manifest.version_name ? entry.build : entry.version
    if (!onDisk || onDisk === running || reloaded.get(entry.id) === onDisk) return
    reloaded.set(entry.id, onDisk)
    console.log(`browsers: ${entry.id} runs ${running ?? entry.version ?? '?'}, its folder has ${onDisk}: reloading it`)
    setTimeout(() => { void browsers.call(entry.id, 'link.reload', {}, null).catch(() => {}) }, 1_000).unref?.()
  }
  let verificationHud
  const verification = createBrowserVerification({
    call: (browser, request) => browsers.call(browser, 'link.handoff-code', request, undefined, { timeoutMs: 25_000 }),
    show: request => verificationHud?.verify(request),
    connected: browser => browsers.list().some(item => item.id === browser),
  })
  const browsers = new BrowserHub({ file: browsersFile(home), log: line => console.log(line),
    onChange: () => { verification.refresh(); agentBrowsers.refreshRelays() },
    computer: () => ({ name: settings.name, platform: process.platform, protected: ownBrowserPages(settings) }),
    onConnect: entry => {
      reloadOutdated(entry)
      void agentBrowsers.restoreNetwork(entry.id).catch(err => console.warn(`browsers: restore proxy for ${entry.id} failed (${err.message})`))
      const profile = agentBrowsers.find(entry.id)
      if (profile?.keepalive?.enabled && profile.keepalive.url) {
        void browsers.call(entry.id, 'link.keepalive', { url: profile.keepalive.url, syncOnly: true }, null, { timeoutMs: 10_000 }).catch(() => {})
      }
      if (profile?.windowBounds && profile.display !== 'headless') {
        void browsers.call(entry.id, 'link.window-bounds', { bounds: profile.windowBounds }, null, { timeoutMs: 5_000 }).catch(() => {})
      }
    },
    onWindowBounds: (id, bounds) => agentBrowsers.saveWindowBounds(id, bounds),
    onForeground: (id, bounds) => {
      if (process.platform !== 'darwin') return false
      const profile = agentBrowsers.find(id)
      return profile && bringAgentWindowHere({ profile, folder: agentDataFolder(home, profile.id), bounds, binary: viewBinary() })
    },
    onProxyAuth: (id, challenge) => {
      const network = agentBrowsers.find(id)?.network
      return matchProxyChallenge(network, challenge) ? proxyCredentials(network) : undefined
    },
    onEvent: (id, event) => {
      verification.event(id, event)
      connectors.screens.emit(browserEvent(id, event, () => browsers.list().find(item => item.id === id)?.name ?? id))
      if (event.kind === 'handoff') {
        const browser = browsers.list().find(item => item.id === id)
        const elsewhere = event.data?.windowElsewhere && browser?.agent ? `请在调度中心找到「${browser.name}」的窗口` : undefined
        showNotification(event.title, [event.body, event.data?.url, elsewhere].filter(Boolean).join('\n'))
      }
    } })
  // The loopback port the extensions reach this linxiq on, when none of the usual ones (computer-id.js; set below).
  let loopbackPort
  /** Load the extension into a browser profile through its extensions page, with this computer's desktop driver. */
  const desktopInstall = options => {
    const sdk = process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop
    const desktop = async (tool, args) => desktopAction({ tool, args, sdk, session: 'linxiq-install' })
    return installExtension({ desktop, connected: (which, ms) => browsers.waitFor(which, ms), home, token: browsers.token(), port: loopbackPort, log: line => console.log(line), ...options })
  }
  // The account notebook (conventions.js; the usage conventions merged into it): a copy here, synced with the account's
  // other computers; changed by the person in linxiq's window, or by an Agent's proposal they allowed on the account.
  let conventionsState, systemCache, conventionsTimer, conventionsSyncing, conventionsSyncedAt = 0
  const conventions = () => {
    const files = conventionsFiles(home, settings.server, settings.account)
    if (conventionsState?.file !== files.file) {
      conventionsState = new Conventions({ ...files, device: () => settings.name, log: line => console.log(line) })
      conventionsState.onChange(() => { scheduleConventionsSync(); scheduleVaultSync() })
    }
    return conventionsState
  }
  // What the approval keys left (removed 2026-12-13): the keys pinned for the notebook, and this computer's own key
  // (approval-*.se, a Mac's). The device's identity keys beside it stay.
  for (const [dir, left] of [[join(home, 'conventions'), name => name.endsWith('.keys.json')], [join(home, 'device-keys'), name => /^approval-[\w-]+\.se$/.test(name)]]) {
    try { for (const name of readdirSync(dir)) if (left(name)) rmSync(join(dir, name), { force: true }) } catch { /* none */ }
  }
  /** Proposals being asked on the account now (askProposal). */
  const proposalAsks = new Map()
  /** Which request on the Server each proposal of this computer is waiting on: asked again after a restart. */
  const asksFile = join(home, 'notebook-asks.json')
  const readAsks = () => { try { return JSON.parse(readFileSync(asksFile, 'utf8')) ?? {} } catch { return {} } }
  const rememberAsk = (proposalId, id) => {
    const asks = readAsks()
    if (id) asks[proposalId] = id; else delete asks[proposalId]
    try { writeFileAtomic(asksFile, JSON.stringify(asks) + '\n', 0o600) } catch (error) { console.warn(`notebook: ${error.message}`) }
  }
  /**
   * An Agent's proposal: the person is asked on the account at once (confirm.js: the web's 权限 page, in their browser;
   * a notification here) and it waits there until they get to it (a day). Allowed, it is applied here; refused, it is
   * dropped. Asked before (a restart) it is waited for again; gone from the Server (it restarted), it is asked again.
   */
  function askProposal(proposal) {
    if (proposalAsks.has(proposal.id)) return
    const stop = new AbortController()
    proposalAsks.set(proposal.id, stop)
    const { kind, scope = '', text = '' } = proposal.change
    const what = kind === 'add' ? '新增' : kind === 'edit' ? '修改' : '删除'
    const where = SCOPE_NAMES[scope.split(':')[0]] ?? scope
    const step = { kind: 'conventions.change', title: asks(proposal.by, `想在账号记事本里${what}一条`), signal: stop.signal, waitMs: 24 * 3600_000,
      details: [`${where}${scope.includes(':') ? ` ${scope.slice(scope.indexOf(':') + 1)}` : ''}：${text}`, ...(proposal.reason ? [`为什么：${proposal.reason}（它自己说的）`] : []), '记事本你所有的 AI 都会看、都会照着做。'],
      onAsked: id => rememberAsk(proposal.id, id) }
    const earlier = readAsks()[proposal.id]
    void confirmStep({ ...step, ...(earlier ? { asked: earlier } : {}) })
      .catch(error => { if (error.code !== 'GONE') throw error; rememberAsk(proposal.id); return confirmStep(step) })
      .then(() => conventions().decide(proposal.id, true), error => {
        if (error.refused) return conventions().decide(proposal.id, false)
        if (error.expired) rememberAsk(proposal.id)
        return null
      })
      .then(decided => {
        if (!decided) return
        rememberAsk(proposal.id)
        control.audit({ at: new Date().toISOString(), event: `convention-proposal-${decided.outcome}`, proposal: proposal.id, by: 'account' })
      })
      .catch(error => { if (error.code !== 'NOT_FOUND') console.warn(`notebook: proposal ${proposal.id}: ${error.message}`) })
      .finally(() => proposalAsks.delete(proposal.id))
  }
  /** This computer's proposals still waiting (after a restart, or a day without an answer): asked on the account again. */
  const askPendingProposals = () => {
    if (!runtime || !settings.server) return
    for (const proposal of Object.values(conventions().doc.proposals ?? {})) if (proposal.from === settings.name) askProposal(proposal)
  }
  setTimeout(askPendingProposals, 25_000).unref?.()
  setInterval(askPendingProposals, 10 * 60_000).unref?.()
  /** What Agents read first (link_devices): general preferences and tasks, the purposes, how many proposals wait. */
  const conventionsBrief = () => {
    const doc = conventions().doc
    return { ...summaryFor(doc), purposes: purposes(doc), pending: Object.keys(doc.proposals).length, count: liveEntries(doc).length }
  }
  /**
   * What this computer is, for its details on the web and in linxiq (PUT /api/v1/device/system): the system, the model,
   * the processor and the memory, once linxiq knows them and each time it is online on a Server again.
   */
  async function reportSystem(current = runtime) {
    // Signed in to an account only (a guest's computer has no details to show).
    if (LAB || !current || current !== runtime || !systemCache || !settings.server) return
    const { os: system, model, cpu, memoryGB, arch } = systemCache
    if (!system) return
    try {
      const response = await fetch(new URL('/api/v1/device/system', settings.server), { method: 'PUT', signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${await current.hostAccessToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ os: system, ...(model ? { model } : {}), ...(cpu ? { cpu: cpu.slice(0, 120) } : {}),
          ...(Number.isInteger(memoryGB) ? { memoryGB } : {}), ...(arch ? { arch } : {}) }) })
      // A Server from before this report answers 404: nothing to do there.
      if (!response.ok && response.status !== 404) console.warn(`device system: Remote answered ${response.status}`)
    } catch (error) { console.warn(`device system: ${error.message}`) }
  }
  void systemInfo().then(info => { systemCache = info; void reportSystem() }).catch(() => {})
  const scheduleConventionsSync = (delayMs = 2_000) => { clearTimeout(conventionsTimer); conventionsTimer = setTimeout(() => void syncConventions(), delayMs); conventionsTimer.unref?.() }
  /** Exchange copies of the notebook with each of the account's other online computers. */
  const syncConventions = () => conventionsSyncing ??= (async () => {
    if (!remoteServer() || !settings.account) return
    let link
    try { link = await desktopController() } catch { return }
    const current = conventions()
    // The other computers that keep conventions (an older linxiq describes none and has no link.conventions).
    // Not with a computer let in with the least (授权接入: the Server marks it limited): what is the person's is not for it.
    const others = (await link.devices({ describe: true }).catch(() => [])).filter(device => device.online !== false && device.limited !== true && device.describe?.product === 'linxiq' && device.describe?.machineId !== settings.machineId && device.describe?.conventions)
    for (const device of others) {
      try {
        const reply = await (await link.connect(device.deviceId)).client.rpc('link.conventions', { action: 'sync', doc: current.doc }, undefined, { timeoutMs: 20_000 })
        if (reply?.doc) current.merge(reply.doc)
      } catch (error) { console.warn(`conventions: sync with ${device.name}: ${error.message}`) }
    }
    conventionsSyncedAt = Date.now()
  })().catch(error => console.warn(`conventions: ${error.message}`)).finally(() => { conventionsSyncing = null })
  setTimeout(() => void syncConventions(), 20_000).unref?.()
  setInterval(() => void syncConventions(), 15 * 60_000).unref?.()
  // The account's 做法库 (flows.js): the flows the person allowed in and the site memory; a copy here, synced with the
  // account's other computers like the notebook. A flow comes in when the person allows an Agent's proposal on the web.
  let flowsState, flowsTimer, flowsSyncing
  const flows = () => {
    const file = flowsFile(home, settings.server, settings.account)
    if (flowsState?.file !== file) {
      flowsState = new FlowLibrary({ file, device: () => settings.name, log: line => console.log(line) })
      flowsState.onChange(() => { scheduleFlowsSync(); scheduleVaultSync() })
    }
    return flowsState
  }
  // Pinned tools of the canvas (canvas/gadgets.js), the same on the account's computers.
  let gadgetTimer, gadgetsDue = Infinity, gadgetsSyncing
  /** Not put off by what comes later: a tool that keeps something every second would never go. */
  const scheduleGadgetSync = (delayMs = 4_000) => {
    if (Date.now() + delayMs >= gadgetsDue) return
    gadgetsDue = Date.now() + delayMs
    clearTimeout(gadgetTimer); gadgetTimer = setTimeout(() => { gadgetsDue = Infinity; void syncGadgets() }, delayMs); gadgetTimer.unref?.()
  }
  const syncGadgets = () => gadgetsSyncing ??= (async () => {
    if (!canvas || !remoteServer() || !settings.account) return
    let link
    try { link = await desktopController() } catch { return }
    // Not with a computer let in with the least (授权接入: the Server marks it limited): what is the person's is not for it.
    const others = (await link.devices({ describe: true }).catch(() => [])).filter(device => device.online !== false && device.limited !== true && device.describe?.product === 'linxiq' && device.describe?.machineId !== settings.machineId && device.describe?.canvas)
    for (const device of others) {
      try {
        const { client } = await link.connect(device.deviceId), ask = params => client.rpc('link.canvas', { op: 'gadgets', ...params }, undefined, { timeoutMs: 30_000 })
        const { have, gone } = canvas.gadgets.index(), there = await ask({ gone })
        await canvas.gadgets.merge({ gone: there.gone })
        for (const [name, at] of Object.entries(there.have ?? {})) if (!(have[name] >= at)) await canvas.gadgets.merge((await ask({ get: name })).doc)
        for (const [name, at] of Object.entries(have)) if (!(there.have?.[name] >= at)) await ask({ doc: canvas.gadgets.doc(name) })
      } catch (error) { console.warn(`canvas: sync with ${device.name}: ${error.message}`) }
    }
  })().catch(error => console.warn(`canvas: ${error.message}`)).finally(() => { gadgetsSyncing = null })
  setTimeout(() => void syncGadgets(), 26_000).unref?.()
  const flowAsks = new Map()
  const flowAsksFile = join(home, 'flow-asks.json')
  const readFlowAsks = () => { try { return JSON.parse(readFileSync(flowAsksFile, 'utf8')) ?? {} } catch { return {} } }
  const rememberFlowAsk = (proposalId, id) => {
    const asks = readFlowAsks()
    if (id) asks[proposalId] = id; else delete asks[proposalId]
    try { writeFileAtomic(flowAsksFile, JSON.stringify(asks) + '\n', 0o600) } catch (error) { console.warn(`flows: ${error.message}`) }
  }
  /**
   * An Agent's proposal for the 做法库, asked on the account as a notebook change is (askProposal): the person sees
   * what the flow does, step by step, and allows it on the web; allowed, it is applied here. A Server from before
   * flows.change asks it as a notebook change.
   */
  function askFlowProposal(proposal) {
    if (flowAsks.has(proposal.id)) return
    const stop = new AbortController()
    flowAsks.set(proposal.id, stop)
    const { kind, flow } = proposal.change
    const action = { add: '存一套做法', edit: '改做法', repair: '修做法', restore: '换回旧的做法', remove: '删掉做法' }[kind]
    const title = asks(proposal.by, `想${action}「${flow.name}」`)
    // Its scripts are part of the one question: their notes are among the steps, the code for who wants to read it.
    const code = kind === 'remove' ? '' : flow.steps.flatMap((block, index) => block.action === 'script' ? [`第 ${index + 1} 步\n${block.code}`] : []).join('\n\n')
    const step = { kind: 'flows.change', title: title.slice(0, 120), signal: stop.signal, waitMs: 24 * 3600_000,
      ...(code ? { technical: code } : {}),
      details: kind === 'remove' ? [`网站：${flow.sites.join('、')}`, ...(proposal.reason ? [`为什么：${proposal.reason}（它自己说的）`] : [])] : flowChangeLines(proposal.change, proposal.reason),
      onAsked: id => rememberFlowAsk(proposal.id, id) }
    const ask = current => confirmStep(current).catch(error => {
      if (current.kind === 'flows.change' && /INVALID_MESSAGE/.test(String(error?.message))) return confirmStep({ ...current, kind: 'conventions.change' })
      throw error
    })
    const earlier = readFlowAsks()[proposal.id]
    void ask({ ...step, ...(earlier ? { asked: earlier } : {}) })
      .catch(error => { if (error.code !== 'GONE') throw error; rememberFlowAsk(proposal.id); return ask(step) })
      .then(() => flows().decide(proposal.id, true), error => {
        if (error.refused) return flows().decide(proposal.id, false)
        if (error.expired) rememberFlowAsk(proposal.id)
        return null
      })
      .then(decided => {
        if (!decided) return
        rememberFlowAsk(proposal.id)
        control.audit({ at: new Date().toISOString(), event: `flow-proposal-${decided.outcome}`, proposal: proposal.id, by: 'account' })
      })
      .catch(error => { if (error.code !== 'NOT_FOUND') console.warn(`flows: proposal ${proposal.id}: ${error.message}`) })
      .finally(() => flowAsks.delete(proposal.id))
  }
  const askPendingFlowProposals = () => {
    if (!runtime || !settings.server) return
    for (const proposal of Object.values(flows().doc.proposals ?? {})) if (proposal.from === settings.name) askFlowProposal(proposal)
  }
  setTimeout(askPendingFlowProposals, 30_000).unref?.()
  setInterval(askPendingFlowProposals, 10 * 60_000).unref?.()
  const scheduleFlowsSync = (delayMs = 2_000) => { clearTimeout(flowsTimer); flowsTimer = setTimeout(() => void syncFlows(), delayMs); flowsTimer.unref?.() }
  /** Exchange copies of the 做法库 with each of the account's other online computers that keep one. */
  const syncFlows = () => flowsSyncing ??= (async () => {
    if (!remoteServer() || !settings.account) return
    let link
    try { link = await desktopController() } catch { return }
    const current = flows()
    // Not with a computer let in with the least (授权接入: the Server marks it limited): what is the person's is not for it.
    const others = (await link.devices({ describe: true }).catch(() => [])).filter(device => device.online !== false && device.limited !== true && device.describe?.product === 'linxiq' && device.describe?.machineId !== settings.machineId && device.describe?.flows)
    for (const device of others) {
      try {
        const reply = await (await link.connect(device.deviceId)).client.rpc('link.flows', { action: 'sync', doc: current.doc }, undefined, { timeoutMs: 20_000 })
        if (reply?.doc) current.merge(reply.doc)
      } catch (error) { console.warn(`flows: sync with ${device.name}: ${error.message}`) }
    }
  })().catch(error => console.warn(`flows: ${error.message}`)).finally(() => { flowsSyncing = null })
  setTimeout(() => void syncFlows(), 22_000).unref?.()
  setInterval(() => void syncFlows(), 15 * 60_000).unref?.()
  // The account vault (vault.js): opened for the account here or on another computer, its key kept here once
  // opened (signing in with the password opens it). The notebook and the 做法库 go into it as two items, merged with
  // the copy here both ways; the end-to-end sync between computers goes on beside it for older linxiq.
  let vaultState, vaultTimer, vaultSyncing
  const vaultSession = () => runtime
  const vaultScope = () => {
    const current = runtime, server = settings.server, account = settings.account
    const check = () => {
      if (!current || current !== runtime || !server || settings.server !== server || settings.account !== account)
        throw Object.assign(new Error('账号或服务器已切换，保险箱操作已停止'), { code: 'VAULT_NOT_ALLOWED' })
    }
    const auth = async (method, url) => {
      check()
      const token = await current.hostAccessToken(), bridge = globalThis[Symbol.for('linxiq.dpop')]
      check()
      return { authorization: `Bearer ${token}`, ...(bridge?.bound(token) ? { dpop: bridge.proof(method, url, token) } : {}) }
    }
    const api = async (method, path, body) => {
      check()
      const url = new URL(path, server)
      const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { ...await auth(method, url.href), 'x-linxiq-ui': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
      const data = await response.json().catch(() => ({}))
      check()
      if (!response.ok) throw Object.assign(new Error(data?.error?.code ?? `HTTP ${response.status}`), { code: data?.error?.code ?? (response.status === 404 ? 'METHOD_NOT_FOUND' : `HTTP_${response.status}`) })
      return data
    }
    return { current, api, auth, check }
  }
  /**
   * A Mac with the vault guard installed (vault-guard.js, the 保险箱 page installs it): the guard keeps the key and the
   * secrets, as root; linxiq answers its requests' authorization (this process's token and DPoP proof). It is the installed
   * linxiq's: one running beside it from a home of its own (a test, a development run) leaves it alone.
   */
  const guarded = () => process.platform === 'darwin' && resolve(home) === resolve(usualHome) && existsSync(GUARD_SOCKET)
  let guardState
  const localVault = () => {
    const file = vaultFile(home, settings.server, settings.account)
    if (vaultState?.file !== file || vaultState?.sessionAtStart !== vaultSession()) {
      vaultState = new AccountVault({ file, server: () => settings.server, session: vaultSession, account: () => settings.account,
        vaultPolicy: () => settings.vaultPolicy ?? (settings.role === 'worker' ? 'none' : 'auto'), name: () => settings.name,
        api: vaultScope().api, keeper: localKeeper({ home }), log: line => console.log(line) })
    }
    return vaultState
  }
  const vault = () => {
    if (!guarded()) return localVault()
    const scope = JSON.stringify([settings.server, settings.account])
    if (guardState?.scope !== scope || guardState.session !== vaultSession()) {
      const bound = vaultScope()
      const target = new GuardVault({ origin: () => settings.server ? new URL(settings.server).origin : '', account: () => settings.account,
        name: () => settings.name, version: VERSION, session: vaultSession, auth: bound.auth,
        open: url => openInBrowser(url), log: line => console.log(line) })
      guardState = { scope, session: bound.current, vault: target }
      // Retain the local key unless this exact guard and login actually adopted it.
      if (bound.current && settings.account) void (async () => {
        try {
          const source = localVault()
          await source.ready()
          if (!source.isOpen() || guardState?.vault !== target) return
          const kept = source.readLocal(), key = await source.vaultKey()
          bound.check()
          if (guardState?.vault !== target) return
          const result = await target.adopt(key, kept.keyVersion ?? 1)
          bound.check()
          if (guardState?.vault !== target || result?.adopted !== true) return
          source.forget(); console.log('vault: the key moved to the vault guard')
        } catch (error) { console.warn(`vault: the key not moved to the vault guard (${error.code ?? error.message})`) }
      })()
    }
    return guardState.vault
  }
  /** The vault's items and the copies here they mirror: the account notebook and the 做法库, each merged both ways. */
  const VAULT_DOCS = [['notebook', () => conventions()], ['flows', () => flows()]]
  const scheduleVaultSync = (delayMs = 3_000) => { clearTimeout(vaultTimer); vaultTimer = setTimeout(() => void syncVault(), delayMs); vaultTimer.unref?.() }
  let rotationShown
  const handoffsShown = new Set()
  const syncVault = () => vaultSyncing ??= (async () => {
    if (!runtime || !settings.server || !settings.account) return
    // Not open here: only when this computer asked another for the key (askHandoff), whether it was handed over (with
    // the guard, it says).
    if (settings.vaultPolicy === 'none' || !settings.vaultPolicy && settings.role === 'worker') return
    const source = vault(), { check } = vaultScope()
    const current = () => { check(); if (source !== vault()) throw new Error('保险箱实例已切换') }
    // A computer that had the vault was removed: the person is told once, here, where it is open (the page makes the new key).
    try {
      await source.ready()
      current()
      if (!guarded() && !source.isOpen() && !source.readLocal()?.asked) return
      const status = await source.status()
      current()
      if (!status.open) return
      if (status.rotation && rotationShown !== status.rotation.requestedAt) {
        rotationShown = status.rotation.requestedAt
        showNotification('灵栖：保险箱要换一把新钥匙', '有打开过保险箱的电脑从账号里移除了。在灵栖设备窗口的「保险箱」页输一次账号密码，换一把新钥匙。')
      }
      for (const ask of status.handoffs ?? []) {
        if (handoffsShown.has(`${ask.id}:${ask.at}`)) continue
        handoffsShown.add(`${ask.id}:${ask.at}`)
        showNotification(`灵栖：${ask.name} 想打开保险箱`, `在灵栖设备窗口的「保险箱」页核对数字 ${ask.code}，和那台电脑上显示的一样再允许。`)
      }
      await vaultDevices.review()
      current()
    } catch (error) { if (error.code !== 'METHOD_NOT_FOUND') console.warn(`vault: ${error.code ?? error.message}`); return }
    for (const [id, local] of VAULT_DOCS) {
      try {
        current()
        const copy = local()
        // What the vault has merged into the copy here, and the copy here (merged) written back when it differs.
        await source.update(id, found => { current(); if (found) copy.merge(found); return copy.doc })
      } catch (error) { if (error.code !== 'VAULT_LOCKED') console.warn(`vault: ${id}: ${error.code ?? error.message}`) }
    }
  })().finally(() => { vaultSyncing = null })
  const firstVaultSync = setTimeout(() => void syncVault(), 30_000).unref()
  const periodicVaultSync = setInterval(() => void syncVault(), 2 * 60_000).unref()
  // Secrets in the vault (vault-secrets.js): an Agent uses one without getting it; its first use by each Agent waits
  // for the person on the web (secret.use), then holds until they take it back on the 保险箱 page.
  const localSecrets = new VaultSecrets({ vault: () => vault(), device: () => settings.name })
  const guardSecrets = new GuardSecrets(() => vault())
  /** The secrets as this computer has them: through the guard on a Mac that has one. */
  const vaultSecrets = new Proxy({}, { get: (_, name) => { const target = guarded() ? guardSecrets : localSecrets; const value = target[name]; return typeof value === 'function' ? value.bind(target) : value } })
  const secretUses = new SecretUses({ vault: () => vault(), device: () => settings.name, log: line => console.warn(line) })
  // The device list the person confirmed, in the vault (vault-devices.js): where it is open, only those connect.
  const vaultDevices = new VaultDevices({ vault: () => vault(), device: () => settings.name, vaultPolicy: () => settings.vaultPolicy ?? (settings.role === 'worker' ? 'none' : 'auto'), log: line => console.warn(line),
    notify: item => showNotification(`灵栖：${item.name} ${item.changed ? '换了身份' : '是新设备'}，等你确认`, `它要连你开着保险箱的电脑。在灵栖设备窗口的「保险箱」页核对数字 ${item.code} 后确认；不认识就去「设备与客户端」移除。`) })
  useVaultHooks({ devices: vaultDevices, vault: () => vault(), account: () => settings.account })
  const secretsAt = source => guarded() ? new GuardSecrets(() => source) : new VaultSecrets({ vault: () => source, device: () => settings.name })
  async function ownVaultAgent(peer, scope) {
    if (peerGrant(peer) || agentScopes.limited(peer.deviceId) || agentScopes.companyOnly(peer.deviceId)) return false
    const identity = await peerKind(peer.deviceId, peer.signal).catch(() => null)
    if (identity?.agent !== true || !identity.user || identity.enrollTokenId) return false
    const verified = await agentScopes.freshAllows(peer.deviceId, null)
    scope.check()
    return verified && !peer.signal?.aborted && !agentScopes.limited(peer.deviceId) && !agentScopes.companyOnly(peer.deviceId)
  }
  const readVaultSources = request => {
    if (SERVICE && !desktopSession()) throw new RpcError('NO_PERSON', '请先登录这台 Windows 电脑。')
    const person = desktopSession()?.session
    return Promise.resolve(asPerson('vaultImportSources', request, readImportSources)).then(result => {
      if (SERVICE && desktopSession()?.session !== person) throw new RpcError('NO_PERSON', 'Windows 登录会话发生变化，请重新提交。')
      return result
    })
  }
  const vaultProposals = vaultImportProposals({ vault, read: readVaultSources,
    notify: () => showNotification('灵栖保险箱有导入提案', '请在这台电脑的灵栖保险箱核对并决定是否导入。') })
  async function allowSecret(secrets, secret, { peer, agent, mode, owned, policy, what, scope }) {
    const signal = peer.signal
    signal?.throwIfAborted()
    const remember = allowsRememberedSecretUse(secret, owned)
    const grant = mode + ':' + peer.deviceId
    const blocked = () => Promise.all([secrets.revoked(secret.id, grant), secrets.revoked(secret.id, agent)])
      .then(flags => flags.some(Boolean), () => true)
    const unattended = remember && !!policy && allowsUnattended(secret, policy.unattended) && !await blocked()
    if (unattended) {
      return async latest => allowsUnattended(latest, (await secrets.approval()).unattended) && !await blocked()
    }
    const verify = () => secrets.granted(secret.id, grant)
    if (remember && await verify()) return verify
    const details = [what.slice(0, 400)]
    if (mode === 'run') details.push('这次命令及其子进程可以读取注入的凭据。')
    details.push(remember ? '同意后此 Agent 可继续用这个条目执行同类操作。在灵栖保险箱可以收回。' : '此次同意只用于当前操作。')
    await confirmStep({ kind: 'secret.use', title: `${agent} 想用保险箱里的「${secret.name}」`.slice(0, 120), signal, details })
    signal?.throwIfAborted()
    scope.check()
    if (!remember) return () => true
    await secrets.grant(secret.id, grant, 'account', { label: `${agent} · ${mode === 'run' ? '执行命令' : '发请求'}`, revision: secret.updatedAt })
    control.audit({ at: new Date().toISOString(), event: 'secret-granted', secret: secret.id, agent, mode })
    return verify
  }
  /** The vault as a KeePass file in the person's Downloads (vault-export.js), read back once to check it opens. */
  async function exportVault(password, accountPassword) {
    const source = vault(), scope = vaultScope(), account = settings.account
    const notebook = liveEntries(conventions().doc), flowList = liveFlows(flows().doc).map(entry => entry.flow)
    let bytes, secrets
    if (guarded()) {
      // Made by the guard (it checks the account password); the file comes back sealed by its own password.
      const made = await source.exportKeePass(password, accountPassword, notebook, flowList)
      bytes = Buffer.from(made.data, 'base64'); secrets = { length: made.secrets }
    } else {
      // The person, not an Agent working here: the file holds the secrets as they are.
      await source.confirmPerson({ password: accountPassword })
      secrets = Object.values((await new VaultSecrets({ vault: () => source }).doc()).secrets)
      bytes = await exportKeePass({ password, account, secrets, notebook, flows: flowList })
      const back = await readKeePass(bytes, password)
      if ((back.groups['秘密']?.length ?? 0) !== secrets.length) throw new Error('The KeePass file did not read back the same')
    }
    scope.check()
    if (source !== vault()) throw new Error('保险箱实例已切换，未写出文件')
    const saved = await asPerson('download', { name: `灵栖保险箱-${new Date().toISOString().slice(0, 10)}.kdbx`, data: Buffer.from(bytes).toString('base64') }, saveDownload)
    control.audit({ at: new Date().toISOString(), event: 'vault-exported', secrets: secrets.length })
    return { ...saved, secrets: secrets.length }
  }
  // Browser profiles of their own for Agents (agent-browsers.js): created by Agents or the person, started on demand.
  const privateVaultFile = join(home, 'browser-vault-profiles.json')
  const privateVaultProfiles = () => {
    try { return JSON.parse(readFileSync(privateVaultFile, 'utf8')).filter(id => /^agent-[\da-f]{6}$/.test(id)) } catch { return [] }
  }
  const proxyCredentials = async network => {
    const item = await vaultSecrets.find(network.secret)
    if (item.kind !== 'proxy' || !item.hosts.includes(new URL(network.url).hostname)) throw new Error('保险箱条目未绑定这个代理')
    const [username, password] = await Promise.all(['username', 'password'].map(field => vaultSecrets.browserField(item.id, field)))
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) throw new Error('代理条目缺少登录字段')
    return { username, password }
  }
  const proxyPool = new ProxyPool({ home, vault: () => vault(), device: () => settings.name, log: line => console.log(line) })
  const proxyGateway = new MihomoGateway({ home, pool: proxyPool, log: line => console.log(line) })
  const orphanCleanup = proxyGateway.cleanupOrphan().catch(err => console.warn(`mihomo-gateway: orphan cleanup failed (${err.message})`))
  const agentBrowsers = new AgentBrowsers({ home, token: () => browsers.token(), port: () => loopbackPort,
    connected: id => browsers.list().some(item => item.id === id), waitFor: (id, ms) => browsers.waitFor(id, ms),
    gracefulClose: id => browsers.call(id, 'link.close-windows', {}, null, { timeoutMs: 5_000 }),
    privateProfile: id => signins.has(id) || privateVaultProfiles().includes(id) || Boolean(agentBrowsers.find(id)?.network?.secret),
    probeProxy: network => probeBrowserProxy(network, remoteServer(), { credentials: proxyCredentials }),
    createRelay: async network => openSocksRelay(network.url, await proxyCredentials(network)),
    proxyGateway,
    install: desktopInstall, log: line => console.log(line) })
  void orphanCleanup
    .then(() => agentBrowsers.restoreRunningNetworks())
    .then(res => {
      if (res?.restored?.length) console.log(`browsers: restored ${res.restored.length} proxy lease(s) on startup`)
    })
    .catch(err => console.warn(`browsers: startup proxy restore failed (${err.message})`))
  const browserKeepalive = new BrowserKeepalive({
    profiles: agentBrowsers,
    callKeepalive: (browserId, params) => browsers.call(browserId, 'link.keepalive', params, null, { timeoutMs: 25_000 }),
    log: line => console.log(line),
  })
  browserKeepalive.start()
  const idleBrowserReaper = setInterval(() => { void agentBrowsers.reapIdle().catch(() => {}) }, 60_000)
  idleBrowserReaper.unref?.()
  const signinCall = (id, request) => browsers.call(id, 'link.cookies', request, null, { timeoutMs: 30_000 })
  const signins = new BrowserSignins({ file: () => join(home, 'browser-signins.json'),
    owner: () => settings.account && createHash('sha256').update(JSON.stringify([settings.server, settings.account])).digest('hex'),
    profiles: agentBrowsers, connected: () => browsers.list(), debugActive: id => agentBrowsers.debugActive(id),
    confirm: request => confirmStep(request),
    call: async (id, request) => {
      try { return await signinCall(id, request) } catch { throw new Error('浏览器未能复制或清除网站登录状态') }
    },
    audit: event => control.audit({ at: new Date().toISOString(), ...event }) })
  const servers = new Map([...connectors.connectors.values()].map(entry => [entry.type, mcpServer({
    name: `linxiq-${entry.type}`, version: VERSION, connector: entry.type,
    tools: () => entry.tools.values(),
    call: async (name, args, options) => labelled(await connectors.call(entry.type, name, args, options), settings.name),
  })]))
  let runtime, desktopLifetime = new AbortController()
  /** The service workbench here (services.js; made once the account's Remote is known, below). */
  let services, serviceAccess
  // Signed in to no account, this computer still reaches Remote, as a guest of its own (an identity in <home>/guest,
  // apart from any account's), for remote assistance: its device code, and connecting to others with theirs.
  let guest
  const remoteServer = () => settings.server ?? guest?.server
  const remoteHome = () => settings.server ? home : join(home, 'guest')
  const hostIdentities = () => new IdentityStore({ directory: serverStorageDirectory(join(remoteHome(), 'remote'), remoteServer(), 'host') })
  // Live view and takeover of the desktop, over the screen methods another DSH device answers.
  // The owner's "lock when remote control ends" (Windows): the person's session locks once the last remote view closes.
  const lockAfterRemote = () => {
    if (process.platform !== 'win32' || settings.lockAfterRemote !== true) return
    const child = desktopSpawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['user32.dll,LockWorkStation'], { stdio: 'ignore', windowsHide: true })
    child.on('error', error => console.warn(`lock after remote control: ${error.message}`))
    control.audit({ at: new Date().toISOString(), event: 'locked-after-remote-control' })
  }
  const screenHost = createScreenHost({ screens: connectors.screens, name: settings.name, filesAllowed: () => settings.connectors?.computer?.files === true, onRemoteEnded: () => lockAfterRemote(),
    onPower: ({ action, viewer, from }) => control.audit({ at: new Date().toISOString(), event: `power-${action}`, peer: viewer, ...(from ? { peerName: String(from) } : {}) }) })
  // The Agent's real (foreground) keyboard and mouse input holds the person's input back meanwhile; linxiq's canvas takes
  // none of it, so an Agent cannot answer for the person.
  const inputLock = new InputLock({ screens: connectors.screens })
  setForegroundGuard(run => coordinator.foreground(() => inputLock.hold(() => pages.deaf(run))))
  // A service install: the session host in the person's session starts what needs their desktop, and serves the tray.
  const sessions = SERVICE ? await createSessionLink({ linkFile: join(home, 'service', 'session-link.json'), log: line => console.log(line) }) : null
  if (sessions) useDesktopLauncher({ spawn: sessions.spawn, session: options => sessions.host(options), call: sessions.call })
  // A screen helper with its plugins loaded is started ahead when a viewer lists this computer or opens it, and let go
  // ten minutes after (screen-engine.js warmScreenStandby): not at start, holding a process and an encoder session.
  // What it opens for the person to keep (a browser window): the service starts it, outside the session host's job, so it
  // stays open when linxiq restarts (windows/service: home\service\launch). The service picks it up within 2 s.
  if (sessions) useKeptLauncher((file, args) => {
    const dir = join(home, 'service', 'launch'), name = `${Date.now()}-${randomUUID()}`
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}.tmp`), JSON.stringify({ file, args, at: Date.now() }))
    renameSync(join(dir, `${name}.tmp`), join(dir, `${name}.json`))
  })
  // The installer stops this service: the service runs it, outside the job it stops (windows/service).
  const install = SERVICE ? file => writeFileSync(join(home, 'service', 'install-request.json'), JSON.stringify({ file, at: Date.now() })) : undefined
  const updater = createUpdater({ home, version: VERSION, filesAllowed: () => settings.connectors?.computer?.files === true, ...(install ? { run: install } : {}) })
  // The Agents' links of this person's `linxiq mcp` processes, one per Agent (agent-links.js); not as the service.
  const agentLinks = SERVICE ? null : createAgentLinks({ baseHome, readSettings: file => readSettings(file), serverRequest, serviceCall: controllerServiceCall,
    createLink: async ({ home: agentHome, server, name, agent }) => {
      await reachServer(server)
      const link = new LinkController({ home: agentHome, server, name: name ?? hostname(), logger: quietLogger(), connectionSource: linkConnectionSource(agent) })
      await link.start()
      return link
    } })
  // The Agents linxiq runs on this computer for another Agent, a script or a workbench (agent-runtime/): kept by a process
  // of their own, as the person (a service install starts it in their session, with their sign-ins; it ends with linxiq there).
  const keeperFile = join(dirname(process.argv[1]), 'linxiq-agent-keeper.mjs')
  const pluginBuiltinKeys = createDistribution().builtinKeys
  const allowedAgents = createAllowedAgents({ home, audit: entry => control.audit(entry) })
  const agentRuntime = !existsSync(keeperFile) ? null : createAgentRuntime({ version: VERSION, keeperFile, allowed: allowedAgents, each: () => devicePolicy.value('command.each') === 'confirm', trusting: () => settings.connectors?.computer?.exec === true,
    pluginContext: () => {
      const account = settings.account ?? runtime?.hostStatus().account
      if (!settings.server || !account || !hostId || !runtime || runtime.hostStatus().accountRequired) return undefined
      return {
        pluginScope: createHash('sha256').update(JSON.stringify([settings.server, account, hostId])).digest('hex'),
        builtinKeys: pluginBuiltinKeys,
      }
    },
    home: !SERVICE ? baseHome : () => {
      const person = desktopSession()?.localAppData
      if (!person) throw Object.assign(new Error('现在没有人登录这台 Windows，不能启动 Agent'), { code: 'NO_PERSON' })
      return join(person, 'linxiq')
    },
    ...(SERVICE ? { launch: personal => desktopSpawn(process.execPath, [keeperFile, personal], { stdio: 'ignore', detached: true, person: true }).on('error', error => console.warn(`agents: ${error.message}`)) } : {}),
    limit: () => settings.agentRuntime?.limit, device: settings.name || defaultName(), log: line => console.log(line), confirm: step => confirmStep(step), record: line => control.audit(line) })
  // Authenticated peer channels on this device host, keyed by connectionId, for E2E resource push delivery.
  const peerSenders = new Map()
  /** What each connection is told by (link.terminal), also one of an assistance or an organization's member. */
  const terminalSenders = new Map()
  const eventFrame = (event, data) => ({ v: 1, id: randomUUID(), type: 'event', timestamp: Date.now(), payload: { event, data } })
  /**
   * What this computer offers changed: said to the Agents connected now (local-mcp.js computerChanged), so that none has
   * to look again and again. `ability`: what an Agent needs for it to concern it.
   */
  function announceTools(ability) {
    for (const { deviceId, send } of peerSenders.values()) {
      try { control.check({ deviceId }); if (ability && !agentScopes.allows(deviceId, ability)) continue } catch { continue }
      void Promise.resolve(send(eventFrame('link.tools', {}))).catch(() => {})
    }
  }
  const control = new OwnerControl({ home, version: VERSION, settings, writeSettings, runtime: () => runtime, screens: connectors.screens, views: () => screenHost.views(), inputLock,
    problems: localProblems, installDrivers: installDriversHere, ...(agentLinks ? { agentLink: agentLinks.handle, agentLinkWatch: agentLinks.watch } : {}), ...(agentRuntime ? { agentRuntime: agentRuntime.handle, allowedAgents } : {}), refreshProof: createRefreshProver(home),
    authorizeSwitches: changeToolPermissions,
    onSwitches(switches) { connectors.switches(switches); announceTools(); if (!switches.exec) terminals.endAll(); if (!switches.files) screenHost.restrictOrganizationFiles() },
    secureDesktop: secureSwitch, ...(sessions ? { publicPipe: SESSION_CONTROL_PIPE } : {}), onCloseDesktopViews: reason => {
    desktopLifetime.abort(); desktopLifetime = new AbortController()
    screenHost.closeDesktopViews(reason)
    terminals.endAll()
  } })
  /** The terminals here that the person opened from another of their computers (link.terminal). */
  const terminals = createTerminals({ log: line => console.log(line), told: (event, { deviceId }) =>
    control.audit({ at: new Date().toISOString(), event: `terminal-${event}`, peer: deviceId, peerName: control.peerName(deviceId) }) })
  control.terminals = terminals
  // Devices of one account trust each other: people and Agents may operate this computer without an account switch.
  // The Remote server still says whether a peer is an Agent, for the human-only task interaction below.
  async function peerKind(peerId, signal) {
    if (!remoteServer() || !runtime) throw new Error('请先登录 Linxiq 账号')
    return readPeerKind(remoteServer(), await runtime.hostAccessToken(), { clientId: peerId, signal })
  }
  control.coordinator = coordinator
  // 账号记事本 for linxiq's window (conventionsSave, conventionsDecide: the person's own), `linxiq conventions` and the
  // Agents here (conventions.js). Over the control pipe (control.js) a change is only a proposal and nothing is decided:
  // an Agent can call that pipe too.
  control.conventions = {
    conventions: () => {
      const current = conventions(), doc = current.doc
      return { entries: liveEntries(doc).map(({ id, scope, text, updatedAt, by, approval }) => ({ id, scope, text, updatedAt, by: by ?? approval?.device })),
        proposals: Object.values(doc.proposals).sort((a, b) => b.at - a.at), canApprove: true, platform: process.platform, computer: settings.name }
    },
    conventionsSave: async ({ id, scope, text, remove } = {}) => {
      const entry = await conventions().apply({ id, scope, text, remove: remove === true })
      control.audit({ at: new Date().toISOString(), event: remove ? 'convention-removed' : 'convention-saved', id: entry.id })
      return entry
    },
    conventionsDecide: async ({ id, approve } = {}) => {
      proposalAsks.get(String(id ?? ''))?.abort()
      const decided = await conventions().decide(String(id ?? ''), approve === true)
      control.audit({ at: new Date().toISOString(), event: `convention-proposal-${decided.outcome}`, proposal: id })
      return decided
    },
    /** An Agent on this computer (or `linxiq conventions add`) proposes: recorded, and the person is asked on the account now. */
    conventionsPropose: async ({ change, reason, by } = {}) => {
      const proposal = conventions().propose({ change, reason, by: `${settings.name} 上的 ${by || 'Agent'}`, from: settings.name })
      control.audit({ at: new Date().toISOString(), event: 'convention-proposed', proposal: proposal.id, by: proposal.by })
      askProposal(proposal)
      return { outcome: 'pending', proposal, note: '已推给本人确认：本人在浏览器打开的网页「权限」里同意后生效' }
    },
  }
  const ownerAllows = peer => {
    try { control.check(peer) } catch (error) {
      if (error.code === 'PAUSED') throw new RpcError('PAUSED', '本机已暂停设备接入。')
      throw new RpcError(error.code, `The owner of this computer disconnected you; refused until ${new Date(error.until).toISOString()}.`)
    }
  }
  const toRpcError = error => {
    if (error?.code === 'PAUSED') return new RpcError('PAUSED', '本机已暂停设备接入。恢复接入后才可再次连接。')
    if (error?.code === 'DISCONNECTED_BY_OWNER') return new RpcError('DISCONNECTED_BY_OWNER', `The owner of this computer disconnected you; calls are refused until ${new Date(error.until).toISOString()}. Do not retry before then.`)
    if (error?.code === 'ENDED_BY_OWNER') return new RpcError('ENDED_BY_OWNER', `${error.by ? `${error.by} (from its screen dock)` : 'The person at this computer (终止远控 on the screen)'} ended your remote control at ${new Date(error.at).toISOString()}; this call was not run. Tell your user, and do not continue on this computer unless they ask you to. Calls work again from the next one.`)
    return error
  }
  const peerOf = peer => ({ deviceId: peer.deviceId, connectionId: peer.connectionId, name: control.peerName(peer.deviceId) })
  // Browser and desktop hand over (browser-desktop.js): the desktop driver's windows of a browser, and what was said.
  const listWindows = app => connectors.call('computer', 'computer', { action: 'list_windows', args: { app } })
  const hinted = new Set()
  const isBrowserPid = browserPids(() => connectors.call('computer', 'computer', { action: 'list_windows', args: {} }))
  // linxiq's own windows (device window, tray, pages, remote view) take no remote input (own-ui.js).
  const ownUiBlocked = ownUiGuard(() => connectors.call('computer', 'computer', { action: 'list_windows', args: {} }), { owns: pages.owns, canvas: pages.canvas })
  const refused = (message, text) => ({ message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ success: false, error: text }) }], isError: true } } })
  /** linxiq's own pages (protected.js): refused to an Agent's browser session, by the runtime as by the extension. */
  const ownPage = message => ({ message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode: 'LINXIQ_OWN_UI',
    error: '这是灵栖自己的页面（账号、设备、授权），只能由本人操作；没有执行。This is a page of linxiq itself: only the person operates it; nothing was done.' }) }], isError: true } } })
  /** The page each browser session's tab showed last (browser:session → address), from the browser's answers. */
  const sessionPages = new Map()
  const rememberPages = (browser, reply, key) => {
    let body
    try { body = JSON.parse(reply?.message?.result?.content?.find(item => item.type === 'text')?.text ?? 'null') } catch { return }
    if (!body || typeof body !== 'object') return
    if (key && typeof body.page?.url === 'string') sessionPages.set(key, body.page.url)
    for (const tab of Array.isArray(body.tabs) ? body.tabs : []) if (typeof tab?.session === 'string' && typeof tab.url === 'string') sessionPages.set(`${browser}:${tab.session}`, tab.url)
    if (sessionPages.size > 512) sessionPages.delete(sessionPages.keys().next().value)
  }
  const fromBrowser = error => error instanceof BrowserError ? new RpcError(error.code, error.message) : error
  /**
   * The step of a terminal or files call, for the person here (the HUD, the tray): what runs, which file. The
   * desktop's and the browser's steps are named from their actions (step-label.js).
   */
  const toolLabel = (tool, args) => {
    if (tool === 'command') {
      const text = (Array.isArray(args.command) ? args.command.join(' ') : String(args.command ?? '')).replace(/\s+/g, ' ').trim()
      return text ? `运行命令 · ${text.slice(0, 60)}` : '运行命令'
    }
    if (tool === 'files') {
      const verb = { read: '读取文件', write: '写入文件', list: '查看文件夹', stat: '查看文件', mkdir: '新建文件夹', 'put-begin': '接收文件', put: '接收文件', 'put-end': '接收文件', 'put-drop': '停止接收文件', get: '发出文件', sha256: '发出文件' }[args.action] ?? '访问文件'
      const name = String(args.path ?? '').split(/[\\/]/).filter(Boolean).pop()
      const chunk = Number.isSafeInteger(args.length) ? args.length : typeof args.data === 'string' ? Math.floor(args.data.replace(/=+$/, '').length * 3 / 4) : 0
      const share = Number.isSafeInteger(args.offset) && args.size > 0 ? `（${Math.min(100, Math.round((args.offset + chunk) / args.size * 100))}%）` : ''
      return name ? `${verb} · ${name.slice(0, 60)}${share}` : verb
    }
    if (tool === 'note') return '放一张便签'
    if (tool === 'canvas') return args.say ? '在讨论里说话' : args.id === 'discussion' ? '在讨论里听你说' : args.close ? '收起画的东西' : args.free ? '在屏幕上画' : args.steps ? '一步步教' : args.card || args.text ? '放一张卡片' : args.draw ? '在屏幕上标注' : '查看画布'
    return undefined
  }
  /**
   * One tool call of an operator (coordinator.js): who it is, what this step does and where, its turn for what it
   * needs, and a note about the other operators here when that changed. Other MCP messages pass as they are.
   */
  async function operated(peer, message, target, run) {
    if (message?.method !== 'tools/call') return run()
    const meta = message.params?._meta ?? {}
    const op = coordinator.operator(peer, control.peerName(peer.deviceId), meta['linxiq.com/operator'])
    const label = toolLabel(message.params?.name, message.params?.arguments ?? {})
      ?? (typeof meta['linxiq.com/step']?.label === 'string' && meta['linxiq.com/step'].label ? meta['linxiq.com/step'].label : stepLabel(message.params?.arguments ?? {}))
    return coordinator.run(op, async () => {
      coordinator.begin(op, { label, target })
      pet.notice(op)
      let ok = false
      try {
        const reply = await run(op)
        ok = !reply?.message?.error && reply?.message?.result?.isError !== true
        const note = coordinator.othersNote(op)
        if (note && Array.isArray(reply?.message?.result?.content)) reply.message.result.content.push({ type: 'text', text: `[linxiq] ${note}` })
        // Answers on the canvas that came while it was not waiting for them (canvas.js).
        const heard = canvas?.news(op)
        if (heard && Array.isArray(reply?.message?.result?.content)) reply.message.result.content.push({ type: 'text', text: `[linxiq] ${heard}` })
        return reply
      } catch (error) {
        // Not its turn after waiting: a tool result that says who holds what, not a failure of the link.
        if (error instanceof CoordinationError) return { message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: error.message }], isError: true } } }
        throw error
      } finally { coordinator.end(op, ok) }
    })
  }
  /**
   * A browser session's screen through this computer (live view and takeover of its tab): opened by its source
   * browser:<id>/<session>, then named by the view; the browser answers with its own methods
   * (products/linxiq-browser/src/screen.js). Undefined when the request is not about a browser.
   */
  async function browserScreen(name, request, peer) {
    const owner = typeof request?.viewId === 'string' ? browsers.views.get(request.viewId) : undefined
    const match = typeof request?.source === 'string' ? BROWSER_SCREEN.exec(request.source) : null
    if (!owner && !match && name !== 'screenSessions' && name !== 'screenStart') return undefined
    if (peerGrant(peer)) throw new RpcError('PERMISSION_DENIED', deniedText(peerGrant(peer)))
    const call = (id, method, sent) => browsers.call(id, `deviceTools/${method}`, { request: sent }, peerOf(peer)).catch(error => { throw fromBrowser(error) })
    if (name === 'screenSessions') {
      const lists = await Promise.all(browsers.list().map(async browser => (await call(browser.id, 'screenSessions', {}).catch(() => []))
        .map(item => ({ ...item, source: `browser:${browser.id}/${item.session}`, browser: browser.id, browserName: browser.name }))))
      return lists.flat()
    }
    if (name === 'screenStart') {
      const id = typeof request?.browser === 'string' && request.browser ? request.browser : browsers.list()[0]?.id
      if (!id) throw new RpcError('BROWSER_NOT_CONNECTED', 'No browser with the linxiq extension is connected to this computer')
      const { browser: _browser, ...rest } = request ?? {}
      const started = await call(id, 'screenStart', rest)
      return { ...started, source: `browser:${id}/${started.session}`, browser: id }
    }
    if (match) {
      const [, id, session] = match
      const opened = await call(id, name, { ...request, source: `browser:${session}` })
      if (name === 'screenOpen' && opened?.id) browsers.views.set(opened.id, id)
      const browserName = browsers.list().find(item => item.id === id)?.name ?? id
      return { ...opened, ...(opened?.source ? { source: request.source } : {}), ...(name === 'screenOpen' ? { name: `${settings.name} · ${browserName} · ${session}`, browser: id } : {}) }
    }
    const result = await call(owner, name, request)
    if (name === 'screenClose') browsers.views.delete(request.viewId)
    return result
  }
  const screenMethods = Object.fromEntries(Object.entries(screenHost.methods).map(([name, handler]) => [`deviceTools/${name}`,
    // Closing and keepalives always work; opening, video, input and takeover need the owner's consent.
    async (params, peer) => {
      let request = params?.request
      const grant = peerGrant(peer), permissions = grant?.permissions
      if (permissions) {
        if (!FOREIGN_SCREEN_METHODS.has(name)
          || (permissions.mode !== 'control' && (name === 'screenInputOpen' || (name === 'screenHolder' && request?.action === 'take')))) {
          throw new RpcError('PERMISSION_DENIED', deniedText(grant))
        }
        if (name !== 'screenOpen' && name !== 'screenRtcFeatures') screenHost.assertView(request?.viewId, peer.connectionId)
        if (name === 'screenHolder' && request?.action === 'take') request = { ...request, from: control.peerName(peer.deviceId) }
      }
      if (!['screenClose', 'screenRtcClose', 'screenKeepalive', 'screenRtcKeepalive'].includes(name)) ownerAllows(peer)
      // A browser session's screen goes to that browser.
      const lifetime = desktopLifetime.signal
      const routed = await browserScreen(name, request, peer)
      if (routed !== undefined) return routed
      // The viewer sees why (a view that expired), not a generic failure.
      try {
        // A desktop view opened after an earlier stop starts a new viewing session.
        // Old requests still resolving their route cannot recreate the HUD.
        if (name === 'screenOpen') {
          lifetime.throwIfAborted()
          const opened = handler(request, peer)
          control.setDesktopEnded(false)
          return opened
        }
        const result = await handler(request, peer)
        if (permissions && name === 'screenFrame') return { ...result, control: false }
        if (permissions && name === 'screenHolder') {
          const { holder, version, arbitrated, viewer, human, agent } = result
          return { holder, version, arbitrated, viewer, ...(human?.viewer === viewer ? { human: { viewer } } : {}), ...(agent?.active ? { agent: { active: true } } : {}) }
        }
        return result
      } catch (error) { throw error instanceof RpcError ? error : new RpcError('SCREEN_FAILED', String(error?.message ?? error)) }
    }]))
  // The account's other computers, opened from here (viewer.js) with this computer's controller role.
  let desktopLink, hostId
  const desktopController = () => {
    if (!remoteServer()) return Promise.reject(new Error('请先登录 Remote'))
    desktopLink ??= (async () => {
      await reachServer(remoteServer())
      const link = new LinkController({ home: remoteHome(), server: remoteServer(), name: settings.name || defaultName(), logger })
      await link.start()
      return link
    })().catch(error => { desktopLink = undefined; throw error })
    return desktopLink
  }
  const desktopRecents = createDesktopRecents(home, () => hostId, line => console.warn(line))
  const viewer = createDesktopViewer({ controller: desktopController, name: settings.name, self: () => hostId, log: line => console.log(line),
    recent: desktopRecents.get, onPresented: desktopRecents.record, localAddresses: iceAddresses })
  /** The discussions with those this computer helps (assist-talks.js), kept here by the canvas. */
  const talks = canvas && createAssistTalks({ link: desktopController, helping: (grant, relay) => canvas.discussions.helping(grant, relay), busy: deviceId => Boolean(viewer.session(deviceId)), log: line => console.log(line) })
  const terminalWindow = createTerminalWindow({ pages, link: { ...viewer.terminals, allow: (deviceId, waitMs) => talks?.ask(deviceId, { add: 'commands', person: calledHere(), waitMs }, waitMs + 15_000) }, file: terminalPage, log: line => console.log(line) })
  control.typing = () => terminalWindow.typing()
  // While an Agent's real mouse and keyboard input is under way, a terminal open here hears nothing of it.
  const deafPages = pages.deaf
  pages.deaf = async run => { terminalWindow.deaf(true); try { return await deafPages(run) } finally { setTimeout(() => terminalWindow.deaf(false), 150) } }
  let accountPage, browsersPage, agentsPage
  const conventionsPage = createConventionsPage({ view: () => control.conventions.conventions(), save: request => control.conventions.conventionsSave(request),
    approvals: () => openAccessCenter(), log: line => console.log(line) })
  // 做法库 (flows-window.js): what is in it, for the person; removing a flow or a site note is theirs, at once.
  const flowsPage = createFlowsPage({
    view: () => {
      const doc = flows().doc
      return { computer: settings.name,
        flows: liveFlows(doc).map(({ id, flow, version, updatedAt, by, stepApprovals, history }) => ({ id, name: flow.name, ...(flow.description ? { description: flow.description } : {}), sites: flow.sites,
          guide: guidePreview(flow.guide), params: flow.params, steps: flow.steps.map(describeStep), version, updatedAt, by,
          history: history?.map(item => item.version),
          stats: flowStats(doc, id, version),
          allowedSteps: Object.entries(stepApprovals ?? {}).filter(([, grant]) => grant.allowed).map(([step]) => Number(step)) })),
        sites: Object.values(doc.sites).filter(site => site.notes.length || site.pace).sort((a, b) => a.host.localeCompare(b.host)),
        proposals: Object.values(doc.proposals).sort((a, b) => b.at - a.at).map(item => ({ id: item.id, by: item.by, kind: item.change.kind, name: item.change.flow?.name ?? '', reason: item.reason })) }
    },
    remove: id => {
      const entry = flows().apply({ id, remove: true })
      control.audit({ at: new Date().toISOString(), event: 'flow-removed', id: entry.id })
      return entry
    },
    revoke: (id, version, updatedAt, step) => {
      const library = flows(), entry = library.find(id)
      if (!entry || entry.version !== version || entry.updatedAt !== updatedAt) throw new Error('做法版本已更新')
      library.setStepApproval(entry, step, false)
      control.audit({ at: new Date().toISOString(), event: 'flow-step-revoked', id, version, step,
        target: `${entry.flow.name.slice(0, 80)} · 第 ${version} 版 · 第 ${step} 步` })
    },
    restore: (id, version, updatedAt) => {
      const entry = flows().restoreHere(id, version, updatedAt)
      control.audit({ at: new Date().toISOString(), event: 'flow-restored', id, version: entry.version })
      return entry
    },
    forget: (host, note) => flows().remember({ host, forget: note ?? '', ...(note === undefined ? { pace: null } : {}) }),
    approvals: () => openAccessCenter(), log: line => console.log(line) })
  // 保险箱 (vault-window.js): the person opens the account's vault here, or opens it on this computer.
  // The Mac's vault guard, installed or removed by the person (macOS asks for the administrator password).
  const runningApp = process.platform === 'darwin' && /\.app\/Contents\/Resources$/.test(dirname(process.argv[1] ?? '')) ? resolve(dirname(process.argv[1]), '..', '..') : undefined
  const guardPage = runningApp ? {
    installed: () => guardInstalled(),
    install: async () => {
      await asAdministrator(installScript({ app: runningApp, uid: process.getuid() }), '灵栖要安装保险箱小帮手，替你保管保险箱钥匙。')
      for (let waited = 0; waited < 20_000 && !existsSync(GUARD_SOCKET); waited += 500) await new Promise(resolve => setTimeout(resolve, 500))
      if (!existsSync(GUARD_SOCKET)) throw Object.assign(new Error('小帮手装好了但没有启动：看 /Library/Logs/linxiq-vault-guard.log'), { code: 'GUARD_INSTALL_FAILED' })
      await vault().status()
      control.audit({ at: new Date().toISOString(), event: 'vault-guard-installed' })
    },
    remove: async () => {
      await asAdministrator(removeScript(), '灵栖要卸载保险箱小帮手。')
      guardState = undefined
      control.audit({ at: new Date().toISOString(), event: 'vault-guard-removed' })
    },
  } : undefined
  const vaultPage = createVaultPage({ vault: () => vault(), secrets: vaultSecrets, secretsAt, proposals: vaultProposals,
    chooseImport: () => {
      if (SERVICE && !desktopSession()) throw new RpcError('NO_PERSON', '请先登录这台 Windows 电脑。')
      return asPerson('vaultImportFile', {}, pickVaultImportFile)
    }, uses: secretUses, devices: vaultDevices, exportVault, guard: guardPage, confirm: step => confirmStep(step),
    ownCode: async () => deviceCode((await hostIdentities().loadOrCreate(settings.name || defaultName())).publicKey), openUrl: url => openInBrowser(url), synced: () => scheduleVaultSync(500), log: line => console.log(line) })
  const proxiesPage = createProxiesPage({ pool: proxyPool, gateway: proxyGateway, log: line => console.log(line) })
  // SSH public keys (ssh-deploy.js): this computer's own key, deployed to a server with the password the person types
  // in linxiq's 部署公钥 page, here or on another of their computers (it comes over the end-to-end link, link.ssh).
  // As the person (the session host on a Windows service install): the key and ~/.ssh are theirs. linxiq is not in the
  // way afterwards: the computer's own ssh reaches the server.
  const sshHere = request => SERVICE && !desktopSession()
    ? Promise.reject(Object.assign(new Error('这台电脑上现在没有人登录 Windows，部署要在本人的会话里做'), { code: 'NO_PERSON' }))
    : asPerson('ssh', request, sshOperation)
  const sshLocally = async ({ action, host, port, user, password, name } = {}) => {
    if (action === 'publicKey') return sshHere({ op: 'publicKey', device: settings.name })
    const done = await sshHere({ op: 'deploy', host, port, user, password, ...(name ? { name } : {}), device: settings.name })
    control.audit({ at: new Date().toISOString(), event: 'ssh-key-deployed', target: `${user}@${host}:${port ?? 22}`, added: done.added === true })
    return done
  }
  /** One of the account's computers (this one, or over its link): link.ssh there. */
  const deviceSsh = async (deviceId, params) => {
    if (deviceId === hostId) return sshLocally(params)
    const link = await desktopController()
    return (await link.connect(deviceId)).client.rpc('link.ssh', params, undefined, { timeoutMs: 90_000 })
  }
  /** What Agents asked to have deployed (sshDeployRequest): shown in the 部署公钥 page; settled once it is done. */
  const sshRequests = new Map()
  const sshSettle = (deviceId, target, done) => {
    for (const [id, item] of sshRequests) {
      if (item.prefill.device !== deviceId || item.prefill.host !== String(target.host ?? '').trim() || Number(item.prefill.port) !== Number(target.port ?? 22)
        || item.prefill.user !== String(target.user ?? '').trim()) continue
      clearTimeout(item.timer); sshRequests.delete(id); item.resolve({ deployed: true, ...done })
    }
  }
  /** The account's computers with linxiq, for the page (this one first). */
  const sshComputers = async () => {
    const listed = await (await desktopController()).devices({ describe: true })
    return listed.filter(device => device.describe?.product === 'linxiq' && device.online !== false)
      .map(device => ({ deviceId: device.deviceId, name: device.name, platform: device.describe?.platform ?? device.platform, self: device.deviceId === hostId }))
      .sort((a, b) => Number(b.self) - Number(a.self) || String(a.name).localeCompare(String(b.name)))
  }
  /** 添加电脑 (add-window.js): a code for a computer to join the account by. */
  const addPage = createAddPage({ site: () => settings.server, log: line => console.log(line), computers: () => viewer.peers({ background: true }),
    make: async what => {
      const server = settings.server, connection = runtime, signal = desktopLifetime.signal
      if (!server || !connection) throw Object.assign(new Error('not signed in'), { code: 'NOT_SIGNED_IN' })
      const request = async (method, path, body) => {
        const token = await connection.hostAccessToken()
        if (connection !== runtime || server !== settings.server || signal.aborted) throw new Error('账号连接已变化，请重试')
        const response = await fetch(new URL(path, server), { method, redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          headers: { authorization: `Bearer ${token}`, 'x-linxiq-ui': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
        const answer = await response.json().catch(() => ({}))
        if (!response.ok) throw Object.assign(new Error(answer?.error?.message ?? `HTTP ${response.status}`), {
          code: response.status === 404 ? (method === 'POST' ? 'METHOD_NOT_FOUND' : 'CONFIRMATION_NOT_FOUND') : answer?.error?.code,
        })
        return answer
      }
      const answer = await awaitDeviceApproval(await request('POST', '/api/v1/device/join-codes', what), request, { signal })
      if (connection !== runtime || server !== settings.server || signal.aborted) throw new Error('账号连接已变化，请重试')
      if (typeof answer?.code !== 'string' || !/^[a-z0-9]{5}(?:-[a-z0-9]{5}){4}$/i.test(answer.code) || !Number.isFinite(answer.expiresAt)) {
        throw new Error('Remote 没有返回有效的加入码')
      }
      return answer
    } })
  const sshPage = createSshPage({ computers: sshComputers, publicKey: device => deviceSsh(device, { action: 'publicKey' }),
    deploy: async (device, request) => {
      const { request: _asked, ...target } = request
      const done = await deviceSsh(device, { action: 'deploy', ...target })
      sshSettle(device, target, done)
      return done
    },
    prefill: () => [...sshRequests.values()].at(-1)?.prefill ?? null, log: line => console.log(line) })
  /**
   * An Agent here asks for a computer's key to be deployed (link_ssh deploy, over the control pipe): the 部署公钥 page
   * opens here filled in, with a notification; the person types the password (or closes it). Waits up to 3 minutes.
   */
  control.sshDeployRequest = async ({ device, host, port = 22, user, name, by, reason } = {}) => {
    const computers = await sshComputers()
    const computer = computers.find(item => item.deviceId === device || item.name === device) ?? (device ? null : computers.find(item => item.self))
    if (!computer) throw Object.assign(new Error(`账号里没有在线的电脑 ${device ?? ''}`.trim()), { code: 'NOT_FOUND' })
    const id = randomUUID()
    const prefill = { request: id, device: computer.deviceId, deviceName: computer.name, host: String(host ?? '').trim(), port: Number(port) || 22, user: String(user ?? '').trim(),
      ...(name ? { name: String(name).trim() } : {}), by: String(by ?? 'Agent').slice(0, 80), ...(reason ? { reason: String(reason).slice(0, 300) } : {}) }
    const answer = new Promise(resolve => {
      const timer = setTimeout(() => { sshRequests.delete(id); resolve({ deployed: false }) }, 180_000)
      sshRequests.set(id, { prefill, resolve, timer })
    })
    showNotification('灵栖：请输入服务器密码', `${prefill.by} 想把 ${computer.name} 的公钥部署到 ${prefill.user}@${prefill.host}，在打开的「部署公钥」里输入密码`)
    if (!LAB) void desktopWindow.show('ssh').catch(error => console.warn(`ssh: could not open 部署公钥: ${error.message}`))
    return answer
  }
  const serviceSharing = createServiceSharing({ server: () => settings.server,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote，请稍后再试')) })
  let toolPermissionRevision = -1, toolPermissionLease
  function resetToolPermissions() {
    clearTimeout(toolPermissionLease)
    toolPermissionRevision = -1
    control.setComputerSwitches(closedPermissions)
  }
  function applyToolPermissions(current, permissions) {
    if (current !== runtime || !settings.server) return
    if (typeof permissions.exec !== 'boolean' || typeof permissions.files !== 'boolean'
      || !Number.isSafeInteger(permissions.revision) || permissions.revision < toolPermissionRevision) return
    toolPermissionRevision = permissions.revision
    control.setComputerSwitches(permissions)
    void serviceSharing.change('/api/v1/device/tool-permissions/applied', 'POST', { exec: permissions.exec, files: permissions.files, revision: permissions.revision }).catch(() => {})
    clearTimeout(toolPermissionLease)
    toolPermissionLease = setTimeout(() => control.setComputerSwitches(closedPermissions), 65_000).unref()
  }
  function refreshToolPermissions(current = runtime) {
    if (!current || !settings.server) return
    void serviceSharing.toolPermissions().then(permissions => applyToolPermissions(current, permissions), () => {})
  }
  async function changeToolPermissions(patch, desktop) {
    const current = runtime
    if (!current || !settings.server) throw new Error('请先登录灵栖再调整远程权限')
    const screen = connectors.screens?.status('local', 'desktop')
    const ownerHolds = screen?.holder === 'human' && screen.human?.viewer === 'owner:local'
    if (screen && !ownerHolds && (screen.agent.active || screen.agent.running || (screen.holder === 'human' && screen.human?.viewer !== 'owner:local')))
      throw new Error('这台电脑正在被远程控制，暂时不能修改权限')
    const session = migrationSession()
    const path = '/api/v1/device/tool-permissions'
    const permissions = desktop ? await serviceSharing.change(path, 'PUT', patch, () => current === runtime)
      : await residentRemote(path, patch, session.signal, session.current, 'PUT')
    if (current !== runtime) throw new Error('账号连接已更换，请重试')
    applyToolPermissions(current, permissions)
  }
  setInterval(refreshToolPermissions, 20_000).unref()
  // The account's devices and clients, organizations and signup invites, read with this computer's own credentials;
  // a change asks for the account password once (account-manage.js).
  const accountManage = createAccountManage({
    server: () => settings.server, account: () => settings.account ?? runtime?.hostStatus().account, self: () => hostId,
    deviceToken: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote，请稍后再试')),
    log: line => console.log(line), open: url => openInBrowser(url), sharing: serviceSharing,
  })
  control.invitesAvailable = () => accountManage.invitesAvailable()
  control.servicesAvailable = () => accountManage.servicesAvailable()
  // The account's activity (activity-upload.js): this computer's tool calls and its owner's events (control.js audit
  // lines), and its services' calls counted per minute, sent to the Server in batches.
  const activityUpload = createActivityUpload({ server: () => runtime && settings.server && !runtime.hostStatus().accountRequired ? remoteServer() : undefined,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote')), log: line => console.log(line) })
  const serviceCalls = createCallCounter(item => activityUpload.add(item))
  control.onAudit = record => activityUpload.add(record)
  // What the person narrowed the account's Agents to (agent-scopes.js): checked here for every call of theirs.
  const agentScopes = createAgentScopes({ home, server: () => runtime && settings.server ? remoteServer() : undefined,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote')), log: line => console.log(line) })
  // This computer enforces the Remote policy and waits for the person's answer on the web.
  const devicePolicy = createDevicePolicy({ home, server: () => runtime && settings.server ? remoteServer() : undefined,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote')), log: line => console.log(line) })
  const openAccessCenter = createAccessCenter({
    account: () => {
      const connection = runtime, server = settings.server
      if (!connection || !server || settings.pendingLogout || accountBusy || stopping) return undefined
      const status = connection.hostStatus()
      if (!status.accountRequired) return { server, account: settings.account ?? status.account, connection }
    },
    read: ({ server, connection }, method, path) => createServiceSharing({ server: () => server, token: () => connection.hostAccessToken() }).change(path, method),
    open: url => { if (!LAB) openInBrowser(url) },
  })
  // The person allows it in a browser, signed in to linxiq (the only way since 2026-12-14), and hears of it by email
  // only: no notification here (this computer is often not where they are), no browser opened on it.
  const confirmStep = createConfirm({ server: () => runtime && settings.server ? remoteServer() : undefined,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote')), log: line => console.log(line) })
  control.devicePolicy = devicePolicy
  control.confirmStep = confirmStep
  async function directOperation(peer, ability, kind) {
    const connection = runtime, host = hostId, server = settings.server
    if (!connection || !server || settings.pendingLogout || !host || peerGrant(peer)) return false
    const permitted = await directOwnerOperation({ server, host, peer, ability, read: peerKind,
      current: () => runtime === connection && host === hostId && settings.server === server &&
        !settings.pendingLogout && !connection.hostStatus().accountRequired &&
        !agentScopes.companyOnly(peer.deviceId) && agentScopes.allows(peer.deviceId, ability) })
    if (!permitted) return false
    ownerAllows(peer)
    control.audit({ at: new Date().toISOString(), event: 'owner-operation', peer: peer.deviceId,
      peerName: control.peerName(peer.deviceId), action: kind })
    return true
  }
  /**
   * A controller as the person knows it, for what they are asked to allow: what they call it and where it is
   * (小木（Mac 上的 Claude Code）), as the Server says it, never what it says of itself.
   */
  const whoAsks = async peerId => {
    const kind = await peerKind(peerId).catch(() => undefined)
    return String(kind?.label ?? kind?.name ?? control.peerName(peerId)).slice(0, 80)
  }
  /** Who proposes something: an Agent by its own sign-in, or (`by`) one that speaks through a computer of the account. */
  const proposer = async (peerId, by) => {
    const kind = await peerKind(peerId).catch(() => undefined), name = kind?.label ?? kind?.name ?? control.peerName(peerId)
    return String(kind?.agent !== false || !by ? name : `${name} 上的 ${by}`).slice(0, 80)
  }
  /**
   * Where the person lets their Agents run commands, an Agent can do anything the person can: there only what costs
   * money, deletes, uses a secret or lets somebody in is asked, and the rest is only recorded.
   */
  const trusting = () => settings.connectors?.computer?.exec === true
  // Every payment in a browser of this computer waits for the person (payments.js).
  const payments = createPayments({ confirm: confirmStep, device: () => settings.name || defaultName(),
    record: ({ event, by, peer, who, host, label, amount }) => control.audit({ at: new Date().toISOString(), event: `held-payment-${event}`, peer, peerName: who, target: [host, label, amount].filter(Boolean).join(' · ').slice(0, 200), action: by }) })
  // On Windows services even the plugin store and callbacks live on the person's side of session-link.
  let plugins
  const localPlugins = SERVICE ? null : userPluginSession({ home, onNotify: event => void plugins?.handleResourceNotification(event).catch(() => {}),
    onResidentWechat: (envelope, permitted) => forwardCompanyWechat(envelope, permitted, part => companyWechat.event(part, permitted)),
  })
  sessions?.onPluginNotify(event => void plugins?.handleResourceNotification(event).catch(() => {}))
  // The plugins that are linxiq's own programs (residents.js) run here, also in the service: not in the person's session,
  // and from the start on, before the server is reached.
  async function residentRemote(path, input, signal, authorized, method = 'POST', { raw = false } = {}) {
    const host = runtime, server = settings.server, account = settings.account
    const current = () => host === runtime && settings.server === server && settings.account === account && authorized() && !signal.aborted
    if (!host || !server || !current()) throw new Error('公司服务会话已结束')
    const token = await host.hostAccessToken()
    if (!current()) throw new Error('公司服务会话已结束')
    const binary = input instanceof Uint8Array, bounded = raw || binary ? 22_000 : 4500
    const response = await fetch(new URL(path, server), { method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(bounded)]),
      headers: { authorization: `Bearer ${token}`, 'content-type': binary ? 'application/octet-stream' : 'application/json' },
      ...(input !== undefined && { body: binary ? input : JSON.stringify(input) }) })
    if (raw && response.ok) {
      const length = Number(response.headers.get('content-length'))
      if (!Number.isSafeInteger(length) || length <= 0 || length > 1024 * 1024) { await response.body?.cancel(); throw new Error('迁移分片长度不对') }
      const chunks = [], reader = response.body.getReader()
      let size = 0
      try {
        for (;;) { const { value, done } = await reader.read(); if (done) break; if ((size += value.length) > length) throw new Error('迁移分片过大'); chunks.push(value) }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
      if (!current() || size !== length) throw new Error('公司迁移会话已结束或分片不完整')
      return Buffer.concat(chunks, size)
    }
    const result = await response.json().catch(() => ({}))
    if (!current()) throw new Error('公司服务会话已结束')
    if (!response.ok) throw Object.assign(new Error('无法核对公司操作'), { code: result?.error?.code })
    return result
  }
  const migrationSession = (signal = new AbortController().signal) => {
    const host = runtime, server = settings.server, account = settings.account
    return { signal, scope: createHash('sha256').update(JSON.stringify([server, account, hostId])).digest('hex'),
      current: () => !!host && host === runtime && !!server && server === settings.server && account === settings.account && !settings.pendingLogout &&
        !!host.hostStatus().online && !stopping && !control.paused && !signal.aborted }
  }
  const pluginMigration = createPluginMigrationTransfer({ crypto: remoteCrypto,
    folder: session => join(home, 'company-plugin-transfer', session.scope),
    identity: () => runtime.currentIdentity(),
    call: (method, path, body, session, options) => residentRemote(path, body, session.signal, session.current, method, options),
    source: id => companies.here.home(id),
    keys: { list: id => companies.pluginKeys.list(id), keep: (id, key) => companies.pluginKeys.keep(id, key) },
    log: message => console.warn(`company migration: ${message}`),
  })
  setInterval(() => void pluginMigration.tick(migrationSession()), 10_000).unref()
  // Reuse the computer's existing ACP runtime. Its keeper owns the Agent programs, directory/access modes,
  // waits and stopping; the company channel only adds explicit owner grants and this task's lease/watchdog.
  let runChannelState, openingRunChannel
  const companyFolders = companyWorkspace(() => SERVICE ? desktopSession()?.localAppData : homedir(),
    () => settings.companyWorkspaces?.[migrationSession().scope])
  const deviceAgentPolicy = async (message = {}) => {
    const session = migrationSession()
    if (!session.current()) throw new Error('请先登录灵栖并保持设备在线。')
    const endpoint = '/api/v1/services/agent-policy'
    const current = await residentRemote(endpoint, undefined, session.signal, session.current, 'GET')
    if (!message.policy) return current
    if (message.revision !== undefined && message.revision !== current.revision) throw new Error('设备设置已变化，请刷新。')
    return residentRemote(endpoint, { revision: current.revision, policy: message.policy }, session.signal, session.current)
  }
  control.agentPolicy = deviceAgentPolicy
  const companyAgent = (request, signal) => control.runAgent(request, signal, agentRuntime?.company)
  // Use the same capability discovery for the native page, company relay and web grants.
  // Reading the default root does not create it or start a turn.
  const listPrograms = async () => {
    const session = migrationSession()
    const status = runtime?.hostStatus()
    if (!agentRuntime || !(settings.account ?? status?.account) || status?.guest || status?.accountRequired || !session.current()) return undefined
    const { agents, diagnostics, limit } = await companyAgent({ action: 'agents' }, AbortSignal.timeout(5000))
    const root = await companyFolders.root().catch(() => undefined)
    if (!session.current() || runtime.hostStatus().account !== status?.account) return undefined
    return { agents, ...(Array.isArray(diagnostics) && diagnostics.length ? { diagnostics } : {}), root, limit }
  }
  const executionPrograms = async () => {
    const [{ agents, limit, root } = { agents: [] }, installed] = await Promise.all([
      listPrograms(), control.agentSetup.agentSetup({ op: 'list' }),
    ])
    const connected = new Set(installed.agents.filter(a => a.state === 'ready').map(a => a.id))
    return agents.filter(a => /^[a-z0-9-]{1,60}$/.test(a.id)).slice(0, 64).map(a => ({
      id: a.id, name: (a.name || a.id).slice(0, 120), full: limit === 'full' && a.full === true,
      folder: ['folder', 'edit', 'full'].includes(limit) && a.folder === true,
      connected: connected.has(a.id) || a.source === 'plugin' || a.id === 'muse', ...(root && { root }),
    }))
  }
  async function companyRuns() {
    const session = migrationSession()
    if (!session.current()) return undefined
    if (runChannelState?.scope === session.scope && runChannelState.current()) return runChannelState.channel
    if (openingRunChannel) return openingRunChannel
    openingRunChannel = (async () => {
      const old = runChannelState; runChannelState = undefined
      if (old) { old.stop.abort(); await old.channel.close() }
      if (!session.current()) return undefined
      if (!agentRuntime && !residents.running('company')) return undefined
      const stop = new AbortController(), principal = await residentRemote('/api/v1/services/principal', undefined, stop.signal, session.current, 'GET')
      if (!session.current()) return undefined
      const folder = join(home, 'company-runs', session.scope)
      await privateFolder(folder, { service: SERVICE })
      if (!session.current()) return undefined
      const host = runtime
      const current = () => !stop.signal.aborted && session.current() && host === runtime
      const executor = agentRuntime ? createAcpRunExecutor({ deviceId: principal.deviceId,
        runtime: companyAgent, prepareWorkspace: companyFolders.prepare, openDisk: openTaskDisk }) : undefined
      const channel = createCompanyRunChannel({ crypto: remoteCrypto, executor,
        listPrograms: executionPrograms, file: join(folder, 'fences.sqlite'),
        target: { deviceId: principal.deviceId, ownerUserId: principal.userId }, current, lifetime: stop.signal,
        identity: () => ({ ...host.currentIdentity(), deviceId: principal.deviceId }),
        call: (path, input, signal) => residentRemote(path, input, signal, current),
        residentReady: (companyId, serviceId) => services?.residentActive({ slot: companyId, id: serviceId, scope: residents.scope() }) === true,
        residentCall: (method, params, signal) => residents.ask('company', method.slice('linxiq/'.length), params, { signal, timeoutMs: 4800 }),
      })
      runChannelState = { channel, scope: session.scope, stop, current }
      return channel
    })().finally(() => { openingRunChannel = undefined })
    return openingRunChannel
  }
  setInterval(() => {
    const stale = runChannelState
    if (stale && !stale.current()) { runChannelState = undefined; stale.stop.abort(); void stale.channel.close().catch(() => {}) }
    void (agentRuntime || residents.running('company') ? companyRuns() : Promise.resolve(undefined))
      .then(channel => channel?.poll(residents.running('company'))).catch(() => {})
  }, 650).unref()
  async function sendCompanyRun(method, order, context) {
    if (context.pluginId !== 'company' || context.accountScope !== residents.scope() || context.signal.aborted ||
        !services?.residentActive({ slot: order?.companyId, id: order?.serviceId, scope: context.accountScope })) throw new Error('公司服务没有派活权限')
    const channel = await companyRuns()
    if (!channel || context.signal.aborted) throw new Error('公司派活通道还未就绪')
    return channel.command(method, order, context.signal)
  }
  const companyWechat = createCompanyWechat({
    session: migrationSession, crypto: remoteCrypto, remote: residentRemote, controller: desktopController,
    identity: () => ({ ...runtime.currentIdentity(), deviceId: hostId }),
    source: packet => plugins.residentWechat(packet),
    sourceLive: scope => plugins.residentWechatScope(scope),
    siteLive: p => !!runtime?.hostStatus().online && !control.paused && !stopping &&
      services?.residentActive({ slot: p.companyId, id: p.serviceId, scope: residents.scope() }),
    deliver: (envelope, signal) => residents.ask('company', 'companyWechatEvent', envelope, { signal, timeoutMs: 5000 }),
    sendReply: (companyId, message, signal) => companies.pluginReply(companyId, message, signal),
  })
  sessions?.onCompanyWechat(companyWechat.event)
  const wechatWake = createWechatWake({
    session: migrationSession, crypto: remoteCrypto, remote: residentRemote, controller: desktopController,
    identity: () => ({ ...runtime.currentIdentity(), deviceId: hostId }),
    programs: executionPrograms, policy: async () => (await deviceAgentPolicy()).policy,
    runtime: (request, signal, ceiling) => control.runAgent(request, signal,
      agentRuntime && ((params, stop) => agentRuntime.handle(params, stop, { ceiling }))),
    review: (rule,content) => confirmStep({ kind:'plugin.action',title:'允许发送这条微信回复吗？',
      details:['来源电脑 · ' + (settings.name || defaultName()), '原会话 · '+rule.wake.chatName,
        '由 ' + rule.wake.agentName + ' 拟稿，仅发送这一次。' + (rule.chatId.endsWith('@chatroom') ? '群内所有人都能看到。' : '')],content }),
    audit: result => control.audit({at:new Date().toISOString(),event:'wechat-wake-'+result}),
  })
  // Native selections may outlast one HTTP round trip. Only the same signed-in
  // desktop, company and operation can collect this result, once, before expiry.
  let storagePicker
  const residentApprovals = createResidentApprovals({
    activeOffice: (companyId, serviceId, scope) => !!scope && scope === residents.scope() && !!runtime?.hostStatus().online &&
      !control.paused && !stopping && services?.residentActive({ slot: companyId, id: serviceId, scope }) === true,
    dispatch: (id, scope, params, signal) => residents.serviceRequest(id, scope, params, { signal }),
    remote: residentRemote,
    async storage(packet, { current }) {
      const start = desktopSession()?.session
      const session = migrationSession()
      const allowed = () => {
        if (!session.current() || stopping || control.paused || desktopSession()?.session !== start) return false
        const screen = connectors.screens?.status('local', 'desktop')
        return !!screen && (screen.holder === 'human' && screen.human?.viewer === 'owner:local' ||
          !screen.agent.active && !screen.agent.running && screen.holder !== 'human')
      }
      if (!current() || !allowed()) throw new Error('请在本机接管后操作')
      if (packet.attempt && ['r2','local'].includes(packet.kind)) {
        const key = JSON.stringify([session.scope,start,packet.companyId,packet.serviceId,packet.kind,packet.attempt,packet.quotaGiB,packet.visibility])
        if (storagePicker) {
          if (storagePicker.key !== key) return { failure:'busy' }
          if (!storagePicker.result) return { pending:true }
          const item=storagePicker
          storagePicker=undefined
          clearInterval(item.watch)
          return item.failed || !allowed() ? {failure:'cancel'} : item.result
        }
        if (packet.collect) return {failure:'expired'}
        const item = storagePicker = {key}
        const expires=Date.now()+300_000
        item.watch=setInterval(()=>{
          if (!allowed()) item.failed=true
          if (storagePicker!==item || Date.now()>=expires) {
            clearInterval(item.watch)
            if(storagePicker===item) storagePicker=undefined
          }
        },300).unref()
        void asTheirs('companyStorage',packet,chooseCompanyStorage)
          .then(value=>{ if(storagePicker===item) item.result=value??{failure:'cancel'} },
            ()=>{ if(storagePicker===item) item.result={failure:'cancel'} })
        return {pending:true}
      }
      let blocked = false
      const watch = setInterval(() => { if (!allowed()) blocked = true }, 300).unref()
      try {
        const result = await asTheirs('companyStorage', packet, chooseCompanyStorage)
        if (!current() || blocked || !allowed()) throw new Error('设备控制或会话已改变')
        return result
      } finally { clearInterval(watch) }
    },
    async disk(packet, { signal, current }) {
      const { actor, serviceId, companyId, phase, intent, runId, taskId, requestId, operation, params, origin, tickets, size, upload, path, sha256 } = packet
      const device = await residentRemote('/api/v1/services/resident-device', { service: serviceId, company: companyId, user: actor.user, device: actor.device,
        identity: actor.identity }, signal, current)
      const proof = params.intentProof, time = Date.now()
      if (device.target !== actor.device || !Number.isSafeInteger(proof?.expires) || proof.expires <= time || proof.expires > time + 120_000 ||
          typeof proof.signature !== 'string' || !remoteCrypto.verifyIdentity(device.key, companyDiskIntentText(packet), proof.signature)) throw new Error('未经员工设备签署的公司盘操作')
      if (phase === 'authorize') return { authorized: true }
      if (!Array.isArray(tickets) || tickets.length < 1 || tickets.length > 4) throw new Error('公司盘短票范围无效')
      const expires = Math.min(...tickets.map(ticket => {
        const url = new URL(ticket.url)
        if (url.origin !== origin || url.username || url.password || url.hash || !['GET', 'PUT'].includes(ticket.method) || !Number.isSafeInteger(ticket.expiresAt))
          throw new Error('公司盘短票来源不符')
        return ticket.expiresAt
      }))
      const sender = device.sender, publicKey = runtime.currentIdentity().publicKey
      if (!current() || !sender || publicKey !== device.senderKey || expires <= time || expires > time + 120_000) throw new Error('无法核验公司盘发布宿主')
      const id = `disk:${intent}:${requestId}`
      const sealed = remoteCrypto.sealLetter({ company: companyId, id, expires }, device.key, { from: sender, privateKey: runtime.currentIdentity().privateKey },
        { companyId, serviceId, actor, runId, taskId, requestId, intent, operation, params, origin, size, upload, path, sha256, tickets })
      return { authorized: true, delivery: { id, sender, target: device.target, expires, sealed } }
    },
    wechat: companyWechat.command,
    async migrate(params, { user, signal, current }) {
      const { op, companyId } = params, self = await residentRemote('/api/v1/services/principal', undefined, signal, current, 'GET')
      if (self.userId !== user) throw new Error('只有公司负责人可迁移其旧公司')
      if (op === 'list') {
        const { items } = await residentRemote('/api/v1/company-plugin-migrations', undefined, signal, current, 'GET')
        const local = new Map(companies.here.homes().map(({ id, home }) => [id, home.name]))
        return { companies: items.filter(item => (item.target || item.source) && item.owner === user).map(item => ({ id: item.id,
          name: local.get(item.id) || item.name || `${item.sourceName} · ${item.id.slice(-8)}`, sourceName: item.sourceName, remote: !item.source,
          source: item.source === true, target: item.target === true, targetName: item.targetName ?? null,
          stage: item.migration?.stage ?? null, installed: item.migration?.installed === true })) }
      }
      const path = `/api/v1/companies/${companyId}/plugin-migration`, read = () => residentRemote(path, undefined, signal, current, 'GET')
      const send = data => residentRemote(path, data, signal, current)
      const state = await read()
      if (state.owner !== user) throw new Error('公司迁移所属账号不符')
      if (op === 'status') {
        const { migration, cancelled } = state
        const local = state.source ? await companies.here.home(companyId).then(home => home.pluginFreezeStatus()).catch(() => null) : null
        return { owner: state.owner, epoch: state.epoch, sourceName: state.sourceName, targetName: state.targetName ?? null,
          sourceDevice: state.sourceDevice ?? null, source: state.source === true, target: state.target === true,
          cancelled: cancelled ? { id: cancelled.id, epoch: cancelled.epoch, source: cancelled.source === true } : null,
          migration: migration && { id: migration.id, stage: migration.stage, digest: migration.digest ?? null, seq: migration.seq ?? null,
            size: migration.size ?? null, sealedUntil: migration.sealedUntil ?? null, serviceId: migration.serviceId ?? null,
            endpoint: migration.endpoint ?? null, target: migration.target ?? null, installed: migration.installed === true },
          local, expiresAt: migration?.sealedUntil ?? null }
      }
      if (op === 'prepare') return send({ op, epoch: state.epoch })
      const migration = state.migration
      if (!migration && op === 'cancel') {
        const source = await companies.here.home(companyId), frozen = source.pluginFreezeStatus()
        if (!current() || !state.cancelled?.source || state.cancelled.id !== params.migrationId || !frozen || frozen.id !== params.migrationId || frozen.epoch !== state.epoch) throw new Error('没有可恢复的旧公司迁移')
        await source.releasePluginFreeze(frozen.id, frozen.epoch)
        await send({ op: 'resumed', migrationId: frozen.id })
        return { cancelled: true }
      }
      if (!migration || migration.id !== params.migrationId || !state.target) throw new Error('尚未邮件批准或迁移已经变化')
      if (!state.source && op === 'cancel') return send({ op, migrationId: migration.id })
      if (!state.source && op === 'freeze') {
        if (migration.stage === 'approved') await send({ op: 'export', migrationId: migration.id })
        if (migration.stage === 'approved' || migration.stage === 'exporting') return { id: migration.id, stage: 'exporting', receiving: true }
        if (!current()) throw new Error('公司迁移会话已结束')
        return pluginMigration.fetch(companyId, migration, migrationSession())
      }
      if (op === 'installed') {
        const result = await send({ op, migrationId: migration.id })
        if (!state.source) await pluginMigration.done(migration, migrationSession(signal))
        return result
      }
      if (op === 'commit') return send({ op, migrationId: migration.id, digest: params.digest, seq: params.seq, serviceId: params.serviceId })
      const source = await companies.here.home(companyId)
      if (!current()) throw new Error('公司迁移会话已结束')
      if (op === 'cancel') {
        await send({ op, migrationId: migration.id })
        const after = await read()
        if (after.epoch !== migration.epoch || after.migration || after.cancelled?.id !== migration.id || !after.cancelled.source) throw new Error('无法确认是否可以恢复旧公司')
        await source.releasePluginFreeze(migration.id, migration.epoch)
        await send({ op: 'resumed', migrationId: migration.id })
        return { cancelled: true }
      }
      if (op !== 'freeze') throw new Error('不支持的公司迁移操作')
      const handoff = await source.freezeForPlugin({ migrationId: migration.id, epoch: migration.epoch })
      if (!current()) throw new Error('公司迁移会话已结束')
      const frozen = migration.stage === 'active' && migration.digest === handoff.digest && migration.seq === handoff.seq ? migration :
        await send({ op: 'freeze', migrationId: migration.id, digest: handoff.digest, seq: handoff.seq })
      return { ...frozen, file: handoff.file, key: handoff.key, name: source.name }
    },
  })
  const residents = createResidents({ home, service: SERVICE, log: line => console.log(line),
    identity: async () => {
      const status = runtime?.hostStatus(), account = settings.account ?? status?.account
      if (!settings.server || !account || stopping || status?.accountRequired) return null
      return [settings.server, account, hostId ?? (await identities(settings).loadOrCreate(settings.name)).deviceId]
    },
    onNotify: event => void plugins?.handleResourceNotification(event).catch(() => {}),
    // What such a program may ask of linxiq (linxiq/<name> requests; docs/design/plugin-runner.md).
    methods: {
      sharedStorage: async () => ({ available: true }),
      companyApproval: residentApprovals.approve,
      companyStorage: residentApprovals.storage,
      companyBackup: (params, context) => companies.pluginCopies(params, context, () =>
        context.pluginId === 'company' && context.accountScope === residents.scope() && !!runtime?.hostStatus().online &&
        !control.paused && !stopping && !context.signal.aborted &&
        services?.residentActive({ slot: params?.companyId, id: params?.serviceId, scope: context.accountScope }) === true),
      companyCandidates: async (params, context) => {
        return residentApprovals.candidates(params, context)
      },
      async companyMemberTry({ companyId, serviceId, user, reach }, context) {
        const current = () => !context.signal.aborted && context.pluginId === 'company' && context.accountScope === residents.scope() &&
          !!runtime?.hostStatus().online && !control.paused && !stopping && services?.residentActive({ slot: companyId, id: serviceId, scope: context.accountScope })
        if (!current() || !['online', 'computer'].includes(reach?.by)) return { ok: false, why: '公司执行入口或已批准的设备不可用' }
        const result = await residentRemote('/api/v1/services/resident-candidates', { company: companyId, service: serviceId, user, reach }, context.signal, current)
        if (current() && result.ok === true && reach.by === 'computer') {
          const channel = await companyRuns()
          const ready = await channel?.probe({ companyId, serviceId, reach }, context.signal).catch(() => false)
          return current() && ready === true ? { ok: true } : { ok: false, why: '目标电脑未确认 Agent、工作目录或执行权限，请检查两端版本与授权' }
        }
        return current() && result.ok === true ? { ok: true } : { ok: false, why: '等待 Agent 上线或机主的派活授权就绪' }
      },
      companyRunStart: (order, context) => sendCompanyRun(COMPANY_RUN_START, order, context),
      companyRunStop: (order, context) => sendCompanyRun(COMPANY_RUN_STOP, order, context),
      companyDiskDelivery: residentApprovals.disk,
      companyWechatConnect: residentApprovals.wechat,
      async companyWechatReply(params, context) {
        if (context.pluginId !== 'company') throw new Error('只有公司服务可使用微信回复')
        const session = migrationSession(context.signal)
        return companyWechat.command({ ...params, op: 'reply' }, { signal: context.signal,
          current: () => session.current() && context.accountScope === residents.scope() })
      },
      companyMigration: residentApprovals.migration,
      companyWriter: async ({ companyId, needKey }, context) => {
        if (context.pluginId !== 'company' || !/^[0-9a-f-]{36}$/.test(companyId)) throw new Error('公司编号无效')
        const current = () => context.accountScope === residents.scope() && !!runtime?.hostStatus().online && !control.paused && !stopping
        const { migration, source, target } = await residentRemote(`/api/v1/companies/${companyId}/plugin-migration`, undefined, context.signal, current, 'GET')
        if (!target) throw new Error('这台电脑不是批准的目标宿主')
        if (needKey !== true) return migration && { ...migration, envelope: undefined }
        if (migration?.stage !== 'active' || !current()) throw new Error('不能读取旧公司钥匙')
        if (!source) {
          const key = await pluginMigration.key(companyId, migration, migrationSession(context.signal))
          try { if (!current()) throw new Error('公司写入会话已结束'); return { ...migration, envelope: undefined, key: key.toString('base64url') } }
          finally { key.fill(0) }
        }
        const old = await companies.here.home(companyId)
        const secret = await old.keyForFrozenPlugin({ migrationId: migration.id, epoch: migration.epoch, digest: migration.digest })
        if (!current() || context.signal.aborted) throw new Error('公司写入会话已结束')
        return { ...migration, key: secret }
      },
      about: async (_params, { pluginId }) => {
        const connected = !!runtime?.hostStatus().online
        const principal = pluginId === 'company' && connected ? await serviceSharing.change('/api/v1/services/principal', 'GET') : undefined
        return { version: VERSION, platform: platform(), service: SERVICE, device: settings.name, deviceId: hostId, ...principal,
          online: connected, paused: control.paused }
      },
      servicePublish: ({ key, name }, context) => {
        if (!services || !runtime?.hostStatus().online || control.paused || context.pluginId !== 'company') throw new Error('只有已连接的公司常驻插件能注册公司服务')
        return services.publishResident({ pluginId: context.pluginId, slot: key, name, scope: context.accountScope }, context.signal)
      },
      companySite: async ({ service, companies }, context) => {
        if (!services || !runtime?.hostStatus().online || control.paused || stopping || context.pluginId !== 'company' ||
            typeof service !== 'string' || !service || !Array.isArray(companies)) throw new Error('只有已连接的公司常驻插件能登记公司站点')
        const current = () => context.accountScope === residents.scope() && !!runtime?.hostStatus().online && !control.paused && !stopping
        if (!current()) throw new Error('公司站点会话已结束')
        if (companies.length > 32) throw new Error('公司站点最多登记 32 家公司')
        return residentRemote('/api/v1/services/site', { service, companies }, context.signal, current)
      },
    } })
  plugins = pluginBridge({
    // The person in this client's own windows changes their computer's plugins directly; Agents stay checked by the
    // normal plugin/Agent permissions.
    session: request => residents.session(request, theirs => asPerson('plugins', theirs, localPlugins)),
    beforeCompanyWechatWrite: companyWechat.beforeWrite,
    onWake: wechatWake.pulse,
    residents: { has: residents.has, any: residents.any, enabled: () => !!runtime?.hostStatus().online && !control.paused && !stopping },
    peers: async () => pluginPeers({server:remoteServer(),hostId,token:await runtime.hostAccessToken()}),
    // Where a plugin's events may begin work (company/events.js).
    companies: { list: () => companies.events.list(), take: given => companies.events.take(given) },
    deviceId: () => hostId,
    onResourceNotification: async event => {
      const frame = eventFrame('plugin.resource', { connector: `plugin:${event.pluginId}`, method: event.method, ...(event.uri ? { uri: event.uri } : {}) })
      if (event.method === 'notifications/resources/updated' && Array.isArray(event.targets)) {
        await Promise.all(event.targets.map(({ peerId, connectionId }) => {
          const sender = peerSenders.get(connectionId)
          if (!sender || sender.deviceId !== peerId) return undefined
          return sender.send(frame).catch(() => {})
        }))
        return
      }
      if (event.method === 'notifications/resources/list_changed') {
        await Promise.all([...peerSenders.values()].map(sender => {
          try { control.check({ deviceId: sender.deviceId }); if (!agentScopes.allows(sender.deviceId, 'plugins')) return undefined } catch { return undefined }
          return sender.send(frame).catch(() => {})
        }))
      }
    },
    identity: () => {
      const account = settings.account ?? runtime?.hostStatus().account
      return settings.server && account && hostId && runtime && !runtime.hostStatus().accountRequired
        ? [settings.server, account, hostId] : null
    },
    isEnabled: () => !!runtime?.hostStatus().online && !control.paused && !stopping &&
      connectors.screens.status('local','desktop').holder !== 'human',
    allowed: id => {
      try { control.check({deviceId:id}); return agentScopes.allows(id,'plugins') } catch { return false }
    },
    freshAllows: id => agentScopes.freshVerdict(id,'plugins'),
    onToolsChanged: () => { announceTools('plugins'); runChannelState?.channel?.refreshPrograms() },
    onSubscriptionsEnded: items => {
      for (const { peer, connectionId, connector, uri } of items) {
        const sender = peerSenders.get(connectionId)
        if (sender?.deviceId === peer) void Promise.resolve(sender.send(eventFrame('plugin.resource', { connector, method: ENDED, uri }))).catch(() => {})
      }
    },
    server: () => runtime ? remoteServer() : undefined,
    // An existing explicit opt-in is the only way to add a standing writer
    // without asking. A temporary reply must never become a standing grant.
    autoAdmitStandingWrites: async ({ peer, ask }) => {
      if (settings.confirmPluginWrites !== false || !ask?.once || ask?.watch ||
          !await directOperation(peer,'plugins','plugin.write')) return false
      control.audit({ at: new Date().toISOString(), event: 'auto-admitted-plugin.write', peer: peer.deviceId, connector: `plugin:${ask.pluginId}`, tool: ask.tool })
      return true
    },
    /** A plugin's write, allowed by the person on their account: an Agent's first with a plugin (kept until revoked), or one its plugin has asked every time. */
    directWatchReply: peer => directOperation(peer,'plugins','wechat.watch.reply'),
    confirm: async ({ peer, ask, signal }) => {
      const who = await whoAsks(peer.deviceId), kind = ask.once ? 'plugin.write' : 'plugin.action'
      const record = (event, extra = {}) => control.audit({ at: new Date().toISOString(), event: `held-${kind}-${event}`, peer: peer.deviceId, peerName: who, connector: `plugin:${ask.pluginId}`, tool: ask.tool, ...extra })
      try {
        const answer = await confirmStep({ kind, signal, title: asks(who, `想用「${ask.title}」${ask.once ? '替你发送和修改东西' : '做一件要你点头的事'}`),
          technical: `工具：${ask.tool}`, details: [`这次要做的：${ask.description || ask.tool}`, `在哪台电脑：${settings.name || defaultName()}`,
            ask.watch ? '临时监听不会获得这个微信插件的长期写入权限。结束监听后，相关回复许可失效。' : ask.once ? '只问这一次：同意以后，它再用这个插件发送或修改不会再问你。想收回，在 Remote 的权限中心 → 插件授权。' : '这种事每次都会问你，同意只管这一次。'],
          ...(ask.content ? { content: ask.content } : {}) })
        record('allowed', { action: answer.by })
        return answer
      } catch (error) { record('refused'); throw error }
    },
  })
  const pluginMutates = new Set(['install', 'installCatalog', 'enable', 'disable', 'uninstall', 'remove', 'rollback', 'configure', 'settingsSet'])
  control.plugins = async request => {
    const result = await plugins.owner(request)
    if (pluginMutates.has(request?.action)) runChannelState?.channel?.refreshPrograms()
    return result
  }
  const selectAgentRoot = async () => {
      const valid = () => {
        const screen = connectors.screens?.status('local', 'desktop')
        return !!runtime?.hostStatus().online && !stopping && !control.paused && !control.status().active &&
          !screen?.agent?.active && !screen?.agent?.running && (!screen?.holder || screen.holder !== 'human' || screen.human?.viewer === 'owner:local')
      }
      if (!valid()) return null
      const result = await asTheirs('companyFolder', { kind: 'workspace' }, pickCompanyFolder)
      return valid() ? result : null
    }
  const syncPluginAccess = createPluginAccessSync({ connection: () => runtime?.hostStatus().online && !stopping ? runtime : undefined,
    call: (method, path, body, host) => serviceSharing.change(path, method, body, () => runtime === host && !!host.hostStatus().online),
    chooseFolder: selectAgentRoot, listDestinations: wechatWake.directory,
    lookupDirectory: id => plugins.owner({ action: 'resources', params: { id, directory: true } }),
    listPrograms,
    status: () => plugins.owner({ action: 'status' }), apply: plugins.applyAccess, log: line => console.warn(line) })
  // The authenticated host waits for a signal, which carries no account data.
  // A periodic report remains the fallback for reconnects and older servers.
  const watchPluginAccess = async () => {
    let next = 5000
    try {
      const host = runtime
      if (!stopping && host?.hostStatus().online) {
        const current = () => !stopping && runtime === host && !!host.hostStatus().online
        const { ready } = await serviceSharing.change('/api/v1/services/plugin-access/wait', 'GET', undefined, current)
        if (ready && current()) await syncPluginAccess()
        next = ready ? 450 : 100
      }
    } catch { next = 15_000 } finally {
      if (!stopping) setTimeout(watchPluginAccess, next).unref()
    }
  }
  setInterval(() => void syncPluginAccess(), 15_000).unref()
  setTimeout(() => { void syncPluginAccess(); void watchPluginAccess() }, 1200).unref()
  const pluginsPage = createPluginsPage({
    invoke: async (action, params) => {
      const result = await plugins.owner({ action, params })
      if (pluginMutates.has(action)) runChannelState?.channel?.refreshPrograms()
      return result
    },
    scope: () => {
      const status = runtime?.hostStatus()
      if (!runtime || !settings.server || status?.accountRequired || !(settings.account ?? status?.account)) {
        throw new Error('请先登录灵栖')
      }
      return JSON.stringify([settings.server, settings.account ?? status.account, hostId])
    },
  })
  control.pluginsChanged = () => { runChannelState?.channel?.refreshPrograms(); return plugins.pulse().catch(() => {}) }
  void agentRuntime?.resume()
  // The account's notices on this screen (notices.js): a new device signed in, a step waiting for the person.
  const notices = createNotices({ onHosted: count => companies.hosted(count), server: () => runtime && settings.server && !runtime.hostStatus().accountRequired ? remoteServer() : undefined,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote')), log: line => console.log(line) })
  /** Agents admitted here once (agent.new), and Agents allowed on a signed-in browser lately (browser.agentUse). */
  const admittedFile = join(home, 'admitted-agents.json')
  let admitted = new Set()
  try { admitted = new Set(JSON.parse(readFileSync(admittedFile, 'utf8'))) } catch { /* none yet */ }
  const browserAllowed = new Map()
  const peerKinds = new Map()
  /** One step the person holds (the policy's device items): refused unless they confirm; recorded either way. */
  async function held(kind, title, details, peer, technical) {
    try {
      const answer = await confirmStep({ kind, title: title.slice(0, 120), details, ...(technical ? { technical } : {}) })
      control.audit({ at: new Date().toISOString(), event: `held-${kind}-allowed`, peer: peer?.deviceId, peerName: peer ? control.peerName(peer.deviceId) : undefined, action: answer.by })
    } catch (error) {
      control.audit({ at: new Date().toISOString(), event: `held-${kind}-refused`, peer: peer?.deviceId, peerName: peer ? control.peerName(peer.deviceId) : undefined })
      throw new RpcError('PERMISSION_DENIED', error.message)
    }
  }
  /** The policy's device items for one call of a controller (assist.invite is the control pipe's: control.js). */
  async function holdFor(name, params, peer, grant, ability) {
    // Looking on at an Agent's work is not another command; nor is what the person types in their terminal, once it is open.
    const looking = name === 'link.agents' && !['start', 'send'].includes(params?.action) || name === 'link.terminal' && params?.op !== 'open'
    const who = () => whoAsks(peer.deviceId)
    // Whether the caller is an Agent, asked of the Server once per controller.
    const isAgent = async () => {
      if (grant) return false
      if (!peerKinds.has(peer.deviceId)) peerKinds.set(peer.deviceId, peerKind(peer.deviceId).then(kind => kind.agent === true, () => { peerKinds.delete(peer.deviceId); return false }))
      return peerKinds.get(peer.deviceId)
    }
    if (ability && devicePolicy.value('agent.new') === 'confirm' && !admitted.has(peer.deviceId) && await isAgent()) {
      await held('agent.new', asks(await who(), `第一次来用 ${settings.name || defaultName()}`), ['同意以后它就能用这台电脑，不再问你。', '你在这台电脑的设置里打开了“新 Agent 先问我”，所以来问你。'], peer)
      admitted.add(peer.deviceId)
      try { writeFileSync(admittedFile, JSON.stringify([...admitted]) + '\n', { mode: 0o600 }) } catch { /* kept in memory */ }
    }
    if (ability === 'browser' && name === 'link.mcp' && devicePolicy.value('browser.agentUse') === 'confirm' && await isAgent()) {
      const id = String(params?.connector ?? '').slice('browser:'.length), key = `${peer.deviceId}:${id}`
      if (id && !agentBrowsers.find(id) && !(browserAllowed.get(key) > Date.now())) {
        if (await directOperation(peer,'browser','browser.agentUse')) return
        const browser = browsers.list().find(item => item.id === id)
        await held('browser.agentUse', asks(await who(), `要用你在 ${settings.name || defaultName()} 上的 ${browser?.name ?? id}`), ['这个浏览器里有你登录过的网站，同意以后 12 小时内它都能用。', '你在这台电脑的设置里打开了“用我的浏览器先问我”，所以来问你。'], peer)
        browserAllowed.set(key, Date.now() + 12 * 3_600_000)
      }
    }
    if (ability === 'command' && !looking && devicePolicy.value('command.each') === 'confirm') {
      if (await directOperation(peer,'command','command.each')) return
      const args = params?.message?.params?.arguments ?? {}
      const command = name === 'link.update' ? '更新这台电脑上的灵栖' : name === 'link.terminal' ? '打开终端' : name === 'link.agents' ? `让 ${params.agent ?? `会话 ${params.session}`} 做：${params.task ?? params.text}` : typeof args.command === 'string' ? args.command : JSON.stringify(args).slice(0, 300)
      await held('command.each', asks(await who(), `要在 ${settings.name || defaultName()} 上运行一条命令`), [...(typeof args.description === 'string' ? [`用来做什么：${args.description.slice(0, 300)}（它自己说的）`] : []), '你在这台电脑的设置里打开了“每条命令都问我”，所以来问你。同意只管这一条。'], peer, command)
    }
  }
  // The service workbench (services.js): web services of this computer, opened from anywhere signed in to linxiq.
  services = createServices({ direct: url => storage.direct(url), resident: {
    available: (id, scope) => scope === residents.scope() && residents.running(id) && !!runtime?.hostStatus().online && !control.paused && !stopping,
    request: residentApprovals.request,
  }, onCall: (name, claims) => serviceCalls.count(name, claims), onTurn: (turned, told) => companies.events.turned(turned, told), home, server: () => runtime ? remoteServer() : undefined, account: () => settings.account ?? runtime?.hostStatus().account,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote，请稍后再试')), log: line => console.log(line),
    // The tunnel's protocol, this computer's choice (HTTP/2 unless the person picks QUIC or auto).
    protocol: () => settings.services?.protocol ?? 'http2',
    setProtocol: value => { settings.services = { ...settings.services, protocol: value }; writeSettings(settings) },
    // The channel where no tunnel connects: a WebSocket, or the same over long polls where a proxy strips WebSockets.
    Tunnel: TunnelWebSocket,
    // Three states the person (or an Agent) tells apart: not signed in, signed out there, still connecting.
    notReady: () => !settings.server ? '这台电脑还没有登录灵栖账号（linxiq login；Agent 可以直接用 link_services，device 填 "here"）'
      : runtime?.hostStatus().accountRequired ? '这台电脑在灵栖的登录已失效（可能在账号的设备里被删掉了），请重新登录'
      : '灵栖还在连接服务器，请过几秒再试' })
  let diskDevice, diskScope
  async function companyDiskHere(args, caller, callerSignal) {
    const stop = callerSignal instanceof AbortSignal ? callerSignal : new AbortController().signal
    const session = migrationSession(stop), { company, service, run, task, transfer, path, workspaceFile } = args
    const host = runtime
    const workspace = () => { const folders = settings.companyDisk?.pluginFolders; return folders && Object.hasOwn(folders, company) ? folders[company] : undefined }
    const root = workspace()
    const allowed = () => session.current() && settings.connectors?.computer?.files === true && agentScopes.allows(caller.deviceId, 'files') &&
      (transfer !== 'put' || workspace() === root)
    if (!allowed() || !host || !/^[0-9a-f-]{36}$/.test(company) || !/^[0-9a-f-]{36}$/.test(service) || !/^LX-[0-9]{1,14}$/.test(task) ||
        !/^r[0-9a-f]+\.[A-Za-z0-9_-]{27}$/.test(run) || !['get','put'].includes(transfer)) throw new Error('这台电脑未授权本次公司盘传输')
    if (transfer === 'put' && typeof root !== 'string') throw new Error('机主还没有为这家公司指定上传工作区')
    const [publisher, principal] = await Promise.all([
      residentRemote('/api/v1/services/resident-publisher', { company, service }, stop, allowed),
      residentRemote('/api/v1/services/principal', undefined, stop, allowed, 'GET'),
    ])
    if (!allowed() || publisher.userId !== principal.userId) throw new Error('公司盘账号已改变')
    if (diskScope !== session.scope) {
      const dir = join(home, 'company-plugin-disk', session.scope)
      await privateFolder(dir, { service: SERVICE })
      if (!allowed()) throw new Error('公司盘账号已改变')
      diskDevice = createCompanyDiskDevice({ spool: dir, home, crypto: remoteCrypto,
        identity: () => ({ ...host.currentIdentity(), device: principal.deviceId }) })
      diskScope = session.scope
    }
    const binding = { companyId: company, serviceId: service, taskId: task, runId: run.split('.')[0], actor: { kind: 'agent', user: principal.userId, device: principal.deviceId,
      identity: caller.deviceId }, publisher: publisher.publisher, current: allowed }
    let source
    try {
      if (transfer === 'put') source = await openApprovedCompanyFile(root, workspaceFile, homedir())
      return await diskDevice.transfer({ binding, operation: transfer, path, source, signal: stop,
        async call(command, signal) {
          if (!allowed() || signal.aborted) throw new Error('公司盘会话已结束')
          const result = await serviceAccess.call({ target: publisher.url, method: 'POST', path: '/api', actor: caller.deviceId, body: { ...command, run, company }, signal })
          if (!allowed() || signal.aborted || result.status !== 200) throw Object.assign(new Error('公司盘操作未获批准或当前不可用'), { code: 'COMPANY_DISK_UNAVAILABLE' })
          return JSON.parse(result.body).result
        },
      })
    } finally { await source?.close() }
  }
  const storage = sharedStorage({
    home, server: remoteServer, token: () => runtime.hostAccessToken(), controller: desktopController, device: () => hostId,
    system: SERVICE, online: () => runtime?.hostStatus().online === true, enabled: () => Boolean(runtime && settings.server && !settings.pendingLogout && !stopping && !control.paused &&
      !runtime.hostStatus().accountRequired && !settings.addedBy && !guest && hostId),
    files: () => settings.connectors?.computer?.files === true,
    check(peer, ability) {
      ownerAllows(peer)
      return !peerGrant(peer) && !agentScopes.limited(peer.deviceId) && !agentScopes.companyOnly(peer.deviceId) &&
        agentScopes.allows(peer.deviceId,ability)
    },
    open: url => openInBrowser(url), service: services.peer,
    openFolder: path => openInBrowser(pathToFileURL(path).href),
  })
  control.storage = async params => {
    const { op, ...rest } = params ?? {}
    if (op === 'tree') return storage.tree({ sync: rest.sync === true })
    if (op === 'sync') return storage.sync()
    if (op === 'configure') return storage.configure(rest.data ?? rest)
    if (op === 'configureNode') return storage.configureNode(rest.device, rest.data ?? {})
    if (op === 'edit') return storage.edit(rest)
    if (op === 'putFile') return storage.putFile(rest.local, rest.path, rest.baseRev)
    if (op === 'getFile') return storage.getFile(rest.path, rest.out)
    if (op === 'grants') return storage.grants()
    if (op === 'grant') return storage.grant(rest)
    if (op === 'revoke') return storage.revoke(rest.id)
    if (op === 'openFolder') return storage.openFolder()
    throw new Error('未知的共享存储操作')
  }
  const storagePage = createStoragePage({
    storage,
    enabled: () => Boolean(runtime && settings.server && !settings.pendingLogout && !stopping && !control.paused &&
      !runtime.hostStatus().accountRequired && !settings.addedBy && !guest && hostId),
    log: line => console.warn(line),
  })
  connectors.connectors.get('computer').tools.set('storage',storage.tool)
  // link_services: an Agent here keeps this computer's services going (services-tool.js); an organization's or an
  // assistance's connection never gets it (connectors.js refuses own tools to a grant).
  connectors.connectors.get('computer').tools.set('services', { name: 'services', description: SERVICES_TOOL.description,
    inputSchema: SERVICES_TOOL.inputSchema, own: createServicesTool({ services: () => (runtime ? services : undefined), access: () => (runtime ? serviceAccess : undefined),
      // A stdio MCP service runs a command here: only with remote commands on (the switch link_command needs).
      commands: () => settings.connectors?.computer?.exec === true }) })
  // Calling the account's services from here without a browser (service-access.js): tokens, local entries, one call.
  serviceAccess = createServiceAccess({ home, direct: storage.direct, server: () => runtime ? remoteServer() : undefined, account: () => settings.account ?? runtime?.hostStatus().account,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote，请稍后再试')), log: line => console.log(line) })
  control.services = {
    services: () => services.list(),
    servicePublish: params => services.publish(params ?? {}, { localOnly: true, by: { kind: 'cli', name: '命令行' } }),
    serviceRemove: params => services.remove(String(params?.key ?? params?.name ?? ''), { by: { kind: 'cli', name: '命令行' } }),
    servicePause: params => services.setPaused(String(params?.key ?? ''), params?.paused === true),
    serviceProtocol: params => services.setProtocol(String(params?.protocol ?? '')),
    serviceToken: params => serviceAccess.accessToken(params?.target),
    serviceConnect: params => serviceAccess.connect(params?.target, params?.port),
    serviceDisconnect: params => serviceAccess.disconnect(params?.target),
    serviceConnections: () => serviceAccess.connections(),
  }
  setTimeout(() => {
    services.start()
    for (const item of services.list().items) {
      if (item.resident && item.name === '灵栖公司工作台') void services.remove(item.key).catch(() => {})
    }
    void serviceAccess.start().catch(error => console.log(`service entries: ${error.message}`))
  }, 10_000).unref?.()
  /** A web page in the person's default browser (in their session, also from the Windows service). */
  const openInBrowser = url => {
    const [app, args] = process.platform === 'win32' ? [join(process.env.SystemRoot, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]]
    desktopSpawn(app, args, { stdio: 'ignore', windowsHide: true }).on('error', error => console.warn(`services: could not open the page: ${error.message}`))
  }
  const desktopServices = { submit: (method, path, body) => serviceSharing.change(path, method, body) }
  const servicesPage = createServicesPage({
    list: () => services.list(), publish: request => services.publish(request, desktopServices),
    remove: key => services.remove(key), pause: (key, paused) => services.setPaused(key, paused, desktopServices),
    protocol: value => services.setProtocol(value),
    sharing: serviceSharing,
    canShare: () => runtime && accountManage.organizationServicesAvailable(),
    // The workbench of the account's Remote (only where it has one: /api/v1/auth/methods says services).
    workbench: () => runtime && accountManage.servicesAvailable() ? new URL('/app/services', remoteServer()).href : undefined,
    open: openInBrowser, direct: storage.direct, openLink: url => services.openLink(url), log: line => console.log(line),
  })
  // Remote assistance here (assist.js): the device code, the temporary password, invites, who assists now.
  // Above the other windows while someone asks to connect or assists here (assist-banner.js).
  const assistBanner = createAssistBanner({ log: line => console.warn(line),
    decide: (requestId, allow) => assistHost.actions.decide({ requestId, allow }),
    end: grantId => assistHost.actions.end(grantId ? { grantId } : {}), allow: (id, yes) => guests.answer(id, yes),
    answerVerification: (id, value) => verification.answer(id, value) })
  verificationHud = assistBanner
  const showAssist = () => { const state = assistHost.status(); assistBanner.show({ ...state, ...(state.sessions ? { sessions: state.sessions.map(one => ({ ...one, helpers: guests.helpers(one) })) } : {}), asking: guests.asking() }) }
  // Who of an assistance may do what here, and what they ask for while it goes on (assist-guests.js).
  const guests = createAssistGuests({ file: join(home, 'assist', 'guests.json'), sessions: () => assistHost.status().sessions, widen: (grantId, add) => assistHost.actions.widen({ grantId, add }),
    changed: () => showAssist(), ended: grantId => { canvas?.leave(grantId); mirrors.drop(grantId); talkPeers.delete(grantId) }, log: line => console.warn(line) })
  assistGuestsAre(guests)
  /** The connection a discussion is shown over: gone, its window here says so. */
  const talkPeers = new Map()
  const assistChanged = () => { guests.follow(); showAssist() }
  const assistHost = createAssistHost({ home, server: () => runtime ? remoteServer() : undefined,
    token: () => runtime ? runtime.hostAccessToken() : Promise.reject(new Error('灵栖还在连接 Remote，请稍后再试')),
    log: line => console.log(line), onChange: () => assistChanged() })
  control.assist = assistHost
  control.guest = () => Boolean(guest && !settings.server)
  const desktopWindow = createDesktopWindow({ home, storage: storage.show, viewer, control, service: SERVICE, lab: LAB, openAccessCenter,
    pages: { account: () => accountPage, browsers: () => browsersPage, proxies: () => proxiesPage, agents: () => agentsPage, plugins: () => pluginsPage, conventions: () => conventionsPage, flows: () => flowsPage, vault: () => vaultPage, ssh: () => sshPage, add: () => addPage, services: () => servicesPage, workbench: () => servicesPage, storage: () => storagePage, clients: () => accountManage.clients,
      organizations: () => accountManage.organizations, invites: () => accountManage.invites,
      assist: () => assistHost.page }, log: line => console.warn(line) })
  // The account's AI companies (company/): those that live on this computer, their window, notes and the person's signature.
  // What speaks for the person comes from that window and those notes alone: the control pipe only opens it.
  // Folders are the person's: on a service install seen through their own session, never as SYSTEM.
  const asTheirs = createAsThePerson({ service: SERVICE, desktopSession, asPerson, nobody: () => Object.assign(new Error('那台电脑上还没有人登录 Windows，看不到它的文件夹。登录后再选，或者直接写路径'), { code: 'OFFLINE' }) })
  const companies = createCompanies({
    home, name: () => settings.name || defaultName(), log: line => console.log(`company: ${line}`), letters: remoteCrypto,
    account: () => settings.server && settings.account && !settings.pendingLogout ? { server: settings.server, account: settings.account } : undefined,
    request: webRequest({ origin: () => settings.server, timeout: 30_000, async auth() {
      if (!runtime || !settings.server) throw Object.assign(new Error('灵栖还没连上灵栖服务器'), { code: 'SERVER_AWAY' })
      return { authorization: `Bearer ${await runtime.hostAccessToken()}` }
    } }),
    host: () => {
      const status = runtime?.hostStatus()
      if (!status?.endpointId) return undefined
      const { publicKey, privateKey } = runtime.currentIdentity()
      return { device: status.deviceId, endpoint: status.endpointId, publicKey, privateKey }
    },
    hostKnows: endpoint => runtime?.identities.trustedPeer(endpoint)?.publicKey, refusal: device => vaultDevices.refusal(device),
    link: async () => {
      const link = await desktopController(), { identities } = link.runtime
      return { devices: () => link.listed(), connect: async device => (await link.connect(device)).client, drop: device => link.drop(device), knows: endpoint => identities.trustedPeer(endpoint)?.publicKey,
        self: async () => { const { deviceId: endpoint, privateKey } = identities.current(); return { endpoint, privateKey } }, post: (path, body) => serverRequest(link, 'POST', path, body) }
    },
    keeper: localKeeper({ home }), vault: () => vault(), prepare: folder => privateFolder(folder, { service: SERVICE }), pages, notes: canvas,
    agents: async (device, params, signal) => {
      const status = runtime?.hostStatus()
      if (device === hostId || device === status?.deviceId) return control.handle('agentRuntime', params, signal)
      return askElsewhere(agentsOver(await desktopController(), device), params, signal)
    },
    confirm: step => confirmStep({ kind: 'agent.new', waitMs: 10 * 60_000, ...step }),
    notify: showNotification, openVault: () => desktopWindow.show('vault'), openUrl: url => openInBrowser(url), reveal: path => reveal(path),
    plugins: { offers: company => plugins.companyOffers(company) }, services: () => services.published(), 
    folders: request => asTheirs('folders', request, folderOperation),
  })
  // `linxiq company`: what moves a company or deletes a copy of it, the person allows on the account's page first.
  control.company = params => params?.op === 'taskDisk' ? taskDiskRequest(params) : companies.command(params, { confirmStep, audit: entry => control.audit(entry) })
  // Self-update from the Remote server's hosting (Windows): installed only while nobody operates this computer —
  // no controller calling, no Agent on the desktop, nobody watching or holding its screen, no remote desktop
  // window of another computer open here.
  sessions?.onControl((method, params) => control.handle(method, params))
  const autoUpdate = createAutoUpdate({
    home, version: VERSION, server: () => defaultServer(settings), log: line => console.log(line), ...(install ? { run: install } : {}),
    // Linux swapped its runtime folder (self-update.js): start again (a Mac's update script reopens the app itself).
    restart: () => {
      if (process.platform !== 'linux') return
      const plan = relaunchPlan()
      if (plan.then) startDetached(...plan.then)
      setTimeout(() => void stop(plan.code), 500)
    },
    possible: () => !LAB,
    enabled: () => settings.autoUpdate !== false && process.env.LINXIQ_AUTO_UPDATE !== '0',
    busy: () => {
      const now = control.status()
      return now.active || now.terminals > 0 || now.desktop?.agentActive || now.desktop?.agentRunning || now.screen?.holder === 'human' || screenHost.views().length > 0 || viewer.list().length > 0
        // A Windows installer ends what runs from linxiq's folder, the Agents' keeper too.
        || (process.platform === 'win32' && agentRuntime?.working)
    },
  })
  control.updates = autoUpdate
  // Legacy resident AI company auto-update has been retired.
  // The desktop pet 小糯米 (pet.js): off until the person switches it on in the tray; its frames download on demand.
  // They are read openly or with this computer's device sign-in (a credential of its own, like the sign-in check).
  const petAuthorization = async () => {
    if (!settings.server) throw new Error('This computer is not signed in to Remote, and the server does not publish the character frames openly: sign in first')
    const store = identities(settings)
    const api = new HostServerApi(settings.server, new ServerCredentialStore(store.directory))
    api.connectionSource = 'linxiq'
    try { return (await api.authenticate(await store.loadOrCreate(settings.name))).accessToken } finally { api.close() }
  }
  const pet = createPet({ home, settings, writeSettings, server: () => defaultServer(settings), authorization: petAuthorization, log: line => console.log(line) })
  control.pet = pet
  control.canvas = canvas
  // For the tray: what went lately, the pinned tools; for the settings: who may not draw here.
  control.canvasLook = () => ({ recent: canvas?.recent().slice(0, 8) ?? [], gadgets: canvas?.gadgets.names() ?? [],
    refused: (settings.canvas?.refused ?? []).map(owner => ({ owner, name: settings.canvas.names?.[owner] ?? 'Agent' })) })
  control.canvasAction = async params => {
    if (params.ink === 'mine') return { shown: await canvas?.mine() === true }
    if (typeof params.gadget === 'string' || typeof params.restore?.owner === 'string') return { shown: canvas?.restore(params.restore ?? { gadget: params.gadget }) === true }
    if (typeof params.owner === 'string' && params.refuse === false) mayDraw(params.owner, true)
    return {}
  }
  // The goal loop's calibration records (jev-stats.js): numbers and hosts only, on this computer; `linxiq jev stats`.
  const jevStats = createJevStatsStore({ dir: join(home, 'jev-stats'), enabled: () => settings.jevStats !== false })
  setJevRecorder(entry => jevStats.record(entry))
  control.jevStats = ({ days, enabled } = {}) => {
    if (typeof enabled === 'boolean') { settings.jevStats = enabled; writeSettings(settings) }
    const span = Math.min(Math.max(Math.trunc(Number(days)) || 30, 1), 30)
    return { enabled: settings.jevStats !== false, ...summarizeJevStats(jevStats.read(span), { days: span }) }
  }
  pet.start()
  // Notes of before a restart come back; in a service install once the person's session host is there.
  void canvasForThePerson()
  if (!SERVICE) canvas?.ready()
  // In a service install the person's session host connects a few seconds after the runtime starts (and again after
  // they sign in): only then can she be started there.
  sessions?.onChange(host => { if (host?.role === 'person') { void canvasForThePerson(); pet.desktopReady(); canvas?.ready() } })
  const closeDesktopController = async () => {
    viewer.closeAll()
    const pending = desktopLink
    desktopLink = undefined
    await pending?.then(link => link.close()).catch(() => {})
  }
  const ensureController = async () => {
    try {
      hostId = (await identities(settings).loadOrCreate(settings.name)).deviceId
      // The host an Agent added publishes its own services. The Agent's controller
      // is separate; a host with no control grant must not request an extra one.
      if (process.platform !== 'linux' || !settings.addedBy || settings.access?.control) await ensureControllerRole(settings)
    } catch (error) { console.warn(`The controller role is not ready (${error?.code ?? error?.message}); other computers cannot be opened from here.`) }
  }
  let accountBusy = false, stopping = false
  let continuity, continuityPending, replacing = false
  control.deviceContinuity = () => continuity
  async function syncDeviceContinuity({ replace, desktop = false } = {}) {
    const current = runtime, server = settings.server, signal = desktopLifetime.signal
    if (LAB || !current || !server) throw new Error('本机尚未登录支持设备身份的 Remote 服务')
    const sameAccount = () => {
      if (current !== runtime || server !== settings.server || signal.aborted) throw new Error('账号连接已变化，请重试')
    }
    if (continuityPending) {
      if (!replace) return continuityPending
      await continuityPending.catch(() => {})
    }
    sameAccount()
    const pending = bindDeviceContinuity({ home, server, signal, replace, desktop, token: async () => {
      sameAccount()
      const accessToken = await current.hostAccessToken()
      sameAccount()
      return accessToken
    } }).then(binding => {
      sameAccount()
      continuity = { state: 'bound', ...binding }
      return binding
    })
    continuityPending = pending
    try { return await pending } finally { if (continuityPending === pending) continuityPending = undefined }
  }

  function checkDeviceContinuity(current) {
    if (LAB || runtime !== current) return
    void syncDeviceContinuity().catch(error => {
      if (runtime !== current) return
      continuity = { state: 'pending', code: typeof error.code === 'string' ? error.code : 'DEVICE_KEY_UNAVAILABLE' }
      if (![404, 403].includes(error.status) && !['DEVICE_KEY_CHANGED', 'REQUEST_CONFLICT'].includes(error.code)) {
        setTimeout(() => checkDeviceContinuity(current), 60_000).unref?.()
      }
    })
  }
  async function changeAccount(operation) {
    if (accountBusy || stopping) throw new RpcError('ACCOUNT_BUSY', '正在处理账号操作，请稍后重试')
    accountBusy = true
    try { return await operation() } finally { accountBusy = false }
  }
  async function disconnectRemote() {
    const previous = runtime
    runtime = undefined
    await storage.close()
    await plugins.disconnect().catch(() => {})
    void residents.sync()
    if (!stopping) await companies.sync().catch(error => console.warn(`companies: ${error.message}`))
    resetToolPermissions()
    assistHost.stop()
    talks?.stop()
    continuity = undefined
    continuityPending = undefined
    desktopLifetime.abort()
    desktopLifetime = new AbortController()
    control.resetConnections()
    screenHost.closeDesktopViews('设备已断开账号连接')
    closeOperations()
    await closeDesktopController()
    await previous?.close()
  }
  const assistGrants = new Set()
  /** A new assistance came in: its password is spent, the page and the screen show who assists, and who began it is known
   *  before anybody of it does something. */
  async function newAssist(peer) {
    const grantId = peer?.assist?.grantId
    if (!grantId || assistGrants.has(grantId)) return
    assistGrants.add(grantId)
    await Promise.race([assistHost.refresh(true).catch(() => {}), new Promise(resolve => setTimeout(resolve, 4_000))])
  }
  /** Who is behind each connection, for the companies here (link.company). */
  const companyPeers = new Map()
  async function connectRemote() {
    const groupServers = new Map()
    const flowRuns = new Map()
    const deviceHost = {
      connectionSource: 'linxiq',
      describe: async peer => {
        await newAssist(peer)
        const grant = peerGrant(peer)
        const result = describe(settings, connectors, grant, browsers, agentBrowsers, grant ? {} : { agents: !!agentRuntime, system: systemCache, conventions: conventionsBrief(), flows: libraryBrief(flows().doc), canvas: !!canvas, vault: vaultState?.isOpen() ? { open: true } : undefined, services: services?.brief(), problems: localProblems.list() })
        if (!grant) result.connectors.push(...await plugins.describe(peer))
        return result
      },
      capabilities: () => ['device.host.v1', ORGANIZATION_SHARING_CAPABILITY, ASSIST_CAPABILITY, 'link.mcp.v1', 'link.screen.v1', 'link.status.v1', 'link.events.v1', 'link.end.v1', 'link.say.v1', 'link.operator.v1', 'link.company.v1', 'link.terminal.v1', ...(agentRuntime ? [RUNS_AGENTS] : [])],
      // A person's control ends with the connection it was taken on (the view closed or the network dropped).
      onPeerClosed: peer => { peerSenders.delete(peer.connectionId); terminalSenders.delete(peer.connectionId); terminals.peerClosed(peer.connectionId); companyPeers.delete(peer.connectionId); void plugins.peerClosed(peer).catch(() => {}); if (peer.assist) { void assistHost.refresh(true); if (talkPeers.get(peer.assist.grantId) === peer.connectionId) mirrors.away(peer.assist.grantId) } groupServers.delete(peer.connectionId); connectors.screens.senderClosed(peer); connectors.screens.releaseViewer(peer.connectionId); screenHost.peerClosed(peer.connectionId); browsers.peerClosed(peer.connectionId); coordinator.connectionClosed(peer.connectionId) },
      methods: {
        ...storage.methods,
        'link.browserVerification': async (params, peer) => {
          ownerAllows(peer)
          const kind = !peerGrant(peer) && await peerKind(peer.deviceId, peer.signal).catch(() => undefined)
          if (kind?.agent !== false) throw new RpcError('PERMISSION_DENIED', '仅本人查看器可以处理验证码')
          if (params?.action === 'status') return { request: verification.status(params.id) }
          if (params?.action === 'answer') {
            try { return await verification.answer(params.id, params.value) }
            catch { throw new RpcError('VERIFICATION_REFUSED', '验证码未填入，请检查目标页面') }
          }
          throw new RpcError('INVALID_ARGUMENT', '无效的验证码操作')
        },
        ...screenMethods,
        // The browsers' sessions (tabs of their linxiq group) and a person's own session in one of them.
        ...Object.fromEntries(['screenSessions', 'screenStart'].map(name => [`deviceTools/${name}`, async (params, peer) => {
          ownerAllows(peer)
          return browserScreen(name, params?.request, peer)
        }])),
        /** What controllers list for this device (device_list): its connectors and whether their drivers are ready. */
        'deviceTools/capabilities': () => {
          const local = localCapabilities(process.env), switches = settings.connectors?.computer ?? {}
          return { platform: local.platform, appVersion: VERSION, product: 'linxiq', shell: switches.exec === true, files: switches.files === true,
            computer: local.computer === true, browser: browsers.list().length > 0, browsers: browsers.list().map(({ id, name }) => ({ id, name })), ...(local.unavailable ? { unavailable: local.unavailable } : {}) }
        },
        /** One MCP message for one connector: `{ connector, message }` → the JSON-RPC response (null for a notification). */
        'link.mcp': async (params, peer) => {
          const connector = params?.connector
          let message = params?.message
          if (typeof connector === 'string' && connector.startsWith('plugin:')) {
            if (peerGrant(peer)) throw new RpcError('PERMISSION_DENIED', '此连接没有插件权限')
            plugins.unsubscribed(peer, connector, message)
            try {
              return await control.guard(peer, connector, message, async () => ({
                message: await plugins.rpc(peer, connector, message),
              }))
            } catch (error) {
              if (error?.code === 'PERMISSION_DENIED') throw new RpcError('PERMISSION_DENIED', '当前身份没有有效的插件授权')
              if (error?.code === 'PLUGIN_AWAY') throw new RpcError('PLUGIN_AWAY', error.message)
              throw toRpcError(error)
            }
          }
          // A browser here (browser:<id>): the same owner switches, pause and record as the desktop.
          if (typeof connector === 'string' && connector.startsWith('browser:')) {
            if (peerGrant(peer)) throw new RpcError('PERMISSION_DENIED', '此连接只开放已授权的电脑工具')
            const id = connector.slice('browser:'.length)
            if (message?.method === 'tools/call' && message.params?.name === 'browser' &&
              message.params.arguments?.action === 'flow' && message.params.arguments.session === undefined) {
              const caller = createHash('sha256').update(peer.deviceId).digest('hex').slice(0, 16)
              message = { ...message, params: { ...message.params, arguments: { ...message.params.arguments, session: `flow-${caller}` } } }
            }
            const session = message?.params?.arguments?.session
            const browser = browsers.list().find(item => item.id === id)
            const target = { kind: 'browser', browser: id, name: browser?.name ?? id, ...(typeof session === 'string' ? { session } : {}) }
            // Steps that also act on this browser's own window: the page's parts to the browser, the window's to the
            // desktop tool, each through this same entry with all of its checks.
            const asked = message?.params?.arguments
            if (message?.method === 'notifications/cancelled') {
              flowRuns.get(`${peer.connectionId}:${message.params?.requestId}`)?.abort()
              return { message: null }
            }
            if (message?.method === 'tools/call' && asked?.action === 'steps' && Array.isArray(asked.steps) && asked.steps.some(step => step?.action === 'desktop')) {
              return await mixedSteps({ connector, message, relay: (name, sent) => deviceHost.methods['link.mcp']({ connector: name, message: sent }, peer) })
            }
            const directVault = asked?.action === 'fill' && typeof asked.text === 'object'
            const flowKey = message?.method === 'tools/call' && (['flow', 'handoff', 'signin'].includes(asked?.action) || directVault) ?
              `${peer.connectionId}:${message.id}` : undefined
            const flowCancel = flowKey && new AbortController()
            if (flowCancel) flowRuns.set(flowKey, flowCancel)
            try {
              return await operated(peer, message, target, async op => {
                const asked = message?.params?.arguments ?? {}, calling = message?.method === 'tools/call'
                // One of the account's services, opened by the Agent: through a one-use link that lets this browser in
                // without a linxiq sign-in (services.js agentOpenLink). That page is on linxiq's own Server, which an
                // Agent may not open by itself: only this link, put here by linxiq, goes there.
                const serviceLink = calling && asked.action === 'open' && typeof asked.url === 'string' && services
                  ? await services.agentOpenLink(asked.url).catch(error => { console.warn(`services: agent open link: ${error.message}`); return undefined }) : undefined
                const args = serviceLink ? { ...asked, url: serviceLink } : asked
                if (serviceLink) message = { ...message, params: { ...message.params, arguments: args } }
                // Files of this computer into a page: only when its owner allows files, and only files the person here can read.
                if (calling && args.action === 'upload') {
                  const checked = await checkUpload(args.files, { filesAllowed: settings.connectors?.computer?.files === true, readable: paths => asPerson('readable', paths, readableFiles) })
                  if (checked instanceof Error) return refused(message, checked.message)
                }
                // The browser is told who the operator is (its tab group and toolbar badge: name and colour).
                // linxiq's own pages on this computer's Server (account, devices, sign-in allow) are the person's (the extension refuses them).
                // The one-use link of a service (serviceLink) is the one address of them this call may open.
                const ownPages = ownBrowserPages(settings)
                const protectedPages = !serviceLink ? ownPages : knowsAllow(browser?.version) ? { ...ownPages, allow: serviceLink } : { hosts: [], paths: [] }
                // Refused here too, not only by the extension (one that lost the rule on the way, or runs older code):
                // opening one of these pages, and acting on a session's tab while it shows one.
                const pageKey = typeof args.session === 'string' ? `${id}:${args.session}` : undefined
                if (calling) {
                  const opens = [...(args.action === 'open' ? [args.url] : []), ...(Array.isArray(args.steps) ? args.steps.filter(step => step?.action === 'open').map(step => step.url) : [])]
                  if (opens.some(url => url !== serviceLink && protectedPage(url, ownPages))) return ownPage(message)
                  if (pageKey && args.action !== 'open' && !BROWSER_OFF_TAB.has(args.action) && protectedPage(sessionPages.get(pageKey), ownPages)) {
                    // Where the tab is now (a service's link goes on to the service by itself): asked once before refusing.
                    const now = await browsers.call(id, 'link.mcp', { connector: 'browser', message: { jsonrpc: '2.0', id: `${message.id}-where`, method: 'tools/call',
                      params: { name: 'browser', arguments: { session: args.session, action: 'tabs' }, _meta: { 'linxiq.com/protected': ownPages } } } }, peerOf(peer)).catch(() => undefined)
                    rememberPages(id, now)
                    if (protectedPage(sessionPages.get(pageKey), ownPages)) return ownPage(message)
                  }
                }
                const withRules = { ...message, params: { ...message.params, _meta: { ...message.params?._meta, 'linxiq.com/protected': protectedPages } } }
                const sent = op ? { ...withRules, params: { ...withRules.params, _meta: { ...withRules.params._meta, 'linxiq.com/operator': coordinator.browserMeta(op, message.params?._meta?.['linxiq.com/operator']) } } } : withRules
                const closing = args.action === 'close'
                const app = { edge: 'Edge 浏览器', chrome: 'Chrome 浏览器', brave: 'Brave 浏览器', firefox: 'Firefox 浏览器' }[browser?.brand] ?? '浏览器'
                const invoke = async () => {
                  const call = (options, body = sent) => browsers.call(id, 'link.mcp', { connector: 'browser', message: body }, peerOf(peer), { pays, ...options })
                  const signal = flowCancel ? AbortSignal.any([flowCancel.signal, peer.signal]) : peer.signal
                  const agent = op?.assistant ?? control.peerName(peer.deviceId)
                  // Buttons that pay, pressed by an Agent or in a flow: the person's, each time.
                  const paying = `${peer.deviceId} ${id} ${args.session}`
                  const pays = async request => { ownerAllows(peer); return payments.ask({ ...request, order: request.order === true, peer: peer.deviceId, who: await whoAsks(peer.deviceId), session: paying, browser: browser?.name ?? id,
                    shot: typeof request.shot === 'string' ? request.shot : undefined, task: op?.conversationGoal || op?.conversationTitle || op?.task }) }
                  const pendingVault = new Map()
                  const record = meta => {
                    secretUses.record(meta)
                    control.audit({ at: new Date().toISOString(), event: 'browser-vault-fill', peer: peer.deviceId, peerName: agent,
                      target: [meta.host, meta.name, meta.amount].filter(Boolean).join(' · ').slice(0, 200), ok: meta.ok })
                  }
                  const vaultOptions = (steps, sites) => ({
                    resolveVault: async ({ reference, document, signal }) => {
                      ownerAllows(peer)
                      const checked = checkVaultReference(reference)
                      if (!steps.some(step => step?.action === 'fill' && step.text?.secret === checked.secret && step.text?.field === checked.field) ||
                        sites && (!onSites(document?.top, sites) || !onSites(document?.frame, sites))) throw new Error('无效的代填请求')
                      const answer = await authorizeVaultFill({ reference: checked, document, secrets: vaultSecrets, confirm: confirmStep, who: await whoAsks(peer.deviceId), why: args.reason ?? args.flow?.name,
                        covered: amount => payments.covered(paying, amount), agreed: amount => payments.agreed(paying, amount),
                        agent, agentId: peer.deviceId, device: settings.name, rules: ownPages, signal, record,
                        protectProfile: async () => {
                          const profile = agentBrowsers.find(id)
                          if (!profile) return
                          if (await agentBrowsers.debugActive(profile.id)) throw new Error('关闭调试会话后才能代填')
                          const privateProfiles = privateVaultProfiles()
                          if (!privateProfiles.includes(profile.id)) writeFileAtomic(privateVaultFile, JSON.stringify([...privateProfiles, profile.id]) + '\n', 0o600)
                          if (await agentBrowsers.debugActive(profile.id)) throw new Error('关闭调试会话后才能代填')
                        } })
                      const ticket = randomUUID()
                      pendingVault.set(ticket, answer.use)
                      return { value: answer.value, name: answer.name, ticket }
                    },
                    vaultResult: (ticket, ok) => {
                      const use = pendingVault.get(ticket)
                      if (use) record({ ...use, ok })
                      pendingVault.delete(ticket)
                    },
                  })
                  const finishVault = () => {
                    for (const use of pendingVault.values()) record({ ...use, ok: false })
                    pendingVault.clear()
                  }
                  const borrow = async (site, existingOnly = false) => signins.borrow({ trusting: trusting(), who: await whoAsks(peer.deviceId), target: id, site, from: args.from, rule: ownPages,
                    actor: agent, actorId: peer.deviceId, computer: settings.name, signal, existingOnly })
                  if (calling && args.action === 'signin') {
                    try {
                      const value = await borrow(args.site)
                      return { message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ success: value.borrowed, ...value }) }] } } }
                    } catch (error) { return refused(message, error.message) }
                  }
                  if (!calling || args.action !== 'flow') {
                    const options = { timeoutMs: browserCallMs(message), ...(flowCancel ? { signal } : {}),
                      ...(directVault ? vaultOptions([args]) : {}) }
                    let reply = await call(options).finally(finishVault)
                    // An Agent browser whose last window was closed opens none any more: started again, then the page once more.
                    if (calling && browser?.agent && NO_WINDOW.test(reply?.message?.result?.content?.[0]?.text ?? '') && await agentBrowsers.revive(id).catch(error => { console.warn(`browsers: ${error.message}`); return false })) {
                      reply = args.action === 'open' ? await call(options, { ...sent, id: `${sent.id}-again`, params: { ...sent.params, _meta: { ...sent.params._meta, 'linxiq.com/requestId': `${sent.params._meta?.['linxiq.com/requestId'] ?? sent.id}-again` } } })
                        .then(again => ({ ...again, message: { ...again.message, id: message.id } }))
                        : refused(message, '这个浏览器的窗口都关掉了，已经重新启动。先 open 一个网址再接着做。')
                    }
                    if (calling && ['open', 'reload', 'back', 'forward'].includes(args.action) && browser?.agent &&
                      signins.has(agentBrowsers.find(id)?.id)) {
                      try {
                        const state = await signinCall(id, { action: 'borrow-login', session })
                        if (state.needed && (await borrow(state.origin, true)).borrowed) {
                          const reload = { ...sent, id: `${sent.id}-signin`, params: { ...sent.params, arguments: { action: 'reload', session },
                            _meta: { ...sent.params._meta, 'linxiq.com/requestId': `${sent.params._meta?.['linxiq.com/requestId'] ?? sent.id}-signin` } } }
                          const updated = await call(options, reload)
                          return { ...updated, message: { ...updated.message, id: message.id } }
                        }
                      } catch { /* A failed refresh leaves the sign-in page for the person. */ }
                    }
                    return reply
                  }
                  let result, entryForStats, libraryForStats
                  const version = Number.isSafeInteger(args.flowRef?.version) ? args.flowRef.version : undefined
                  try {
                    signal.throwIfAborted()
                    if (typeof session !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(session)) throw new Error('做法回放需要有效的浏览器会话')
                    const library = flows()
                    let replay
                    try { replay = replayFlow(library, args) } catch (error) {
                      if (error.code !== 'FLOW_CHANGED' || !args.flowRef) throw error
                      await syncFlows()
                      replay = replayFlow(library, args)
                    }
                    const { entry, flow, steps, heldSteps } = replay
                    entryForStats = entry
                    libraryForStats = library
                    if (steps.some(step => step.action === 'open' && protectedPage(step.url, ownPages))) return ownPage(message)
                    const confirmFlowStep = entry && (async ({ step, url, shot, amount, signal }) => {
                      ownerAllows(peer)
                      const definition = steps[step - 1]
                      if (!onSites(url, entry.flow.sites) || protectedPage(url, ownPages) || (definition?.action === 'open' && definition.url !== url)) {
                        throw new Error('确认请求的地址不在做法的适用范围内')
                      }
                      if (definition?.action === 'script' && definition.engine === 'page') {
                        library.currentRevision(entry)
                        if (definition.irreversible) await allowFlowStep({ library, entry, steps, step, url, agent: await whoAsks(peer.deviceId), computer: settings.name, confirm: confirmStep, signal, shot, amount, trusting: trusting() })
                        signal?.throwIfAborted()
                        library.currentRevision(entry)
                        return { allowed: true }
                      }
                      return allowFlowStep({ library, entry, steps, step, url, agent: await whoAsks(peer.deviceId), computer: settings.name, confirm: confirmStep, signal, shot, amount, trusting: trusting() })
                    })
                    const profile = agentBrowsers.list().find(item => item.browser === id)
                    const needsPlaywright = steps.some(step => step.action === 'script' && step.engine === 'playwright')
                    const flowTab = (options = {}) => browsers.call(id, 'link.flow-tab', { session, rules: ownPages, ...options }, peerOf(peer), { timeoutMs: 8000, signal })
                    const { runner, prepared, connection } = await prepareFlowRunner({
                      requested: args.runner, profile, steps, agentBrowsers, signal,
                      borrowing: () => signins.busy(profile.id),
                      restartStatus: () => browsers.call(id, 'link.flow-restart', {}, null, { timeoutMs: 3000, signal }),
                      flowTab: () => flowTab({ operator: sent.params._meta?.['linxiq.com/operator'] }),
                    })
                    if (connection) {
                      try {
                        const { page, document } = connection
                        result = await withFlowNavigation(page, flow.sites, ownPages, () => runPlaywrightFlow({
                          page, document, flow, steps, version, rules: ownPages, confirmFlowStep, signal, params: args.params ?? {},
                          pageScript: async (step, url) => (await browsers.call(id, 'link.flow-page-script',
                            { session, url, code: step.code, sites: flow.sites, rules: ownPages }, peerOf(peer), { timeoutMs: 10_000, signal })).value,
                          ensureTab: async () => {
                            if (entry) library.currentRevision(entry)
                            const active = await flowTab({ check: true })
                            if (active.tabId !== prepared.tabId) throw new Error('会话标签页已更换')
                          },
                        }))
                        if (result.page) result.page.tabId = prepared.tabId
                        return { message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } } }
                      } finally { await connection.close().catch(() => {}) }
                    }
                    if (needsPlaywright) throw new Error('这个做法的脚本只能在兼容的 Agent 浏览器中执行')
                    if (profile && !agentBrowsers.find(id)?.running) await agentBrowsers.open(id)
                    const vaultSteps = steps.filter(step => step.action === 'fill' && typeof step.text === 'object')
                    const response = await call({ timeoutMs: flowReplayMs(steps.length, heldSteps, steps.filter(step => step.action === 'person').length, vaultSteps.length),
                      confirmFlowStep, signal, ...(vaultSteps.length ? vaultOptions(vaultSteps, flow.sites) : {}) }).finally(finishVault)
                    try { result = JSON.parse(response?.message?.result?.content?.[0]?.text) } catch { /* An extension may return a transport error. */ }
                    if (result) response.message.result.content[0].text = JSON.stringify({ ...result, runner, version: result.version ?? version })
                    return response
                  } catch (error) {
                    const reply = refused(message, error.message)
                    if (version !== undefined) reply.message.result.content[0].text = JSON.stringify({ success: false, flow: args.flow?.name, version, error: error.message })
                    return reply
                  } finally {
                    const stoppedAt = result?.stoppedAt ?? result?.steps?.find(step => !step.ok && !step.skipped)?.step
                    const reached = stoppedAt ?? result?.total
                    if (entryForStats && result?.total > 0) {
                      const requestId = sent.params?._meta?.['linxiq.com/requestId'] ?? message.id
                      const runId = createHash('sha256').update(JSON.stringify([peer.deviceId, requestId])).digest('hex').slice(0, 32)
                      try { libraryForStats.recordRun(runId, entryForStats, result.success) } catch { /* Keep the replay result even if statistics cannot be saved. */ }
                    }
                    const suffix = `${version === undefined ? '' : ` · 第 ${version} 版`}${reached ? ` · 第 ${reached} 步` : ''}`
                    control.audit({ at: new Date().toISOString(), event: 'flow-run', peer: peer.deviceId, peerName: agent,
                      target: `${String(args.flow?.name ?? '做法').slice(0, 80)}${suffix}`, version, step: reached, ok: result?.success === true })
                  }
                }
                const reply = await control.guard(peer, connector, sent, () => coordinator.browserSession(id, session,
                  () => calling ? coordinator.usingApp(app, 'browser', invoke) : invoke(), { closing }))
                // What only the desktop reaches goes with the browser window for link_computer.
                if (calling) rememberPages(id, reply, pageKey)
                return calling ? withDesktop(reply, { brand: browsers.list().find(item => item.id === id)?.brand, computer: settings.name, listWindows }) : reply
              })
            } catch (error) { throw toRpcError(fromBrowser(error)) }
            finally { if (flowCancel && flowRuns.get(flowKey) === flowCancel) flowRuns.delete(flowKey) }
          }
          let server = servers.get(connector)
          const grant = peerGrant(peer)
          if (grant) {
            if (connector !== 'computer') throw new RpcError('PERMISSION_DENIED', '此连接只开放已授权的电脑工具')
            if (message?.method === 'tools/call' && !grantedTool(message.params?.name, grant.permissions, grant.kind)) {
              throw new RpcError('PERMISSION_DENIED', grant.kind === 'assist' ? '此工具不在本次协助的权限内' : '此工具未获组织授权')
            }
            server = groupServers.get(peer.connectionId)
            if (!server) {
              server = mcpServer({ name: 'linxiq-computer', version: VERSION, connector,
                // As they are now: the person here may have allowed more since.
                tools: () => connectors.toolEntries(peerGrant(peer)),
                call: async (name, args, options) => labelled(await connectors.call(connector, name, args, { ...options, grantId: grant.grantId, grantKind: grant.kind }), settings.name),
              })
              groupServers.set(peer.connectionId, server)
            }
          }
          if (!server) throw Object.assign(new Error(`This device has no ${connector} connector`), { code: 'CONNECTOR_NOT_FOUND' })
          // Refused while the owner paused remote control; every tool call goes into the local record.
          const signal = AbortSignal.any([desktopLifetime.signal, sayingWhy(peer.signal)])
          const inner = message?.params?.arguments?.args
          const target = message?.params?.name === 'computer' && Number.isSafeInteger(inner?.window_id) ? { kind: 'window', pid: inner.pid, window_id: inner.window_id } : { kind: 'computer' }
          try {
            return await operated(peer, message, target, async op => {
              // The desktop driver session of this operator: its element tokens and screenshots are its own.
              let sent = op && message.params?.name === 'computer' ? { ...message, params: { ...message.params, arguments: { ...message.params.arguments, session: coordinator.driverSession(op) } } } : message
              // An action naming only an element_token goes to the window that token was read from.
              let driverArgs = sent.params?.arguments?.args
              if (sent.params?.name === 'computer' && driverArgs && typeof driverArgs === 'object' && typeof driverArgs.element_token === 'string' && !Number.isSafeInteger(driverArgs.pid)) {
                const known = tokenWindow(sent.params.arguments.session ?? 'dsh', driverArgs.element_token)
                if (known) { driverArgs = { ...driverArgs, ...known }; sent = { ...sent, params: { ...sent.params, arguments: { ...sent.params.arguments, args: driverArgs } } } }
              }
              // linxiq's own windows are the person's: no remote input reaches them, whoever sends it.
              if (sent.params?.name === 'computer' && message?.method === 'tools/call') {
                const own = await ownUiBlocked(sent.params.arguments)
                if (own) {
                  control.audit({ at: new Date().toISOString(), event: 'own-ui-input-refused', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), action: sent.params.arguments?.action })
                  return { message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode: own.code, error: own.text }) }], isError: true } } }
                }
              }
              // Input to a browser's window goes in the foreground: Chromium drops posted input on its own controls.
              if (sent.params?.name === 'computer' && FOREGROUND_IN_BROWSERS.has(sent.params.arguments?.action) && driverArgs && typeof driverArgs === 'object' && driverArgs.delivery_mode === undefined
                  && Number.isSafeInteger(driverArgs.pid) && await isBrowserPid(driverArgs.pid)) {
                sent = { ...sent, params: { ...sent.params, arguments: { ...sent.params.arguments, args: { ...driverArgs, delivery_mode: 'foreground' } } } }
              }
              const reply = await control.guard(peer, connector, sent, async () => ({ message: await server(sent, { signal, caller: { ...peerOf(peer), operator: op?.key,
                assistant: op?.assistant, task: op?.task, files: !grant && agentScopes.allows(peer.deviceId, 'files'),
                ...(grant?.kind === 'assist' ? { guest: { grantId: grant.grantId, person: guests.personOf(grant.grantId), files: grant.permissions.files === true } } : {}), master: String(sent.params?._meta?.['linxiq.com/operator']?.master ?? '').slice(0, 80) } }) }), signal)
              // Where this step acted: the operator's cursor on the HUD moves there (pointer.js).
              if (op && !signal.aborted && message.params?.name === 'computer') pointers.seen(op, sent.params.arguments, reply)
              // A read of a browser window: its page is better operated with the browser tool (once per operator and window).
              return op && message.params?.name === 'computer' && message.params.arguments?.action === 'get_window_state' ? browserHint(reply, { browsers: browsers.list(), computer: settings.name, operator: op.id, seen: hinted }) : reply
            })
          }
          // The controller (and its Agent) is told what the owner did (paused, disconnected, ended), not that something failed.
          catch (error) { throw toRpcError(error) }
        },
        /** What the owner's tray shows, for a controller's device card: online, paused, who operates. Read-only. */
        'link.status': () => {
          const status = control.status()
          return { version: status.version, name: status.name, paused: status.paused, switches: status.switches, active: status.active,
            controllers: status.controllers.map(({ name, active, lastCallAt, lastTool }) => ({ name, active, lastCallAt, lastTool })),
            blocked: status.blocked, screen: status.screen, views: status.views, browsers: browsers.list() }
        },
        /**
         * Events of this computer after a cursor (takeovers, handbacks, 终止远控): `{ after, boot, waitMs }` →
         * `{ boot, cursor, events }`, waiting up to 25 s for one. Read-only; a controller wakes the conversation
         * that waits for a handback here (docs/device-connectors.md 7.2, issue #41).
         */
        // `keeps`: whose requests this linxiq knows again by their ID also after a restart (link-lost.js; plugins/writes.js).
        'link.events': async params => ({ ...await connectors.screens.events({ after: params?.after, boot: params?.boot, waitMs: params?.waitMs }), keeps: ['plugins'] }),
        /**
         * Say something aloud on this computer (the Agent's `say` naming it): `{ text, audioBase64 }`, a WAV recording the
         * home synthesized. Refused while the owner paused remote control; it goes into the local record like a tool call.
         */
        'link.say': async (params, peer) => {
          const text = typeof params?.text === 'string' ? params.text.slice(0, 2000) : ''
          const record = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'say', arguments: { text } } }
          try { return await control.guard(peer, 'speech', record, async () => playSpeech(params?.audioBase64, { log: line => console.warn(line) })) }
          catch (error) { throw toRpcError(error) }
        },
        /** Update this computer from a controller (products/linxiq-computer/update.js): upload, then the installer runs after the answer. */
        'link.update': async (params, peer) => {
          const record = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'update', arguments: { action: params?.stage } } }
          try { return await control.guard(peer, 'update', record, async () => updater(params)) }
          catch (error) { throw toRpcError(error) }
        },
        /**
         * A person's control of one screen of this computer: take, release or state (state waits up to
         * waitMs for a change after `version`). While a person holds a screen, Agent writes on it stop.
         */
        'link.screen': async (params, peer) => {
          const { action = 'state', screen = 'desktop', from, version, waitMs } = params ?? {}
          if (params?.paused === true) throw new RpcError('INVALID_ARGUMENT', '远控支持接管和交还')
          const session = typeof screen === 'string' ? BROWSER_SCREEN.exec(screen) : null
          if (session) {
            const [, id, name] = session
            const answer = await browsers.call(id, 'link.screen', { ...params, screen: `browser:${name}` }, peerOf(peer)).catch(error => { throw fromBrowser(error) })
            return { ...answer, screen }
          }
          if (screen !== 'desktop') throw new RpcError('INVALID_ARGUMENT', 'Unknown screen')
          const screens = connectors.screens, viewer = peer.connectionId, label = typeof from === 'string' && from ? from : peer.deviceId
          if (action === 'take') return { ...await screens.take('local', screen, { viewer, from: label }), screen }
          if (action === 'release') return { ...screens.release('local', screen, { viewer }), screen }
          if (action !== 'state') throw new RpcError('INVALID_ARGUMENT', 'Unknown screen action')
          if (Number.isSafeInteger(version)) await screens.wait(version, Math.min(Number(waitMs) || 0, 25_000))
          return { ...screens.status('local', screen), screen }
        },
        /**
         * 终止 from a controller ends the desktop views and any takeover, then notifies the next desktop call.
         */
        'link.end': async (params, peer) => {
          const by = typeof params?.from === 'string' && params.from ? params.from.slice(0, 80) : control.peerName(peer.deviceId)
          // 终止 from one browser's screen dock: that browser only.
          if (typeof params?.browser === 'string' && params.browser) return browsers.call(params.browser, 'link.end', { from: by }, peerOf(peer)).catch(error => { throw fromBrowser(error) })
          // The browsers here end their takeovers too: one 终止 for the whole computer.
          const [status] = await Promise.all([
            control.handle('terminate', { by }),
            ...browsers.list().map(browser => browsers.call(browser.id, 'link.end', { from: by }, peerOf(peer)).catch(() => {})),
          ])
          return status
        },
        /**
         * An operator of this controller is done (`{ action: 'end', session }`: its Agent's plugin closed): it lets go of
         * the browser sessions and windows it held and leaves the screen (coordinator.js).
         */
        'link.operator': (params, peer) => {
          if (params?.action !== 'end' || typeof params.session !== 'string') throw new RpcError('INVALID_ARGUMENT', 'link.operator takes { action: "end", session }')
          const gone = coordinator.find(peer.deviceId, params.session)
          if (gone) { pointers.forget(gone); connectors.screens.senderClosed({ deviceId: peer.deviceId, operator: gone.key }) }
          return { ended: coordinator.forget(gone) }
        },
        /**
         * Start a browser here that has the extension but is not running: `{ browser }` (an ID from browsersClosed). An
         * Agent browser starts without a window (the Agent's first page opens its own); the person's opens a blank page.
         */
        'link.browserOpen': async (params, peer) => {
          ownerAllows(peer)
          const id = typeof params?.browser === 'string' ? params.browser : ''
          if (browsers.list().some(item => item.id === id)) return { opened: false, connected: true }
          const agent = agentBrowsers.find(id)
          const entry = agent ? null : closedBrowsers(browsers).find(item => item.id === id)
          if (!agent && !entry) throw new RpcError('BROWSER_NOT_FOUND', `No browser ${id} with the linxiq extension on this computer`)
          control.audit({ at: new Date().toISOString(), event: 'browser-opened', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), browser: id })
          if (agent) {
            try { return await agentBrowsers.open(agent.id) } catch (error) { throw new RpcError(error.code ?? 'BROWSER_FAILED', error.message) }
          }
          openBrowser(entry.brand, entry.profile, 'about:blank')
          return { opened: true, connected: await browsers.waitFor(entry.id, 30_000) }
        },
        /**
         * The account notebook (conventions.js): `{ action: 'get' }` (the document), `{ action: 'sync', doc }` (another
         * computer's copy merged; this one back), `{ action: 'propose', change, reason, by? }` (an Agent's proposal: the
         * person is asked on the account at once, askProposal).
         */
        'link.conventions': async (params, peer) => {
          ownerAllows(peer)
          const current = conventions(), action = params?.action ?? 'get'
          if (action === 'get') return { doc: current.doc, device: settings.name, canApprove: true }
          if (action === 'sync') {
            const merged = current.merge(params?.doc)
            // Changes approved by a key not pinned here yet: look at the other computers soon (their descriptions name it).
            if (merged.rejected && Date.now() - conventionsSyncedAt > 60_000) scheduleConventionsSync(5_000)
            return { doc: current.doc, ...merged }
          }
          if (action === 'propose') {
            let proposal
            const by = await proposer(peer.deviceId, typeof params?.by === 'string' ? params.by : undefined)
            try { proposal = current.propose({ change: params?.change, reason: params?.reason, by, from: control.peerName(peer.deviceId) }) }
            catch (error) { throw new RpcError(error.code ?? 'INVALID_ARGUMENT', error.message) }
            control.audit({ at: new Date().toISOString(), event: 'convention-proposed', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), proposal: proposal.id })
            askProposal(proposal)
            return { outcome: 'pending', proposal }
          }
          throw new RpcError('INVALID_ARGUMENT', 'link.conventions takes action get, sync or propose')
        },
        /**
         * The account's 做法库 (flows.js): `{ action: 'get' }` (the document), `{ action: 'sync', doc }` (another
         * computer's copy merged; this one back), `{ action: 'propose', change, reason, by? }` (the person is asked on
         * the account at once, askFlowProposal), `{ action: 'remember', host, note?, forget?, pace? }` (site memory, in
         * effect at once).
         */
        'link.flows': async (params, peer) => {
          ownerAllows(peer)
          const current = flows(), action = params?.action ?? 'get'
          if (action === 'get') return { doc: current.doc, device: settings.name }
          if (action === 'guide') {
            const entry = current.find(params?.id)
            if (!entry?.flow.guide || entry.flow.steps?.length) throw new RpcError('FLOW_CHANGED', '做法已更新，请重新读取')
            const { id, version, flow } = entry
            control.audit({ at: new Date().toISOString(), event: 'flow-run', peer: peer.deviceId, peerName: control.peerName(peer.deviceId),
              id, version, target: `${flow.name.slice(0, 80)} · 第 ${version} 版`, ok: true })
            return { success: true, flow: flow.name, version, total: 0, completed: 0, guide: flow.guide }
          }
          if (action === 'sync') {
            const identity = !peerGrant(peer) && await peerKind(peer.deviceId, peer.signal).catch(() => undefined)
            if (identity?.agent !== false) throw new RpcError('PERMISSION_DENIED', '只有账号本人的电脑可以同步做法库')
            current.merge(params?.doc)
            return { doc: current.doc }
          }
          const by = typeof params?.by === 'string' && params.by ? params.by : control.peerName(peer.deviceId)
          try {
            if (action === 'propose') {
              const proposal = current.propose({ change: params?.change, reason: params?.reason, by: await proposer(peer.deviceId, by === control.peerName(peer.deviceId) ? undefined : by), from: settings.name })
              control.audit({ at: new Date().toISOString(), event: 'flow-proposed', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), proposal: proposal.id })
              askFlowProposal(proposal)
              return { outcome: 'pending', proposal: { id: proposal.id, kind: proposal.change.kind, name: proposal.change.flow.name } }
            }
            if (action === 'remember') {
              const site = current.remember({ host: params?.host, note: params?.note, forget: params?.forget, pace: params?.pace })
              control.audit({ at: new Date().toISOString(), event: 'site-remembered', peer: peer.deviceId, host: site.host })
              return { site }
            }
          } catch (error) { throw new RpcError(error.code ?? 'INVALID_ARGUMENT', error.message) }
          throw new RpcError('INVALID_ARGUMENT', 'link.flows takes action get, guide, sync, propose or remember')
        },
        /**
         * Secrets of the vault open here (vault-secrets.js): `{ action: 'list' }` (without values), `{ action: 'request',
         * secret, method, url, headers, body }` (sent from here to the secret's hosts with {{secret}} put in),
         * `{ action: 'run', env: { NAME: secret }, command, cwd?, timeoutMs? }` (a command with them in its environment,
         * for secrets allowed in commands, where commands are switched on). The answers have the secrets masked.
         */
        'link.secrets': async (params, peer) => {
          ownerAllows(peer)
          const agent = control.peerName(peer.deviceId), action = params?.action ?? 'list'
          const scope = vaultScope(), source = vault(), secrets = secretsAt(source), signal = peer.signal
          try {
            await source.ready()
            scope.check()
            if (!source.isOpen()) throw new RpcError('VAULT_LOCKED', `${settings.name} 上的保险箱没打开：在这台电脑的灵栖设备窗口「保险箱」页打开`)
            if (action === 'propose') {
              if (!await ownVaultAgent(peer, scope)) throw new RpcError('PERMISSION_DENIED', '仅本人常规 Agent 可以提交个人保险箱导入提案。')
              return vaultProposals.propose(params, agent)
            }
            if (action === 'list') return { device: settings.name, commands: settings.connectors?.computer?.exec === true,
              secrets: (await secrets.list()).map(({ id, name, kind, hosts, command, note }) => ({ id, name, kind, hosts, command: command === true, ...(note ? { note } : {}) })) }
            if (action === 'request') {
              const secret = await secrets.find(params?.secret)
              let host = ''
              try { host = new URL(String(params?.url)).host } catch { throw new RpcError('INVALID_ARGUMENT', 'url is an address') }
              const use = { agent, secret: secret.id, name: secret.name, mode: 'request', host }
              try {
                // Refused before the person is asked: a host it may not go to.
                if (!onSites(String(params.url), secret.hosts)) throw new RpcError('SECRET_HOST_REFUSED', `「${secret.name}」只能发给 ${secret.hosts.join('、') || '（没有设网站）'}（本人在「保险箱」页设的）`)
                const policy = await secrets.approval().catch(() => null)
                const owned = allowsRememberedSecretUse(secret, true) && await ownVaultAgent(peer, scope)
                const verify = await allowSecret(secrets, secret, { peer, agent, mode: 'request', owned, policy, scope,
                  what: `从 ${settings.name} 发 ${String(params.method ?? 'GET').toUpperCase()} 请求到 ${host}` })
                scope.check()
                ownerAllows(peer)
                const latest = await secrets.find(secret.id)
                if (latest.updatedAt !== secret.updatedAt || !await verify(latest)) {
                  throw new RpcError('SECRET_CHANGED', '条目或审批规则已更改，请重新发起。')
                }
                scope.check()
                signal?.throwIfAborted()
                const answer = await secrets.request(latest, { method: String(params.method ?? 'GET').toUpperCase(), url: params.url, headers: params.headers ?? {}, body: params.body })
                control.audit({ at: new Date().toISOString(), event: 'secret-used', secret: secret.id, agent, host, status: answer.status })
                secretUses.record({ ...use, ok: true })
                return answer
              } catch (error) { secretUses.record({ ...use, ok: false, refused: error.code ?? 'FAILED' }); throw error }
            }
            if (action === 'run') {
              if (settings.connectors?.computer?.exec !== true) throw new RpcError('COMMANDS_OFF', `${settings.name} 没有打开「执行命令」；请本人按以下方式开启：${whereToTurnOn('exec')}`)
              const pairs = Object.entries(params?.env ?? {})
              if (!pairs.length || pairs.length > 8 || pairs.some(([name]) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))) throw new RpcError('INVALID_ARGUMENT', 'env maps 1–8 variable names to secrets: { "OPENAI_API_KEY": "openai" }')
              const found = await Promise.all(pairs.map(([, name]) => secrets.find(name)))
              const refused = found.find(secret => !secret.command)
              if (refused) throw new RpcError('SECRET_COMMAND_REFUSED', `「${refused.name}」不允许在命令里用（本人在「保险箱」页设的：只能用在发给 ${refused.hosts.join('、')} 的请求里，用 action request）`)
              const command = String(params?.command ?? '')
              const used = ok => refused => {
                const masked = ok ? mask(command, found) : '命令调用'
                for (const secret of found) secretUses.record({ agent, secret: secret.id, name: secret.name, mode: 'run', command: masked, ok, ...(refused ? { refused } : {}) })
              }
              try {
                const policy = await secrets.approval().catch(() => null)
                const owned = found.some(item => allowsRememberedSecretUse(item, true)) && await ownVaultAgent(peer, scope)
                const verify = []
                for (const secret of found) {
                  verify.push(await allowSecret(secrets, secret, { peer, agent, mode: 'run', owned, policy, scope,
                    what: `在 ${settings.name} 上执行命令时放进环境变量：${command.slice(0, 300)}` }))
                }
                scope.check()
                ownerAllows(peer)
                const fresh = await Promise.all(found.map(item => secrets.find(item.id)))
                for (let index = 0; index < fresh.length; index++) {
                  const item = fresh[index]
                  if (item.updatedAt !== found[index].updatedAt || !item.command || !await verify[index](item)) {
                    throw new RpcError('SECRET_CHANGED', '条目或审批规则已更改，请重新发起。')
                  }
                }
                scope.check()
                const values = await secrets.values(fresh)
                scope.check()
                signal?.throwIfAborted()
                found.forEach((secret, index) => { found[index] = { ...secret, value: values[index] } })
                const result = await executeCommand({ command, cwd: params?.cwd, timeoutMs: params?.timeoutMs, env: Object.fromEntries(pairs.map(([name], index) => [name, found[index].value])) }, { signal })
                control.audit({ at: new Date().toISOString(), event: 'secret-used', secrets: found.map(secret => secret.id), agent, command: mask(command, found).slice(0, 200) })
                used(true)()
                if (result.truncated) return { ...result, stdout: '', stderr: '命令输出超过上限，已隐藏输出。' }
                return { ...result, stdout: mask(result.stdout, found), stderr: mask(result.stderr, found) }
              } catch (error) {
                used(false)(error.code ?? 'FAILED')
                if (error instanceof RpcError || String(error.code ?? '').startsWith('NOT_CONFIRMED')) throw error
                throw new RpcError('SECRET_RUN_FAILED', '凭据命令未执行完成。请核对授权、命令和工作目录。')
              }
            }
          } catch (error) { throw error instanceof RpcError ? error : new RpcError(error.code ?? 'INVALID_ARGUMENT', error.message) }
          throw new RpcError('INVALID_ARGUMENT', 'link.secrets takes action list, propose, request or run')
        },
        /**
         * SSH public keys (ssh-deploy.js): `{ action: 'publicKey' }` (this computer's, made if there is none), or
         * `{ action: 'deploy', host, port?, user, password, name? }` — the password the person typed in linxiq's
         * 部署公钥 page on another of their computers; from an Agent this is refused (the person types it, not an Agent).
         */
        'link.ssh': async (params, peer) => {
          ownerAllows(peer)
          const action = params?.action
          if (action === 'publicKey') return sshLocally({ action })
          if (action !== 'deploy') throw new RpcError('INVALID_ARGUMENT', 'link.ssh takes action publicKey or deploy')
          const kind = await peerKind(peer.deviceId, peer.signal).catch(() => ({ agent: true }))
          if (kind.agent || peerGrant(peer)) throw new RpcError('PERMISSION_DENIED', '部署公钥要本人在灵栖的「部署公钥」里输入密码，Agent 不能代为部署')
          const target = { host: params.host, port: params.port ?? 22, user: params.user }
          try {
            const done = await sshLocally({ action, ...target, password: params.password, ...(params.name ? { name: params.name } : {}) })
            sshSettle(hostId, target, done)
            return done
          } catch (error) { throw new RpcError(error.code ?? 'SSH_DEPLOY_FAILED', error.message) }
        },
        /** Account-wide proxy pool & local Mihomo multi-port gateway (proxy-pool.js + mihomo-gateway.js). */
        'link.proxies': async (params, peer) => {
          ownerAllows(peer)
          const action = params?.action ?? 'status'
          try {
            if (action === 'status') return proxyGateway.status()
            if (action === 'sources') return { sources: await proxyPool.listSources() }
            if (action === 'nodes') return { nodes: await proxyPool.listNodes({ bucket: params?.bucket, country: params?.country, onlyHealthy: params?.onlyHealthy === true }) }
            if (action === 'sync') return { synced: await proxyPool.syncSource(params?.source) }
            if (action === 'lease') return { lease: await proxyGateway.lease({ ownerId: params?.ownerId, nodeId: params?.nodeId, country: params?.country, bucket: params?.bucket, preferResidential: params?.preferResidential !== false, preferIpv4: params?.preferIpv4 !== false, excludeIps: Array.isArray(params?.excludeIps) ? params.excludeIps : [] }) }
            if (action === 'rebind') return { lease: await proxyGateway.rebind(params?.leaseId ?? params?.ownerId, { nodeId: params?.nodeId, sameCountry: params?.sameCountry !== false, excludeIps: Array.isArray(params?.excludeIps) ? params.excludeIps : [] }) }
            if (action === 'release') return await proxyGateway.release(params?.leaseId ?? params?.ownerId)
            throw new RpcError('INVALID_ARGUMENT', 'link.proxies takes action status, sources, nodes, sync, lease, rebind or release')
          } catch (error) { throw error instanceof RpcError ? error : new RpcError(error.code ?? 'PROXY_FAILED', error.message) }
        },
        /**
         * The Agent browsers here (agent-browsers.js): list, create (edge/chrome/fingerprint), stop, switch_ip, keepalive, devtools.
         * Removing one is the person's, in the tray: it takes its sign-ins with it.
         */
        'link.browserProfiles': async (params, peer) => {
          ownerAllows(peer)
          const action = params?.action ?? 'list'
          if (action === 'list') return { browsers: agentBrowsers.list().map(({ id, name, brand, browser, title, running, createdAt, display, exit, keepalive, network, fingerprint }) => ({
            id, name, brand, browser, title, running, createdAt,
            ...(display ? { display } : {}),
            ...(exit ? { region: exit.region ?? '未知', exitIp: exit.ip, ...(exit.nodeId ? { nodeId: exit.nodeId } : {}), ...(exit.timezone ? { timezone: exit.timezone } : {}) } : {}),
            ...(network?.mode ? { networkMode: network.mode, ...(network.country ? { networkCountry: network.country } : {}), ...(network.nodeId ? { nodeId: network.nodeId } : {}) } : {}),
            ...(fingerprint ? { fingerprintSeed: fingerprint.seed, brandVersion: fingerprint.brandVersion } : {}),
            ...(keepalive ? { keepalive, keepaliveStatus: browserKeepalive.status(id) } : {}),
          })) }
          if (action === 'devtools') {
            // Playwright on this computer (the Agent's own): the Agent browser's DevTools endpoint on loopback.
            let found
            try { found = await agentBrowsers.devtools(params?.name, { restart: params?.restart === true }) } catch (error) { throw new RpcError(error.code ?? 'BROWSER_START_FAILED', error.message) }
            control.audit({ at: new Date().toISOString(), event: 'agent-browser-devtools', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), browser: found.browser, restarted: found.restarted === true })
            return { devtools: found }
          }
          if (action === 'stop') {
            let stopped
            try { stopped = await agentBrowsers.stop(params?.name) } catch (error) { throw new RpcError(error.code ?? 'BROWSER_FAILED', error.message) }
            return { stopped }
          }
          if (action === 'switch_ip') {
            let switched
            try { switched = await agentBrowsers.switchIp(params?.name, { nodeId: params?.nodeId, sameCountry: params?.sameCountry !== false }) } catch (error) { throw new RpcError(error.code ?? 'PROXY_FAILED', error.message) }
            return { switched }
          }
          if (action === 'keepalive') {
            let updated
            try { updated = agentBrowsers.setKeepalive(params?.name, params?.keepalive) } catch (error) { throw new RpcError(error.code ?? 'INVALID_ARGUMENT', error.message) }
            return { browser: updated.browser, title: updated.title, keepalive: updated.keepalive ?? null }
          }
          if (action !== 'create') throw new RpcError('INVALID_ARGUMENT', 'link.browserProfiles takes action list, create, devtools, stop, switch_ip or keepalive')
          if (params?.brand === 'fingerprint' && !findFingerprintKernel(home)) {
            try { await ensureFingerprintKernel(home, { log: line => console.log(line) }) } catch (error) { throw new RpcError(error.code ?? 'KERNEL_INSTALL_FAILED', error.message) }
          }
          let created
          try {
            created = await agentBrowsers.createBound({
              name: params?.name, brand: params?.brand, network: params?.network,
              display: params?.display, geo: params?.geo, keepalive: params?.keepalive, idleCloseMinutes: params?.idleCloseMinutes,
            })
          } catch (error) { throw new RpcError(error.code ?? 'INVALID_ARGUMENT', error.message) }
          control.audit({ at: new Date().toISOString(), event: 'agent-browser-created', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), browser: created.browser, name: created.name })
          return { created: { id: created.id, name: created.name, brand: created.brand, browser: created.browser, title: created.title, running: false, ...(created.network?.nodeId ? { nodeId: created.network.nodeId } : {}), ...(created.exit?.ip ? { exitIp: created.exit.ip } : {}), ...(created.display ? { display: created.display } : {}), ...(created.keepalive ? { keepalive: created.keepalive } : {}) } }
        },
        /**
         * The Agents linxiq runs here (agent-runtime/) for a controller on another computer: one request as on the control
         * pipe. It needs commands switched on: what an Agent does here is as good as a command.
         */
        'link.agents': async (params, peer) => {
          const grant = peerGrant(peer)
          if (grant && !foreignMethodAllowed('link.agents', grant, params)) throw new RpcError('PERMISSION_DENIED', deniedText(grant))
          ownerAllows(peer)
          if (!agentRuntime) throw new RpcError('AGENTS_UNSUPPORTED', `${settings.name} 上的灵栖不能启动 Agent`)
          const by = control.peerName(peer.deviceId)
          let policy
          if (!grant) {
            try { policy = (await deviceAgentPolicy()).policy }
            catch (error) {
              if (error.code !== 'METHOD_NOT_FOUND') throw new RpcError('PERMISSION_DENIED', '暂时无法确认设备的 Agent 权限。')
            }
          }
          if (!policy && settings.connectors?.computer?.exec !== true)
            throw new RpcError('PERMISSION_DENIED', `${settings.name} 没有打开「执行命令」。可单独在「Agent 接入」允许本人其他设备调用。`)
          return agentRpc(RpcError, async () => {
            let result
            if (policy) {
              const kind = await peerKind(peer.deviceId, peer.signal)
              if (!kind.user || kind.enrollTokenId) throw new RpcError('PERMISSION_DENIED', '此连接需要独立授权。')
              const programs = await executionPrograms()
              ownerAllows(peer)
              result = await runOwnedAgent({ params, peer, signal: peer.signal, runtime: agentRuntime, policy, programs, by })
            } else {
              result = grant
                ? await agentRuntime.shared({ grant, device: peer.deviceId }, { ...params, by }, peer.signal)
                : await agentRuntime.handle({ ...params, by }, peer.signal, { elsewhere: true, peer })
            }
            if (['start', 'stop', 'close'].includes(params?.action)) control.audit({ at: new Date().toISOString(), event: `agent-${params.action}`,
              peer: peer.deviceId, peerName: by, agent: result.session?.agent, session: result.session?.id,
              ...(!policy && result.session?.ref ? { ref: result.session.ref } : {}) })
            return result
          })
        },
        /**
         * The AI companies here (company/; docs/ai-team/design.md 5 in linxiq-remote): `{ op, company, … }`. Who asks is what the
         * Server says of the connecting device, once for each connection; only a computer of a person's, and only for its
         * own window (`as`), may speak for that person.
         */
        'link.company': async (params, peer) => {
          if (peerGrant(peer)) throw new RpcError('PERMISSION_DENIED', '此连接没有 AI 公司的权限')
          if (!companyPeers.has(peer.connectionId)) companyPeers.set(peer.connectionId, peerKind(peer.deviceId, peer.signal).catch(error => { companyPeers.delete(peer.connectionId); throw error }))
          const kind = await companyPeers.get(peer.connectionId).catch(() => { throw new RpcError('OFFLINE', '没问到是谁在连，过一会儿再试') })
          if (!kind.user) throw new RpcError('ELSEWHERE', '灵栖服务器还不支持 AI 公司')
          try {
            if (params?.op === 'resident.wechat') return await companyWechat.receive(params, kind, peer.signal)
            if (params?.op === 'wechat.wake') return await wechatWake.receive(params, kind, peer.signal)
            if (params?.op === 'take' && kind.agent === false) control.audit({ at: new Date().toISOString(), event: 'company-take', peer: peer.deviceId, peerName: control.peerName(peer.deviceId) })
            return await companies.device(params, { user: kind.user, name: kind.name, identity: kind.identity, ...(kind.enrollTokenId ? { enrollTokenId: kind.enrollTokenId } : {}), agent: kind.agent !== false, person: kind.agent === false && kind.person === true && params?.as === 'window',
              endpoint: peer.deviceId, key: runtime?.identities.trustedPeer(peer.deviceId)?.publicKey }, peer.signal)
          } catch (error) { throw error instanceof RpcError ? error : new RpcError(error.code ?? 'BROKEN', error.message, error.details) }
        },
        'link.terminal': async (params, peer) => {
          ownerAllows(peer)
          const { op, ...request } = params ?? {}, grant = peerGrant(peer)
          if (!['open', 'attach', 'input', 'resize', 'ack', 'busy', 'close'].includes(op)) throw new RpcError('INVALID_ARGUMENT', 'link.terminal takes op open, attach, input, resize, ack, busy or close')
          if (op === 'open' || op === 'attach') {
            // Only a person's own window: an Agent runs commands with link_command, under its rules.
            if (!grant) {
              const kind = await peerKind(peer.deviceId, peer.signal).catch(() => { throw new RpcError('OFFLINE', '没问到是谁在连，过一会儿再试') })
              if (kind.agent !== false) throw new RpcError('PERMISSION_DENIED', '终端只有本人能打开。Agent 请用 link_command 运行命令')
            }
            // An assistance and a share come with what they were granted (peer-grant.js); the person's own computers go by the switch.
            if (grant?.kind !== 'assist' && settings.connectors?.computer?.exec !== true) throw new RpcError('TERMINAL_OFF', `${settings.name || defaultName()} 没有打开「允许终端」。请本人按以下方式开启：${whereToTurnOn('exec')}`)
          }
          const to = { deviceId: peer.deviceId, connectionId: peer.connectionId, send: data => terminalSenders.get(peer.connectionId)?.(eventFrame('link.terminal', data)) }
          try { return await terminals[op](request, to) } catch (error) { throw new RpcError(error.code ?? 'TERMINAL_FAILED', error.message) }
        },
        /**
         * The canvas between the account's computers (canvas.js): `{ op: 'here' }` whether the person is at this one, `{ op:
         * 'frame', for }` a small picture of its screen for a card on another that the Agent `for` put up there, `{ op:
         * 'gadgets', gone?, get?, doc? }` pinned tools, between the person's own computers only: what is here, one of them, or
         * one to take over; `{ op: 'news', session, conversation? }` what the person answered an Agent here while it works on
         * another computer.
         */
        'link.canvas': async (params, peer) => {
          ownerAllows(peer)
          if (params?.op === 'here') { const here = canvas && await pages.idle().catch(() => undefined); return { idle: here?.idle ?? 1e12, locked: here?.locked ?? true, canvas: Boolean(canvas) } }
          // Each hears only what was said to itself: by the device ID its connection has.
          if (params?.op === 'news') return { news: typeof params.session === 'string' ? canvas?.news({ deviceId: peer.deviceId, key: `${peer.deviceId}:${params.session}`, ...(typeof params.conversation === 'string' ? { conversationId: params.conversation } : {}) }) : undefined }
          if (params?.op === 'frame') {
            if (typeof params.for === 'string' && !agentScopes.allows(params.for, 'control')) throw new RpcError('PERMISSION_DENIED', agentScopes.refusal('control'))
            return control.guard(peer, 'computer', { method: 'tools/call', params: { name: 'canvas', arguments: { action: 'watch' } } }, smallScreen).catch(error => { throw toRpcError(error) })
          }
          if (params?.op === 'gadgets') {
            if (!canvas) throw new RpcError('NOT_AVAILABLE', '这台电脑上的灵栖没有画布')
            const identity = !peerGrant(peer) && await peerKind(peer.deviceId, peer.signal).catch(() => undefined)
            if (identity?.agent !== false) throw new RpcError('PERMISSION_DENIED', '只有账号本人的电脑可以同步小工具')
            if (typeof params.get === 'string') return { doc: canvas.gadgets.doc(params.get) }
            await canvas.gadgets.merge({ ...params.doc, gone: params.gone })
            return canvas.gadgets.index()
          }
          throw new RpcError('INVALID_ARGUMENT', 'link.canvas takes op here, news, frame or gadgets')
        },
        /**
         * Those who help this computer (an assistance): `{ op: 'ask', add, agent?, person?, waitMs? }` more than the code allowed,
         * which the person here allows or not on the strip that says who assists (assist-guests.js); and, from the helper's own
         * linxiq alone, the discussion: `{ op: 'show', … }` and `{ op: 'next', after, boot, waitMs }` (canvas/mirror.js).
         */
        'link.assist': async (params, peer) => {
          ownerAllows(peer)
          const grant = peerGrant(peer), { op, ...request } = params ?? {}
          if (grant?.kind !== 'assist') throw new RpcError('PERMISSION_DENIED', '只有进行中的远程协助能用')
          const { grantId } = grant, waitMs = Number(request.waitMs) || 0
          if (op === 'ask') return guests.ask(peer, request, waitMs, peer.signal).catch(error => { throw new RpcError(error.code ?? 'FAILED', error.message) })
          if (op !== 'show' && op !== 'next') throw new RpcError('INVALID_ARGUMENT', 'link.assist takes op ask, show or next')
          // An Agent speaks through linxiq of its user, which says that it is an Agent.
          if (grant.assist.controller.kind !== 'person') throw new RpcError('PERMISSION_DENIED', '讨论由对方本人的灵栖转来')
          if (!canvas) throw new RpcError('METHOD_NOT_FOUND', '这台电脑上的灵栖没有画布')
          talkPeers.set(grantId, peer.connectionId)
          if (op === 'next') return mirrors.next(grantId, request, waitMs, peer.signal)
          if (request.person) guests.named(grantId, request.person)
          return mirrors.show(grantId, request).catch(error => { throw new RpcError('FAILED', error.message) })
        },
        /** Reload a browser's extension from its files (after linxiq put a new version there): `{ browser }`. */
        'link.reload': async (params, peer) => {
          ownerAllows(peer)
          const id = typeof params?.browser === 'string' ? params.browser : ''
          return browsers.call(id, 'link.reload', {}, peerOf(peer)).catch(error => { throw fromBrowser(error) })
        },
      },
    }
    const methods = Object.fromEntries(Object.entries(deviceHost.methods).map(([name, handler]) => [name, async (params, peer) => {
      if (runtime !== current) throw new RpcError('AUTH_REQUIRED', '此设备的 Remote 连接已关闭')
      await newAssist(peer)
      const grant = peerGrant(peer)
      if (grant && !foreignMethodAllowed(name, grant, params)) throw new RpcError('PERMISSION_DENIED', deniedText(grant))
      // Here for the company only (a limited Agent, agent-scopes.js): the company, nothing else of this computer.
      if (!grant && name !== 'link.company' && name !== 'link.end' && agentScopes.companyOnly(peer.deviceId)) {
        control.audit({ at: new Date().toISOString(), event: 'scope-refused', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), action: name })
        throw new RpcError('PERMISSION_DENIED', '这个 Agent 只能在这台电脑上的 AI 公司里干活，不能用这台电脑的别的东西。需要的话，请本人在灵栖的「权限」里放开。')
      }
      // Let in with the least (agent-scopes.js limited): not the account notebook or the 做法库, from here either.
      if (!grant && (name === 'link.conventions' || name === 'link.flows') && agentScopes.limited(peer.deviceId)) {
        control.audit({ at: new Date().toISOString(), event: 'scope-refused', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), action: name })
        throw new RpcError('PERMISSION_DENIED', name === 'link.flows' ? '这个 Agent 是授权接入的，看不到本人的做法库。' : '这个 Agent 是授权接入的，看不到本人的账号记事本。')
      }
      // An Agent of the account the person narrowed (agent-scopes.js): only what it was left on this computer.
      const ability = grant ? null : abilityOf(name, params)
      if (ability && !agentScopes.allows(peer.deviceId, ability)) {
        control.audit({ at: new Date().toISOString(), event: 'scope-refused', peer: peer.deviceId, peerName: control.peerName(peer.deviceId), action: ability })
        throw new RpcError('PERMISSION_DENIED', agentScopes.refusal(ability))
      }
      // What the policy has the person confirm on this computer (device-policy.js).
      await holdFor(name, params, peer, grant, ability)
      return handler(params, peer)
    }]))
    await reachServer(remoteServer())
    const current = new HostPluginRuntime({
      enabled: true, serverUrl: remoteServer(), deviceName: settings.name || defaultName(), forceRelay: process.env.LINXIQ_FORCE_RELAY === '1',
      rotatePinnedPeerKey: false, logLevel: 'info', reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 30_000, jitter: 0.2 },
      hostControl: { enabled: true },
    }, hostIdentities(), logger, {
      clientVersion: LEGACY_CLIENT_VERSION,
      connectionSource: deviceHost.connectionSource,
      connectionsPerPeer: DEVICE_HOST_CONNECTIONS_PER_PEER,
      capabilities: deviceHost.capabilities, companyPages: channel => companies.page(channel),
      createPeerRouter: (context, send) => {
        if (!context.assist && !context.organization) peerSenders.set(context.connectionId, { deviceId: context.peerDeviceId, send })
        terminalSenders.set(context.connectionId, send)
        return new DeviceHostRouter({ ...deviceHost, methods }, context, logger)
      },
      rtcFactoryProvider: options => loadNodeRtcFactory({ ...options, nativeNodeHint: process.env.DSH_REMOTE_NODE }),
    })
    runtime = current
    try { await current.start() } catch (e) {
      runtime = undefined
      await current.close().catch(() => {})
      throw e
    }
    if (settings.server) {
      refreshToolPermissions(current)
      void storage.start()
      void agentScopes.start()
      void plugins.pulse().catch(() => {})
      void devicePolicy.start()
      notices.start()
      checkDeviceContinuity(current)
      void reportSystem(current)
      void companies.sync().catch(error => console.warn(`companies: ${error.message}`))
    }
    void assistHost.start()
    // Assistances this computer gives already: their discussions go on.
    void talks?.resume().catch(error => console.warn(`assist: ${error.message}`))
  }
  /**
   * Signed in to no account: enroll (or renew) this computer's guest and connect as it. Nothing when the Server takes
   * no guests (an earlier Server, or one that does not).
   */
  async function connectGuest() {
    if (settings.server || settings.pendingLogout || runtime) return
    const server = defaultServer(settings)
    const methods = await fetch(new URL('/api/v1/auth/methods', server), { signal: AbortSignal.timeout(10_000) })
      .then(response => response.ok ? response.json() : undefined).catch(() => undefined)
    if (methods?.guests !== true) { console.log('assist: this Remote takes no guests; sign in for remote assistance'); return }
    const name = settings.name || defaultName(), base = join(home, 'guest', 'remote')
    const hosts = new IdentityStore({ directory: serverStorageDirectory(base, server, 'host') })
    const clients = new IdentityStore({ directory: serverStorageDirectory(base, server, 'client') })
    const hostApi = new HostServerApi(server, new ServerCredentialStore(hosts.directory))
    const clientApi = new ClientServerApi(server, new ServerCredentialStore(clients.directory))
    hostApi.connectionSource = 'linxiq'; clientApi.connectionSource = 'linxiq'
    let host
    try {
      host = await hosts.loadOrCreate(name)
      let client = await clients.loadOrCreate(name)
      const stored = await Promise.all([[hosts, host], [clients, client]].map(([store, identity]) => new ServerCredentialStore(store.directory).load(hostApi.baseUrl, identity.deviceId)))
      // A guest sign-in lasts 30 days from its enrollment: it is renewed when it would run out within three.
      if (stored.some(credentials => !credentials || credentials.refreshTokenExpiresAt - Date.now() < 3 * 86_400_000)) {
        const enroll = () => hostApi.enrollGuest(host, { api: clientApi, identity: client }, assistHost.machineSecret())
        try { await enroll() } catch (error) {
          // The Server no longer takes these keys (removed there): this computer starts a new guest sign-in.
          if (!['DEVICE_REVOKED', 'PEER_IDENTITY_MISMATCH', 'REQUEST_CONFLICT'].includes(error?.code)) throw error
          host = await hosts.reset(name); client = await clients.reset(name)
          await enroll()
        }
        console.log('assist: signed in to no account; this computer is a guest for remote assistance')
      }
    } finally { hostApi.close(); clientApi.close() }
    if (settings.server || runtime) return
    guest = { server }
    hostId = host.deviceId
    await connectRemote()
  }
  let guestPending
  const startGuest = () => {
    guestPending ??= connectGuest().catch(error => console.warn(`assist: the guest sign-in did not start (${error?.code ?? error?.message})`))
      .finally(() => { guestPending = undefined })
    return guestPending
  }
  /** Signed in to an account now: the Agents that signed in here as the guest sign in again, with the account. */
  async function retireGuestAgents(server) {
    const person = SERVICE ? desktopSession()?.localAppData : null
    const base = join(person ? join(person, 'linxiq') : home, 'agents')
    let names = []
    try { names = readdirSync(base) } catch { return }
    for (const name of names) {
      const file = join(base, name, 'settings.json')
      let agent
      try { agent = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
      if (agent.controller?.guest !== true || agent.controller.server !== server) continue
      const directory = serverStorageDirectory(join(base, name, 'remote'), server, 'client')
      const api = new ClientServerApi(server, new ServerCredentialStore(directory))
      try { api.bindIdentity(await new IdentityStore({ directory }).loadOrCreate(agent.controller.name)); await api.revokeCurrentDevice() }
      catch (error) { console.warn(`assist: Agent ${name} kept its guest sign-in (${error?.code ?? error?.message})`) }
      finally { api.close() }
      const { guest: _guest, ...controller } = agent.controller
      writeFileAtomic(file, JSON.stringify({ ...agent, controller }, null, 2) + '\n', 0o600)
    }
  }
  let closeComputerId, refreshLinkPorts
  /** code: the exit code (a runtime that swapped in an update exits with RESTART_FOR_UPDATE); a signal's name means 0. */
  const stop = async code => {
    if (stopping) return
    stopping = true
    const exitCode = Number.isInteger(code) ? code : 0
    const deadline = setTimeout(() => process.exit(exitCode), 10_000)
    // A native worker can hang inside process.exit after JS timers stop.
    // Let a separate macOS process bound that case; check its live parent
    // before signalling, so a completed exit cannot hit a reused PID.
    if (process.platform === 'darwin') {
      const watchdog = spawn('/bin/sh', ['-c', '/bin/sleep 13; set -- "$1" $(/bin/ps -o ppid= -p "$$"); test "$1" = "$2" && kill -KILL "$1"', 'linxiq-shutdown', String(process.pid)],
        { stdio: 'ignore', detached: true, env: { PATH: '/usr/bin:/bin' } })
      watchdog.on('error', () => {})
      watchdog.unref()
    }
    clearTimeout(firstVaultSync)
    clearTimeout(vaultTimer)
    clearInterval(periodicVaultSync)
    clearInterval(refreshLinkPorts)
    closeComputerId?.()
    closeDesktopWorkers()
    agentScopes.close()
    autoUpdate.stop()
    talks?.stop(); mirrors.close()
    canvas?.close()
    pages.stop()
    desktopWindow.close()
    assistBanner?.close()
    browserKeepalive.stop()
    clearInterval(idleBrowserReaper)
    agentBrowsers.closeRelays()
    void proxyGateway.stop().catch(() => {})
    browsers.close()
    pet.close()
    await storage.stop()
    services?.close()
    try { await companies.close().catch(() => {}); await Promise.all([disconnectRemote(), residents.close()]) } finally { clearTimeout(deadline); process.exit(exitCode) }
  }
  try { await control.start() } catch (e) {
    if (e.code === 'EADDRINUSE') { console.error('This linxiq home is already running.'); process.exit(73) }
    throw e
  }
  if (!LAB) {
    // The browser extension here learns which computer it is on (the account tags the browser with it). When none of the
    // usual loopback ports can be used (reserved by the system), the port goes into each extension folder's link.json.
    const syncLinkPorts = () => {
      try {
        for (const browser of scanBrowsers()) for (const profile of browser.profiles) {
          if (!profile.byLinxiq || !profile.path) continue
          try { if (linkPort(profile.path, loopbackPort)) console.log(`browsers: ${browser.name} ${profile.dir}: loopback port ${loopbackPort ?? 'usual'} in link.json`) }
          catch (error) { console.warn(`browsers: could not write the port for ${profile.id}: ${error.message}`) }
        }
      } catch (error) { console.warn(`browsers: ${error.message}`) }
      agentBrowsers.syncPort()
    }
    closeComputerId = serveComputerId(async () => settings.server ? { deviceId: (await identities(settings).loadOrCreate(settings.name)).deviceId, name: settings.name } : null,
      line => console.log(line), { upgrade: (request, socket, head) => browsers.upgrade(request, socket, head),
        onPort: port => { loopbackPort = COMPUTER_PORTS.includes(port) ? undefined : port; syncLinkPorts() } })
    // The person's folders appear when they sign in (a service starts before that): look again now and then.
    refreshLinkPorts = setInterval(syncLinkPorts, 60_000).unref()
    // The tray's 浏览器 page: the browsers here, the extension in each profile, connected or not; install into one.
    const installing = new Set()
    control.browsers = {
      browsers: () => {
        const connected = new Map(browsers.list().map(item => [item.id, item]))
        return { browsers: scanBrowsers().map(browser => ({ ...browser, profiles: browser.profiles.map(profile => ({ ...profile, connected: connected.has(profile.id), ...(connected.get(profile.id)?.version ? { version: connected.get(profile.id).version } : {}), installing: installing.has(profile.id) })) })),
          shipped: (() => { try { return JSON.parse(readFileSync(join(extensionSource(), 'manifest.json'), 'utf8')).version } catch { return null } })() }
      },
      /** An unpacked extension already loaded from `folder` (a development install): give it linxiq's files and link.json. */
      browserAdopt: async ({ brand, profile = 'Default', profileName, folder } = {}) => {
        if (typeof brand !== 'string' || !/^[a-z]{2,16}$/.test(brand) || typeof folder !== 'string' || !folder) throw new Error('Name the browser (brand) and the extension folder')
        const done = prepareExtension({ home, token: browsers.token(), brand, profile, profileName, folder, port: loopbackPort })
        return { ...done, connected: await browsers.waitFor(done.id, 0) }
      },
      browserInstall: async ({ brand, profile = 'Default', profileName } = {}) => {
        if (typeof brand !== 'string' || !/^[a-z]{2,16}$/.test(brand)) throw new Error('Name the browser (brand: edge, chrome …)')
        const id = `${brand}-${profile}`.toLowerCase().replace(/[^a-z0-9]+/g, '-')
        if (installing.has(id)) throw new Error('Already installing into this browser profile')
        installing.add(id)
        try { return await desktopInstall({ brand, profile, profileName }) } finally { installing.delete(id) }
      },
      // The Agent browsers (agent-browsers.js), for the tray's 浏览器 page and `linxiq browsers agent`: the person may
      // also remove one here (nowhere else).
      agentBrowsers: () => ({ browsers: agentBrowsers.list() }),
      agentBrowserCreate: async ({ name, brand, display, network, keepalive, idleCloseMinutes } = {}) => {
        if (brand === 'fingerprint' && !findFingerprintKernel(home)) await ensureFingerprintKernel(home, { log: line => console.log(line) })
        return agentBrowsers.create({ name, brand, display, network, keepalive, idleCloseMinutes })
      },
      agentBrowserOpen: ({ name } = {}) => agentBrowsers.open(name, { window: true }),
      agentBrowserStop: ({ name } = {}) => agentBrowsers.stop(name),
      agentBrowserSwitchIp: ({ name, nodeId, sameCountry = true } = {}) => agentBrowsers.switchIp(name, { nodeId, sameCountry }),
      agentBrowserKeepalive: ({ name, keepalive } = {}) => agentBrowsers.setKeepalive(name, keepalive),
      agentBrowserRemove: ({ name } = {}) => {
        const removed = agentBrowsers.remove(name)
        control.audit({ at: new Date().toISOString(), event: 'agent-browser-removed-by-owner', browser: removed.removed, name: removed.name })
        return removed
      },
    }
    // Browser management in the device panel: the extension in each browser.
    browsersPage = createBrowsersPage({ home, list: () => ({ ...control.browsers.browsers(), agentBrowsers: agentBrowsers.list().map(profile => ({
      ...profile, signins: signins.list(profile.id).map(({ site, revoking }) => ({ site, revoking })),
      keepaliveStatus: browserKeepalive.status(profile.id),
    })) }), install: request => control.browsers.browserInstall(request),
      agents: { create: request => control.browsers.agentBrowserCreate(request), open: request => control.browsers.agentBrowserOpen(request),
        stop: request => control.browsers.agentBrowserStop(request), switchIp: request => control.browsers.agentBrowserSwitchIp(request),
        keepalive: request => control.browsers.agentBrowserKeepalive(request),
        remove: request => control.browsers.agentBrowserRemove(request), revoke: (id, site) => signins.revoke(id, site),
        network: (id, network) => agentBrowsers.setNetwork(id, network) },
      log: line => console.log(line) })
    control.browsers.browsersWindow = () => desktopWindow.show('browsers')
    // A new linxiq version brings a new extension: the folders it installed get the new files and reload.
    const newerVersion = (a, b) => {
      const parts = version => String(version ?? '').split(/[.-]/).map(part => Number.parseInt(part, 10) || 0)
      const [x, y] = [parts(a), parts(b)]
      for (let index = 0; index < Math.max(x.length, y.length); index++) if ((x[index] ?? 0) !== (y[index] ?? 0)) return (x[index] ?? 0) > (y[index] ?? 0)
      return false
    }
    const refreshExtensions = () => {
      let shipped, shippedBuild
      try { ({ version: shipped, version_name: shippedBuild } = JSON.parse(readFileSync(join(extensionSource(), 'manifest.json'), 'utf8'))) } catch { return }
      for (const browser of scanBrowsers()) for (const profile of browser.profiles) {
        if (!profile.byLinxiq || profile.path !== extensionFolder(home, profile.id)) continue
        try {
          const { version: current, version_name: currentBuild } = JSON.parse(readFileSync(join(profile.path, 'manifest.json'), 'utf8'))
          // A newer extension replaces the one there, and so does other code at the same version (one updated on its own
          // to a newer version stays until linxiq ships a newer one).
          if (!newerVersion(shipped, current) && !(shipped === current && shippedBuild && shippedBuild !== currentBuild)) continue
          prepareExtension({ home, token: browsers.token(), brand: browser.brand, profile: profile.dir, profileName: profile.name, folder: profile.path, port: loopbackPort })
          console.log(`browsers: ${browser.name} ${profile.dir}: extension ${current} → ${shipped}`)
          void browsers.call(profile.id, 'link.reload', {}, null).catch(() => {})
        } catch (error) { console.warn(`browsers: could not refresh ${profile.id}: ${error.message}`) }
      }
    }
    setTimeout(refreshExtensions, 5_000).unref?.()
    setTimeout(() => agentBrowsers.refresh(id => { void browsers.call(id, 'link.reload', {}, null).catch(() => {}) }), 6_000).unref?.()
  }
  // The Agent 接入 page and `linxiq control agentSetup|jev`: the person's Agents and Jev, in their own files — on a
  // service install through the session host of the person signed in to Windows (asPerson), never as SYSTEM.
  // Always a promise (as-the-person.js): with nobody signed in it rejects, never throws into the timer below.
  const asThePerson = createAsThePerson({ service: SERVICE, desktopSession, asPerson,
    nobody: () => new RpcError('NO_PERSON', '这台电脑上还没有人登录 Windows：登录后再接入 Agent') })
  control.agentSetup = {
    agentSetup: async params => {
      const result = await asThePerson('agents', { ...(params ?? {}), op: params?.op ?? 'list' }, agentsOperation)
      if (['setup','remove'].includes(params?.op)) runChannelState?.channel.refreshPrograms()
      return result
    },
    jev: params => asThePerson('jev', { ...(params ?? {}), op: params?.op ?? 'status' }, jevOperation),
  }
  agentsPage = createAgentsPage({ agents: args => control.agentSetup.agentSetup(args), jev: args => control.agentSetup.jev(args), ...(agentRuntime ? { allowed: allowedAgents } : {}),
    listPrograms,
    // The desktop window owns this callback. Neither the control pipe nor remote callers can select it.
    devicePolicy: async change => {
      if (!change) return deviceAgentPolicy()
      const session = migrationSession()
      return serviceSharing.change('/api/v1/services/agent-policy', 'POST', change, session.current)
    },
    selectRoot: async () => {
      const session = migrationSession()
      const choice = await selectAgentRoot()
      if (!choice || !session.current()) return false
      settings.companyWorkspaces = { ...settings.companyWorkspaces, [session.scope]: choice }
      writeSettings(settings)
      runChannelState?.channel?.refreshPrograms()
      return true
    },
    refreshPrograms: () => runChannelState?.channel?.refreshPrograms(), command: linxiqCommand, log: line => console.log(line) })
  if (!SERVICE && !LAB) writeShim()
  // The skill copies linxiq installed follow this version; Jev comes on by itself with a key that works.
  setTimeout(() => {
    control.agentSetup.agentSetup({ op: 'refresh' }).then(({ updated }) => { if (updated?.length) console.log(`agents: skill updated in ${updated.join(', ')}`) }, () => {})
    control.agentSetup.jev({ op: 'check' }).catch(() => {})
  }, 6_000).unref?.()
  /**
   * AIs that came to this computer since linxiq last looked: the person is told of each once, and sets it up (or not) on the
   * Agent 接入 page. Nothing is written into an AI's settings without them. The first look only remembers what is there.
   */
  const lookForAgents = async () => {
    const here = (await control.agentSetup.agentSetup({ op: 'list' })).agents.filter(agent => agent.detected), known = settings.agentsKnown
    const fresh = here.filter(agent => !known?.includes(agent.id))
    if (known && !fresh.length) return []
    settings.agentsKnown = [...new Set([...(known ?? []), ...here.map(agent => agent.id)])]
    writeSettings(settings)
    const ask = known ? fresh.filter(agent => agent.state === 'none') : []
    if (ask.length) showNotification(`灵栖：发现 ${ask.map(agent => agent.name).join('、')}`, '想让它也能用灵栖，到灵栖设备窗口的 设置 → Agent 接入 点一下“接入”。')
    return here
  }
  if (!LAB && platform() !== 'linux') {
    setTimeout(() => void lookForAgents().catch(error => console.log(`agents: ${error.message}`)), 120_000).unref?.()
    setInterval(() => void lookForAgents().catch(() => {}), 12 * 3_600_000).unref?.()
  }
  /** Signed in here for the first time: the AIs on this computer come next. */
  const firstSignIn = async () => {
    if (settings.agentsKnown || LAB) return
    const here = await lookForAgents()
    if (!here.some(agent => agent.state !== 'ready')) return
    agentsPage.greet()
    await desktopWindow.show('agents')
  }
  const hasAccount = () => Boolean(settings.server && !runtime?.hostStatus().accountRequired)
  control.account = {
    loginBrowser: ({ server, name, onCode, signal }) => changeAccount(async () => {
      if (hasAccount()) throw new RpcError('ALREADY_SIGNED_IN', '当前已登录 Remote，请先退出再切换账号')
      await guestPending
      signal.throwIfAborted()
      await finishLogout(settings)
      // A renewal keeps the current account settings until the browser authorization succeeds.
      const approved = await loginHostInBrowser(server, name, ({ code, verificationUrl }) => {
        onCode(code)
        openInBrowser(verificationUrl)
      }, signal).catch(error => { signal.throwIfAborted(); throw error })
      const wasGuest = guest?.server
      if (runtime) await disconnectRemote()
      guest = undefined
      Object.assign(settings, saveBrowserLogin(settings, approved))
      await ensureController()
      await connectRemote()
      if (wasGuest) void retireGuestAgents(wasGuest)
      return { account: settings.account, server: settings.server, name: settings.name }
    }),
    logout: () => changeAccount(async () => {
      accountManage.forget()
      // The vault's key is forgotten here (the vault stays on the account, for the person's other computers).
      try { vault().forget(); localVault().forget(); vaultDevices.forget() } catch (error) { console.warn(`vault: ${error.message}`) }
      beginLogout(settings)
      await disconnectRemote()
      const result = await finishLogout(settings)
      // Signed out, the computer keeps its device code as a guest.
      void startGuest()
      return result
    }),
    signin: params => desktopWindow.show('account', params ?? {}),
  }
  accountPage = createAccountPage({
    fixedServer: labServer,
    settings: () => settings, defaults: () => ({ server: defaultServer(settings), name: defaultName() }),
    loginBrowser: request => control.account.loginBrowser(request), logout: () => control.account.logout(),
    signedIn: hasAccount, account: () => runtime?.hostStatus().account,
    signed: () => void firstSignIn().catch(error => console.log(`agents: ${error.message}`)),
  })
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  control.agents = {
    /**
     * An Agent on this computer (`linxiq mcp --as <name>`) signs in with this computer's own sign-in, no
     * password: a controller role of its own, registered with register-owned-role into <home>/agents/<name>.
     * This computer's tokens stay in this process; the Agent gets only its own identity and credentials.
     */
    signIn: async ({ name, renew = false } = {}) => {
      if (typeof name !== 'string' || !AGENT_NAME.test(name)) throw new RpcError('INVALID_AGENT', 'An Agent name is a short lowercase name, such as claude-code or codex')
      const server = remoteServer()
      if (!server || !runtime) throw new RpcError('NOT_SIGNED_IN', 'linxiq on this computer is not signed in to Remote')
      // A service install's runtime is SYSTEM; the Agent runs as the person, so its sign-in goes in their own folder.
      const person = SERVICE ? desktopSession()?.localAppData : null
      const agentHome = join(person ? join(person, 'linxiq') : home, 'agents', name), agentSettingsFile = join(agentHome, 'settings.json')
      let agentSettings = {}
      try { agentSettings = JSON.parse(readFileSync(agentSettingsFile, 'utf8')) } catch {}
      const displayName = agentSettings.controller?.server === server && agentSettings.controller?.name || `${hostname()}-${name}`
      const directory = serverStorageDirectory(join(agentHome, 'remote'), server, 'client')
      const credentials = new ServerCredentialStore(directory), clientApi = new ClientServerApi(server, credentials)
      clientApi.connectionSource = linkConnectionSource(name)
      try {
        const identities = new IdentityStore({ directory })
        let identity = await identities.loadOrCreate(displayName)
        clientApi.bindIdentity(identity)
        // renew: the Agent's calls are refused although it has a sign-in. Ask the Server with it; when the Server
        // no longer takes it (removed, past its 30 days), drop it and sign the Agent in again below. One the person has put on
        // hold keeps it: it works again when they restore it, and the Agent gets no other meanwhile.
        if (renew === true && await clientApi.hasStoredAuthorization()) {
          try { await clientApi.readIdentity() }
          catch (error) { if (!authLost(error) || onHold(error)) throw error; await clientApi.clearAuthorization(error.signIn) }
        }
        if (!await clientApi.hasStoredAuthorization()) {
          // The person ended the one it had (they removed it, or signed it out): only they let it in again.
          const again = async () => settings.server && confirmStep({ kind: 'agent.new', title: `${name} 想重新接入这台电脑上的灵栖`.slice(0, 120), waitMs: 120_000,
            details: [`账号里原来的「${displayName}」被停用、删除或退出过登录。`, '是你让它回来的就同意；不认识就拒绝，它进不来。'] })
            .catch(error => { throw new RpcError('AGENT_NOT_ALLOWED', `${error.message} The person removed or suspended this Agent in the linxiq account; ask them before signing in again.`) })
          const ended = await credentials.ended(identity.deviceId) === 'SIGN_IN_ENDED'
          if (ended) await again()
          const access = await runtime.hostAccessToken()
          try {
            await clientApi.authorizeOwnedRole(identity, access, settings.account)
          } catch (error) {
            // An Agent removed on the Server (device management), or signed in before as this computer's guest, cannot
            // come back under its old identity: start a new one, as a password sign-in does.
            if (!['DEVICE_REVOKED', 'PEER_IDENTITY_MISMATCH'].includes(error?.code) || onHold(error)) throw error
            // Suspended or removed, the Server does not say which to one that has no sign-in left.
            if (error.code === 'DEVICE_REVOKED' && !ended) await again()
            identity = await identities.reset(displayName)
            clientApi.bindIdentity(identity)
            await clientApi.authorizeOwnedRole(identity, access, settings.account)
          }
        }
      } finally { clientApi.close() }
      mkdirSync(agentHome, { recursive: true, mode: 0o700 })
      writeFileAtomic(agentSettingsFile, JSON.stringify({ ...agentSettings, version: 1, controller: { server, name: displayName, ...(settings.server ? {} : { guest: true }) } }, null, 2) + '\n', 0o600)
      console.log(`Agent ${name} signed in with this computer's ${settings.server ? 'account' : 'guest sign-in'} as "${displayName}".`)
      return { ok: true, agent: name, name: displayName, server }
    },
  }
  const requestQuit = () => {
    // Reply on the owner's local control pipe before closing it with the runtime.
    setTimeout(() => void stop(), 50)
    return { stopping: true, pid: process.pid }
  }
  control.desktop = {
    // Compatibility entry opens the local window only. No operation or identity comes from the pipe.
    companyWindow: () => companies.show(),
    offerHelp: async ({ deviceId, endpointId, physicalDeviceId, invitation }) => {
      const uuid = v => typeof v === 'string' && /^[a-f\d-]{36}$/i.test(v)
      if (typeof deviceId === 'string' && invitation?.phase === 'browser' && uuid(invitation.id) &&
        typeof invitation.reason === 'string' && invitation.reason.length <= 500 && typeof invitation.url === 'string' && invitation.url.length <= 2000) {
        if (deviceId === hostId || endpointId === hostId || (physicalDeviceId && physicalDeviceId === continuity?.physicalDeviceId)) return { surface: 'local' }
        const opened = await viewer.open(deviceId, { control: false })
        if (invitation.needsCode) viewer.session(opened.deviceId)?.offerVerification(invitation.id)
        showNotification(invitation.needsCode ? '需要验证码' : 'Agent 请求协助', `${invitation.reason}\n${invitation.url}`)
        return { surface: 'viewer' }
      }
      if (typeof deviceId !== 'string' || !deviceId || !invitation || !(invitation.phase
        ? ['preparing','cancelled'].includes(invitation.phase) && uuid(invitation.deliveryId)
        : uuid(invitation.id) && uuid(invitation.ticket))) throw new Error('无效的人工求助')
      if (deviceId === hostId || endpointId === hostId || (physicalDeviceId && physicalDeviceId === continuity?.physicalDeviceId)) return { surface: 'local' }
      if (invitation.phase === 'cancelled') { viewer.session(deviceId)?.offerHelp(invitation); return { surface: 'viewer' } }
      await viewer.open(deviceId, { control: false, assistance: invitation })
      return { surface: 'viewer' }
    },
    desktopWindow: ({ tab } = {}) => desktopWindow.show(tab),
    peers: params => viewer.peers(params ?? {}),
    /** A terminal on another computer of the account, in a window here. */
    terminal: async ({ deviceId } = {}) => {
      if (typeof deviceId !== 'string' || !deviceId) throw new Error('无法识别该设备')
      const opened = await terminalWindow.open(deviceId)
      desktopRecents.record((await viewer.peers({ background: true }).catch(() => [])).find(peer => peer.deviceId === opened.deviceId)?.physicalDeviceId ?? opened.deviceId, false)
      return opened
    },
    replaceDevice: async ({ deviceId } = {}, desktop) => {
      if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256) throw new Error('请选择要替换的离线设备')
      if (accountBusy || stopping || replacing) throw new RpcError('ACCOUNT_BUSY', '正在处理账号操作，请稍后重试')
      // Do not hold the sign-out lock while the server handles the replacement.
      replacing = true
      try { return await syncDeviceContinuity({ replace: deviceId, desktop }) }
      catch (error) {
        throw new RpcError(error.code ?? 'DEVICE_CONTINUITY_FAILED', {
          DEVICE_STILL_ONLINE: '目标设备仍在线，离线后才可替换',
          DEVICE_NOT_FOUND: '找不到同账号下的目标设备',
          REQUEST_CONFLICT: '设备身份冲突，无法替换这条记录',
          ACCESS_CHANGED: '设备登记已变化，请刷新后重新发起',
        }[error.code] ?? error.message ?? '暂时无法完成设备替换')
      } finally { replacing = false }
    },
    view: async ({ deviceId, control, focusOnly }) => {
      // Without a screen the terminal is what opens (the tray's 最近的电脑).
      if (!focusOnly && (await viewer.peers({ background: true }).catch(() => [])).find(peer => peer.deviceId === deviceId)?.desktop === false) return control.desktop.terminal({ deviceId })
      const { session: _session, ...opened } = await viewer.open(deviceId, { control: control !== false, focusOnly: focusOnly === true }); return opened },
    viewEnd: ({ deviceId } = {}) => viewer.end(deviceId),
    /**
     * Help someone (remote assistance): their device code and temporary password, or an invite code; or an invite made
     * for this account (`inviteId`). The computer opens in the remote window, controlled when the assistance allows.
     */
    assistConnect: async ({ code, password, inviteId, control: wantControl, onWaiting } = {}) => {
      const link = await desktopController()
      let redeemed
      try { redeemed = await redeemAssist(link, inviteId ? { inviteId } : assistCredentials(code, password), { onWaiting }) }
      catch (error) { throw Object.assign(new Error(assistMessage(error)), { code: error?.code }) }
      void talks?.begin({ grantId: redeemed.grantId, deviceId: redeemed.device.deviceId, name: redeemed.device.name })
      const { session: _session, ...opened } = await viewer.open(redeemed.device.deviceId, { control: wantControl !== false && redeemed.permissions?.mode === 'control' })
      return { ...redeemed, ...opened }
    },
    /** Invites made for this account, to take from the device list. */
    assistIncoming: async () => settings.server ? incomingInvites(await desktopController()) : [],
    /** End an assistance this computer gives someone else (its remote window closes with it). */
    assistEndRemote: async ({ grantId }) => { await endAssist(await desktopController(), grantId); talks?.ended(grantId); return { ended: true } },
    /** An Agent here began an assistance, or works on one: whether there is a discussion with the person there. */
    assistJoined: async ({ grantId, deviceId, name }) => {
      if (!talks || typeof grantId !== 'string' || typeof deviceId !== 'string') return { discussion: false }
      ;(await desktopController()).cache = undefined
      return { discussion: await Promise.race([talks.begin({ grantId, deviceId, name: String(name ?? '').slice(0, 80) || '对方的电脑' }), new Promise(resolve => setTimeout(() => resolve(false), 12_000))]) === true }
    },
    views: () => viewer.list(),
    ...(!SERVICE ? { quit: requestQuit } : {}),
    ...(LAB ? { stopLab: requestQuit } : {}),
  }
  // The release catalog and signed package are public. A blocked account
  // connection (e.g. a new VM's proxy) must not hold up the updater.
  autoUpdate.start()
  if (process.platform === 'linux' && !LAB) {
    let pending = false, nextAttempt = 0, wait = 15000
    const recover = async () => {
      const host = runtime, state = host?.hostStatus(), server = settings.server, agent = settings.addedBy
      if (!host || !server || !agent || !state?.accountRequired) { nextAttempt = 0; wait = 15000; return }
      if (!['ACCOUNT_AUTH_REQUIRED','AUTH_REQUIRED','AUTH_INVALID','TOKEN_EXPIRED'].includes(state.error)) return
      const current = () => runtime === host && !stopping && !accountBusy && !control.paused &&
        !settings.pendingLogout && settings.server === server && settings.addedBy === agent && host.hostStatus().accountRequired
      if (!current() || pending || Date.now() < nextAttempt) return
      pending = true
      try {
        const result = await resumeCloudHost({ root:baseHome, settings, current,
          expectedHost:state.endpointId ?? state.deviceId, request:serverRequest })
        if (current() && ['stored','restored'].includes(result)) {
          console.log('cloud host: ' + result + ', reconnecting with the original device')
          host.reconnectHost()
        } else if (wait === 15000) console.warn('cloud host: ' + result)
      } catch (error) {
        console.warn('cloud host: cannot resume (' + (error?.code ?? 'NETWORK_ERROR') + ')')
      } finally {
        pending = false
        nextAttempt = Date.now() + wait
        wait = Math.min(wait * 2, 300000)
      }
    }
    setInterval(() => void recover(), 5000).unref()
  }
  void residents.sync()
  if (settings.server || settings.pendingLogout) {
    await changeAccount(settings.server ? async () => { await ensureController(); await connectRemote() } : () => finishLogout(settings))
      .catch(() => console.warn('Remote account state needs attention: run linxiq login.'))
  }
  // Signed in to no account: a guest, so the device code works and others can be helped.
  if (!settings.server) void startGuest()

}

/** Install or repair the pinned desktop driver (Cua) in this runtime's home. */
/**
 * `session-host`: started by the linxiq service in the signed-in person's session, as that person (windows/service),
 * with the runtime's link in LINXIQ_SESSION_PORT and LINXIQ_SESSION_TOKEN. It starts the runtime's desktop
 * programs here, answers file access with the person's rights, serves the tray's control pipe and starts the tray.
 */
async function sessionHost() {
  const port = Number(process.env.LINXIQ_SESSION_PORT), token = process.env.LINXIQ_SESSION_TOKEN
  // Not handed on to the programs it starts.
  delete process.env.LINXIQ_SESSION_TOKEN; delete process.env.LINXIQ_SESSION_PORT
  if (!Number.isSafeInteger(port) || !token) { console.error('session-host is started by the linxiq service'); process.exit(2) }
  // The screen host (SYSTEM in the session on the screen) runs only the screen streamer: no tray, no files.
  const role = process.env.LINXIQ_HOST_ROLE === 'screen' ? 'screen' : 'person'
  delete process.env.LINXIQ_HOST_ROLE
  const user = role === 'screen' ? 'SYSTEM' : [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join('\\') || null
  const tray = role === 'person' ? process.env.LINXIQ_TRAY : null
  await runSessionHost({
    port, token, role, session: Number(process.env.LINXIQ_SESSION_ID) || null, user,
    folders: role === 'screen' ? {} : { profile: homedir(), desktop: await desktopFolder().catch(() => null) },
    handlers: role === 'screen' ? {} : { companyFolder: pickCompanyFolder, companyStorage: chooseCompanyStorage, files: localFileOperation, readable: readableFiles, agents: agentsOperation, jev: jevOperation, ssh: sshOperation, download: saveDownload, folders: folderOperation, vaultImportSources: readImportSources, vaultImportFile: pickVaultImportFile },
    setupHandlers: role === 'screen' ? undefined : ({ notifyPlugin, forwardCompanyWechat: forward }) => ({
      plugins: userPluginSession({ home: personHome(), onNotify: notifyPlugin,
        onResidentWechat: (envelope, permitted) => forwardCompanyWechat(envelope, permitted, forward) }),
    }),
    log: line => console.log(line),
    // The tray, once per session (it refuses a second copy of itself).
    onReady: () => { if (tray && existsSync(tray)) spawnDetached(tray).catch(error => console.warn(`tray: ${error.message}`)) },
  })
  process.exit(0)
}

function spawnDetached(file, args = []) {
  return import('node:child_process').then(({ spawn }) => spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref())
}

function installDrivers() {
  const manifests = join(home, 'device-drivers', 'manifests')
  mkdirSync(manifests, { recursive: true })
  writeFileSync(join(manifests, 'package.json'), JSON.stringify(driverPackage, null, 2))
  writeFileSync(join(manifests, 'package-lock.json'), JSON.stringify(driverLock, null, 2))
  return installManagedDeviceDrivers({ home, files: manifests })
}

async function drivers() {
  const result = await installDrivers()
  console.log(JSON.stringify({ desktop: result.desktop, reused: result.reused === true }, null, 2))
}

/**
 * The tray's 安装桌面驱动: `linxiq drivers` in a process of its own (the installation waits on the package manager, which
 * would hold this runtime), one at a time, its state in the status (problems.js) until it is done.
 */
let driversInstalling = null
function installDriversHere() {
  driversInstalling ??= new Promise(resolve => {
    localProblems.installing({ state: 'running' })
    let tail = ''
    const done = error => {
      driversInstalling = null
      localProblems.installing(error ? { state: 'failed', error: String(error).slice(-300) } : null)
      if (error) console.warn(`desktop driver: ${error}`); else console.log('The desktop driver is installed.')
      resolve()
    }
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(process.execPath, [process.argv[1], 'drivers'], { env: { ...process.env, LINXIQ_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
      child.stderr.on('data', chunk => { tail = (tail + chunk.toString('utf8')).slice(-2000) })
      child.once('error', error => done(error.message))
      child.once('exit', code => done(code === 0 ? null : tail.trim().split('\n').slice(-2).join(' ') || `exit ${code}`))
    }, error => done(error.message))
  })
  return driversInstalling
}

async function status() {
  const settings = readSettings()
  const localSettings = readSettings(join(baseHome, 'settings.json'))
  const signIns = {
    host:await localSignIn(baseHome, localSettings?.server, 'host'),
    controller:await localSignIn(home, settings?.controller?.server, 'client'),
  }
  // An Agent (--as) has a sign-in of its own and no device: the computer is told by the linxiq that runs here.
  if (agentName) {
    const here = await requestControl('status', {}, baseHome, 3000).catch(() => null)
    console.log(JSON.stringify({ version:VERSION, signIns, agent: agentName, controller: settings?.controller ?? `not signed in (linxiq connect --as ${agentName})`,
      computer: here ? { name: here.name, server: here.server ?? null, version: here.version, online: here.online } : 'linxiq is not running here (an Agent does not need it to reach other computers)', home }, null, 2))
    return
  }
  const store = settings?.server ? identities(settings) : null
  const identity = store && existsSync(join(store.directory, 'device.json')) ? await store.loadOrCreate(settings.name) : null
  const installed = managedDeviceDrivers()
  console.log(JSON.stringify({ version:VERSION, signIns, device: settings?.server ? { server: settings.server, name: settings.name, deviceId: identity?.deviceId ?? null, machineId: settings.machineId, connectors: settings.connectors } : 'not signed in (linxiq login)',
    controller: settings?.controller ?? 'not signed in (linxiq connect)', home,
    drivers: installed.desktop ? { desktop: installed.desktopVersion } : `not installed (linxiq drivers installs Cua ${DEVICE_DRIVER_VERSIONS.desktop})`,
    // dsh-screen comes with the installer (screen video); without it the live view falls back to screenshots.
    screen: (() => { try { return JSON.parse(readFileSync(join(home, 'device-drivers', 'screen', 'screen.json'), 'utf8')).version } catch { return 'not installed (comes with the installer)' } })() }, null, 2))
}

/** Commands print only errors; LINXIQ_VERBOSE=1 shows the connection log on stderr. */
const quietLogger = () => process.env.LINXIQ_VERBOSE === '1'
  ? new SafeLogger({ debug: line => console.error(`${new Date().toISOString().slice(17, 23)} ${line}`), info: line => console.error(`${new Date().toISOString().slice(17, 23)} ${line}`), warn: line => console.error(line), error: line => console.error(line) }, 'debug', 'dsh-remote')
  : new SafeLogger({ debug: () => {}, info: () => {}, warn: () => {}, error: line => console.error(line) }, 'warn', 'dsh-remote')

async function controller() {
  const settings = readSettings() ?? {}
  const role = settings.controller
  if (!role?.server) fail(`Sign in as a controller first: linxiq connect${agentName ? ` --as ${agentName}` : ''}`)
  await reachServer(role.server)
  const link = new LinkController({ home, server: role.server, name: role.name ?? hostname(), logger: quietLogger(), connectionSource: linkConnectionSource(agentName) })
  await link.start()
  return link
}

/** This Agent's controller sign-in through this computer's running, signed-in linxiq; null when it is not running. */
function signInThroughLinxiq({ renew = false } = {}) {
  return requestControl('agentSignIn', { name: agentName, ...(renew ? { renew: true } : {}) }, baseHome)
}

/**
 * How `connect` signs in: `--auth url` (a link the person opens in any browser). Unset: this computer's linxiq first,
 * then a link. No password here (登录分两类, 2026-12-18): handing an Agent the password hands it the whole account.
 */
function connectAuth() {
  const value = option('--auth') ?? (option('--email') ? 'url' : undefined)
  if (value === 'password' || option('--account')) fail('Agent 不再用账号密码登录：用 --auth url，把打印出来的链接和确认码给本人，在浏览器里点“允许”时选这个 Agent 能做什么')
  if (value !== undefined && value !== 'url') fail('--auth 只能是 url（在浏览器里打开链接授权）')
  return value
}

/** What a failed browser sign-in tells the person. */
function browserSignInError(error) {
  const messages = {
    METHOD_NOT_FOUND: '这个服务器还不支持网页授权，请更新灵栖服务器。',
    DEVICE_LOGIN_REJECTED: '登录在网页上被拒绝了。',
    DEVICE_LOGIN_EXPIRED: '链接已过期（10 分钟内有效），请重新运行这条命令。',
    DEVICE_LOGIN_CONSUMED: '这次授权已经用过了，请重新运行这条命令。',
    RATE_LIMITED: '请求太频繁，或账号的设备已满，请稍后再试。',
    PEER_IDENTITY_MISMATCH: '这个身份已登录在别的账号下。',
  }
  return messages[error?.code] ?? `登录失败：${error?.message ?? error}`
}

async function connect() {
  const method = connectAuth()
  const enrollmentToken = option('--enroll-token') || process.env.LINXIQ_ENROLL_TOKEN
  const requestedVaultPolicy = option('--vault-policy')
  if (requestedVaultPolicy && !['none', 'on_demand', 'auto'].includes(requestedVaultPolicy)) fail('--vault-policy 只能是 none、on_demand 或 auto')
  // An Agent on a computer whose linxiq is signed in takes that sign-in (no password), unless a way or an account is named.
  if (enrollmentToken && (!agentName || method)) fail('Use --enroll-token only with connect --as, without --auth')
  if (!enrollmentToken && agentName && !method && !option('--server')) {
    const through = await signInThroughLinxiq().catch(error => { console.error(`linxiq on this computer did not sign the Agent in: ${error.message}`); return null })
    if (through) { console.log(`Signed in with this computer's linxiq account as "${through.name}".`); return }
  }
  const settings = readSettings() ?? {}
  const server = new URL(option('--server') || settings.controller?.server || settings.server || process.env.LINXIQ_SERVER || DEFAULT_SERVER).origin
  const name = option('--name') || (enrollmentToken ? agentName : settings.controller?.name) || `${hostname()}-${agentName ?? 'controller'}`
  if (enrollmentToken && name !== agentName) fail('Enrollment requires identical --name and --as')
  if (enrollmentToken && !server.startsWith('https://') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(server).hostname)) fail('Enrollment requires HTTPS')
  // The controller is kept only once signed in: a failed sign-in leaves the settings as they were.
  await reachServer(server)
  const link = new LinkController({ home, server, name, logger: quietLogger(), connectionSource: linkConnectionSource(agentName) })
  await link.start()
  try {
    if (enrollmentToken) {
      const result = await link.enrollWithToken(enrollmentToken, requestedVaultPolicy)
      const vaultPolicy = result?.enrollment?.vaultPolicy ?? 'none'
      writeSettings({ ...settings, version: 1, controller: { server, name, ...(result.account ? { account: result.account } : {}), vaultPolicy, enrollTokenId: result.enrollment?.tokenId, role: result.enrollment?.enrollmentRole } })
      console.log(`已用入职码登录 ${server}${result.account ? `（${result.account}）` : ''}，主控名称「${name}」。`)
      return
    }
    const email = option('--email')
    try {
      await link.signInWithBrowser({ email, onCode: request => {
        const minutes = Math.max(1, Math.round((request.expiresAt - Date.now()) / 60_000))
        console.log(request.emailed
          ? `允许登录的链接已发到 ${email}（如果它是灵栖账号的邮箱）：打开邮件里的链接，在浏览器里登录灵栖，核对确认码 ${request.code} 后点“允许”（${minutes} 分钟内有效）。\n没收到的话，也可以在任意浏览器打开：${request.verificationUrl}\n正在等待确认…（Ctrl+C 取消）`
          : `在任意一台设备的浏览器里打开下面的链接，登录灵栖账号，核对确认码后点“允许”：\n  ${request.verificationUrl}\n确认码：${request.code}（${minutes} 分钟内有效）\n正在等待确认…（Ctrl+C 取消）`)
      } })
    } catch (error) { fail(browserSignInError(error)) }
    writeSettings({ ...settings, version: 1, controller: { server, name } })
    const signedIn = link.api.currentAuthorization()?.account
    if (agentName && process.platform === 'linux') {
      const local = readSettings(join(baseHome, 'settings.json'))
      if (local?.addedBy === agentName && local.server && new URL(local.server).origin === server && !local.pendingLogout) {
        console.log('已登录 Agent 主控。云主机将单独核对原来的设备登录，请用 linxiq control status 查看上线状态。')
        await hereComputer(link).catch(e => console.warn('云主机暂未连接：' + (e?.code ?? '请检查网络')))
      }
    }
    console.log(`已登录 ${server}${signedIn ? `（${signedIn}）` : ''}，主控名称「${name}」。`)
  } finally { await link.close() }
}

/** LINXIQ_TIMING=1 prints how long each step of a command took (stderr). */
const started = Date.now()
const timing = label => { if (process.env.LINXIQ_TIMING === '1') console.error(`[${((Date.now() - started) / 1000).toFixed(2)}s] ${label}`) }

/**
 * A request to the account's Server as this controller (with --as, the Agent's own sign-in): its JSON answer, or an
 * Error carrying the Server's code (a lost sign-in then reads as one: agent-auth.js).
 */
async function serverRequest(link, method, path, body, { signal, timeoutMs = 30_000 } = {}) {
  const { accessToken } = await link.api.authenticate(), late = AbortSignal.timeout(timeoutMs)
  const response = await fetch(new URL(path, link.api.baseUrl), {
    method, headers: { authorization: `Bearer ${accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: signal ? AbortSignal.any([signal, late]) : late,
  })
  const data = await response.json().catch(() => ({}))
  if (response.ok) return data
  const code = data?.error?.code ?? `HTTP_${response.status}`
  // What a company itself answers is said as it is.
  if (path.startsWith('/api/v1/compan')) throw Object.assign(new Error(data?.error?.message ?? code), { code, status: response.status, ...(data?.error?.details ? { details: data.error.details } : {}) })
  throw Object.assign(new Error(code === 'METHOD_NOT_FOUND' ? 'The linxiq Server does not take this request (not there, or not for this account)'
    : `The linxiq Server refused the request (${code})${data?.error?.message ? `: ${data.error.message}` : ''}`), { code })
}

async function withController(fn) {
  const link = await controller()
  timing('controller started')
  try { await fn(link) } catch (error) { console.error(error.message); process.exitCode = 1 } finally { await link.close() }
  await ServerCredentialStore.settled?.(5_000)
  process.exit(process.exitCode ?? 0)
}

const positional = process.argv.slice(3).filter((value, i, all) => !value.startsWith('--') && !(i > 0 && all[i - 1].startsWith('--')))

/**
 * The person's own linxiq folder: their Agents' sign-ins and Jev (agent-jev.js). A Windows service install keeps its
 * runtime in %ProgramData%; the person's is in their %LOCALAPPDATA%, where `linxiq mcp` of their Agents runs too.
 */
const personHome = () => process.platform === 'win32' && !LAB
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'linxiq') : baseHome

// The `linxiq` command on macOS and Linux: a small script of linxiq's own in ~/.local/bin, which the running app
// rewrites when it moves; Agents' MCP settings run it by its absolute path (agent-setup.js).
const SHIM_MARK = '# linxiq shim'
const shimFile = () => process.platform === 'win32' ? null : join(homedir(), '.local', 'bin', 'linxiq')
function ownShim() {
  const file = shimFile()
  try { return file && readFileSync(file, 'utf8').includes(SHIM_MARK) ? file : undefined } catch { return undefined }
}
function writeShim() {
  const file = shimFile()
  if (!file) return
  const quote = text => `'${String(text).replace(/'/g, `'\\''`)}'`
  const native = nativeMcp()
  const text = `#!/bin/sh\n${SHIM_MARK}: the linxiq command, written by linxiq (rewritten when the app moves)\n`
    + (native ? `if [ "$1" = mcp ] && [ -x ${quote(native)} ]; then exec ${quote(native)} "$@"; fi\n` : '')
    + `exec ${quote(process.execPath)} ${quote(process.argv[1])} "$@"\n`
  try {
    if (existsSync(file)) {
      const current = readFileSync(file, 'utf8')
      if (!current.includes(SHIM_MARK) || current === text) return
    }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, text, { mode: 0o755 })
    renameSync(`${file}.tmp`, file)
  } catch (error) { console.warn(`linxiq command: could not write ${file}: ${error.message}`) }
}

/** How a terminal runs this linxiq: the installed command (Windows bin\\linxiq.cmd, the shim), else Node and the runtime. */
function linxiqCommand() {
  const quote = text => /[\s"']/.test(text) ? `"${text}"` : text
  if (process.platform === 'win32') {
    const cmd = join(dirname(process.argv[1]), 'bin', 'linxiq.cmd')
    return existsSync(cmd) ? quote(cmd) : `${quote(process.execPath)} ${quote(process.argv[1])}`
  }
  return ownShim() ?? `${quote(process.execPath)} ${quote(process.argv[1])}`
}

/**
 * What an Agent's shell calls this linxiq by: the installed command where it is this one, else Node and the runtime. The
 * linxiq of this computer may be another version than the one an Agent runs for its tools, and not know its commands.
 */
function commandOfThis() {
  const full = [process.execPath, process.argv[1]].map(part => /[\s"']/.test(part) ? `"${part}"` : part).join(' ')
  if (process.platform === 'win32') return existsSync(join(dirname(process.argv[1]), 'bin', 'linxiq.cmd')) ? 'linxiq' : full
  const shim = ownShim()
  return shim && readFileSync(shim, 'utf8').includes(process.argv[1]) ? shim : full
}

/** Setting up the person's Agents (agent-setup.js): their home folder, this linxiq's runtime and skill. */
const agentSetupContext = () => agentContext({ home: homedir(), shim: ownShim(), skillSource: skillSourceNear(process.argv[1]),
  // It has signed in here by itself: it has the MCP server, also where its settings are not known.
  connected: id => existsSync(join(personHome(), 'agents', id, 'settings.json')) })

/** The Agent 接入 operations; run as the person (a service install runs them in the person's session host). */
function agentsOperation({ op = 'list', id, mcp = true, skills = true } = {}) {
  const ctx = agentSetupContext()
  if (op === 'list') return scanAgents(ctx)
  if (op === 'setup') {
    const ids = id ? [id] : scanAgents(ctx).agents.filter(agent => agent.detected).map(agent => agent.id)
    const results = ids.map(each => setupAgent(ctx, each, { mcp: mcp !== false, skills: skills !== false }))
    let shared
    if (skills !== false) { try { shared = setupShared(ctx) } catch (error) { shared = { error: error.message } } }
    return { ...scanAgents(ctx), results, ...(shared?.error ? { sharedError: shared.error } : {}) }
  }
  if (op === 'remove') return removeAgent(ctx, id)
  if (op === 'shared') return setupShared(ctx)
  if (op === 'unshare') return removeShared(ctx)
  if (op === 'config') return manualConfig(ctx)
  if (op === 'refresh') return { updated: refreshSkills(ctx) }
  throw new Error(`Unknown Agent operation ${op}`)
}

/**
 * A file the person asked for (the vault's KeePass export, a board) put in their Downloads folder, as them: on a service
 * install the session host runs this. A name that is there already gets (2), (3)…
 */
function saveDownload({ name, data, folder } = {}) {
  const safe = String(name ?? 'linxiq').replace(/[\\/:*?"<>|\0]/g, '_').slice(0, 120) || 'linxiq'
  // In a folder of its own there (下载/灵栖白板), as the person named it.
  const dir = folder === undefined ? join(homedir(), 'Downloads') : join(homedir(), 'Downloads', String(folder).replace(/[\\/:*?"<>|\0]/g, '_').replace(/^\.+/, '').slice(0, 60) || 'linxiq')
  mkdirSync(dir, { recursive: true })
  let file = join(dir, safe)
  for (let n = 2; existsSync(file) && n < 1000; n++) file = join(dir, safe.replace(/(\.[^.]+)?$/, ` (${n})$1`))
  writeFileSync(file, Buffer.from(String(data ?? ''), 'base64'), { mode: 0o600 })
  return { path: file }
}

/** Jev for the person's Agents (agent-jev.js); run as the person like agentsOperation. */
async function jevOperation({ op = 'status', key, mode, url } = {}) {
  const jev = createJevControl({ home: personHome(), dshFile: dshJevFile() })
  const withHelp = state => ({ ...state, help: jevKeyHelp({ keyFile: state.files?.key }) })
  if (op === 'status') return withHelp(jev.status())
  if (op === 'on') return withHelp(jev.setEnabled(true))
  if (op === 'off') return withHelp(jev.setEnabled(false))
  if (op === 'auto') { jev.resetChoice(); return withHelp(await jev.check()) }
  if (op === 'check') return withHelp(await jev.check())
  if (op === 'test') return withHelp(await jev.check({ force: true }))
  if (op === 'key') { jev.saveKey(key); return withHelp(await jev.check({ force: true })) }
  if (op === 'clearKey') return withHelp(jev.clearKey())
  if (op === 'proxy') { jev.setProxy(mode, url); return withHelp(await jev.check()) }
  throw new Error(`Unknown Jev operation ${op}`)
}

/**
 * `linxiq mcp` without --as: the Agent says who it is in its first message (MCP initialize, clientInfo), which names
 * its own sign-in (agent-names.js). The MCP server then runs as `linxiq mcp --as <name>` in a child process: the
 * Agent's home, settings and caches are chosen when this module loads. The first message goes to it as it came.
 */
function launchAgentMcp() {
  return new Promise((resolve, reject) => {
    const chunks = []
    let launched = false
    const launch = () => {
      launched = true
      process.stdin.off('data', onData)
      const buffered = Buffer.concat(chunks)
      const end = buffered.indexOf(10)
      let clientInfo
      try { clientInfo = JSON.parse(buffered.subarray(0, end < 0 ? buffered.length : end).toString('utf8'))?.params?.clientInfo } catch {}
      const agent = agentFromClient(clientInfo)
      const child = spawn(process.execPath, [process.argv[1], 'mcp', '--as', agent.name], { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })
      child.stdin.on('error', () => {})
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
      child.stdin.write(buffered)
      process.stdin.pipe(child.stdin)
    }
    const onData = chunk => {
      chunks.push(chunk)
      if (chunk.includes(10) || chunks.reduce((size, part) => size + part.length, 0) > 1 << 20) launch()
    }
    process.stdin.on('data', onData)
    process.stdin.once('end', () => { if (!launched) chunks.length ? launch() : resolve(0) })
  })
}

const USAGE = `linxiq — 灵栖

  login [--code <加入码>] | logout | join   登录、退出、加入账号（本机设备）；加入码在灵栖设备窗口的「添加电脑」里
  status | start | daemon | drivers     运行状态、启动、后台运行、桌面驱动
  plugin ui | status                     在灵栖主窗口中管理本机插件和它们的设置
  plugin install <文件或目录> | installCatalog <id> | enable <id> | disable <id> | rollback <id> | remove <id>
  plugin logs <id> | revoke <id> --agent <设备ID>         看插件的运行日志；收回某个 Agent 的写操作授权
  plugin trust <密钥ID> --key <公钥.pem>                  信任一个插件发布者，之后能安装它签名的插件
  plugin wait --device <电脑> --plugin <插件> --as <名称> [--event <事件名>] [--once] [--timeout-ms <毫秒>]
                                                  复用已有 Agent 连接，收到一条获准事件后输出 JSON 并退出
  plugin listen <deviceId> --config <file> --as <name>    将指定设备的新事件交给本机主控
  plugin identity --as <name>          查询主控 ID
  systemd-unit [--system]               打印让 systemd 常驻运行灵栖的 unit（不含代理凭据，代理由 Agent 在内存里交给它）
  assist [<设备码> [<临时密码>]]          连接别人的电脑做远程协助
  connect --as <名称> --name <名称> [--enroll-token <入职码>] [--server <地址>]  也可用 LINXIQ_ENROLL_TOKEN，权限由签发模板决定
  connect [--as <名称>] [--auth url]
                                         主控登录（--as：某个 Agent 自己的身份）。url：打印链接和确认码，在任意设备的
                                         浏览器里登录并允许；password：在这里输入账号和密码。不写时先借本机灵栖的登录，再用 url
  devices | tools | call | screen | view | update | reload    以主控身份操作设备
  files send <本机文件> <电脑> <那台电脑上的路径> [--overwrite]
  files get <电脑> <那台电脑上的文件> <本机路径> [--overwrite]
                                         复制一个文件，核对 SHA-256；已有同名文件时不覆盖（除非 --overwrite），失败不留半个文件
  mcp [--as <名称>]                      给 Agent 用的 MCP 服务（不带 --as 时按 Agent 自报的名字区分身份）

  agent list [--json]                    这台电脑上的 Agent，以及灵栖在其中的接入状态
  agent setup [--agent <id>]... [--mcp-only | --skills-only] [--share-with mine|devices|companies|off --access read|folder|full]
  agent policy [--share-with mine|devices|companies|off] [--access read|folder|full]   无头设备查看或调整默认使用范围
                                         为 Agent 写入灵栖的 MCP 服务和 linxiq skill（默认：检测到的全部）
  agent remove <id> | --shared           移除灵栖的 MCP 服务和 skill（--shared：~/.agents/skills 里的通用 skill）
  agent config                           其他 Agent 手动添加用的 MCP 配置和 skill 位置
${AGENT_RUNTIME_USAGE}
${COMPANY_USAGE}

${ONLINE_USAGE}

  jev [status]                           Jev 增强的状态：开或关、key 从哪来、上次检查
  jev on | off | auto                    打开、关闭、恢复默认（有可用的 key 就开）
  jev test                               立即用 key 检查决策服务
  jev key [--clear]                      保存 key 到本机密钥文件（在提示处粘贴，或从标准输入传入）
  jev proxy [system | none | <地址>]      请求决策服务走的代理：跟随系统（默认）、不使用、指定地址（http://主机:端口）

  browsers [install <brand> [profile] | adopt <brand> <profile> <folder>]
  browsers agent [list | create <名称> [--brand edge|chrome] | open <名称> | remove <名称>]
  conventions [list | add <scope> <文字> | remove <id>]   账号记事本：add、remove 是提议，要你在「权限」或「账号记事本」里同意
  feedback [list | send --kind problem|suggestion|other --title <一句话> [--details <说明>] [--area <工具>]] [--as <名称>]
                                         给灵栖团队的反馈：发一条、看本账号的反馈和回复（Agent 用 link_feedback）
  feedback all [--status new|seen|planned|done|declined] | answer <id> [--status <状态>] [--reply <回复>]
                                         管理员：看所有账号的反馈、标状态、写回复（账号看得到回复）；--json、--limit N
  service [list | publish|update <名称> --url http://127.0.0.1:<端口> [--authorization -] | publish|update <名称> --command "<命令>" [--cwd <目录>]
          | pause|resume|remove <名称> | protocol <http2|quic|auto>]   --command：只支持 stdio 的 MCP 服务，每个会话在这台电脑上运行一份命令
                                         账号记事本：scope 是 general、task、server、computer:<电脑>、browser:<电脑>/<浏览器>；不记密码和钥匙
                                         Agent 专用浏览器：独立的数据目录和登录，每个 Agent 一个窗口；remove 连同登录一起删除
  control <method> [<json>]              灵栖窗口和托盘用的控制管道；没有窗口的电脑（Linux）用它开关远程命令和文件：
                                         control switches '{"exec":true,"files":true}'（false 是关）`

/** An Agent as a whole: it needs the MCP server and the skill. */
const SETUP_STATES = { ready: '已接入', partial: '没接全', none: '未接入', stale: '需要更新', foreign: '有同名的其他条目，没动', invalid: '配置文件读不出' }
const AGENT_STATES = { missing: '未接入', ours: '已接入', stale: '需要更新', foreign: '有同名的其他条目，没动', manual: '需手动添加', invalid: '配置文件读不出' }

/** The Agents on another computer, over a controller's link to it (agent-runtime/remote.js). */
const agentsOver = (link, deviceId) => ({ drop: () => link.drop(deviceId),
  rpc: async (params, signal, timeoutMs) => (await link.connect(deviceId)).client.rpc('link.agents', params, signal, { timeoutMs }),
  // Any computer answers at once that it knows no such request.
  alive: async () => { const { client } = await link.connect(deviceId); return client.rpc('link.alive', {}, undefined, { timeoutMs: 4000 }).then(() => true, error => error.code === 'METHOD_NOT_FOUND') } })

async function agentCommand() {
  const [sub = 'list', target] = positional
  const applyPolicy = async () => {
    const value = option('--share-with'), level = option('--access')
    if (value && !['mine','devices','companies','off'].includes(value) || level && !['read','folder','full'].includes(level))
      fail('请核对 --share-with 和 --access。')
    const current = await requestControl('agentPolicy', {}, baseHome)
    if (!value && !level) { console.log(JSON.stringify(current?.policy ?? null)); return }
    if (!current) fail('请先运行并登录这台电脑上的灵栖。')
    const policy = current.policy ?? { remote:false, company:false, access:'full', programs:{} }
    if (value) { policy.remote = ['mine','devices'].includes(value); policy.company = ['mine','companies'].includes(value) }
    if (level) policy.access = level
    const result = await requestControl('agentPolicy', { revision: current.revision, policy }, baseHome)
    console.log(result?.approvalRequired ? '设置已提交，请在账号邮箱确认。' : '已更新本机 Agent 设置。')
  }
  if (sub === 'policy') return applyPolicy()
  if (AGENT_RUNTIME_COMMANDS.includes(sub)) {
    const here = (params, signal) => pipeCall('agentRuntime', { ...params, caller: process.pid }, signal)
    let link
    try {
      process.exitCode = await runAgentRuntimeCli({ args: process.argv.slice(3), as: agentName, here,
        allowances: async params => await requestControl('allowedAgents', params, baseHome, 10_000) ?? Promise.reject(new Error('这台电脑上的灵栖没有在运行')),
        async elsewhere(name) {
          link ??= await controller()
          const device = await computerNamed(name, { resolve: wanted => link.resolve(wanted), devices: () => link.devices(),
            describe: deviceId => link.describe(deviceId) })
          return (params, signal) => askElsewhere(agentsOver(link, device.deviceId), params, signal, { patienceMs: ['wait', 'read'].includes(params.action) ? 10 * 60_000 : 0 })
        } })
    } catch (error) {
      console.error(error.code === 'LINXIQ_HERE_GONE' ? '灵栖没有在这台电脑上运行，先启动它（linxiq start）' : error.message)
      process.exitCode = 1
    }
    if (link) {
      await link.close()
      await ServerCredentialStore.settled?.(5_000)
      process.exit(process.exitCode)
    }
    return
  }
  const json = process.argv.includes('--json')
  const ids = process.argv.flatMap((value, i, all) => value === '--agent' && all[i + 1] ? [all[i + 1]] : [])
  const mcp = !process.argv.includes('--skills-only'), skills = !process.argv.includes('--mcp-only')
  const skillText = rows => rows.map(skill => `${skill.dir}（${AGENT_STATES[skill.state]}）`).join('，')
  const line = agent => `${agent.detected ? '●' : '○'} ${agent.name} (${agent.id})：${SETUP_STATES[agent.state]}\n    MCP：${AGENT_STATES[agent.mcp.state]}${agent.mcp.file ? `  ${agent.mcp.file}` : ''}\n    skill：${skillText(agent.skills)}${agent.problems?.length ? `\n    问题：${agent.problems.join('；')}` : ''}`
  try {
    if (sub === 'list') {
      const scan = agentsOperation({ op: 'list' })
      if (json) return console.log(JSON.stringify(scan, null, 2))
      const shown = scan.agents.filter(agent => agent.detected || agent.mcp.state !== 'missing' && agent.mcp.state !== 'manual' || agent.skills.some(skill => skill.state !== 'missing'))
      console.log(shown.length ? shown.map(line).join('\n') : '没有检测到已知的 Agent（linxiq agent config 给出手动添加的配置）')
      console.log(`通用 skill：${scan.shared.dir}（${AGENT_STATES[scan.shared.state]}）`)
      if (!scan.skill) console.log('注意：这个 linxiq 没有带 skill（SKILL.md），只能写 MCP 服务')
      return
    }
    if (sub === 'setup') {
      const done = ids.length ? ids.map(id => agentsOperation({ op: 'setup', id, mcp, skills })) : [agentsOperation({ op: 'setup', mcp, skills })]
      const rows = done.flatMap(result => result.results ?? [])
      if (option('--share-with') && rows.some(row => row.state === 'ready')) await applyPolicy()
      if (json) return console.log(JSON.stringify(rows, null, 2))
      if (!rows.length) console.log('没有检测到已知的 Agent；通用 skill 已装好。其他 Agent 用 linxiq agent config 的配置手动添加。')
      for (const row of rows) console.log(line(row))
      const sharedError = done.find(result => result.sharedError)?.sharedError
      if (sharedError) console.log(`通用 skill：${sharedError}`)
      console.log('在这些 Agent 里重新加载 MCP 服务（或重启它们）后生效。')
      if (rows.some(row => row.problems?.length)) process.exitCode = 1
      return
    }
    if (sub === 'remove') {
      if (process.argv.includes('--shared')) { agentsOperation({ op: 'unshare' }); return console.log('已移除通用 skill。') }
      if (!target) fail('Usage: linxiq agent remove <id> | --shared')
      return console.log(line(agentsOperation({ op: 'remove', id: target })))
    }
    if (sub === 'config') return console.log(JSON.stringify(agentsOperation({ op: 'config' }), null, 2))
    if (sub === 'refresh') return console.log(JSON.stringify(agentsOperation({ op: 'refresh' }), null, 2))
    fail('Usage: linxiq agent list | setup [--agent <id>]... | remove <id> | config')
  } catch (error) { fail(error.message) }
}

/** The proxy the Jev requests take, in words. */
function proxyText(proxy) {
  if (!proxy) return '跟随系统'
  const from = { env: '环境变量', windows: 'Windows 代理设置', macos: 'macOS 代理设置' }
  if (proxy.mode === 'none') return '不使用（直连）'
  if (proxy.mode === 'custom') return proxy.url ? `指定 ${proxy.url}` : '指定的地址无效，直连'
  return proxy.url ? `跟随系统：${proxy.url}（${proxy.source?.startsWith('env:') ? `环境变量 ${proxy.source.slice(4)}` : from[proxy.source] ?? proxy.source}）` : '跟随系统：系统没有设置代理，直连'
}

const readStdin = async () => { let text = ''; for await (const chunk of process.stdin) text += chunk; return text }

async function jevCommand() {
  const [sub = 'status', extra] = positional
  const json = process.argv.includes('--json')
  const show = state => {
    if (json) return console.log(JSON.stringify(state, null, 2))
    const problem = state.check && !state.check.ok ? checkProblem(state.check) : undefined
    const why = { 'no-key': '还没有 API key', off: '你关闭了它', 'check-failed': problem?.label, 'not-checked': '还没检查 key' }[state.reason]
    const from = { env: `环境变量 ${state.key?.detail}`, 'env-file': `JEV_API_KEY_FILE 指向的 ${state.key?.detail}`, file: `密钥文件 ${state.key?.detail}`, dsh: `DSH 的设置 ${state.key?.detail}` }[state.key?.source]
    console.log(`Jev 增强：${state.enabled ? '已开启' : `未开启${why ? `（${why}）` : ''}`}${state.choice === null ? '，默认' : state.choice ? '，你打开的' : ''}`)
    console.log(`key：${from ?? '没有'}`)
    if (state.check) console.log(`上次检查：${state.check.ok ? '可用' : `不可用（${state.check.error}）`}，${state.check.at}`)
    if (problem) console.log(`怎么办：${problem.hint}`)
    console.log(`决策服务：${state.endpoint}（${state.model}）`)
    console.log(`代理：${proxyText(state.proxy)}`)
    if (!state.key) console.log(`添加 key（二选一）：\n  ${state.help.env}\n  ${state.help.file}\n  或 ${state.help.fileVariable}`)
  }
  try {
    if (sub === 'key') {
      if (process.argv.includes('--clear')) return show(await jevOperation({ op: 'clearKey' }))
      if (extra) fail('不要把 key 写在命令行里（会留在命令历史中）：运行 linxiq jev key 后在提示处粘贴，或从标准输入传入')
      const key = process.stdin.isTTY ? await ask('Jev API key（粘贴后回车，不会显示）：', { hidden: true }) : (await readStdin()).trim()
      return show(await jevOperation({ op: 'key', key }))
    }
    if (sub === 'proxy') {
      if (!extra) return show(await jevOperation({ op: 'status' }))
      const mode = ['system', 'none'].includes(extra) ? extra : 'custom'
      return show(await jevOperation({ op: 'proxy', mode, url: mode === 'custom' ? extra : undefined }))
    }
    if (sub === 'stats') {
      // The calibration records' summary, from the running linxiq (it keeps them; the service's are not the person's to read).
      const at = process.argv.indexOf('--days'), days = at > 0 ? Number(process.argv[at + 1]) : undefined
      const enabled = process.argv.includes('--off') ? false : process.argv.includes('--on') ? true : undefined
      const reply = await requestControl('jevStats', { ...(days ? { days } : {}), ...(enabled !== undefined ? { enabled } : {}) }, home, 30_000)
      if (reply === null) fail('linxiq is not running on this computer')
      if (json) return console.log(JSON.stringify(reply, null, 2))
      if (enabled !== undefined) console.log(enabled ? '已开启 Jev 记录（只在这台电脑上，只记数字和网站主机名）' : '已关闭 Jev 记录')
      return console.log(`${jevStatsText(reply)}${reply.enabled ? '' : '\n（记录已关闭：linxiq jev stats --on 打开）'}`)
    }
    if (!['status', 'on', 'off', 'auto', 'test'].includes(sub)) fail('Usage: linxiq jev [status | on | off | auto | test | stats [--days N] [--on | --off] | key [--clear] | proxy [system | none | <地址>]]')
    show(await jevOperation({ op: sub }))
  } catch (error) { fail(error.message) }
}

// ── An Agent's companies (company-tool.js, online.js) ──────────────────────────────────────────────────────────────────

const LETTERS = remoteCrypto
const controllerDisks = new WeakMap()
/** Keep keys and file handles in the CLI/MCP process; neither the control pipe nor the tool receives a ticket. */
async function controllerDisk(link, ...args) {
  let disk = controllerDisks.get(link)
  if (!disk) {
    const identity = () => {
      try { const keys = link.runtime.identities.current(); return { ...keys, device: keys.deviceId } } catch { return undefined }
    }
    disk = createControllerCompanyDisk({ home, proxyHome: baseHome, crypto: remoteCrypto, identity,
      publisher: (body, signal) => serverRequest(link, 'POST', '/api/v1/services/resident-publisher', body, { signal }),
    })
    controllerDisks.set(link, disk)
  }
  return disk(...args)
}
/** Over a controller of this process alone; opened when it is first needed, and anew when its sign-in had to be renewed. */
function ownCompanies(options = {}) {
  let link
  const opened = () => {
    if (!readSettings()?.controller?.server) throw Object.assign(new Error('这个 Agent 还没有登录灵栖'), { code: 'AGENT_NOT_SIGNED_IN' })
    return link ??= controller().catch(error => { link = undefined; throw error })
  }
  const healed = healing({ open: opened, drop: async stale => { if (link && await link.catch(() => null) === stale) link = undefined; await stale.close().catch(() => {}) },
    signInAgain: () => signInThroughLinxiq({ renew: true }), help: `请本人重新登录：${commandOfThis()} connect --as ${agentName}` })
  const made = createAgentCompanies({ home, letters: LETTERS, server: healed(serverRequest), serviceCall: healed(controllerServiceCall), diskTransfer: async (...args) => controllerDisk(await opened(), ...args), connect: healed(async (current, device) => (await current.connect(device)).client), drop: device => void link?.then(current => current.drop(device), () => {}),
    self: async () => { const { identities } = (await opened()).runtime, { deviceId: endpoint, privateKey } = identities.current(); return { endpoint, privateKey, knows: id => identities.trustedPeer(id)?.publicKey } }, ...options })
  return { ...made, async close() { made.close(); await (await link?.catch(() => null))?.close() } }
}
/** Starts the program that waits for this Agent's work (online.js openDesk), on its own from then on. */
function startDesk({ stay = false } = {}) {
  const proxy = hostProxy(), log = join(home, 'online', 'desk.log')
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
  const out = openSync(log, 'w', 0o600)
  spawn(process.execPath, [process.argv[1], 'online', '--desk', ...(stay ? ['--stay'] : []), '--as', agentName], { detached: true, stdio: ['ignore', out, out], windowsHide: true,
    env: { ...process.env, LINXIQ_HOME: baseHome, ...(proxy ? { NODE_USE_ENV_PROXY: '1' } : {}) } }).unref()
  closeSync(out)
}
const deskHere = async ({ stay = false, log = () => {}, onEnd } = {}) => {
  const companies = ownCompanies({ box: true, log })
  try {
    const desk = await openDesk({ home, version: VERSION, stay, log, places: companies.places, look: companies.look, keep: companies.request, stored: companies.stored, proxy: process.env.NODE_USE_ENV_PROXY === '1' && !!hostProxy(), onEnd })
    void desk.done.then(() => companies.close())
    return desk
  } catch (error) { await companies.close(); throw error }
}
const myDesk = () => deskClient({ home, version: VERSION, proxy: !!hostProxy(), start: () => startDesk({ stay: existsSync(join(home, 'online', 'installed.json')) }), here: () => deskHere() })
const systemRun = (file, args, input) => new Promise(resolve => {
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { out += data })
  child.stdin.on('error', () => {}); child.stdin.end(input ?? '')
  child.once('error', () => resolve({ code: 127, out })); child.once('close', code => resolve({ code: code ?? 1, out }))
})
const deskInstall = () => {
  if (process.platform !== 'linux') throw new Error('这是给云端的 Linux 电脑用的。在你自己的电脑上，运行 linxiq online 时它自己会在后台等着。')
  return installDesk({ home, baseHome, name: agentName, node: process.execPath, script: resolve(process.argv[1]), user: userInfo().username, userHome: homedir(), isRoot: process.getuid?.() === 0, run: systemRun, start: () => startDesk({ stay: true }) })
}
/** Installed on this computer, or on the one it was before, and not here: put up again, behind. */
const bringBack = async () => { if (isMissing(home)) process.platform === 'linux' ? await deskInstall() : startDesk() }

/** The Agent has a sign-in here: its own, or now one through linxiq on this computer. Else what the person has to do. */
async function memberSignedIn() {
  if (!agentName) { console.error('写明是哪个 Agent：--as <名称>，比如 --as muse'); return false }
  if (readSettings()?.controller?.server) return true
  await signInThroughLinxiq().catch(() => null)
  if (readSettings()?.controller?.server) return true
  console.error(`还没有登录灵栖。运行 ${commandOfThis()} connect --as ${agentName} --auth url，把打印出来的链接和确认码给本人，他在浏览器里点“允许”以后再来。`)
  return false
}
async function onlineCommand() {
  const args = process.argv.slice(3), log = line => console.error(`${new Date().toISOString()} ${line}`)
  if (args.includes('--desk')) {
    const stay = args.includes('--stay')
    if (!readSettings()?.controller?.server) { log('not signed in'); process.exit(3) }
    for (;;) {
      try { const desk = await deskHere({ stay, log }); for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void desk.close()); await desk.done; break } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
        // Another one is here already. The one that stays takes the place of one that does not, and waits for its like to end.
        if (!stay) break
        const other = await askPipe(pipePath(join(home, 'online'), 'desk'), 'hello').catch(() => undefined)
        if (other && !other.stay) await askPipe(pipePath(join(home, 'online'), 'desk'), 'quit').catch(() => {})
        await new Promise(done => setTimeout(done, other?.stay ? 5000 : 500))
      }
    }
    await ServerCredentialStore.settled?.(5_000)
    process.exit(0)
  }
  const offline = ['--once', '--hook', '--status', '--uninstall'].some(flag => args.includes(flag))
  if (offline ? !agentName && !await memberSignedIn() : !await memberSignedIn()) return process.exit(3)
  const desk = myDesk(), stop = new AbortController()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => stop.abort())
  try {
    process.exitCode = await runOnlineCli({ args, name: agentName, home, command: commandOfThis(), desk, signal: stop.signal, print: line => console.log(line), tell: line => console.error(line), up: bringBack, install: deskInstall,
      uninstall: () => uninstallDesk({ home, name: agentName, userHome: homedir(), isRoot: process.getuid?.() === 0, run: systemRun }) })
  } catch (error) { console.error(error.message); process.exitCode = 1 }
  await desk.close(); await ServerCredentialStore.settled?.(5_000)
  process.exit(process.exitCode)
}
/** link_company from a terminal: `linxiq company '<json>'`, or the JSON on standard input. */
async function companyCommand(given) {
  if (!await memberSignedIn()) process.exit(3)
  const companies = ownCompanies(), desk = myDesk()
  try { given ??= JSON.parse(positional[0] ?? await readStdin()) } catch { fail(`用法：linxiq company '{"action":"work"}' --as ${agentName}`) }
  const answer = await callCompany(given, { companies, desk, keep: (company, request) => desk.store(company, request), mine: async () => (await pipeCall('agentRuntime', { action: 'depth', caller: process.pid })).work,
    next: run => `接着等下一件：在后台运行 ${commandOfThis()} online --after ${run} --as ${agentName}` })
  console[answer.isError ? 'error' : 'log'](answer.content[0].text)
  await companies.close(); await desk.close(); await ServerCredentialStore.settled?.(5_000)
  process.exit(answer.isError ? 1 : 0)
}

const command = process.argv[2]
// `--help` or `-h` after any command prints the usage and nothing else: it never signs in, starts or changes anything
// (an Agent finding out what the command does must not set it off).
if (command && command !== 'plugin' && process.argv.slice(3).some(arg => arg === '--help' || arg === '-h')) { console.log(USAGE); process.exit(0) }
/**
 * The computer this Agent runs on, to publish a service from it (link_services with device "here"): linxiq running
 * here, signed in to the Agent's server; else, on a Linux computer without it (a cloud sandbox, a server), one this Agent
 * adds to the account itself (register-owned-role: the person's leave for the Agent covers its own computer, no second
 * sign-in) and starts in the background. Such a computer publishes its own addresses only; its commands and files stay
 * off until the person switches them on. → { machineId, started }
 */
async function hereComputer(link) {
  const server = new URL(link.status().serverUrl).origin
  const differs = other => `linxiq on this computer is signed in to ${other}, not to this Agent's ${server}`
  const local = await requestControl('status', {}, baseHome, 1500).catch(() => null)
  if (local?.configured) {
    if (new URL(local.server).origin !== server) throw new Error(differs(local.server))
    // Running but not connected, where this Agent goes out through a proxy the runtime lacks (systemd started it
    // without the credentials): handed over in memory; it connects again in a few seconds.
    return { machineId: local.machineId, started: await handProxy(local) }
  }
  const file = join(baseHome, 'settings.json')
  let settings = readSettings(file) ?? {}
  if (settings.server && new URL(settings.server).origin !== server) throw new Error(differs(settings.server))
  if (!settings.server) {
    if (process.platform !== 'linux') throw new Error('linxiq is not installed on this computer: ask the person to install linxiq here and sign in, then publish again.')
    const name = (hostname() || 'linux').trim().slice(0, 80) || 'linux'
    settings = { ...settings, version: 1, server, name, machineId: settings.machineId ?? randomUUID(), connectors: { computer: { exec: false, files: false } },
      addedBy: agentName ?? 'Agent' }
    const hosts = new IdentityStore({ directory: serverStorageDirectory(join(baseHome, 'remote'), server, 'host') })
    const host = await hosts.loadOrCreate(name)
    const api = new HostServerApi(server, new ServerCredentialStore(hosts.directory))
    api.connectionSource = 'linxiq'
    try { await api.authorizeOwnedRole(host, (await link.api.authenticate()).accessToken) }
    catch (error) {
      throw new Error(error?.code === 'DEVICE_APPROVAL_REQUIRED' ? 'The account\'s security policy asks the person to approve new computers: ask them to install linxiq here and sign in.'
        : `This computer could not be added to the account (${error?.code ?? error?.message})`)
    } finally { api.close() }
    mkdirSync(baseHome, { recursive: true, mode: 0o700 })
    writeFileAtomic(file, JSON.stringify(settings, null, 2) + '\n', 0o600)
  }
  startHere()
  keepHere()
  return { machineId: settings.machineId, started: true }
}

/** No service manager to ask: the runtime in the background, on after this Agent's session ends. */
let hereStartedAt = 0
function startHere() {
  hereStartedAt = Date.now()
  // A proxy in this Agent's environment is the runtime's way out too (Node reads it with NODE_USE_ENV_PROXY).
  const proxy = hostProxy()
  const env = { ...process.env, LINXIQ_HOME: baseHome, ...(proxy ? { NODE_USE_ENV_PROXY: '1' } : {}) }
  delete env.LINXIQ_AS  // The host is never an Agent's controller, even if the shell sets LINXIQ_AS.
  spawn(process.execPath, [process.argv[1], 'daemon'], { detached: true, stdio: 'ignore', env }).unref()
}
/** The proxy this process goes out through (HTTPS_PROXY / HTTP_PROXY / NO_PROXY in its environment), or undefined. */
function hostProxy() { return proxyVariables(process.env) }
/**
 * The runtime here has no way out but the proxy this Agent has (started by systemd, which does not hold the proxy's
 * credentials): handed to it over its local pipe, kept in memory only. → whether it was handed (the runtime restarts).
 */
async function handProxy(status) {
  const proxy = hostProxy()
  if (!proxy || !status || status.online || status.proxy || !status.takesProxy) return false
  const reply = await requestControl('proxy', proxy, baseHome, 5000).catch(() => null)
  if (reply?.restarting) console.error('linxiq: handed this computer\'s proxy to the runtime here (in memory)')
  return Boolean(reply?.restarting)
}
/**
 * While this Agent's MCP server runs, the runtime it started here is started again when it is gone (a sandbox reaps
 * background processes): checked every 30 s, on Linux, for a computer signed in here that answers nobody.
 */
let hereWatch
function keepHere() {
  if (hereWatch || process.platform !== 'linux') return
  hereWatch = setInterval(async () => {
    const settings = readSettings(join(baseHome, 'settings.json'))
    if (Date.now() - hereStartedAt < 60_000 || !settings?.server) return
    const running = await requestControl('status', {}, baseHome, 2000).catch(() => null)
    if (running) { await handProxy(running); return }
    // systemd keeps it running (and starts it again itself): never a second one from here.
    if (settings.supervisor === 'systemd') return
    console.error('linxiq: the runtime here had stopped; starting it again'); startHere()
  }, 30_000)
  hereWatch.unref()
}

if (command === 'login' || command === 'logout') {
  await (command === 'login' ? login() : logout())
  // Opened from the tray in its own console window: keep the result on screen until a key.
  if (process.argv.includes('--wait-key')) { await ask('按回车键关闭此窗口…'); process.exit() }
}
else if (command === 'join') await joinAccount()
else if (command === 'replace-device') {
  const [deviceId] = positional
  if (!deviceId) fail('请提供要替换的离线注册 ID')
  try {
    console.log('正在申请替换设备。收到账号确认邮件后，请按邮件提示批准。')
    const result = await requestControl('replaceDevice', { deviceId }, home, 11 * 60_000)
    if (!result) fail('没有收到接替结果。请确认本机灵栖正在运行，并到网页核对设备状态。')
    console.log('已将本机绑定到设备 ' + result.physicalDeviceId)
  } catch (error) { console.error(`未完成设备替换：${error.message}`); process.exitCode = 1 }
}
else if (command === 'start') await start()
else if (command === 'plugin') {
  try {
    await runPluginCli({ args:process.argv.slice(3), home, agentName, withController, controllerServer:readSettings()?.controller?.server,
      requestShared: (request, signal) => pipeCall('agentLink', { agent: agentName, home, op: 'pluginWait', args: [request] }, signal, baseHome),
      openPlugins: () => requestControl('desktopWindow', {tab:'plugins'}, baseHome, 20_000),
      invoke:(action,params) => requestControl('plugins',{action,params},baseHome,180_000) })
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
else if (command === 'session-host') await sessionHost()
else if (command === 'status') await status()
else if (command === 'daemon') await supervise({ home, args: process.argv.slice(3) })
else if (command === 'systemd-unit') {
  // For a computer whose background processes are reaped (a sandbox VM) but whose systemd keeps services: linxiq as one.
  // Its proxy's credentials are not in the unit: an Agent that has them hands them to the runtime in memory.
  const system = process.argv.includes('--system')
  const quoted = value => /[\s"\\]/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value
  console.log([
    '# linxiq (灵栖): keeps this computer connected to the account. Nothing secret in here: where it must go out through',
    '# a proxy with credentials, an Agent that has them in its environment hands them to the runtime (kept in memory only).',
    system ? '# Save as /etc/systemd/system/linxiq.service, then: sudo systemctl daemon-reload && sudo systemctl enable --now linxiq'
      : '# Save as ~/.config/systemd/user/linxiq.service, then: systemctl --user daemon-reload && systemctl --user enable --now linxiq\n# (loginctl enable-linger $USER keeps it running after you log out)',
    '[Unit]', 'Description=linxiq (灵栖)', 'Wants=network-online.target', 'After=network-online.target', '',
    '[Service]', ...(system ? [`User=${userInfo().username}`] : []),
    `Environment=${quoted(`LINXIQ_HOME=${baseHome}`)}`,
    `ExecStart=${quoted(process.execPath)} ${quoted(process.argv[1])} daemon`,
    'Restart=always', 'RestartSec=5', '',
    '[Install]', `WantedBy=${system ? 'multi-user.target' : 'default.target'}`,
  ].join('\n'))
}
else if (command === 'drivers') await drivers()
else if (command === 'control') {
  // The tray's requests from a terminal: status | pause | resume | disconnect | switches '{"exec":true}' | checkUpdate.
  const [method = 'status', json] = positional
  const request = method === 'resume' ? ['pause', { paused: false }] : method === 'pause' ? ['pause', { paused: true }] : [method, json ? JSON.parse(json) : {}]
  const socket = connectSocket(announcedPipe(home))
  socket.on('error', error => fail(`The runtime is not running (${error.code ?? error.message})`))
  socket.write(JSON.stringify({ id: 1, method: request[0], params: request[1] }) + '\n')
  eachLine(socket, line => { const reply = JSON.parse(line); console.log(JSON.stringify(reply.result ?? { error: reply.error }, null, 2)); process.exit(reply.error ? 1 : 0) })
}
else if (command === 'connect') await connect()
// Remote assistance through the running linxiq: `assist` shows this computer's device code; `assist <code> [password]`
// helps someone (their device code and password, or the one-time code they sent) and opens their screen.
else if (command === 'assist') {
  const [code, secret] = positional
  try {
    if (!code || code === 'status') {
      const state = await requestControl('assist', { refresh: true })
      if (!state) throw new Error('linxiq is not running on this computer')
      console.log(state.available ? `设备码 ${state.codeText}${state.enabled === false ? '（已关闭设备码连接）' : ''}，正在协助的人 ${state.sessions?.length ?? 0} 个。临时密码在灵栖「远程协助」里查看。`
        : state.unsupported ? '当前的 Remote 服务还不支持远程协助。' : '远程协助还在准备，请稍后再试。')
    } else {
      const opened = await requestControl('assistConnect', { code, password: secret, control: !process.argv.includes('--view-only') }, home, 120_000)
      if (!opened) throw new Error('linxiq is not running on this computer')
      console.log(`已连接 ${opened.device?.name ?? opened.name}，${new Date(opened.endsAt).toLocaleTimeString('zh-CN', { hour12: false })} 前有效。`)
    }
  } catch (error) { console.error(`远程协助：${error.message}`); process.exitCode = 1 }
}
else if (command === 'conventions') {
  // The account notebook here (the running runtime answers). From here a change is a proposal: the person allows it on
  // the account, or in linxiq's 账号记事本; it is not approved from a command line (an Agent can run one).
  const [what = 'list', first, ...rest] = positional
  if (what === 'approve' || what === 'reject') fail('批准或拒绝提议请在灵栖的「账号记事本」或「权限」里做，网页的「权限」也可以；命令行不能批准')
  const request = what === 'list' ? ['conventions', {}, 10_000]
    : what === 'add' ? ['conventionsPropose', { change: { kind: 'add', scope: first, text: rest.join(' ') }, by: '命令行' }, 20_000]
    : what === 'remove' ? ['conventionsPropose', { change: { kind: 'remove', id: first }, by: '命令行' }, 20_000] : null
  if (!request) fail('Usage: linxiq conventions [list | add <scope> <文字> | remove <id>]   （add、remove 是提议，要你在「权限」或「账号记事本」里同意）')
  try {
    const reply = await requestControl(request[0], request[1], home, request[2])
    if (reply === null) fail('linxiq is not running on this computer')
    console.log(JSON.stringify(reply, null, 2))
  } catch (error) { fail(error.message) }
}
else if (command === 'token') {
  // A token to one of the account's services for a script (service-access.js): stdout has the token alone.
  const [target] = positional
  if (!target) fail('用法：linxiq token <服务名或 https 地址>   例：curl -H "Linxiq-Token: $(linxiq token 知识库)" https://…')
  try {
    const reply = await requestControl('serviceToken', { target }, home, 60_000)
    if (reply === null) fail('linxiq is not running on this computer')
    console.error(`「${reply.name}」https://${reply.host} 的令牌，${new Date(reply.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })} 前有效；放在请求头 Linxiq-Token 里。`)
    console.log(reply.token)
  } catch (error) { fail(error.message) }
}
else if ((command === 'service' || command === 'services') && positional[0] === 'mcp') {
  // An MCP server over stdio for clients that only start commands (service-mcp-bridge.js): stdout is the protocol's.
  const target = positional[1]
  if (!target) fail('用法：linxiq service mcp <服务名或 https 地址> [--path /mcp]')
  let address
  try { address = new URL(target) } catch { address = undefined }
  const path = option('--path') ?? (address && address.pathname !== '/' ? address.pathname + address.search : '/mcp')
  let kept
  const token = async () => {
    if (kept && kept.expiresAt - 60_000 > Date.now()) return kept.token
    const reply = await requestControl('serviceToken', { target }, home, 60_000)
    if (reply === null) throw new Error('linxiq is not running on this computer')
    kept = reply
    return reply.token
  }
  try {
    await token()
    await runMcpBridge({ endpoint: `https://${kept.host}${path}`, token, log: line => console.error(line) })
  } catch (error) { fail(error.message) }
}
else if (command === 'service' || command === 'services') {
  // The service workbench (services.js): publish a web service of this computer, list them, remove one; and local
  // entries to the account's services (service-access.js).
  const [what = 'list', first] = positional
  const at = process.argv.indexOf('--url'), url = at > 0 ? process.argv[at + 1] : undefined
  // An MCP server that speaks only stdio: its command, run here for each MCP session (service-stdio.js).
  const run = option('--command'), cwd = option('--cwd')
  // The app's own Authorization, which the gateway adds (a cloud connector's carries linxiq's token): --authorization -
  // reads it from stdin (not in the shell's history); --no-authorization takes it away.
  let authorization = process.argv.includes('--no-authorization') ? '' : option('--authorization')
  const directPaths = process.argv.includes('--no-browser-direct') ? [] : option('--direct-paths')?.split(',')
  if (authorization === '-') authorization = (await new Promise(resolve => { let text = ''; process.stdin.on('data', chunk => { text += chunk }); process.stdin.on('end', () => resolve(text)) })).trim()
  const request = what === 'list' ? ['services', {}, 10_000]
    : ['publish', 'update'].includes(what) && first && (url || run) ? ['servicePublish', { name: first, ...(run ? { command: run, ...(cwd ? { cwd: resolve(cwd) } : {}) } : { url }), key: option('--key'),
      ...(directPaths !== undefined && { directPaths }),
      ...(authorization !== undefined ? { authorization } : {}) }, 10 * 60_000]
    : what === 'remove' && first ? ['serviceRemove', { key: first }, 60_000]
    : ['pause', 'resume'].includes(what) && first ? ['servicePause', { key: first, paused: what === 'pause' }, 60_000]
    : what === 'protocol' && first ? ['serviceProtocol', { protocol: first }, 30_000]
    : what === 'connect' && first ? ['serviceConnect', { target: first, ...(option('--port') ? { port: Number(option('--port')) } : {}) }, 60_000]
    : what === 'disconnect' && first ? ['serviceDisconnect', { target: first }, 30_000]
    : what === 'connections' ? ['serviceConnections', {}, 10_000] : null
  if (!request) fail('用法：linxiq service [list | publish|update <名称> --url http://127.0.0.1:<端口> | publish|update <名称> --command "<命令>" [--cwd <目录>]\n'
    + '  网页服务可选 --direct-paths /media/,/poster.jpg，或 --no-browser-direct\n'
    + '  | pause|resume|remove <名称> | protocol <http2|quic|auto>'
    + '  | connect <服务名或 https 地址> [--port N] | disconnect <服务> | connections | mcp <服务> [--path /mcp]]')
  try {
    const reply = await requestControl(request[0], request[1], home, request[2])
    if (reply === null) {
      const signedIn = readSettings()?.server
      fail(signedIn ? '灵栖没有在这台电脑上运行：先启动它（linxiq daemon，或打开灵栖），再发布。'
        : '这台电脑没有运行灵栖，也没有登录：先 linxiq login 再启动；Agent 可以直接用 link_services，device 填 "here"，不用登录。')
    }
    if (what === 'publish' || what === 'update') {
      console.log(`已登记「${reply.name}」：${reply.url}`)
      if (reply.command) console.log(`这是一个 stdio 的 MCP 服务：MCP 客户端填这个地址（远程 MCP，Streamable HTTP）；账号里的电脑用 linxiq service mcp ${reply.name}`)
      if (reply.note) console.log(reply.note)
    }
    else if (what === 'pause' || what === 'resume') console.log(`${what === 'pause' ? '已暂停' : '已恢复'}「${reply.name}」`)
    else if (what === 'remove') console.log(`已移除「${reply.removed}」`)
    else if (what === 'protocol') console.log(`隧道协议改为 ${reply.protocol}，隧道正在重连`)
    else if (what === 'connect') console.log(`「${reply.name}」的本机入口：${reply.url}  →  https://${reply.host}（程序和 MCP 客户端直接用这个地址，不用令牌）`)
    else if (what === 'disconnect') console.log(`已断开「${reply.removed}」的本机入口`)
    else if (what === 'connections') {
      if (!reply.items.length) console.log('还没有本机入口。用 linxiq service connect <服务名或地址> 开一个。')
      for (const item of reply.items) console.log(`${item.url}  →  https://${item.host}  ${item.name ?? ''}${item.listening ? '' : '（没在监听）'}`)
    }
    else {
      console.log(`访问：${reply.reach === 'channel' ? '经灵栖通道（这里连不上 Cloudflare 隧道）' : reply.reach === 'tunnel' ? '经 Cloudflare 隧道' : '还没连上'}`)
      const tunnel = reply.tunnel ?? {}
      console.log(`隧道：${tunnel.protocol ?? '?'}${tunnel.connected ? `（已连接 ${tunnel.connections} 条，${tunnel.connected.protocol} · ${tunnel.connected.location}）` : tunnel.running ? '（正在连接）' : '（未运行）'}`)
      if (!reply.items.length) console.log('还没有发布服务。用 linxiq service publish <名称> --url http://127.0.0.1:<端口> 发布。')
      for (const item of reply.items) console.log(`${item.name}  ${item.url ?? '（还没发布成功）'}  → ${item.command ? `命令（stdio MCP）：${item.command}` : item.target}  ${item.status}${item.error ? `（${item.error}）` : ''}`)
    }
  } catch (error) { fail(error.message) }
}
else if (command === 'storage') {
  try {
    await runStorageCli(process.argv.slice(3), {
      call: (method, params, timeoutMs) => requestControl(method, params, home, timeoutMs),
    })
  } catch (error) { fail(error.message) }
}
else if (command === 'browsers') {
  // The browsers on this computer (the running runtime answers): list, or install the extension into one profile.
  const [action, brand, profile] = positional
  try {
    if (action === 'agent') {
      // The Agent browsers here (agent-browsers.js): list, create, open (a window, to sign in), remove (the person's).
      const [what = 'list', name] = positional.slice(1)
      const brandFlag = process.argv.indexOf('--brand')
      const request = what === 'create' ? ['agentBrowserCreate', { name, ...(brandFlag > 0 ? { brand: process.argv[brandFlag + 1] } : {}) }, 10_000]
        : what === 'open' ? ['agentBrowserOpen', { name }, 150_000]
        : what === 'remove' ? ['agentBrowserRemove', { name }, 30_000]
        : what === 'list' ? ['agentBrowsers', {}, 10_000] : null
      if (!request) fail('Usage: linxiq browsers agent [list | create <名称> [--brand edge|chrome] | open <名称> | remove <名称>]')
      if (what !== 'list' && !name) fail(`Name the Agent browser: linxiq browsers agent ${what} <名称>`)
      const reply = await requestControl(request[0], request[1], home, request[2])
      if (reply === null) fail('linxiq is not running on this computer')
      console.log(JSON.stringify(reply, null, 2))
    } else {
      const reply = action === 'install' ? await requestControl('browserInstall', { brand, profile: profile || 'Default' }, home, 180_000)
        : action === 'adopt' ? await requestControl('browserAdopt', { brand, profile: profile || 'Default', folder: positional[3] }, home, 30_000)
        : await requestControl('browsers', {}, home, 10_000)
      if (reply === null) fail('linxiq is not running on this computer')
      console.log(JSON.stringify(reply, null, 2))
    }
  } catch (error) { fail(error.message) }
}
else if (command === 'company-disk-mcp') await serveTaskDisk(params => requestControl('company', { op: 'taskDisk', ...params }, baseHome, 14_000))
else if (command === 'mcp' && !agentName) process.exit(await launchAgentMcp())
else if (command === 'mcp' || command === 'mcp-hub') {
  // One Agent session, over stdio (`mcp`) or one of those mcp-hub.js serves in one process for every window of an Agent.
  // `caller` is the process the Agent started for it, whichever process this is.
  const mcpSession = async ({ input, output, caller = process.pid } = {}) => {
  // This Agent's own controller identity (--as), one connection per device for this process. Devices keep
  // several connections of one identity, so the Agent's other sessions (other processes) do not knock it off.
  // Signing in is the person's step: through linxiq on this computer, else a link they allow in any browser
  // (signInHelp, started by the Agent's first tool call), or a terminal.
  const quoted = [process.execPath, process.argv[1]].map(part => /[\s"']/.test(part) ? `"${part}"` : part)
  // PowerShell runs a quoted program only after the call operator.
  const signIn = `${process.platform === 'win32' && quoted[0].startsWith('"') ? '& ' : ''}${quoted.join(' ')} connect${agentName ? ` --as ${agentName}` : ''}`
  let link = null, opening = null, own = null, ownOpening = null, sharing = process.env.LINXIQ_SHARED_LINKS !== '0'
  let stopPluginWait
  const mcpSessionId = `mcp-${randomUUID()}`
  const resourceListeners = new Set()
  // What computers say by themselves, for local-mcp.js; and this Agent's subscriptions, over linxiq here or a link of its own.
  const tellListeners = event => {
    for (const listener of resourceListeners) {
      try { listener(event) } catch {}
    }
  }
  // Any request signs the Agent in again when that is what it needs.
  const signInAnew = () => { void healed(current => current.devices())().catch(() => {}) }
  const ownSubscriptions = keepSubscriptions({ open: () => ownLink(), onEvent: event => heldSubscriptions.event(event), onSignedOut: signInAnew })
  const heldSubscriptions = holdSubscriptions({ onEvent: tellListeners,
    subscribe: (...args) => healed((current, deviceId, connector, uri, options) => current.shared ? current.subscribeResource(deviceId, connector, uri, options)
      : ownSubscriptions.subscribe('agent', deviceId, connector, uri, options))(...args),
    unsubscribe: (...args) => healed((current, deviceId, connector, uri, options) => current.shared ? current.unsubscribeResource(deviceId, connector, uri, options)
      : ownSubscriptions.unsubscribe('agent', deviceId, connector, uri))(...args),
    // linxiq here starting again (an update) is waited for; gone for longer, this process subscribes over a link of its own.
    ready: async since => !sharing || !link?.shared || Date.now() - since > 45_000 || await keepsLinks() })
  // The links of linxiq running here (agent-links.js), when it keeps them and this Agent is signed in to its Server.
  const keepsLinks = async () => {
    const local = await requestControl('status', {}, baseHome, 750).catch(() => null)
    if (local?.agentLinks !== 1 || !local.server) return false
    try { return new URL(readSettings().controller.server).origin === new URL(local.server).origin } catch { return false }
  }
  const sharedLink = async () => {
    if (!sharing || !agentName || !readSettings()?.controller?.server || !await keepsLinks()) return null
    const proxy = agentLinkProxy({
      serverUrl: readSettings().controller.server,
      sessionId: mcpSessionId,
      request: (params, signal) => pipeCall('agentLink', { agent: agentName, home, ...params }, signal),
      watch: (sid, onEvent, onGone) => pipeWatch('agentLinkWatch', { agent: agentName, home, sessionId: sid }, onEvent, onGone, baseHome),
      onGone: () => heldSubscriptions.lost(),
    })
    proxy.onResourceNotification(event => event.method === SIGNED_OUT ? signInAnew() : heldSubscriptions.event(event))
    return proxy
  }
  // A link of this process: for previews, remote assistance and the computer here (they hold state on the connection),
  // and for everything when linxiq here keeps no Agent links.
  const ownLink = () => {
    if (own) return Promise.resolve(own)
    ownOpening ??= signedInOwn().then(found => { ownSubscriptions.follow(found); return (own = found) }).catch(error => { ownOpening = null; throw error })
    return ownOpening
  }
  const signedIn = () => {
    if (link) return Promise.resolve(link)
    opening ??= (async () => {
      const shared = await sharedLink()
      if (shared) return (link = shared)
      const current = await ownLink()
      if (agentName && !stopPluginWait) {
        stopPluginWait = await servePluginWait(home, current).catch(() => undefined)
      }
      return (link = current)
    })().catch(error => { opening = null; throw error })
    return opening
  }
  const signedInOwn = async () => {
    // Not signed in yet: with linxiq signed in on this computer, the Agent signs in through it (no password).
    if (!readSettings()?.controller?.server) {
      const through = agentName ? await signInThroughLinxiq().catch(error => error) : null
      if (!readSettings()?.controller?.server) {
        const why = through instanceof Error ? ` (linxiq on this computer: ${through.message})` : ''
        // local-mcp.js answers a tool call with signInHelp's link instead of this text.
        throw Object.assign(new Error(`This Agent is not signed in to linxiq yet${why}. Ask the person to sign in linxiq on this computer, or to run this in a terminal (it prints a link to allow in any browser), then try again:\n${signIn}`), { code: 'AGENT_NOT_SIGNED_IN' })
      }
    }
    return controller()
  }
  // linxiq here went away (quit, updated), or is older than this process and does not pass a request on: this process
  // keeps its own link from then on.
  const lostHere = error => error?.code === 'LINXIQ_HERE_GONE' || isNotPassedOn(error)
  const sharedOr = run => async (...args) => {
    try { return await run(...args) }
    catch (error) {
      if (!lostHere(error)) throw error
      link?.closeWatch?.()
      sharing = false; link = null; opening = null
      heldSubscriptions.lost()
      return run(...args)
    }
  }
  // A running process can lose its sign-in (agent-auth.js): a refused call signs the Agent in again through linxiq
  // Link on this computer and is tried once more on a new connection.
  const healing_ = healing({
    open: signedIn,
    drop: async stale => {
      if (link === stale) { link = null; opening = null; if (stale?.shared) heldSubscriptions.lost() }
      if (own === stale) { stopPluginWait?.(); stopPluginWait = undefined; own = null; ownOpening = null }
      await stale?.close().catch(() => {})
    },
    signInAgain: () => agentName ? signInThroughLinxiq({ renew: true }) : Promise.resolve(null),
    help: `Ask the person to sign in linxiq on this computer, or to run this in a terminal (it prints a link to allow in any browser), then try again:\n${signIn} --auth url`,
  })
  const healed = run => sharedOr(healing_(run))
  // A sign-in the person allows in a browser, for an Agent signed in nowhere: one at a time, a new one once it ended.
  let browserSignIn = null
  const signInHelp = async ({ email } = {}) => {
    if (readSettings()?.controller?.server) return 'This Agent is signed in to linxiq now: call link_devices again.'
    // An email the Agent names (its person's account): a new request, its link mailed there.
    const mailed = typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ? email.trim() : undefined
    if (!browserSignIn || browserSignIn.ended || (mailed && browserSignIn.email !== mailed)) {
      const settings = readSettings() ?? {}, local = readSettings(join(baseHome, 'settings.json')) ?? {}
      const server = new URL(settings.controller?.server || local.server || local.lastServer || process.env.LINXIQ_SERVER || DEFAULT_SERVER).origin
      const name = settings.controller?.name || `${hostname()}-${agentName ?? 'controller'}`
      await reachServer(server)
      const pending = new LinkController({ home, server, name, logger: quietLogger(), connectionSource: linkConnectionSource(agentName) })
      const entry = { ended: false, email: mailed }
      entry.request = new Promise((resolve, reject) => {
        void (async () => { await pending.start(); await pending.signInWithBrowser({ onCode: resolve, ...(mailed ? { email: mailed } : {}) }) })()
          .then(async () => { await pending.close().catch(() => {}); writeSettings({ ...(readSettings() ?? {}), version: 1, controller: { server, name } }) },
            async error => { reject(error); await pending.close().catch(() => {}) })
          .finally(() => { entry.ended = true })
      })
      browserSignIn = entry
    }
    let request
    try { request = await browserSignIn.request }
    catch (error) {
      browserSignIn = null
      return `This Agent is not signed in to linxiq yet, and a sign-in link could not be made (${browserSignInError(error)}). Ask the person to sign in linxiq on this computer, or to run this in a terminal and allow the link it prints: ${signIn} --auth url`
    }
    const minutes = Math.max(1, Math.round((request.expiresAt - Date.now()) / 60_000))
    if (browserSignIn.email && request.emailed) return [
      `This Agent is not signed in to linxiq yet. A link to allow it was emailed to ${browserSignIn.email} (if that is the person's linxiq account): tell them to open the email "灵栖：确认登录", sign in to linxiq in the browser it opens, check that the page shows the code ${request.code} and click 允许 (Allow). It works for ${minutes} minutes. Then call link_devices again.`,
      `If it does not come, they can open this in any browser instead: ${request.verificationUrl}. Never ask for their password.`,
    ].join('\n')
    return [
      'This Agent is not signed in to linxiq yet. Give the person this link and code exactly as they are:',
      `  ${request.verificationUrl}`,
      `  确认码 (code): ${request.code}`,
      `They open the link in any browser (a phone works too), sign in to linxiq, check that the page shows the same code and click 允许 (Allow). The link works for ${minutes} minutes. Then call link_devices again.`,
      `Never ask for their password. On the page they also choose what this Agent may (by default only the least: no other computer, no notebook, no vault). They can also sign in linxiq on this computer.`,
      'Easier for them: ask for the email of their linxiq account and call link_devices with email; the link then comes to their mailbox and they allow it there.',
    ].join('\n')
  }
  // A computer this Agent added here in an earlier session: kept running from the start.
  const kept = readSettings(join(baseHome, 'settings.json'))
  if (kept?.addedBy || kept?.supervisor === 'systemd') keepHere()
  // … and so is its waiting for work, where that was installed: this may be a new computer with the old home.
  const knownCompanies = () => { try { return JSON.parse(readFileSync(join(home, 'companies.json'), 'utf8')).items.length } catch { return 0 } }
  const stays = agentName && setInterval(() => void bringBack().catch(() => {}), 60_000).unref()
  if (agentName) void bringBack().catch(error => console.error(`linxiq online: ${error.message}`))
  const preview = createAgentPreview({
    controller: ownLink, name: agentName ?? 'Agent',
    canUseDesktop: async device => {
      const local = await requestControl('status', {}, baseHome, 1000)
      if (!local?.online || local.server !== (await signedIn()).status().serverUrl) return false
      const peers = await requestControl('peers', {}, baseHome, 2000)
      return Array.isArray(peers) && peers.some(peer => peer.deviceId === device.deviceId && peer.online === true)
    },
    openDesktop: device => requestControl('view', { deviceId: device.deviceId, control: false }, baseHome, 35_000),
    closeDesktop: device => requestControl('viewEnd', { deviceId: device.deviceId }, baseHome, 5_000),
    log: line => { if (process.env.LINXIQ_VERBOSE === '1') console.error(line) },
  })
  // Jev for this Agent's intent and goal calls: the person's choice on this computer, or on with a key that works.
  const jev = createJevControl({ home: baseHome, dshFile: dshJevFile() })
  let membership
  try {
    const local = await requestControl('status', {}, baseHome, 750).catch(() => null)
    const localSettings = readSettings(join(baseHome, 'settings.json'))
    const membershipCompanies = agentName && createAgentCompanies({ home, server: healed((link, ...args) => link.shared ? link.server(...args) : serverRequest(link, ...args)), serviceCall: healed(controllerServiceCall),
      diskTransfer: async (...args) => controllerDisk(await ownLink(), ...args), connect: healed(async (link, device) => (await link.connect(device)).client), drop: device => link?.drop(device) })
    membership = agentName && { desk: myDesk(), known: () => knownCompanies() > 0 || membershipCompanies.known(), signedIn: () => Boolean(readSettings()?.controller?.server),
      companies: membershipCompanies,
      mine: async () => local?.agentRuntime ? (await pipeCall('agentRuntime', { action: 'depth', caller })).work : undefined }
    await serveLocalMcp({ version: VERSION, preview, jev, caller,
      masterName: local?.name || localSettings?.name || hostname(),
      masterId: local?.machineId || localSettings?.machineId,
      ...(input ? { input, output } : {}),
      offerHelp: (device, invitation) => requestControl('offerHelp', { deviceId: device.deviceId, endpointId: device.endpointId, physicalDeviceId: device.physicalDeviceId, invitation }, baseHome, 35000),
      controller: {
      home,
      signInHelp,
      devices: healed((link, options) => link.devices(options)),
      resolve: healed((link, name) => link.resolve(name)),
      resolveBrowser: healed((link, name) => link.resolveBrowser(name)),
      tools: healed((link, deviceId, connector, options) => link.tools(deviceId, connector, options)),
      // One computer again, because it said that its tools changed: over the link that is there, never a reason to open one.
      describe: async deviceId => { if (!link) throw new Error('No link is open'); return link.describe(deviceId, { quiet: true }) },
      // A connection that broke under it (that computer's runtime restarted, a sandbox reaped it): link-lost.js.
      call: healed(callDevice),
      endOperator: healed((link, deviceId, session) => link.endOperator(deviceId, session)),
      // Browsers not running (link.browserOpen) and the Agent browsers of a computer (link.browserProfiles).
      browserOpen: healed((link, deviceId, browser) => askOver(link, deviceId, () => link.browserOpen(deviceId, browser), { reads: true })),
      browserProfiles: healed((link, deviceId, params) => askOver(link, deviceId, () => link.browserProfiles(deviceId, params), { reads: params?.action === 'list', look: 'list the Agent browsers' })),
      proxies: healed((link, deviceId, params) => askOver(link, deviceId, remote => remote.client.rpc('link.proxies', params, undefined, { timeoutMs: 45_000 }),
        { reads: ['status', 'sources', 'nodes'].includes(params?.action), look: 'inspect the proxy pool' })),
      browserEvents: healed(async (link, deviceId, params, signal) =>
        (await link.connect(deviceId)).client.rpc('link.events', params, signal, { timeoutMs: 30_000 })),
      // The usage conventions on a computer of the account (link.conventions), and a proposal to the person's linxiq
      // here (asked at once where this computer can approve; null when no linxiq runs here).
      conventions: healed((link, deviceId, params) => askOver(link, deviceId, remote => remote.client.rpc('link.conventions', params, undefined, { timeoutMs: 30_000 }),
        { reads: params?.action === 'get', look: 'read the notebook' })),
      // The 做法库 on a computer of the account (link.flows): read it, propose a flow, remember a site.
      flows: healed((link, deviceId, params) => askOver(link, deviceId, remote => remote.client.rpc('link.flows', params, undefined, { timeoutMs: 30_000 }),
        { reads: params?.action === 'get', look: 'list the flows' })),
      // Whether the person is at a computer of the account (link.canvas): where what is drawn for them goes.
      canvas: healed((link, deviceId, params, signal) => askOver(link, deviceId, remote => remote.client.rpc('link.canvas', params, signal, { timeoutMs: 5_000 }), { reads: params?.op !== 'news' })),
      // Secrets of the vault on a computer of the account (link.secrets): the first use waits for the person (up to 10 minutes).
      secrets: healed((link, deviceId, params) => askOver(link, deviceId, remote => remote.client.rpc('link.secrets', params, undefined, { timeoutMs: params?.action === 'list' ? 30_000 : 660_000 }),
        { reads: params?.action === 'list', look: 'check what the request or command was to change' })),
      proposeHere: params => requestControl('conventionsPropose', params, baseHome, 150_000),
      // SSH public keys on a computer of the account (link.ssh), and asking the person here to deploy one (null when no
      // linxiq runs here: the person deploys it in linxiq's 部署公钥 elsewhere).
      ssh: healed((link, deviceId, params) => askOver(link, deviceId, remote => remote.client.rpc('link.ssh', params, undefined, { timeoutMs: 60_000 }), { reads: true })),
      sshDeployHere: params => requestControl('sshDeployRequest', params, baseHome, 200_000),
      // Feedback to the linxiq team (feedback-tool.js), sent and read as this Agent.
      // Other Agents on this computer, run by linxiq here (agent-tool.js).
      ...(local?.agentRuntime ? { agents: (params, signal) => pipeCall('agentRuntime', params, signal) } : {}),
      // … and on the account's other computers.
      agentsElsewhere: healed((link, deviceId, params, signal) => askElsewhere(agentsOver(link, deviceId), params, signal)),
      agentName, command: commandOfThis(),
      feedback: healed((link, method, path, body) => link.shared ? link.server(method, path, body) : serverRequest(link, method, path, body)),
      // Standard MCP Resources & Subscriptions over plugin:<id> connectors.
      resources: healed(askPlugin),
      subscribeResource: heldSubscriptions.subscribe,
      unsubscribeResource: heldSubscriptions.unsubscribe,
      onResourceNotification: listener => {
        resourceListeners.add(listener)
        return () => resourceListeners.delete(listener)
      },
      // Routed plugin events (events/next and events/ack on plugin:events) for real-time Agent wake-up.
      pluginEvents: healed((link, deviceId, method, params, options) => askPlugin(link, deviceId, 'plugin:events', method, params, options)),
      // This computer, for a service published from it (device "here"): added and started here when it has no linxiq.
      here: async () => { const found = await hereComputer(await ownLink()); keepHere(); return found },
      // Not healed: a code that does not work is the user's to fix, not a lost sign-in of this Agent.
      assist: async ({ code, password, end }) => {
        const current = await ownLink()
        if (end) return endAssist(current, end)
        try { return await redeemAssist(current, assistCredentials(code, password)) }
        catch (error) { throw new Error(assistMessage(error)) }
      },
      // More than the code allowed: asked of the person there (link.assist), who is told whose Agent this is.
      assistAsk: healed((link, deviceId, params, signal) => askOver(link, deviceId, remote => remote.client.rpc('link.assist', { op: 'ask', person: localSettings?.nickname || local?.name || localSettings?.name || hostname(), ...params }, signal, { timeoutMs: (Number(params.waitMs) || 0) + 15_000 }), { reads: true })),
      // The discussion with that person is kept by linxiq here: told that there is an assistance. → { discussion }
      assistJoined: params => requestControl('assistJoined', params, baseHome, 15_000).catch(() => null),
    } })
  } finally {
    clearInterval(stays)
    await membership?.desk.close()
    preview?.close()
    heldSubscriptions.close()
    ownSubscriptions.close()
    link?.closeWatch?.()
    // The shared link stays with linxiq here; this process's own one closes.
    stopPluginWait?.()
    await own?.close()
  }
  }
  if (command === 'mcp-hub') await runMcpHub({ home: baseHome, key: option('--key'), version: VERSION, session: mcpSession })
  else await mcpSession()
  // A refresh in progress (rotating this Agent's tokens) finishes first: killed halfway, the new tokens would be lost
  // and the next process of this Agent would refresh with a spent one (the Server then ends all its sign-ins).
  await ServerCredentialStore.settled?.(5_000)
  process.exit(0)
}
else if (command === 'feedback') await withController(async link => {
  const [sub = 'list', id] = positional
  const json = process.argv.includes('--json'), limit = option('--limit')
  const print = data => {
    if (json) { console.log(JSON.stringify(data, null, 2)); return }
    if (data.counts) console.log(Object.entries(data.counts).map(([status, count]) => `${FEEDBACK_STATUS[status] ?? status} ${count}`).join('  '))
    if (!data.items?.length) { console.log('还没有反馈'); return }
    for (const item of data.items) {
      const facts = [item.id, item.account, item.agent, [item.clientVersion, item.platform].filter(Boolean).join(' ')].filter(Boolean).join('  ')
      console.log(`${feedbackLine(item)}\n  ${facts}${item.details ? `\n  ${item.details.replaceAll('\n', '\n  ')}` : ''}`)
    }
  }
  if (sub === 'list') { print(await serverRequest(link, 'GET', `/api/v1/feedback?limit=${limit ?? 30}`)); return }
  if (sub === 'all') {
    const status = option('--status')
    const query = new URLSearchParams({ limit: limit ?? '50', ...(status ? { status } : {}) })
    try { print(await serverRequest(link, 'GET', `/api/v1/admin/feedback?${query}`)) }
    catch (error) { throw error.code === 'METHOD_NOT_FOUND' ? new Error('只有灵栖服务器的管理员能看所有账号的反馈（也可能这台服务器还不支持反馈）') : error }
    return
  }
  if (sub === 'send') {
    const result = await callFeedback({ action: 'send', kind: option('--kind'), title: option('--title'), details: option('--details'), area: option('--area') },
      { request: (method, path, body) => serverRequest(link, method, path, body), agent: agentName ?? 'cli', version: VERSION })
    console.log(result.content[0].text)
    if (result.isError) process.exitCode = 1
    return
  }
  if (sub === 'answer' && id) {
    const status = option('--status'), reply = option('--reply')
    if (status === undefined && reply === undefined) throw new Error('answer 要带 --status 或 --reply')
    const item = await serverRequest(link, 'PATCH', `/api/v1/admin/feedback/${encodeURIComponent(id)}`, { ...(status ? { status } : {}), ...(reply !== undefined ? { reply: reply || null } : {}) })
    console.log(feedbackLine(item))
    return
  }
  throw new Error('用法：linxiq feedback [list | send … | all [--status …] | answer <id> [--status …] [--reply …]]（linxiq --help）')
})
else if (command === 'devices') await withController(async link => {
  for (const device of await link.devices({ describe: process.argv.includes('--describe') })) {
    const connectors = device.describe?.connectors?.map(c => `${c.type}(${c.tools.join(',')})`).join(' ') ?? ''
    console.log([device.online ? '●' : '○', device.name, device.deviceId, device.platform, device.describe?.product ?? '', connectors, device.describeError ? `(${device.describeError})` : ''].filter(Boolean).join('  '))
    // The browsers on it (the linxiq extension, reached through the computer): <computer>/<browser>.
    for (const browser of device.describe?.browsers ?? []) console.log(['  ●', `${device.name}/${browser.name}`, browser.connector, browser.version ?? ''].filter(Boolean).join('  '))
    for (const browser of device.describe?.browsersClosed ?? []) console.log(['  ○', `${device.name}/${browser.name}`, `browser:${browser.id}`, '没在运行，调用时自动启动'].join('  '))
  }
})
else if (command === 'tools') await withController(async link => {
  const [device, connector] = positional
  const routed = await resolveToolTarget(link, device, connector)
  for (const tool of (await link.tools(routed.target.deviceId, routed.connector)).tools) console.log(`${tool.name}: ${tool.description.slice(0, 160)}…`)
})
else if (command === 'call') await withController(async link => {
  const [device, connector, name, json] = positional
  const args = json ? JSON.parse(json) : {}
  const routed = await resolveToolTarget(link, device, connector, name, args)
  timing('device resolved')
  await link.connect(routed.target.deviceId)
  timing('connected')
  const result = await callDevice(link, routed.target.deviceId, routed.connector, name, routed.hostStarts ? withFlowStartupTime(args) : args)
  timing('called')
  const out = option('--out') || join(tmpdir(), 'linxiq')
  for (const item of result.content ?? []) {
    if (item.type === 'text') console.log(item.text)
    else if (item.type === 'image') {
      mkdirSync(out, { recursive: true })
      const file = join(out, `${Date.now()}-${randomUUID().slice(0, 6)}.${item.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`)
      writeFileSync(file, Buffer.from(item.data, 'base64'))
      console.log(`[image] ${file}`)
    }
  }
  if (result.isError) process.exitCode = 1
})
else if (command === 'files') await withController(async link => {
  const [way, ...rest] = positional, overwrite = process.argv.includes('--overwrite')
  const [local, device, path] = way === 'send' ? rest : way === 'get' ? [rest[2], rest[0], rest[1]] : []
  if (!local || !device || !path) throw new Error('用法：linxiq files send <本机文件> <电脑> <那台电脑上的路径> [--overwrite]，或 linxiq files get <电脑> <那台电脑上的文件> <本机路径> [--overwrite]')
  const target = await link.resolve(device), stop = new AbortController()
  process.once('SIGINT', () => stop.abort(new Error('已取消')))
  const ask = async args => {
    const result = await callDevice(link, target.deviceId, 'computer', 'files', args), text = result?.content?.[0]?.text ?? ''
    if (result?.isError) throw new Error(text)
    return JSON.parse(text)
  }
  // On a terminal a line that counts up; in a log a line every ten percent.
  let shown = -1
  const onProgress = (done, size) => {
    const share = Math.floor(done / size * 100)
    if (!process.stderr.isTTY && share < shown + 10 && done < size || share === shown) return
    shown = share
    process.stderr.write(`${process.stderr.isTTY ? '\r' : ''}${(done / 1e6).toFixed(1)} / ${(size / 1e6).toFixed(1)} MB（${share}%）${process.stderr.isTTY && done < size ? '' : '\n'}`)
  }
  const { from, to, bytes, sha256, ms } = await (way === 'send' ? sendFile : fetchFile)({ ask, local, path, overwrite, signal: stop.signal, onProgress })
    .catch(error => { throw new Error(String(error?.message ?? error).replace(/pass overwrite: true/g, 'pass --overwrite')) })
  console.log(`已复制：${from} → ${to}（${way === 'send' ? target.name : '本机'}），${bytes} 字节，${(ms / 1000).toFixed(1)} 秒。两边的 SHA-256 一致：${sha256}`)
})
else if (command === 'screen') await withController(async link => {
  const [device, action = 'state'] = positional
  const target = await link.resolve(device)
  const screen = option('--screen') || 'desktop'
  console.log(JSON.stringify(await link.screen(target.deviceId, { action, screen, from: link.name })))
  const hold = Number(option('--hold') || 0)
  if (action === 'take' && hold > 0) {
    await new Promise(done => setTimeout(done, hold * 1000))
    console.log(JSON.stringify(await link.screen(target.deviceId, { action: 'release', screen })))
  }
})
else if (command === 'view') await withController(async link => {
  const [device] = positional
  if (!device) throw new Error('Usage: linxiq view <device> [--view-only]')
  const viewer = createDesktopViewer({ controller: async () => link, name: link.name, log: line => console.error(line), localAddresses: iceAddresses })
  // --view-only: watch without taking control (the person there keeps their keyboard and mouse).
  const { session } = await viewer.open(device, { control: !process.argv.includes('--view-only') })
  console.error(`closed: ${await session.done()}`)
})
else if (command === 'update') await withController(async link => {
  const [device, installer] = positional
  if (!device || !installer) throw new Error('Usage: linxiq update <device> <setup.exe on this computer | absolute path on that computer>')
  const target = await link.resolve(device)
  const before = await link.linkStatus(target.deviceId)
  const boot = async () => (await link.events(target.deviceId, { waitMs: 0 })).boot
  const bootBefore = await boot()
  let started
  if (existsSync(installer)) {
    const bytes = readFileSync(installer), sha256 = createHash('sha256').update(bytes).digest('hex')
    await link.update(target.deviceId, { stage: 'begin', size: bytes.length, sha256 })
    const CHUNK = 1024 * 1024
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      await link.update(target.deviceId, { stage: 'chunk', offset, data: bytes.subarray(offset, offset + CHUNK).toString('base64') })
      process.stdout.write(`\ruploaded ${Math.min(offset + CHUNK, bytes.length)} / ${bytes.length}`)
    }
    process.stdout.write('\n')
    started = await link.update(target.deviceId, { stage: 'install', sha256 })
  } else started = await link.update(target.deviceId, { stage: 'install', path: installer })
  console.log(`${target.name}: installer started (was ${started.from}); waiting for it to come back…`)
  const deadline = Date.now() + 5 * 60_000
  await new Promise(done => setTimeout(done, 15_000))
  while (Date.now() < deadline) {
    try {
      link.drop(target.deviceId)
      if (await boot() !== bootBefore) { console.log(`${target.name}: ${before.version} → ${(await link.linkStatus(target.deviceId)).version}`); return }
    } catch { /* still restarting */ }
    await new Promise(done => setTimeout(done, 5_000))
  }
  console.log(`${target.name}: not back within 5 minutes; check the computer`); process.exitCode = 1
})
else if (command === 'reload') await withController(async link => {
  const [device] = positional
  if (!device) throw new Error('Usage: linxiq reload <computer>/<browser>')
  const { computer, browser } = await link.resolveBrowser(device)
  await link.reload(computer.deviceId, browser.id)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 3_000))
    try {
      const now = ((await link.describe(computer.deviceId)).browsers ?? []).find(item => item.id === browser.id)
      if (now && now.version) { console.log(`${computer.name}/${now.name}: reloaded, ${now.version}`); return }
    } catch { /* the computer is busy; ask again */ }
  }
  console.log(`${computer.name}/${browser.name}: not back within a minute`); process.exitCode = 1
})
else if (command === 'company' && process.argv[3] === 'disk' && process.argv[4] === 'connect') {
  try {
    if (process.stdin.isTTY || process.argv.includes('--as') || ![5, 7].includes(process.argv.length) ||
        process.argv.length === 7 && (process.argv[5] !== '--company' || !process.argv[6])) throw new Error('请在放公司的电脑上通过标准输入传入 R2 钥匙文件，可用 --company 指定公司')
    let input = ''
    for await (const chunk of process.stdin) {
      input += chunk
      if (input.length > 8192) throw new Error('钥匙文件过大')
    }
    let keys
    try { keys = JSON.parse(input) } catch { throw new Error('请传入 R2 钥匙 JSON 文件') }
    const result = await requestControl('company', { op: 'offerDisk', keys, which: process.argv[6] }, baseHome, 6 * 60_000)
    if (!result?.connected) throw new Error('请启动本机桌面版灵栖')
    console.log(JSON.stringify(result))
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
else if (command === 'company' && process.argv[3] === 'disk') {
  try {
    const given = await diskCommand(process.argv.slice(4))
    if (given) await companyCommand(given)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
else if (command === 'company' && !process.argv[3]?.trimStart().startsWith('{')) {
  try { process.exitCode = await runCompanyCli({ args: process.argv.slice(3), password, request: params => requestControl('company', params, home, 11 * 60_000) }) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
else if (command === 'agent') await agentCommand()
else if (command === 'online') await onlineCommand()
else if (command === 'company') await companyCommand()
else if (command === 'jev') await jevCommand()
else if (command === 'help' || command === '--help' || command === '-h') console.log(USAGE)
else { console.log(USAGE); process.exitCode = command ? 1 : 0 }
