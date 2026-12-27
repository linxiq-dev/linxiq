import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanQuitFlag,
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
    assert.ok(quitCmds.some(c => c.includes('sc.exe stop Linxiq')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3.7 §3.5 webview-bridge.js enforces 13-command allowlist & hardened payload schemas', async () => {
  assert.equal(ALLOWED_IPC_COMMANDS.length, 13)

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

  // End-to-end dispatch test
  const settings = { contextInjectPaths: ['AGENTS.md'] }
  const dispatch = createWebViewIpcDispatcher({
    settings,
    writeSettings: () => {},
    getStatus: () => ({ version: '1.0.0', online: true }),
    getMcpPort: () => 48123,
    openExternalUrl: async () => {},
  })
  const st = await dispatch('daemon.status', {})
  assert.equal(st.online, true)
  assert.equal(st.mcpPort, 48123)
  const updated = await dispatch('context.setInjectPaths', { paths: ['AGENTS.md', 'docs/RULES.md'] })
  assert.deepEqual(updated.paths, ['AGENTS.md', 'docs/RULES.md'])
})
