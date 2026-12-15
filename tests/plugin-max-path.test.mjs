import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDistribution } from '../products/linxiq-computer/plugins/catalog.js'
import { pluginBridge, userPluginSession } from '../products/linxiq-computer/plugins/bridge.js'
import { pluginOwnerHint } from '../products/linxiq-computer/plugins/hints.js'
import { createPluginRunner, createPluginStore, packPlugin, signPlugin } from '../products/linxiq-computer/plugins/runner.js'

function makeSamplePlugin(t, baseDir, { version = '1.0.0', extraFile } = {}) {
  const source = join(baseDir, `src-${version}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(source, { recursive: true })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const platform = `${process.platform}-${process.arch}`
  const manifest = {
    manifestVersion: 2,
    id: 'deepsample',
    title: 'Deep Path Sample',
    entry: 'entry.mjs',
    version,
    platforms: [platform],
    runtime: 'node',
    resources: true,
    tools: [{ name: 'deepsample_read', scope: 'history.read', effect: 'read' }],
    events: [],
  }
  writeFileSync(join(source, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(source, 'entry.mjs'), [
    "import { createInterface } from 'node:readline'",
    "createInterface({ input: process.stdin }).on('line', line => {",
    "  const { id, method } = JSON.parse(line); if (id === undefined) return",
    "  const result = method === 'initialize'",
    "    ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'deepsample', version: " + JSON.stringify(version) + " } }",
    "    : method === 'plugins/resources' ? { accounts: [{ id: 'a1', label: 'A1', status: 'online', resources: [{ id: 'c1', label: 'C1', kind: 'chat' }] }] }",
    "    : method === 'plugins/bind' ? { ok: true }",
    "    : { tools: [{ name: 'deepsample_read', inputSchema: { type: 'object' } }] }",
    "  process.stdout.write(JSON.stringify({ id, jsonrpc: '2.0', result }) + '\\n')",
    "})",
  ].join('\n'))
  if (extraFile) {
    const full = join(source, extraFile)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, 'payload')
  }
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
  signPlugin(source, 'k1', privatePem)
  const file = `deep-sample-${version}.lxp`
  const lxp = join(baseDir, file)
  packPlugin(source, lxp)
  const sha256 = createHash('sha256').update(readFileSync(lxp)).digest('hex')
  const entry = {
    id: 'deepsample', title: 'Deep Path Sample', description: 'Deep path test',
    version, keyId: 'k1', publicKey: publicPem, file, platform, sha256,
  }
  function release(nextVersion) {
    writeFileSync(join(source, 'plugin.json'), JSON.stringify({ ...manifest, version: nextVersion }))
    signPlugin(source, 'k1', privatePem)
    const nextFile = `deep-sample-${nextVersion}.lxp`
    const nextLxp = join(baseDir, nextFile)
    packPlugin(source, nextLxp)
    return {
      ...entry,
      version: nextVersion,
      file: nextFile,
      sha256: createHash('sha256').update(readFileSync(nextLxp)).digest('hex'),
    }
  }
  return { source, lxp, entry, publicPem, privatePem, release }
}

test('short-hash scope & revision directories allow deeply nested LINXIQ_HOME install, run, and upgrade', async t => {
  const work = mkdtempSync(join(tmpdir(), 'lxq-mp-'))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  // Simulate a deeply nested LINXIQ_HOME (> 150 chars) that previously broke Windows MAX_PATH (260)
  // when combined with two 64-char SHA-256 directory segments.
  const deepHome = join(
    work,
    'very-deep-enterprise-user-workspace',
    'nested-profile-directory-alpha',
    'custom-linxiq-home-location-beta',
    'linxiq-data-root',
  )
  mkdirSync(deepHome, { recursive: true })
  assert.ok(deepHome.length >= 135, `expected deep home >= 135 chars, got ${deepHome.length}`)

  const pkgDir = join(work, 'pkgs')
  mkdirSync(pkgDir, { recursive: true })
  const { entry, release } = makeSamplePlugin(t, pkgDir, { version: '1.0.0' })

  const identity = () => ['https://deep.invalid', 'user-deep', 'device-deep']
  const fullScope = createHash('sha256').update(JSON.stringify(identity())).digest('hex')
  const shortScope = fullScope.slice(0, 20)

  const bridge1 = pluginBridge({
    session: userPluginSession({
      home: deepHome,
      distribution: createDistribution({ folder: pkgDir, entries: [entry], request: () => assert.fail() }),
    }),
    identity,
    isEnabled: () => true,
    allowed: () => true,
    freshAllows: async () => true,
    confirm: async () => ({ by: 'test' }),
  })
  try {
    await bridge1.owner({ action: 'installCatalog', params: { id: 'deepsample' } })
    await bridge1.owner({ action: 'enable', params: { id: 'deepsample' } })
    const st1 = await bridge1.owner({ action: 'status' })
    assert.equal(st1.plugins[0].state, 'ready')
    assert.equal(st1.plugins[0].version, '1.0.0')

    // Confirm short 20-char scope folder was created (NOT 64-char scope folder)
    assert.ok(existsSync(join(deepHome, 'plugins', shortScope)), 'expected 20-char short scope dir')
    assert.ok(!existsSync(join(deepHome, 'plugins', fullScope)), 'must not create legacy 64-char scope dir for new installs')

    // Confirm revision directory uses 20-char short digest (either inline or short fallback on deep Windows paths)
    const inlinePkgDir = join(deepHome, 'plugins', shortScope, 'installed', 'packages', 'deepsample')
    if (existsSync(inlinePkgDir)) {
      const revDirs = readdirSync(inlinePkgDir)
      assert.equal(revDirs.length, 1)
      assert.equal(revDirs[0].length, 20, `expected 20-char short revision dir, got ${revDirs[0]}`)
    }

    const res = await bridge1.owner({ action: 'resources', params: { id: 'deepsample' } })
    assert.equal(res.accounts[0].id, 'a1')
    await bridge1.owner({ action: 'bind', params: { id: 'deepsample', resources: [{ accountId: 'a1', resourceId: 'c1', receiveEvents: false }] } })
  } finally {
    await bridge1.close()
  }

  // Upgrade to 1.1.0 in the same deep LINXIQ_HOME and verify binding survives cleanly
  const v2 = release('1.1.0')
  const bridge2 = pluginBridge({
    session: userPluginSession({
      home: deepHome,
      distribution: createDistribution({ folder: pkgDir, entries: [v2], request: () => assert.fail() }),
    }),
    identity,
    isEnabled: () => true,
    allowed: () => true,
    freshAllows: async () => true,
    confirm: async () => ({ by: 'test' }),
  })
  try {
    await bridge2.owner({ action: 'installCatalog', params: { id: 'deepsample' } })
    const st2 = await bridge2.owner({ action: 'status' })
    assert.equal(st2.plugins[0].state, 'ready')
    assert.equal(st2.plugins[0].version, '1.1.0')
    const after = await bridge2.owner({ action: 'resources', params: { id: 'deepsample' } })
    assert.deepEqual(after.bindings, [{ accountId: 'a1', resourceId: 'c1', receiveEvents: false }])
  } finally {
    await bridge2.close()
  }
})

test('legacy 64-char scope directory remains readable for existing installations', async t => {
  const work = mkdtempSync(join(tmpdir(), 'lxq-leg-'))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const identity = () => ['https://legacy.invalid', 'user-leg', 'device-leg']
  const fullScope = createHash('sha256').update(JSON.stringify(identity())).digest('hex')
  const legacyDir = join(work, 'plugins', fullScope)
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(join(legacyDir, 'policy.json'), JSON.stringify({ enabled: [], bindings: {}, configs: {}, writers: [], rules: [] }))

  const bridge = pluginBridge({
    session: userPluginSession({ home: work, distribution: createDistribution({ folder: work, entries: [] }) }),
    identity,
    isEnabled: () => true,
    allowed: () => true,
    freshAllows: async () => true,
    confirm: async () => ({ by: 'test' }),
  })
  try {
    const st = await bridge.owner({ action: 'status' })
    assert.equal(st.running, true)
    assert.ok(!existsSync(join(work, 'plugins', fullScope.slice(0, 20))), 'must keep using preexisting legacy 64-char dir')
  } finally {
    await bridge.close()
  }
})

test('Windows MAX_PATH guard fails loudly with PLUGIN_PATH_TOO_LONG instead of silent spawn failure', async t => {
  assert.ok(pluginOwnerHint('PLUGIN_PATH_TOO_LONG')?.includes('260'))
  if (process.platform !== 'win32') return

  const work = mkdtempSync(join(tmpdir(), 'lxq-ovf-'))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  // Package containing a deeply nested relative file path that exceeds 259 chars even under short fallback
  const longRel = ['a'.repeat(55), 'b'.repeat(55), 'c'.repeat(55), 'd'.repeat(55), 'file.txt'].join('/')
  const { lxp, publicPem } = makeSamplePlugin(t, work, { version: '1.0.0', extraFile: longRel })
  const store = createPluginStore({ directory: join(work, 'store'), trustedKeys: { k1: publicPem } })
  assert.throws(
    () => store.install(lxp),
    err => err?.code === 'PLUGIN_PATH_TOO_LONG',
    'installing a package exceeding Windows MAX_PATH must fail with explicit PLUGIN_PATH_TOO_LONG',
  )

  // Direct runner spawn with an oversized executable path must fail with explicit PLUGIN_PATH_TOO_LONG
  const manifest = {
    manifestVersion: 2, id: 'too-long', title: 'Too Long', entry: 'bin/p.exe', version: '1.0.0',
    platforms: ['win32-x64'], runtime: 'native', tools: [], events: [],
  }
  const fakeLongExe = join('C:\\', 'x'.repeat(60), 'y'.repeat(60), 'z'.repeat(60), 'w'.repeat(60), 'bin', 'p.exe')
  const runner = createPluginRunner({
    manifest,
    entry: fakeLongExe,
    verifyEntry: () => true,
    home: work,
    configFile: join(work, 'cfg.json'),
  })
  try {
    await assert.rejects(
      () => runner.start(),
      err => err?.code === 'PLUGIN_PATH_TOO_LONG',
      'runner boot must reject oversized Windows executable path with PLUGIN_PATH_TOO_LONG',
    )
  } finally {
    await runner.close()
  }
})
