import { verifiedTestRuntime } from '../scripts/test-runtime-proof.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { supervise } from '../products/linxiq-computer/daemon.js'
import { runStdioBridge } from '../products/linxiq-computer/mcp-gateway.js'
import { createAutoUpdate } from '../products/linxiq-computer/update.js'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const BUILD = join(ROOT, 'products', 'linxiq-computer', 'build.mjs')
const BUNDLE = join(ROOT, '.artifacts', 'linxiq', 'linxiq.mjs')

let builtOnce = false
function ensureBundle() {
  const prepared = verifiedTestRuntime(ROOT)
  if (prepared) return prepared
  if (builtOnce && existsSync(BUNDLE)) return BUNDLE
  const res = spawnSync(process.execPath, [BUILD], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 })
  assert.equal(res.status, 0, `build.mjs failed:\n${res.stderr}\n${res.stdout}`)
  assert.ok(existsSync(BUNDLE), `expected built bundle at ${BUNDLE}`)
  builtOnce = true
  return BUNDLE
}

function postJson(url, payload) {
  return new Promise((resolvePromise, reject) => {
    const body = JSON.stringify(payload)
    const u = new URL(url)
    const req = httpRequest({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolvePromise({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

/**
 * Permanent release gate: actually spawn the real linxiq daemon (`main.mjs start`) in an isolated
 * temp LINXIQ_HOME, assert zero TDZ/ReferenceError/startup crashes, confirm control pipe & local
 * MCP HTTP gateway come online and answer `initialize`, then shut down cleanly.
 */
test('rc.23 release gate: built bundle `.artifacts/linxiq/linxiq.mjs start` boots cleanly with zero startup errors and serves control + MCP gateway', async t => {
  const bundle = ensureBundle()
  const home = await mkdtemp(join(tmpdir(), 'linxiq-boot-smoke-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  let stderr = ''
  let stdout = ''
  let exitedEarly = null
  const child = spawn(process.execPath, [bundle, 'start'], {
    env: { ...process.env, LINXIQ_HOME: home, LINXIQ_AUTO_UPDATE: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.once('exit', (code, signal) => { exitedEarly = { code, signal } })
  t.after(async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM')
      await new Promise(r => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; r() }, 3_000)
        child.once('exit', () => { clearTimeout(timer); r() })
      })
    }
  })

  const controlFile = join(home, 'control.json')
  const gwFile = join(home, 'gateway.json')
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    assert.equal(exitedEarly, null, `daemon crashed during startup (${JSON.stringify(exitedEarly)}):\nSTDERR:\n${stderr}\nSTDOUT:\n${stdout}`)
    if (existsSync(controlFile) && existsSync(gwFile)) break
    await new Promise(r => setTimeout(r, 100))
  }
  assert.ok(existsSync(controlFile), `control.json was not created within 15s.\nSTDERR:\n${stderr}`)
  assert.ok(existsSync(gwFile), `gateway.json was not created within 15s.\nSTDERR:\n${stderr}`)
  assert.doesNotMatch(stderr, /ReferenceError|SyntaxError|Cannot access '.*' before initialization/, `startup emitted JS crash on stderr:\n${stderr}`)

  // Verify the local HTTP MCP gateway answers initialize cleanly.
  const gw = JSON.parse(readFileSync(gwFile, 'utf8'))
  assert.match(gw.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  const initResp = await postJson(gw.url, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'boot-smoke', version: '1.0' } },
  })
  assert.equal(initResp.status, 200, `MCP initialize failed: ${initResp.text}`)
  const initJson = JSON.parse(initResp.text)
  assert.equal(initJson.result?.serverInfo?.name, 'linxiq')

  // Verify CLI `linxiq control status` succeeds against the live daemon.
  const ctrl = spawnSync(process.execPath, [bundle, 'control', 'status'], {
    env: { ...process.env, LINXIQ_HOME: home },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(ctrl.status, 0, `control status failed: ${ctrl.stderr}`)
  const parsedStatus = JSON.parse(ctrl.stdout)
  assert.equal(typeof parsedStatus.version, 'string')
})

test('rc.23: `linxiq feedback list` without running daemon reports clear error instead of null counts TypeError', async t => {
  const bundle = ensureBundle()
  const home = await mkdtemp(join(tmpdir(), 'linxiq-fb-dead-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const res = spawnSync(process.execPath, [bundle, 'feedback', 'list'], {
    env: { ...process.env, LINXIQ_HOME: home },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(res.status, 1)
  assert.doesNotMatch(res.stderr, /Cannot read properties of null/i)
  assert.match(res.stderr, /未运行|not running/i)
})

test('rc.23: runStdioBridge with missing gateway.json responds with structured -32000 error without crashing or hanging', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-mcp-dead-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = []
  output.setEncoding('utf8')
  output.on('data', chunk => {
    for (const line of chunk.split('\n').filter(Boolean)) lines.push(JSON.parse(line))
  })
  const started = Date.now()
  const running = runStdioBridge({ dataDir: home, input, output })
  input.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dead-test', version: '1' } },
  }) + '\n')
  while (lines.length === 0 && Date.now() - started < 5_000) await new Promise(r => setTimeout(r, 50))
  input.end()
  await running
  assert.equal(lines.length, 1)
  assert.equal(lines[0].id, 1)
  assert.equal(lines[0].error?.code, -32000)
  assert.match(lines[0].error?.message ?? '', /gateway\.json missing|not running/i)
})

test('rc.23: daemon supervise auto-rolls back a crashing updated version after 3 rapid crashes and auto-update skips the bad version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'linxiq-rollback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const runtimeDir = join(root, 'runtime')
  const backupDir = join(home, 'updates', 'rollback')
  mkdirSync(runtimeDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const scriptPath = join(runtimeDir, 'linxiq.mjs')
  // Current (broken) update crashes immediately with exit code 1.
  writeFileSync(scriptPath, 'console.error("ReferenceError: simulated bad release"); process.exit(1)\n')
  // Backup (good previous version) writes marker and exits 0 (clean shutdown stops supervisor).
  const goodMarker = join(root, 'rolled-back-ok.txt')
  writeFileSync(join(backupDir, 'linxiq.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(goodMarker)}, 'restored'); process.exit(0)\n`)
  writeFileSync(join(home, 'updates', 'pending-update.json'), JSON.stringify({
    runtime: runtimeDir,
    backup: backupDir,
    version: '1.0.0-rc.22',
    updatedAt: new Date().toISOString(),
  }))

  await supervise({ home, args: [], script: scriptPath, healthyMs: 5_000, rapidCrashMs: 5_000, rollbackThreshold: 3 })

  assert.equal(existsSync(goodMarker), true, 'rolled-back previous runtime must have executed')
  assert.equal(existsSync(join(home, 'updates', 'pending-update.json')), false, 'pending-update.json cleared after rollback')
  const badVersions = JSON.parse(readFileSync(join(home, 'updates', 'bad-versions.json'), 'utf8'))
  assert.ok(badVersions.some(e => e.version === '1.0.0-rc.22'), 'crashing version recorded in bad-versions.json')

  // Background auto-update must skip re-installing the rolled-back bad version (1.0.0-rc.22).
  let installCalled = false
  const updater = createAutoUpdate({
    home,
    version: '1.0.0-rc.21',
    server: () => 'https://dev.linxiq.com',
    platform: 'linux',
    fetch: async () => new Response(JSON.stringify({
      downloads: {
        agent: [{
          version: '1.0.0-rc.22',
          file: 'linxiq-agent-1.0.0-rc.22.tar.gz',
          sha256: 'a'.repeat(64),
          url: '/api/v1/resources/linxiq-agent/1.0.0-rc.22/linxiq-agent-1.0.0-rc.22.tar.gz',
        }],
      },
    }), { status: 200 }),
    updater: {
      kind: 'agent',
      blocked: () => undefined,
      prepare: async () => { installCalled = true; return '' },
      install: () => { installCalled = true },
    },
  })
  const checkRes = await updater.check()
  assert.equal(checkRes.state, 'skipped')
  assert.equal(checkRes.version, '1.0.0-rc.22')
  assert.equal(installCalled, false, 'background auto-update must never re-install a rolled-back bad version')
})

test('rc.25: `linxiq update --check` without running daemon exits non-zero with readable error instead of printing null', async t => {
  const bundle = ensureBundle()
  const home = await mkdtemp(join(tmpdir(), 'linxiq-upd-dead-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const res = spawnSync(process.execPath, [bundle, 'update', '--check'], {
    env: { ...process.env, LINXIQ_HOME: home },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.notEqual(res.status, 0, 'update --check should exit non-zero when daemon is not running')
  assert.notEqual(res.stdout.trim(), 'null', 'must not print literal null')
  assert.match(res.stderr, /没有在这台电脑上运行/)
})
