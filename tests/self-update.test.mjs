import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { RESTART_FOR_UPDATE, createLinuxUpdater, createMacUpdater, relaunchPlan, siteRelease } from '../products/linxiq-computer/self-update.js'
import { createAutoUpdate, tidyUpdates } from '../products/linxiq-computer/update.js'
import { testReleaseKey } from './release-test-key.mjs'

const BASE = 'https://linxiq.cn:20443'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const scratch = t => { const dir = mkdtempSync(join(tmpdir(), 'linxiq-self-update-')); t.after(() => { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }) }); return dir }

test('首页的下载列表：Mac 取 DMG、Linux 取 Agent 包；只认这台服务器上对应平台的资源，坏条目不算', () => {
  const site = { downloads: {
    macos: [{ version: '0.10.22-rc.30', file: 'linxiq-0.10.22-rc.30-macos-arm64.dmg', sha256: 'a'.repeat(64), url: '/api/v1/resources/linxiq-macos/0.10.22-rc.30/linxiq-0.10.22-rc.30-macos-arm64.dmg' }],
    agent: [{ version: '0.10.22-rc.30', file: 'linxiq-agent-0.10.22-rc.30.zip', sha256: 'c'.repeat(64), url: '/api/v1/resources/linxiq-agent/0.10.22-rc.30/linxiq-agent-0.10.22-rc.30.zip' },
      { version: '0.10.22-rc.30', file: 'linxiq-agent-0.10.22-rc.30.tar.gz', sha256: 'b'.repeat(64), url: '/api/v1/resources/linxiq-agent/0.10.22-rc.30/linxiq-agent-0.10.22-rc.30.tar.gz' }],
  } }
  const mac = siteRelease(site, BASE, 'macos')
  assert.equal(mac.version, '0.10.22-rc.30'); assert.equal(mac.url.href, `${BASE}/api/v1/resources/linxiq-macos/0.10.22-rc.30/linxiq-0.10.22-rc.30-macos-arm64.dmg`)
  assert.equal(siteRelease(site, BASE, 'agent').file, 'linxiq-agent-0.10.22-rc.30.tar.gz')
  assert.throws(() => siteRelease({ downloads: { macos: [{ ...site.downloads.macos[0], url: 'https://evil.example/x.dmg' }] } }, BASE, 'macos'), /outside this server/)
  assert.throws(() => siteRelease({ downloads: { macos: [{ ...site.downloads.macos[0], url: '/api/v1/resources/linxiq-windows/x.dmg' }] } }, BASE, 'macos'), /outside this server/)
  assert.equal(siteRelease({ downloads: { macos: [{ ...site.downloads.macos[0], sha256: 'nope' }] } }, BASE, 'macos'), undefined)
  assert.equal(siteRelease({}, BASE, 'agent'), undefined)
})

test('正式环境的首页（GitHub Release）：url 是 GitHub 上的文件，mirror 是这台服务器核对过的副本，取副本；没有副本就不更新', () => {
  const OFFICIAL = 'https://linxiq.com', gh = 'https://github.com/linxiq-dev/linxiq/releases/download/v0.10.22/'
  const dmg = { version: '0.10.22', file: 'linxiq-0.10.22-macos-arm64.dmg', sha256: 'a'.repeat(64), size: 9, url: gh + 'linxiq-0.10.22-macos-arm64.dmg' }
  const mac = siteRelease({ downloads: { macos: [{ ...dmg, mirror: '/api/v1/resources/linxiq-macos/0.10.22/linxiq-0.10.22-macos-arm64.dmg?mirror=1' }] } }, OFFICIAL, 'macos')
  assert.equal(mac.url.href, `${OFFICIAL}/api/v1/resources/linxiq-macos/0.10.22/linxiq-0.10.22-macos-arm64.dmg?mirror=1`)
  assert.equal(mac.version, '0.10.22')
  // Not mirrored yet: only GitHub's address, which is not this server's copy.
  assert.throws(() => siteRelease({ downloads: { macos: [dmg] } }, OFFICIAL, 'macos'), /outside this server/)
  const tar = { version: '0.10.22', file: 'linxiq-agent-0.10.22.tar.gz', sha256: 'b'.repeat(64), url: gh + 'linxiq-agent-0.10.22.tar.gz', mirror: '/api/v1/resources/linxiq-agent/0.10.22/linxiq-agent-0.10.22.tar.gz?mirror=1' }
  assert.equal(siteRelease({ downloads: { agent: [tar] } }, OFFICIAL, 'agent').url.pathname, '/api/v1/resources/linxiq-agent/0.10.22/linxiq-agent-0.10.22.tar.gz')
})

/** A package as agent-cli/build.mjs makes it: linxiq-agent/ with linxiq.mjs in it. */
function packageOf(dir, marker) {
  const root = join(dir, `pkg-${marker}`), folder = join(root, 'linxiq-agent')
  mkdirSync(join(folder, 'skills'), { recursive: true })
  writeFileSync(join(folder, 'linxiq.mjs'), `// ${marker}\n`); writeFileSync(join(folder, 'skills', 'SKILL.md'), marker)
  const archive = join(dir, `linxiq-agent-${marker}.tar.gz`)
  execFileSync('tar', ['-czf', archive, '-C', root, 'linxiq-agent'])
  return archive
}

test('Linux：Agent 包解到运行时旁边，再整个换掉运行时目录；写不了的目录（/opt 由 root 装的）交给定时器', { skip: process.platform === 'win32' }, async t => {
  const dir = scratch(t)
  const runtime = join(dir, 'host', 'runtime')
  mkdirSync(runtime, { recursive: true }); writeFileSync(join(runtime, 'linxiq.mjs'), '// old\n'); writeFileSync(join(runtime, 'stale.js'), 'gone after')
  const updater = createLinuxUpdater({ runtime, dir: join(dir, 'updates') })
  assert.equal(updater.blocked(), undefined)
  const staged = await updater.prepare(packageOf(dir, 'rc30'))
  assert.equal(readFileSync(join(staged, 'linxiq.mjs'), 'utf8'), '// rc30\n')
  assert.equal(readFileSync(join(runtime, 'linxiq.mjs'), 'utf8'), '// old\n', 'nothing changes before install')
  updater.install(staged)
  assert.equal(readFileSync(join(runtime, 'linxiq.mjs'), 'utf8'), '// rc30\n')
  assert.equal(readFileSync(join(runtime, 'skills', 'SKILL.md'), 'utf8'), 'rc30')
  assert.equal(existsSync(join(runtime, 'stale.js')), false)
  assert.deepEqual(['.runtime.next', '.runtime.old', '.runtime.incoming'].filter(name => existsSync(join(dir, 'host', name))), [])
  // A package without the runtime: refused, the folder untouched.
  const empty = join(dir, 'empty.tar.gz'); mkdirSync(join(dir, 'e', 'x'), { recursive: true }); execFileSync('tar', ['-czf', empty, '-C', join(dir, 'e'), 'x'])
  await assert.rejects(updater.prepare(empty), /no linxiq\.mjs/)
  // Not writable here (root's /opt/linxiq): managed by the timer.
  chmodSync(join(dir, 'host'), 0o555)
  try { assert.equal(updater.blocked(), 'managed') } finally { chmodSync(join(dir, 'host'), 0o755) }
  assert.equal(createLinuxUpdater({ runtime: join(dir, 'nowhere'), dir }).blocked(), 'linxiq is not running from its package')
})

test('Linux 换好之后怎么重新起来：守护进程或 systemd 看着就用退出码；都没有就自己先起一个新的再退出', { skip: process.platform === 'win32' }, () => {
  assert.deepEqual(relaunchPlan({ supervised: true, env: {} }), { code: RESTART_FOR_UPDATE })
  assert.deepEqual(relaunchPlan({ supervised: false, env: { INVOCATION_ID: 'x' } }), { code: RESTART_FOR_UPDATE })
  const alone = relaunchPlan({ supervised: false, env: {}, node: '/opt/n/node', script: '/home/u/.linxiq/cli/linxiq.mjs', args: ['start'] })
  assert.equal(alone.code, 0)
  assert.deepEqual(alone.then, ['/bin/sh', ['-c', 'sleep 3; exec "$0" "$@"', '/opt/n/node', '/home/u/.linxiq/cli/linxiq.mjs', 'start']])
  assert.notEqual(RESTART_FOR_UPDATE, 0); assert.notEqual(RESTART_FOR_UPDATE, 73); assert.notEqual(RESTART_FOR_UPDATE, 75)
})

/** codesign, hdiutil and ditto as a Mac answers them: apps are folders, a signature is a file cert.der in them. */
function fakeMac(dir) {
  const calls = []
  const exec = async (file, args) => {
    calls.push([basename(file), ...args])
    if (file.endsWith('codesign') && args[0] === '-d') {
      const prefix = args[1].slice('--extract-certificates='.length), app = args[2]
      if (existsSync(join(app, 'cert.der'))) writeFileSync(prefix + '0', readFileSync(join(app, 'cert.der')))
      return ''
    }
    if (file.endsWith('codesign')) { if (!existsSync(join(args.at(-1), 'cert.der'))) throw new Error('not signed'); return '' }
    if (file.endsWith('hdiutil') && args[0] === 'attach') { cpSync(join(dir, 'dmg-content'), args[args.indexOf('-mountpoint') + 1], { recursive: true }); return '' }
    if (file.endsWith('hdiutil')) return ''
    if (file.endsWith('ditto')) { cpSync(args[0], args[1], { recursive: true }); return '' }
    throw new Error(`unexpected ${file}`)
  }
  return { exec, calls }
}

test('Mac：DMG 里的 app 要签名有效、证书和正在运行的这个相同，才拷到旁边等着换；开发版（没有证书）不自动更新', async t => {
  const dir = scratch(t)
  const app = join(dir, 'Applications', 'linxiq.app')
  mkdirSync(join(app, 'Contents'), { recursive: true }); writeFileSync(join(app, 'cert.der'), 'our-cert'); writeFileSync(join(app, 'Contents', 'v'), 'rc29')
  const offered = join(dir, 'dmg-content', 'linxiq.app')
  mkdirSync(join(offered, 'Contents'), { recursive: true }); writeFileSync(join(offered, 'cert.der'), 'our-cert'); writeFileSync(join(offered, 'Contents', 'v'), 'rc30')
  const { exec, calls } = fakeMac(dir)
  const updater = createMacUpdater({ app, dir: join(dir, 'updates'), exec, arch: 'arm64', detached: () => {} })
  assert.equal(updater.blocked(), undefined)
  const staged = await updater.prepare(join(dir, 'linxiq.dmg'))
  assert.equal(staged, join(dir, 'Applications', '.linxiq-update', 'linxiq.app'))
  assert.equal(readFileSync(join(staged, 'Contents', 'v'), 'utf8'), 'rc30')
  assert.ok(calls.some(call => call[0] === 'hdiutil' && call[1] === 'detach'), 'the DMG is detached again')
  // Another certificate: refused, and detached all the same.
  writeFileSync(join(offered, 'cert.der'), 'someone-else')
  await assert.rejects(updater.prepare(join(dir, 'linxiq.dmg')), /same certificate/)
  // A development build (ad hoc): no update at all.
  rmSync(join(app, 'cert.der'))
  await assert.rejects(updater.prepare(join(dir, 'linxiq.dmg')), /not signed with a certificate/)
  assert.match(createMacUpdater({ app, dir, exec, arch: 'x64' }).blocked(), /Apple silicon/)
})

/** A fake Mac app's folders, its staged update, and an `open` that writes down what it was asked to open. */
function macScene(t) {
  const dir = scratch(t)
  const app = join(dir, 'Applications', 'linxiq.app'), staging = join(dir, 'Applications', '.linxiq-update')
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true }); writeFileSync(join(app, 'Contents', 'v'), 'rc29')
  mkdirSync(join(staging, 'linxiq.app', 'Contents'), { recursive: true }); writeFileSync(join(staging, 'linxiq.app', 'Contents', 'v'), 'rc30')
  const opened = join(dir, 'opened'), opener = join(dir, 'fake-open'), log = join(dir, 'updates', 'install-mac.log')
  writeFileSync(opener, `#!/bin/sh\necho "$*" >> '${opened}'\n`, { mode: 0o755 })
  let ran
  const updater = createMacUpdater({ app, dir: join(dir, 'updates'), arch: 'arm64', detached: (file, args) => { ran = [file, args] } })
  const run = (env = {}) => spawnSync(ran[0], [...ran[1], 'apart'], { env: { ...process.env, LINXIQ_UPDATE_OPEN: opener, LINXIQ_UPDATE_START_WAIT: '0', ...env }, encoding: 'utf8' })
  return { dir, app, staging, opened, log, updater, run, args: () => ran[1] }
}

test('Mac：换的脚本先停灵栖，再把新 app 换进去、打开它；换不进去就放回旧的；过程写进日志', { skip: process.platform === 'win32' }, t => {
  const { app, staging, opened, log, updater, run, args } = macScene(t)
  updater.install(join(staging, 'linxiq.app'))
  assert.equal(args().at(-1), log)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(app, 'Contents', 'v'), 'utf8'), 'rc30')
  assert.equal(existsSync(join(staging, 'linxiq.app.old')), false)
  // Opened; nothing came up here (a fake open), so opened once more as a new instance.
  assert.deepEqual(readFileSync(opened, 'utf8').trim().split('\n'), [app, `-n ${app}`])
  const written = readFileSync(log, 'utf8')
  assert.match(written, /start: .*linxiq\.app\n.*swapped\n.*open -n/)
})

test('Mac：不肯退出的灵栖进程先 TERM、再 KILL，停干净了才换 app（以前旧进程一直跑着旧代码，录屏授权也对不上）', { skip: process.platform === 'win32' }, async t => {
  const { app, staging, log, updater, run } = macScene(t)
  // A tray that ignores TERM, run from this app's folder like the real one.
  const tray = join(app, 'Contents', 'MacOS', 'linxiq-tray')
  writeFileSync(tray, "#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 0.2; done\n", { mode: 0o755 })
  const stubborn = spawn('/bin/sh', [tray], { stdio: 'ignore' })
  t.after(() => { try { process.kill(stubborn.pid, 'SIGKILL') } catch {} })
  await new Promise(resolve => setTimeout(resolve, 300))
  updater.install(join(staging, 'linxiq.app'))
  const result = run({ LINXIQ_UPDATE_WAIT: '1' })
  assert.equal(result.status, 0, result.stderr)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(stubborn.exitCode ?? stubborn.signalCode, 'SIGKILL')
  assert.equal(readFileSync(join(app, 'Contents', 'v'), 'utf8'), 'rc30')
  assert.match(readFileSync(log, 'utf8'), /still running after 1s: KILL\n.*swapped/)
})

test('Mac：更新时不停 Agent 窗口的 linxiq-mcp（停了它就没有灵栖的工具，要重开窗口）；它们共用的进程在换好之后停，由 linxiq-mcp 起新版的', { skip: process.platform === 'win32' }, async t => {
  const { app, staging, updater, run } = macScene(t)
  const started = []
  const start = (path, ...args) => {
    const file = join(app, 'Contents', path)
    mkdirSync(dirname(file), { recursive: true })
    // Each writes down which app is in place when it is told to end.
    writeFileSync(file, `#!/bin/sh\ntrap 'cat "${join(app, 'Contents', 'v')}" > "${join(app, '..', '..', 'ended-')}$$"; exit 0' TERM\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 })
    const child = spawn('/bin/sh', [file, ...args], { stdio: 'ignore' })
    started.push(child)
    return child
  }
  t.after(() => { for (const child of started) try { process.kill(child.pid, 'SIGKILL') } catch {} })
  const window = start('MacOS/linxiq-mcp', '--as', 'codex'), hub = start('Resources/linxiq.mjs', 'mcp-hub', '--as', 'codex')
  const others = ['linxiq-app', 'linxiq-tray', 'linxiq-card', 'linxiq-device-key', 'dsh-screen', 'lib/helper', 'plugins/one'].map(name => start(`MacOS/${name}`))
  await new Promise(resolve => setTimeout(resolve, 400))
  updater.install(join(staging, 'linxiq.app'))
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  await new Promise(resolve => setTimeout(resolve, 500))
  const told = child => { try { return readFileSync(join(app, '..', '..', `ended-${child.pid}`), 'utf8') } catch { return undefined } }
  assert.deepEqual(others.map(told), others.map(() => 'rc29'), 'linxiq itself ends before the swap')
  assert.equal(window.exitCode ?? window.signalCode, null, 'the Agent keeps its program')
  assert.equal(told(hub), 'rc30', 'the shared process ends once the new app is in place')
})

test('Mac：更新脚本由正在运行的灵栖自己启动：照样能停掉它和它上面的托盘、app（pgrep、pkill 默认看不见自己的上级进程，以前只换了磁盘上的 app）', { skip: process.platform === 'win32' }, async t => {
  const { dir, app, staging, opened, log, updater, args } = macScene(t)
  updater.install(join(staging, 'linxiq.app'))
  // linxiq-app → linxiq-tray → linxiq.mjs daemon → linxiq.mjs start → the script, as in a running linxiq. Each ends by itself
  // after a while, should nothing end it.
  const pids = join(dir, 'pids'), place = path => join(app, 'Contents', path)
  const stay = 'i=0; while [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done'
  const program = (path, ...lines) => { mkdirSync(dirname(place(path)), { recursive: true }); writeFileSync(place(path), ['#!/bin/sh', `echo $$ >> '${pids}'`, ...lines, stay, ''].join('\n'), { mode: 0o755 }) }
  program('MacOS/linxiq-app', `/bin/sh '${place('MacOS/linxiq-tray')}' &`)
  program('MacOS/linxiq-tray', `/bin/sh '${place('Resources/linxiq.mjs')}' daemon &`)
  program('Resources/linxiq.mjs', `if [ "$1" = daemon ]; then /bin/sh '${place('Resources/linxiq.mjs')}' start &`, `else /bin/sh ${args().map(value => `'${value}'`).join(' ')} &`, 'fi')
  // A linxiq that an update before opened: what that one's script had in its environment is in this one's too.
  const env = { ...process.env, LINXIQ_UPDATE_APART: '1', LINXIQ_UPDATE_OPEN: join(dir, 'fake-open'), LINXIQ_UPDATE_START_WAIT: '0', LINXIQ_UPDATE_WAIT: '5' }
  writeFileSync(env.LINXIQ_UPDATE_OPEN, `#!/bin/sh\necho "$*\${LINXIQ_UPDATE_APART:+ marked}" >> '${opened}'\n`, { mode: 0o755 })
  spawn('/bin/sh', [place('MacOS/linxiq-app')], { stdio: 'ignore', env })
  const running = () => (existsSync(pids) ? readFileSync(pids, 'utf8') : '').trim().split('\n').filter(Boolean).map(Number).filter(pid => { try { process.kill(pid, 0); return true } catch { return false } })
  t.after(() => { for (const pid of running()) try { process.kill(pid, 'SIGKILL') } catch {} })
  for (let i = 0; i < 200 && !existsSync(opened); i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(readFileSync(pids, 'utf8').trim().split('\n').length, 4, 'the whole linxiq ran')
  assert.doesNotMatch(readFileSync(opened, 'utf8'), /marked/, 'what it opens is told nothing the next update would go by')
  assert.match(readFileSync(log, 'utf8'), /start: .*\n.*swapped/)
  assert.equal(readFileSync(join(app, 'Contents', 'v'), 'utf8'), 'rc30')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual(running(), [], 'nothing of the old linxiq goes on running')
})

test('Mac：只重启（磁盘上已经是新 app、跑着的还是旧的）：停掉再打开，不换文件', { skip: process.platform === 'win32' }, t => {
  const { app, staging, opened, log, updater, run, args } = macScene(t)
  updater.relaunch()
  assert.deepEqual(args().slice(1), [app, '', '', log])
  assert.equal(run().status, 0)
  assert.equal(readFileSync(join(app, 'Contents', 'v'), 'utf8'), 'rc29', 'nothing swapped')
  assert.equal(existsSync(join(staging, 'linxiq.app')), true)
  assert.equal(readFileSync(opened, 'utf8').split('\n')[0], app)
  assert.match(readFileSync(log, 'utf8'), /start: relaunch/)
})

test('Mac：读磁盘上 app 的版本（Info.plist）', t => {
  const { app, updater } = macScene(t)
  assert.equal(updater.installedVersion(), undefined)
  writeFileSync(join(app, 'Contents', 'Info.plist'), '<plist version="1.0"><dict>\n  <key>CFBundleShortVersionString</key><string>0.10.22-rc.32</string>\n</dict></plist>\n')
  assert.equal(updater.installedVersion(), '0.10.22-rc.32')
})

test('自动更新（Mac）：磁盘上的 app 已经比自己新（上次更新没能重启），就等没人用时重启它，不再重装同一个版本', async t => {
  const dir = scratch(t)
  const fetch = async () => { throw new Error('the site is not asked') }
  const done = { relaunched: 0, installed: 0 }
  let installed = '0.10.22-rc.32', busy = true
  const updater = { kind: 'macos', blocked: () => undefined, installedVersion: () => installed, relaunch: () => { done.relaunched++ },
    prepare: async () => 'staged', install: () => { done.installed++ } }
  const auto = createAutoUpdate({ home: dir, version: '0.10.22-rc.31', server: () => BASE, platform: 'darwin', fetch, updater, busy: () => busy })
  t.after(() => auto.stop())
  assert.deepEqual(await auto.check(), { state: 'waiting', version: '0.10.22-rc.32', reason: 'Someone is operating this computer' })
  busy = false
  assert.deepEqual(await auto.check(), { state: 'restarting', version: '0.10.22-rc.32' })
  assert.deepEqual(done, { relaunched: 1, installed: 0 })
  // The same version on disk as this one: the usual check of the site.
  installed = '0.10.22-rc.31'
  assert.equal((await auto.check()).state, 'error', 'went on to the site (refused here)')
  assert.equal(done.relaunched, 1)
})

test('自动更新（Mac、Linux）：首页有新版本就下载、按 SHA-256 核对、准备好；有人在用就等，没人用才换，然后重新起来', async t => {
  const dir = scratch(t)
  const bytes = Buffer.from('the new package')
  const site = { downloads: { agent: [{ version: '0.10.22-rc.30', file: 'linxiq-agent-0.10.22-rc.30.tar.gz', sha256: sha(bytes), url: '/api/v1/resources/linxiq-agent/0.10.22-rc.30/linxiq-agent-0.10.22-rc.30.tar.gz' }] } }
  const fetched = []
  // The package's SHA256SUMS beside it, signed with a release key (here one made for the test).
  const key = testReleaseKey()
  const sums = () => `${site.downloads.agent[0].sha256}  ${site.downloads.agent[0].file}\n`
  const fetch = async url => {
    fetched.push(new URL(String(url)).pathname)
    if (String(url).endsWith('/api/v1/site')) return Response.json(site)
    if (String(url).endsWith('/SHA256SUMS')) return new Response(sums())
    if (String(url).endsWith('/SHA256SUMS.sig')) return new Response(key.signDetached(sums()))
    return new Response(bytes)
  }
  const done = { prepared: [], installed: [], restarted: 0 }
  const updater = { kind: 'agent', blocked: () => undefined, prepare: async file => { done.prepared.push(readFileSync(file, 'utf8')); return 'staged' }, install: staged => done.installed.push(staged) }
  let busy = true
  const auto = createAutoUpdate({ home: dir, version: '0.10.22-rc.29', server: () => BASE, platform: 'linux', fetch, updater, busy: () => busy, restart: () => { done.restarted++ }, releaseKeys: key.keys })
  t.after(() => auto.stop())
  assert.equal((await auto.check()).state, 'waiting')
  assert.deepEqual(done.prepared, ['the new package']); assert.deepEqual(done.installed, [])
  busy = false
  assert.equal((await auto.check()).state, 'installing')
  assert.deepEqual(done.installed, ['staged']); assert.equal(done.restarted, 1)
  assert.equal(fetched.filter(path => path.endsWith('.tar.gz')).length, 1, 'downloaded once')
  // A download that does not match: refused, nothing installed.
  site.downloads.agent[0] = { ...site.downloads.agent[0], version: '0.10.22-rc.31', sha256: 'f'.repeat(64), file: 'linxiq-agent-0.10.22-rc.31.tar.gz' }
  const refused = await auto.check()
  assert.equal(refused.state, 'error'); assert.match(refused.error, /SHA-256/)
  // Up to date, and a root install left to its timer.
  assert.equal((await createAutoUpdate({ home: dir, version: '0.10.22-rc.40', server: () => BASE, platform: 'linux', fetch, updater }).check()).state, 'current')
  assert.equal((await createAutoUpdate({ home: dir, version: '0.10.22-rc.29', server: () => BASE, platform: 'linux', fetch, updater: { ...updater, blocked: () => 'managed' } }).check()).state, 'managed')
})

test('自动更新（Linux）：Agent 包旁边的 SHA256SUMS 要有发布签名、并列着首页给的 SHA-256，否则不下载、不装', async t => {
  const dir = scratch(t)
  const bytes = Buffer.from('the new package'), file = 'linxiq-agent-0.10.23.tar.gz'
  const site = { downloads: { agent: [{ version: '0.10.23', file, sha256: sha(bytes), url: `/api/v1/resources/linxiq-agent/0.10.23/${file}` }] } }
  const ours = testReleaseKey(), theirs = testReleaseKey()
  const listing = `${sha(bytes)}  ${file}\n`
  for (const [id, sums, sig, error] of [
    ['no signature', listing, null, /签名不对/],
    ['signed by another key', listing, theirs.signDetached(listing), /签名不对/],
    ['altered after signing', `${'e'.repeat(64)}  ${file}\n`, ours.signDetached(listing), /签名不对/],
    ['signed, but not this package', `${'e'.repeat(64)}  ${file}\n`, ours.signDetached(`${'e'.repeat(64)}  ${file}\n`), /对不上/],
  ]) {
    const fetched = []
    const fetch = async url => {
      const path = new URL(String(url)).pathname
      fetched.push(path)
      if (path === '/api/v1/site') return Response.json(site)
      if (path.endsWith('/SHA256SUMS')) return new Response(sums)
      if (path.endsWith('/SHA256SUMS.sig')) return sig === null ? new Response('', { status: 404 }) : new Response(sig)
      return new Response(bytes)
    }
    const updater = { kind: 'agent', blocked: () => undefined, prepare: async () => assert.fail('nothing prepared'), install: () => assert.fail('nothing installed') }
    const status = await createAutoUpdate({ home: dir, version: '0.10.22', server: () => BASE, platform: 'linux', fetch, updater, releaseKeys: ours.keys }).check()
    assert.equal(status.state, 'error', id); assert.match(status.error, error, id)
    assert.ok(!fetched.some(path => path.endsWith('.tar.gz')), `${id}: the package is not downloaded`)
  }
})

test('更新完清掉旧安装包：比现在旧的删，当前的、还没装的新版和别的文件都留着', t => {
  const dir = scratch(t), since = Date.now() - 60_000
  const put = (name, before = true) => { const path = join(dir, name); writeFileSync(path, 'x'.repeat(10)); if (before) utimesSync(path, new Date(since - 1000), new Date(since - 1000)); return name }
  const old = ['linxiq-setup-0.10.9.exe', 'linxiq-setup-0.10.20-245a9f55.exe', 'linxiq-setup-0.10.23-rc.9.exe', 'linxiq-0.10.23-rc.37-macos-arm64.dmg', 'linxiq-agent-0.10.22-rc.31.tar.gz',
    'linxiq-setup-update.exe', 'linxiq-setup.exe.part', 'linxiq-0.10.23-rc.57-macos-arm64.dmg.part'].map(name => put(name))
  const stay = ['linxiq-setup-0.10.23-rc.57.exe', 'linxiq-0.10.23-rc.57-macos-arm64.dmg', 'linxiq-agent-0.10.23-rc.58.tar.gz', 'linxiq-setup-0.10.23.exe', 'linxiq-setup-mine.exe', 'install-mac.log', 'install-mac.sh', '照片.zip'].map(name => put(name))
  // This run's own upload and download are under way.
  stay.push(put('linxiq-setup-0.10.23-rc.58.exe.part', false))
  for (const name of ['mount-1RLv5s', 'mount-7fABMA', 'codex-before-rc4', 'mount-aaaaaa']) mkdirSync(join(dir, name))
  writeFileSync(join(dir, 'mount-7fABMA', 'linxiq.app'), '')
  for (const name of ['mount-1RLv5s', 'mount-7fABMA', 'codex-before-rc4']) utimesSync(join(dir, name), new Date(since - 1000), new Date(since - 1000))
  const went = tidyUpdates(dir, { version: '0.10.23-rc.57', since })
  assert.deepEqual(went, { count: old.length, bytes: old.length * 10 })
  assert.deepEqual(readdirSync(dir).sort(), [...stay, 'mount-7fABMA', 'codex-before-rc4', 'mount-aaaaaa'].sort(), '还挂着东西的挂载点、刚建的、别人的文件夹都不动')
  assert.deepEqual(tidyUpdates(join(dir, 'none'), { version: '0.10.23', since }), { count: 0, bytes: 0 }, '还没有更新过')
})

test('清理在启动一分钟后做一次；不自己更新的（测试用的那份）什么都不删', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  for (const [possible, left] of [[true, ['linxiq-setup-0.10.23.exe']], [false, ['linxiq-setup-0.10.22.exe', 'linxiq-setup-0.10.23.exe']]]) {
    const home = scratch(t), dir = join(home, 'updates'), lines = []
    mkdirSync(dir)
    for (const name of ['linxiq-setup-0.10.22.exe', 'linxiq-setup-0.10.23.exe']) writeFileSync(join(dir, name), 'x')
    const updater = createAutoUpdate({ home, version: '0.10.23', platform: 'win32', possible: () => possible, enabled: () => false, log: line => lines.push(line), server: () => BASE, fetch: () => assert.fail('自动更新关着') })
    updater.start()
    t.mock.timers.tick(59_000)
    assert.equal(readdirSync(dir).length, 2, '刚启动时先不动')
    t.mock.timers.tick(1_000)
    assert.deepEqual(readdirSync(dir).sort(), left)
    assert.equal(lines.filter(line => /removed 1 old package \(/.test(line)).length, possible ? 1 : 0)
    updater.stop()
  }
})
