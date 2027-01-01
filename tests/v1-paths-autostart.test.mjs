import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanQuitFlag,
  detectLegacyStorageDirs,
  dismissLegacyStorageDir,
  trayQuitFlag,
  migrateDirectory,
  resolvePaths,
  validateTargetDirectory,
  writeInstallPointer,
} from '../products/linxiq-computer/paths.js'
import { getAutostart, requestCleanQuit, setAutostart } from '../products/linxiq-computer/autostart.js'
import {
  ALLOWED_IPC_COMMANDS,
  createWebViewIpcDispatcher,
  validateIpcCommandPayload,
} from '../products/linxiq-computer/webview-bridge.js'

test('M3.2 paths.js discovery priority: LINXIQ_HOME > HKLM > HKCU > install.json > default (never ProgramData)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-paths-'))
  try {
    const exeDir = join(dir, 'exe')
    mkdirSync(exeDir, { recursive: true })
    writeFileSync(join(exeDir, 'install.json'), JSON.stringify({
      installDir: join(dir, 'json-install'),
      dataDir: join(dir, 'json-data'),
      driveDir: join(dir, 'json-drive'),
      mode: 'user',
    }))

    // 1. LINXIQ_HOME wins over everything
    const pEnv = resolvePaths({
      platform: 'win32',
      env: { LINXIQ_HOME: join(dir, 'env-data'), LOCALAPPDATA: join(dir, 'localapp') },
      home: dir,
      exeDir,
      readRegistry: key => key.startsWith('HKLM')
        ? { InstallDir: join(dir, 'hklm-inst'), DataDir: join(dir, 'hklm-data'), Mode: 'service' }
        : null,
    })
    assert.equal(pEnv.dataDir, join(dir, 'env-data'))
    assert.equal(pEnv.source, 'env')

    // 2. HKLM wins over HKCU and install.json
    const pHklm = resolvePaths({
      platform: 'win32',
      env: { LOCALAPPDATA: join(dir, 'localapp') },
      home: dir,
      exeDir,
      readRegistry: key => key.startsWith('HKLM')
        ? { InstallDir: join(dir, 'hklm-inst'), DataDir: join(dir, 'hklm-data'), Mode: 'service' }
        : { InstallDir: join(dir, 'hkcu-inst'), DataDir: join(dir, 'hkcu-data'), Mode: 'user' },
    })
    assert.equal(pHklm.dataDir, join(dir, 'hklm-data'))
    assert.equal(pHklm.installDir, join(dir, 'hklm-inst'))
    assert.equal(pHklm.mode, 'service')

    // 3. Fallback uses %LOCALAPPDATA%\linxiq, never ProgramData
    const pDef = resolvePaths({
      platform: 'win32',
      env: { LOCALAPPDATA: join(dir, 'localapp') },
      home: dir,
      exeDir: join(dir, 'empty-exe'),
      readRegistry: () => null,
    })
    assert.equal(pDef.dataDir, join(dir, 'localapp', 'linxiq'))
    assert.ok(!pDef.dataDir.toLowerCase().includes('programdata'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.2 paths.js validateTargetDirectory & migrateDirectory reject traversal/roots/UNC and migrate safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-mig-'))
  try {
    // Reject unsafe paths
    assert.throws(() => validateTargetDirectory('relative/path'), { code: 'INVALID_PATH' })
    assert.throws(() => validateTargetDirectory('C:\\Users\\..\\Windows'), { code: 'INVALID_PATH' })
    assert.throws(() => validateTargetDirectory('C:\\'), { code: 'INVALID_PATH' })
    assert.throws(() => validateTargetDirectory('/'), { code: 'INVALID_PATH' })
    assert.throws(() => validateTargetDirectory('\\\\server\\share\\linxiq'), { code: 'INVALID_PATH' })

    // Setup existing data dir & Unix pointer file
    const oldData = join(dir, 'old-data')
    const newData = join(dir, 'new-data')
    const installDir = join(dir, 'install')
    const driveDir = join(dir, 'LinxiqDrive')
    const pointerFile = join(dir, 'cfg', 'install.json')
    mkdirSync(oldData, { recursive: true })
    mkdirSync(installDir, { recursive: true })
    writeFileSync(join(oldData, 'settings.json'), JSON.stringify({ name: 'TEST-PC' }))

    writeInstallPointer({
      installDir,
      dataDir: oldData,
      driveDir,
      mode: 'user',
      platform: 'linux',
      userPointerPath: pointerFile,
    })

    const currentPaths = resolvePaths({
      platform: 'linux',
      env: {},
      home: dir,
      exeDir: installDir,
      userPointerPath: pointerFile,
      systemPointerPath: join(dir, 'no-etc.json'),
    })

    const res = migrateDirectory({
      target: 'dataDir',
      newPath: newData,
      currentPaths,
      platform: 'linux',
      env: {},
      home: dir,
      userPointerPath: pointerFile,
      systemPointerPath: join(dir, 'no-etc.json'),
    })
    assert.equal(res.ok, true)
    assert.equal(res.migratedTo, newData)
    assert.equal(res.requiresRestart, true)
    assert.equal(JSON.parse(readFileSync(join(newData, 'settings.json'), 'utf8')).name, 'TEST-PC')
    const updatedPtr = JSON.parse(readFileSync(pointerFile, 'utf8'))
    assert.equal(updatedPtr.dataDir, newData)

    // Detect legacy 0.10.x LinxiqStorage beside current driveDir, then dismiss it cleanly.
    const legacyDir = join(dir, 'LinxiqStorage')
    mkdirSync(join(legacyDir, 'docs'), { recursive: true })
    writeFileSync(join(legacyDir, 'docs', 'notes.md'), '# Legacy Workspace\n')
    const detected = detectLegacyStorageDirs({ driveDir: join(dir, 'LinxiqDrive'), dataDir: newData, home: dir, platform: 'linux' })
    assert.equal(detected.length, 1)
    assert.equal(detected[0].path, legacyDir)
    assert.equal(detected[0].itemCount, 1)
    assert.deepEqual(detected[0].sampleNames, ['docs'])

    dismissLegacyStorageDir({ dataDir: newData, legacyPath: legacyDir, platform: 'linux' })
    const afterDismiss = detectLegacyStorageDirs({ driveDir: join(dir, 'LinxiqDrive'), dataDir: newData, home: dir, platform: 'linux' })
    assert.equal(afterDismiss.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.2 autostart.js toggles Windows service Manual/Auto & Run key, and clean quit writes clean-quit.flag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lxq-auto-'))
  try {
    const commands = []
    const exec = (cmd, args) => {
      commands.push([cmd, ...args].join(' '))
      if (cmd === 'sc.exe' && args[0] === 'qc') return 'START_TYPE : 3 DEMAND_START'
      return ''
    }

    // Turning OFF in service mode sets sc config start= demand AND deletes HKCU Run key
    const offRes = setAutostart(false, {
      platform: 'win32',
      mode: 'service',
      dataDir: dir,
      installDir: join(dir, 'inst'),
      exec,
    })
    assert.equal(offRes.enabled, false)
    assert.ok(commands.some(c => c.includes('sc.exe config Linxiq start= demand')))
    assert.ok(commands.some(c => c.includes('reg.exe delete')))

    // getAutostart reflects DEMAND_START -> enabled: false
    const stOff = getAutostart({ platform: 'win32', mode: 'service', exec })
    assert.equal(stOff.enabled, false)

    // Turning ON sets sc config start= auto
    const onRes = setAutostart(true, {
      platform: 'win32',
      mode: 'service',
      dataDir: dir,
      installDir: join(dir, 'inst'),
      exec,
    })
    assert.equal(onRes.enabled, true)
    assert.ok(commands.some(c => c.includes('sc.exe config Linxiq start= auto')))

    // Clean quit writes clean-quit.flag and calls sc stop
    const quitCmds = []
    const quitRes = await requestCleanQuit({
      platform: 'win32',
      mode: 'service',
      dataDir: dir,
      exec: (cmd, args) => { quitCmds.push([cmd, ...args].join(' ')); return '' },
    })
    assert.equal(quitRes.quitting, true)
    assert.equal(existsSync(cleanQuitFlag(dir)), true)
    assert.equal(existsSync(trayQuitFlag(dir)), true)
    assert.ok(quitCmds.some(c => c.includes('sc.exe stop Linxiq')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.7 §3.5 webview-bridge.js enforces 34-command allowlist & hardened payload schemas', async () => {
  assert.equal(ALLOWED_IPC_COMMANDS.length, 34)

  // Unknown command rejected
  assert.throws(() => validateIpcCommandPayload('shell.exec', { cmd: 'whoami' }), { code: 'IPC_COMMAND_FORBIDDEN' })
  // Extra fields rejected
  assert.throws(() => validateIpcCommandPayload('paths.get', { extra: 1 }), { code: 'INVALID_PAYLOAD' })
  // Traversal & bare root rejected on paths.migrate
  assert.throws(() => validateIpcCommandPayload('paths.migrate', { target: 'dataDir', newPath: 'C:\\Users\\..\\evil' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('paths.migrate', { target: 'driveDir', newPath: 'C:\\' }), { code: 'INVALID_PAYLOAD' })
  // Non-https URLs rejected on shell.openExternal and plugins.action.packageUrl
  assert.throws(() => validateIpcCommandPayload('shell.openExternal', { url: 'javascript:alert(1)' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('shell.openExternal', { url: 'http://linxiq.com' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('plugins.action', { id: 'wechat', action: 'install', packageUrl: 'file:///C:/evil.lxp' }), { code: 'INVALID_PAYLOAD' })
  // Valid https packageUrl & openExternal pass
  assert.equal(
    validateIpcCommandPayload('plugins.action', { id: 'wechat', action: 'install', packageUrl: 'https://linxiq.com/plugins/wechat.lxp' }).packageUrl,
    'https://linxiq.com/plugins/wechat.lxp',
  )
  // Cloud drive storage download & content queries (including parentheses, tilde, UTF-8) pass api.request validation
  assert.equal(
    validateIpcCommandPayload('api.request', {
      method: 'GET',
      path: '/api/v1/storage/content?path=handoff%2F%E7%81%B5%E6%A0%96%20(v1)~1.md&rev=2',
    }).path,
    '/api/v1/storage/content?path=handoff%2F%E7%81%B5%E6%A0%96%20(v1)~1.md&rev=2',
  )
  assert.equal(
    validateIpcCommandPayload('api.request', {
      method: 'GET',
      path: '/api/v1/storage/download?path=handoff%2F%E7%81%B5%E6%A0%96%20%28v1%29.md&rev=2&download=1',
    }).path,
    '/api/v1/storage/download?path=handoff%2F%E7%81%B5%E6%A0%96%20%28v1%29.md&rev=2&download=1',
  )
  assert.deepEqual(validateIpcCommandPayload('system.openPrivacySettings', { pane: 'screen-recording' }), { pane: 'screen-recording' })
  assert.throws(() => validateIpcCommandPayload('system.openPrivacySettings', { pane: 'other' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('system.openPrivacySettings', { pane: 'accessibility', url: 'file:///etc/passwd' }), { code: 'INVALID_PAYLOAD' })
  assert.deepEqual(validateIpcCommandPayload('system.setToolPermissions', { exec: true }), { exec: true })
  assert.deepEqual(validateIpcCommandPayload('system.setToolPermissions', { files: false }), { files: false })
  assert.throws(() => validateIpcCommandPayload('system.setToolPermissions', {}), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('system.setToolPermissions', { exec: 'true' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('system.setToolPermissions', { files: true, command: 'id' }), { code: 'INVALID_PAYLOAD' })

  // Vault plaintext has a dedicated local command with strict limits, never an arbitrary daemon method.
  assert.deepEqual(validateIpcCommandPayload('vault.init', {}), {})
  assert.deepEqual(validateIpcCommandPayload('vault.read', { id: 'item_1' }), { id: 'item_1' })
  const grantMeta = { domains: ['api.example.com'], allowCommand: true, unattended: true, grants: { 'request:device_1': {
    secret: 'item_1', agent: 'request:device_1', at: 1, by: 'account', label: 'QA Agent', revoked: false,
  } } }
  assert.deepEqual(validateIpcCommandPayload('vault.put', {
    id: 'item_1', baseRev: 0, value: { value: 'local-fixture' }, kind: 'api_key', name: 'Example', meta: grantMeta,
  }), {
    id: 'item_1', baseRev: 0, value: { value: 'local-fixture' }, kind: 'api_key', name: 'Example', meta: grantMeta,
  })
  assert.throws(() => validateIpcCommandPayload('vault.read', { id: '../item' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('vault.put', { id: 'item_1', baseRev: -1, value: { value: 'x' }, kind: 'api_key', name: 'Example' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('vault.put', { id: 'item_1', baseRev: 0, value: { value: 'x', extra: true }, kind: 'api_key', name: 'Example' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('vault.put', { id: 'item_1', baseRev: 0, value: { value: 'x' }, kind: 'api_key', name: 'Example', command: 'env' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('vault.put', { id: 'item_1', baseRev: 0, value: { value: 'x' }, kind: 'api_key', name: 'Example', meta: { grants: { 'request:device_1': { secret: 'item_1', agent: 'run:other', at: 1, by: 'account' } } } }), { code: 'INVALID_PAYLOAD' })

  assert.deepEqual(validateIpcCommandPayload('daemon.update', {}), {})
  assert.deepEqual(validateIpcCommandPayload('daemon.update', { look: true }), { look: true })
  assert.deepEqual(validateIpcCommandPayload('daemon.update', { look: false, interrupt: true }), { look: false, interrupt: true })
  assert.throws(() => validateIpcCommandPayload('daemon.update', { look: 'yes' }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('daemon.update', { interrupt: 1 }), { code: 'INVALID_PAYLOAD' })
  assert.throws(() => validateIpcCommandPayload('daemon.update', { url: 'https://evil.example' }), { code: 'INVALID_PAYLOAD' })

  // End-to-end dispatch test
  const settings = { contextInjectPaths: ['AGENTS.md'] }
  const privacyOpened = []
  const permissionWrites = []
  const updateCalls = []
  const problem = { id: 'screen-recording', text: '没有允许灵栖录制屏幕', fix: '打开系统设置并允许灵栖' }
  const dispatch = createWebViewIpcDispatcher({
    settings,
    writeSettings: () => {},
    getStatus: () => ({
      version: '1.0.0-rc.15',
      online: true,
      problems: [problem, { unexpected: true }],
      update: { state: 'available', version: '1.0.0-rc.16', secretLeak: 'strip-me' },
    }),
    askUpdate: async opts => {
      updateCalls.push(opts)
      return { state: opts.look ? 'available' : 'installing', version: '1.0.0-rc.16', extra: 'drop' }
    },
    getMcpPort: () => 48123,
    openExternalUrl: async () => {},
    openPrivacySettings: async pane => { privacyOpened.push(pane) },
    setToolPermissions: async patch => {
      permissionWrites.push(patch)
      return { exec: patch.exec ?? false, files: patch.files ?? false, revision: 1, appliedRevision: 0 }
    },
  })
  const st = await dispatch('daemon.status', {})
  assert.equal(st.online, true)
  assert.equal(st.mcpPort, 48123)
  assert.deepEqual(st.problems, [problem])
  assert.deepEqual(st.update, { state: 'available', version: '1.0.0-rc.16' })
  assert.equal(st.platform, process.platform)
  assert.deepEqual(await dispatch('daemon.update', { look: true }), { state: 'available', version: '1.0.0-rc.16' })
  assert.deepEqual(await dispatch('daemon.update', { look: false, interrupt: true }), { state: 'installing', version: '1.0.0-rc.16' })
  assert.deepEqual(updateCalls, [{ look: true }, { look: false, interrupt: true }])
  assert.deepEqual(await dispatch('system.openPrivacySettings', { pane: 'screen-recording' }), { opened: true })
  assert.deepEqual(privacyOpened, ['screen-recording'])
  assert.deepEqual(await dispatch('system.setToolPermissions', { exec: true }), { exec: true, files: false, revision: 1, appliedRevision: 0 })
  assert.deepEqual(permissionWrites, [{ exec: true }])
  const updated = await dispatch('context.setInjectPaths', { paths: ['AGENTS.md', 'docs/RULES.md'] })
  assert.deepEqual(updated.paths, ['AGENTS.md', 'docs/RULES.md'])
})

test('vault bridge routes plaintext only to the dedicated local vault writer', async () => {
  const writes = []
  const dispatch = createWebViewIpcDispatcher({
    getStatus: () => ({ online: true }),
    initVault: async () => ({ epoch: 1, open: true }),
    readVaultItem: async id => ({ id, version: 2, kind: 'api_key', name: 'Example', value: { value: 'fixture' }, meta: {} }),
    writeVaultItem: async input => { writes.push(input); return { id: input.id, rev: input.baseRev + 1 } },
    apiRequest: async () => { throw new Error('plaintext must not enter the generic API bridge') },
  })
  assert.deepEqual(await dispatch('vault.init', {}), { epoch: 1, open: true })
  assert.equal((await dispatch('vault.read', { id: 'item_1' })).version, 2)
  const input = { id: 'item_1', baseRev: 2, value: { value: 'fixture' }, kind: 'api_key', name: 'Example', meta: { allowCommand: true } }
  assert.deepEqual(await dispatch('vault.put', input), { id: 'item_1', rev: 3 })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].value.value, 'fixture')
})

test('desktop auth bridge starts real daemon pairing, reports its code, cancels and completes once', async () => {
  const status = { online: false, account: null, deviceId: 'device-1' }
  let calls = 0
  let finishLogin
  let attempts = []
  const dispatch = createWebViewIpcDispatcher({
    getStatus: () => status,
    loginAccount: ({ signal, onCode }) => {
      calls += 1
      const attempt = { signal, onCode }
      attempts.push(attempt)
      return new Promise((resolve, reject) => {
        finishLogin = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
    logoutAccount: async () => { status.account = null; status.online = false },
  })

  assert.deepEqual(await dispatch('auth.login', {}), { started: true })
  assert.deepEqual(await dispatch('auth.login', {}), { started: true, code: null })
  await Promise.resolve()
  assert.equal(calls, 1)
  attempts[0].onCode('123456')
  let current = await dispatch('daemon.status', {})
  assert.equal(current.pairing.state, 'waiting')
  assert.equal(current.pairing.code, '123456')
  assert.deepEqual(await dispatch('auth.cancel', {}), { cancelled: true })
  await new Promise(resolve => setImmediate(resolve))
  current = await dispatch('daemon.status', {})
  assert.equal(current.pairing.state, 'cancelled')

  await dispatch('auth.login', {})
  await Promise.resolve()
  assert.equal(calls, 2)
  attempts[1].onCode('654321')
  status.account = 'owner@example.test'
  status.online = true
  finishLogin({ account: status.account })
  await new Promise(resolve => setImmediate(resolve))
  current = await dispatch('daemon.status', {})
  assert.equal(current.pairing.state, 'done')
  assert.equal(current.account, status.account)
  assert.deepEqual(await dispatch('auth.login', {}), { started: false, account: status.account })

  assert.deepEqual(await dispatch('auth.logout', {}), { ok: true })
  assert.equal(status.account, null)
  assert.equal((await dispatch('daemon.status', {})).pairing, null)
  assert.throws(() => validateIpcCommandPayload('auth.login', { email: 'not-allowed@example.test' }), { code: 'INVALID_PAYLOAD' })
})
